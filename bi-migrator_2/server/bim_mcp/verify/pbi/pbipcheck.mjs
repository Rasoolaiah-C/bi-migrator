// An offline check of a Power BI project (PBIP) before anyone opens it: what Power BI
// Desktop would trip over when it loads and refreshes the files.
//
//   files     every JSON file in the project parses
//   data      each Power Query step that reads a local file: the file exists, its header has
//             every column the model maps, and number columns convert (as Power BI's
//             Table.TransformColumnTypes with the step's culture would) on every row
//   queries   no table is left with an error step
//   visuals   every column and measure a visual uses exists in the model
//   measures  simple aggregates (SUM, COUNT, COUNTA, DISTINCTCOUNT, AVERAGE, MIN, MAX)
//             computed from the data, so the first numbers can be compared with the source
//
// Only local text files are read (Csv.Document over File.Contents). Databases and other
// sources are listed as "needs Power BI" rather than guessed.

import fs from 'node:fs';
import path from 'node:path';

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^﻿/, ''));

function walkFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, out); else out.push(p);
  }
  return out;
}

export function parseCsv(text, delim = ',') {
  const rows = []; let row = []; let cell = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
    if (ch === '"') q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell.replace(/\r$/, '')); rows.push(row); }
  return rows;
}

// "1,234.5" in en-US; "1.234,5" in cultures that swap the separators
const toNumber = (v, culture) => {
  const s = String(v).trim();
  if (!s) return null;
  const eu = culture && !/^en(-|$)/i.test(culture) && /^(de|fr|es|it|nl|pt|da|sv|nb|fi|pl|ru)/i.test(culture);
  const n = Number(eu ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, ''));
  return Number.isFinite(n) ? n : NaN;
};

const fmtNum = (n) => (Number.isInteger(n) ? n.toLocaleString('en-US') : n.toLocaleString('en-US', { maximumFractionDigits: 4 }));

// an M text literal's escapes: "" and #(tab), #(lf), #(cr), #(0009)
const M_ESC = { tab: '\t', lf: '\n', cr: '\r' };
const mText = (s) => s?.replace(/""/g, '"').replace(/#\(([^)]+)\)/g, (m, k) => (M_ESC[k.toLowerCase()] ?? (/^[0-9a-f]{4,8}$/i.test(k) ? String.fromCodePoint(parseInt(k, 16)) : m)));

// a file in the code page Csv.Document names (1200 UTF-16 LE, 1201 UTF-16 BE, 1252/28591 Latin-1, else UTF-8)
function readText(file, encoding) {
  const buf = fs.readFileSync(file);
  let enc = { 1200: 'utf-16le', 1201: 'utf-16be', 1252: 'latin1', 28591: 'latin1' }[encoding] || 'utf8';
  if (buf[0] === 0xff && buf[1] === 0xfe) enc = 'utf-16le'; else if (buf[0] === 0xfe && buf[1] === 0xff) enc = 'utf-16be'; else if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) enc = 'utf8';
  return new TextDecoder(enc).decode(buf).replace(/^﻿/, '');
}

// pull the parts of the M the check can follow
function readM(expr) {
  const file = /File\.Contents\("([^"]+)"\)/.exec(expr)?.[1];
  const csv = /Csv\.Document\(/.test(expr);
  const delim = mText(/Delimiter\s*=\s*"((?:[^"]|"")*)"/.exec(expr)?.[1]) || ',';
  const encoding = Number(/Encoding\s*=\s*(\d+)/.exec(expr)?.[1]) || 65001;
  const typed = [...expr.matchAll(/\{"([^"]+)",\s*type\s+(number|text|date|datetime|logical|Int64\.Type)\}/g)].map((m) => ({ col: m[1], type: m[2] }));
  const culture = /TransformColumnTypes\([^)]*?,\s*"([a-z]{2}(?:-[A-Z]{2})?)"\s*\)/.exec(expr)?.[1] || null;
  const isError = /^\s*let\s+\w+\s*=\s*error\b/m.test(expr) || /=\s*error\s+"/.test(expr);
  return { file, csv, delim, encoding, typed, culture, isError };
}

export function checkPbip(pbipDir) {
  const checks = [];
  const add = (group, name, ok, detail) => checks.push({ group, name, status: ok === null ? 'info' : ok ? 'pass' : 'fail', detail });
  const files = walkFiles(pbipDir);

  // 1. every JSON file parses
  let bad = 0;
  for (const f of files.filter((x) => /\.(json|pbir|pbism|pbip|platform|bim)$/i.test(x) || path.basename(x) === '.platform')) {
    try { readJson(f); } catch (e) { bad++; add('files', path.relative(pbipDir, f).replace(/\\/g, '/'), false, `Doesn’t parse: ${e.message}`); }
  }
  if (!bad) add('files', 'Project files', true, `${files.length} files; every JSON file parses`);

  const smDir = fs.readdirSync(pbipDir).find((d) => d.endsWith('.SemanticModel'));
  const bimPath = smDir && path.join(pbipDir, smDir, 'model.bim');
  if (!bimPath || !fs.existsSync(bimPath)) { add('files', 'Semantic model', false, 'No model.bim found (a TMDL model isn’t checked yet).'); return summarize(checks, []); }
  const model = readJson(bimPath).model;
  const tables = new Map(); // name -> { cols:Set, measures:Set, rows:[{}] }
  const measures = [];

  // 2. data each table's query reads
  for (const t of model.tables || []) {
    const entry = { cols: new Set((t.columns || []).map((c) => c.name)), measures: new Set((t.measures || []).map((m) => m.name)), rows: null, colIndex: null };
    tables.set(t.name, entry);
    for (const m of t.measures || []) measures.push({ table: t.name, name: m.name, expr: [].concat(m.expression).join('\n') });
    const src = t.partitions?.[0]?.source;
    if (!src) continue;
    if (src.type === 'calculated') { add('queries', t.name, null, 'Calculated table: computed by Power BI'); continue; }
    if (src.type !== 'm') continue;
    const mq = readM([].concat(src.expression).join('\n'));
    if (mq.isError) { add('queries', t.name, false, 'The table’s query is an error step, so a refresh fails. Remove the table or give it a source.'); continue; }
    if (!mq.file || !mq.csv) { add('data', t.name, null, 'Reads a database or another source: checked when it’s refreshed in Power BI'); continue; }
    const file = mq.file.replace(/\//g, path.sep);
    if (!fs.existsSync(file)) { add('data', t.name, false, `The data file isn’t there: ${mq.file}`); continue; }
    const rows = parseCsv(readText(file, mq.encoding), mq.delim);
    const header = rows.shift() || [];
    const body = rows.filter((r) => r.length > 1 || r[0]);
    add('data', t.name, true, `Reads ${path.basename(file)}: ${fmtNum(body.length)} rows, ${header.length} columns`);
    const need = (t.columns || []).filter((c) => c.type !== 'calculated' && c.type !== 'rowNumber').map((c) => c.sourceColumn || c.name);
    const missing = need.filter((c) => !header.includes(c));
    add('data', `${t.name}: columns`, !missing.length, missing.length ? `The model expects columns the file doesn’t have: ${missing.join(', ')}` : `All ${need.length} columns the model maps are in the file`);
    const idx = Object.fromEntries(header.map((h, k) => [h, k]));
    for (const { col, type } of mq.typed) {
      if (type !== 'number' && type !== 'Int64.Type') continue;
      if (idx[col] === undefined) continue;
      let blanks = 0; const errs = [];
      for (let r = 0; r < body.length; r++) {
        const n = toNumber(body[r][idx[col]], mq.culture);
        if (n === null) blanks++; else if (Number.isNaN(n) && errs.length < 3) errs.push(`row ${r + 2}: “${body[r][idx[col]]}”`);
      }
      add('data', `${t.name}[${col}] as a number`, !errs.length, errs.length ? `Some values don’t convert (${mq.culture || 'default culture'}): ${errs.join('; ')}` : `Every row converts${blanks ? ` (${blanks} blank)` : ''}`);
    }
    entry.rows = body; entry.colIndex = idx; entry.culture = mq.culture;
    entry.colSource = Object.fromEntries((t.columns || []).map((c) => [c.name, c.sourceColumn || c.name]));
    entry.calc = Object.fromEntries((t.columns || []).filter((c) => c.type === 'calculated').map((c) => [c.name, [].concat(c.expression).join(' ')]));
  }

  // 3. every field a visual uses exists in the model
  const repDir = fs.readdirSync(pbipDir).find((d) => d.endsWith('.Report'));
  const visualFiles = repDir ? walkFiles(path.join(pbipDir, repDir)).filter((f) => /visual\.json$/.test(f)) : [];
  const unknown = new Set(); let refs = 0;
  const visit = (o) => {
    if (!o || typeof o !== 'object') return;
    for (const kind of ['Column', 'Measure', 'Aggregation']) {
      const x = o[kind];
      const ent = x?.Expression?.SourceRef?.Entity || x?.Expression?.Column?.Expression?.SourceRef?.Entity;
      const prop = x?.Property || x?.Expression?.Column?.Property;
      if (ent && prop) {
        refs++;
        const t = tables.get(ent);
        if (!t || !(t.cols.has(prop) || t.measures.has(prop))) unknown.add(`${ent}[${prop}]`);
      }
    }
    for (const v of Object.values(o)) visit(v);
  };
  for (const f of visualFiles) { try { visit(readJson(f)); } catch { /* reported above */ } }
  add('visuals', 'Fields used by visuals', !unknown.size, unknown.size ? `${unknown.size} field(s) a visual uses aren’t in the model: ${[...unknown].slice(0, 8).join(', ')}` : `${visualFiles.length} visuals, ${refs} field references; all of them resolve`);

  // 4. simple measures, computed from the data
  const results = [];
  const colValues = (tname, col) => {
    const t = tables.get(tname);
    if (!t?.rows) return null;
    let c = col; const seen = new Set();
    while (t.calc?.[c] && !seen.has(c)) { seen.add(c); const m = /^\s*'?[^'[]*'?\[([^\]]+)\]\s*$/.exec(t.calc[c]); if (!m) return null; c = m[1]; } // pass-through calculated columns
    const k = t.colIndex[t.colSource?.[c] || c];
    return k === undefined ? null : t.rows.map((r) => r[k] ?? '');
  };
  for (const m of measures) {
    const f = /^\s*(SUM|COUNT|COUNTA|COUNTROWS|DISTINCTCOUNT|DISTINCTCOUNTNOBLANK|AVERAGE|MIN|MAX)\s*\(\s*'?([^'[\]]+?)'?\s*(?:\[([^\]]+)\])?\s*\)\s*$/i.exec(m.expr);
    if (!f) { results.push({ measure: m.name, expr: m.expr, value: null, note: 'Needs Power BI to evaluate' }); continue; }
    const [, fn, tname, col] = f; const F = fn.toUpperCase();
    const t = tables.get(tname);
    if (F === 'COUNTROWS') { results.push({ measure: m.name, expr: m.expr, value: t?.rows ? t.rows.length : null }); continue; }
    const vals = colValues(tname, col);
    if (!vals) { results.push({ measure: m.name, expr: m.expr, value: null, note: 'Its data isn’t a local file' }); continue; }
    const nums = vals.map((v) => toNumber(v, t.culture)).filter((n) => n !== null && !Number.isNaN(n));
    let value;
    if (F === 'SUM') value = nums.reduce((a, b) => a + b, 0);
    else if (F === 'AVERAGE') value = nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
    else if (F === 'MIN') value = nums.length ? Math.min(...nums) : null;
    else if (F === 'MAX') value = nums.length ? Math.max(...nums) : null;
    else if (F === 'COUNT') value = nums.length;
    else if (F === 'COUNTA') value = vals.filter((v) => v !== '').length;
    else value = new Set(vals.filter((v) => F === 'DISTINCTCOUNT' || v !== '')).size;
    results.push({ measure: m.name, expr: m.expr, value: value === null ? null : Math.round(value * 1e6) / 1e6 });
  }
  return summarize(checks, results);
}

function summarize(checks, measures) {
  const fail = checks.filter((c) => c.status === 'fail').length;
  return { at: Date.now(), ok: fail === 0, pass: checks.filter((c) => c.status === 'pass').length, fail, checks, measures };
}
