// bim-verify: offline checks of a built Power BI project against the source's own data (the data stored
// in a Qlik .qvf, or packaged in a Tableau .twbx). Reads files only; never runs Power BI or the source tool.
//
//   node datacheck.mjs <build folder> <bi-summary.json> <source data folder> <tolerance, e.g. 0.005> [.qvf|.twbx] [source name]
//   node datacheck.mjs <build folder> - - [tolerance]      the project check only (no source data)
//
// Prints { project, checks }:
//   project  ATA's offline project check (pbipcheck.mjs, a byte-identical copy of
//            ATA/app/lib/pbipcheck.mjs): files parse, data files read, columns there, numbers
//            convert, every field a visual uses exists, simple measures computed from the data.
//   checks   one result per parity check in the summary:
//            expected  the source side: the summary's formula for the metric (what Qlik computes),
//                      over the data rebuilt from the .qvf (Qlik's last reload)
//            actual    the target side: the Power BI measure's DAX over the file the model's
//                      Power Query step reads, typed as that step types it
//            Checks either side can't compute offline are `not_run`, with the reason.
//
// Both sides are evaluated here, not by the Qlik or Power BI engines: this checks the translated
// formulas, groupings and data loading, the way ATA's project check does.

import fs from 'node:fs';
import path from 'node:path';
import { checkPbip, parseCsv } from './pbipcheck.mjs';

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^﻿/, ''));
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const round = (n) => (n === null || n === undefined || Number.isNaN(n) ? null : Math.round(n * 1e6) / 1e6);

// ---------------------------------------------------------------- reading files

function readText(file, encoding) {
  const buf = fs.readFileSync(file);
  let enc = { 1200: 'utf-16le', 1201: 'utf-16be', 1252: 'latin1', 28591: 'latin1' }[encoding] || 'utf8';
  if (buf[0] === 0xff && buf[1] === 0xfe) enc = 'utf-16le';
  else if (buf[0] === 0xfe && buf[1] === 0xff) enc = 'utf-16be';
  else if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) enc = 'utf8';
  return new TextDecoder(enc).decode(buf).replace(/^﻿/, '');
}

function readCsv(file, delim, encoding) {
  const rows = parseCsv(readText(file, encoding), delim || ',');
  const header = rows.shift() || [];
  return { header, rows: rows.filter((r) => r.length > 1 || r[0]), idx: Object.fromEntries(header.map((h, k) => [h, k])) };
}

const M_ESC = { tab: '\t', lf: '\n', cr: '\r' };
const mText = (s) => s?.replace(/""/g, '"').replace(/#\(([^)]+)\)/g, (m, k) => (M_ESC[k.toLowerCase()] ?? (/^[0-9a-f]{4,8}$/i.test(k) ? String.fromCodePoint(parseInt(k, 16)) : m)));

function readM(expr) {
  return {
    file: mText(/File\.Contents\("((?:[^"]|"")+)"\)/.exec(expr)?.[1]),
    csv: /Csv\.Document\(/.test(expr),
    delim: mText(/Delimiter\s*=\s*"((?:[^"]|"")*)"/.exec(expr)?.[1]) || ',',
    encoding: Number(/Encoding\s*=\s*(\d+)/.exec(expr)?.[1]) || 65001,
    culture: /TransformColumnTypes\([\s\S]*?,\s*"([a-z]{2}(?:-[A-Z]{2})?)"\s*\)/.exec(expr)?.[1] || null,
  };
}

// "1,234.5" in en-US; "1.234,5" in cultures that swap the separators
function toNumber(v, culture) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const eu = culture && !/^en(-|$)/i.test(culture) && /^(de|fr|es|it|nl|pt|da|sv|nb|fi|pl|ru)/i.test(culture);
  const n = Number(eu ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

// ISO dates always; M/D/YYYY only where the culture says so (en-US)
function toDate(v, culture) {
  const s = String(v ?? '').trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return { y: +m[1], m: +m[2] };
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
  if (m && culture && /^en-US$/i.test(culture)) return { y: +m[3], m: +m[1] };
  return s ? undefined : null; // undefined: a date this check can't read
}

const datePart = (fn, d) => (d === null ? '' : fn === 'YEAR' ? String(d.y) : fn === 'MONTH' ? String(d.m) : MONTHS[d.m - 1]);

// ---------------------------------------------------------------- aggregation

function aggregate(fn, values, culture) {
  const F = fn.toUpperCase();
  if (F === 'COUNTROWS') return values.length;
  if (F === 'COUNTA' || F === 'COUNT_NONEMPTY') return values.filter((v) => String(v ?? '').trim() !== '').length;
  if (F === 'DISTINCTCOUNT') return new Set(values.map((v) => String(v ?? ''))).size;
  if (F === 'DISTINCTCOUNTNOBLANK' || F === 'COUNT_DISTINCT') return new Set(values.map((v) => String(v ?? '').trim()).filter((v) => v !== '')).size;
  const nums = values.map((v) => toNumber(v, culture)).filter((n) => n !== null);
  if (F === 'COUNT') return nums.length;
  if (F === 'SUM') return nums.reduce((a, b) => a + b, 0);
  if (F === 'AVERAGE' || F === 'AVG') return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
  if (F === 'MIN') return nums.length ? Math.min(...nums) : null;
  if (F === 'MAX') return nums.length ? Math.max(...nums) : null;
  return undefined;
}

// rows → { key: value } (one group, key '', when there is no `by`)
function grouped(rows, keyOf, valueOf, fn, culture) {
  const groups = new Map();
  for (const r of rows) {
    const k = keyOf(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(valueOf(r));
  }
  const out = {};
  for (const [k, vals] of groups) out[k] = round(aggregate(fn, vals, culture));
  return out;
}

// ---------------------------------------------------------------- the target: the Power BI model

class Target {
  constructor(buildDir) {
    const sm = fs.readdirSync(buildDir).find((d) => d.endsWith('.SemanticModel'));
    const bim = sm && path.join(buildDir, sm, 'model.bim');
    if (!bim || !fs.existsSync(bim)) throw new Error('the project has no model.bim');
    this.tables = new Map();
    this.measures = new Map();
    for (const t of readJson(bim).model.tables || []) {
      this.tables.set(t.name, t);
      for (const m of t.measures || []) this.measures.set(m.name, { table: t.name, expr: [].concat(m.expression).join('\n') });
    }
    this.data = new Map();
  }

  rows(tname) {
    if (this.data.has(tname)) return this.data.get(tname);
    const t = this.tables.get(tname);
    const src = t?.partitions?.[0]?.source;
    let out = { why: `table ${tname} has no Power Query step that reads a local file` };
    if (src?.type === 'm') {
      const mq = readM([].concat(src.expression).join('\n'));
      if (mq.file && mq.csv) {
        const file = mq.file.replace(/[\\/]/g, path.sep);
        out = fs.existsSync(file) ? { ...readCsv(file, mq.delim, mq.encoding), culture: mq.culture, file } : { why: `the file the model reads isn’t there: ${mq.file}` };
      }
    }
    this.data.set(tname, out);
    return out;
  }

  // a column's value for a row: a raw column, or a calculated column the check can follow
  column(tname, col, seen = new Set()) {
    const t = this.tables.get(tname);
    const c = (t?.columns || []).find((x) => x.name === col);
    if (!c) return { why: `${tname}[${col}] isn’t in the model` };
    const d = this.rows(tname);
    if (d.why) return d;
    if (c.type !== 'calculated') {
      const k = d.idx[c.sourceColumn || c.name];
      return k === undefined ? { why: `the data file has no column ${c.sourceColumn || c.name}` } : { get: (r) => r[k] ?? '', date: c.dataType === 'dateTime' };
    }
    if (seen.has(col)) return { why: `${col} refers to itself` };
    seen.add(col);
    const e = [].concat(c.expression).join(' ').trim();
    const ref = String.raw`'?([^'\[\]]+?)'?\[([^\]]+)\]`;
    let m = new RegExp(`^${ref}$`).exec(e);
    if (m) return this.column(m[1], m[2], seen);
    m = new RegExp(String.raw`^(?:IF\(\(ISBLANK\(${ref}\)\),\s*BLANK\(\),\s*)?(YEAR|MONTH|FORMAT)\(${ref}(?:,\s*"(MMM)")?\)\)?$`, 'i').exec(e);
    if (m && (m[3].toUpperCase() !== 'FORMAT' || m[6])) {
      const inner = this.column(m[4], m[5], seen);
      if (inner.why) return inner;
      const fn = m[3].toUpperCase() === 'FORMAT' ? 'MONTHNAME' : m[3].toUpperCase();
      return this.dateColumn(inner, fn, d.culture);
    }
    return { why: `the calculated column ${col} (${e.slice(0, 80)}) needs Power BI to evaluate` };
  }

  dateColumn(inner, fn, culture) {
    return {
      get: (r) => {
        const d = toDate(inner.get(r), culture);
        if (d === undefined) throw new Error(`a date the check can’t read: “${inner.get(r)}”`);
        return datePart(fn, d);
      },
    };
  }

  measure(metricName) {
    const name = [metricName, `${metricName} (measure)`].find((n) => this.measures.has(n));
    if (!name) return { why: `no measure named ${metricName} in the model` };
    const { expr } = this.measures.get(name);
    const m = /^\s*(SUM|COUNT|COUNTA|COUNTROWS|DISTINCTCOUNT|DISTINCTCOUNTNOBLANK|AVERAGE|MIN|MAX)\s*\(\s*'?([^'[\]]+?)'?\s*(?:\[([^\]]+)\])?\s*\)\s*$/i.exec(expr);
    if (!m) return { why: `the measure [${name}] (${expr.slice(0, 80)}) needs Power BI to evaluate`, name };
    return { name, fn: m[1].toUpperCase(), table: m[2], col: m[3] };
  }

  evaluate(check, colsOf) {
    const ms = this.measure(check.metric);
    if (ms.why) return ms;
    const d = this.rows(ms.table);
    if (d.why) return d;
    const val = ms.fn === 'COUNTROWS' ? { get: () => 1 } : this.column(ms.table, ms.col);
    if (val.why) return val;
    const keys = [];
    for (const ref of check.by || []) {
      const [t, c] = colsOf(ref);
      if (t !== ms.table) return { why: `grouped by ${ref}, from another table (needs the relationship in Power BI)` };
      const k = this.column(t, c);
      if (k.why) return k;
      keys.push(k);
    }
    return { values: grouped(d.rows, (r) => keys.map((k) => k.get(r)).join('\u0001'), val.get, ms.fn, d.culture), measure: ms.name };
  }
}

// ---------------------------------------------------------------- the source: the summary over the .qvf data

class Source {
  constructor(summary, dir) {
    this.s = summary;
    this.dir = dir;
    this.tables = new Map((summary.tables || []).map((t) => [t.name, t]));
    this.fields = new Map((summary.calculated_fields || []).map((f) => [`${f.table}.${f.name}`, f]));
    this.data = new Map();
  }

  split(ref) {
    const t = [...this.tables.keys()].sort((a, b) => b.length - a.length).find((n) => ref.startsWith(`${n}.`));
    return t ? [t, ref.slice(t.length + 1)] : [null, ref];
  }

  rows(tname) {
    if (this.data.has(tname)) return this.data.get(tname);
    const t = this.tables.get(tname);
    const ds = (this.s.data_sources || []).find((x) => x.id === t?.data_source);
    const file = t?.physical?.table && path.join(this.dir, path.basename(String(t.physical.table)));
    const out = !file ? { why: `the summary doesn’t name the file table ${tname} is loaded from` }
      : !fs.existsSync(file) ? { why: `the .qvf data has no ${path.basename(file)}` }
        : readCsv(file, ds?.connection?.delimiter, ds?.connection?.encoding);
    this.data.set(tname, out);
    return out;
  }

  column(tname, col, seen = new Set()) {
    const d = this.rows(tname);
    if (d.why) return d;
    const raw = (this.tables.get(tname)?.columns || []).find((c) => c.name === col);
    if (raw) {
      const k = d.idx[raw.physical_name || raw.name];
      return k === undefined ? { why: `the .qvf data has no column ${raw.physical_name || raw.name}` } : { get: (r) => r[k] ?? '' };
    }
    const f = this.fields.get(`${tname}.${col}`);
    if (!f) return { why: `${tname}.${col} isn’t in the summary` };
    if (seen.has(col)) return { why: `${col} refers to itself` };
    seen.add(col);
    const ref = String.raw`\$\{([^}]+)\}`;
    const e = String(f.formula || '').trim();
    let m = new RegExp(`^${ref}$`).exec(e);
    if (m) return this.column(...this.split(m[1]), seen);
    m = new RegExp(String.raw`^(?:CASE WHEN \(${ref} IS NULL\) THEN NULL ELSE )?(YEAR|MONTH|MONTHNAME)\(${ref}\)(?: END)?$`, 'i').exec(e);
    if (m) {
      const inner = this.column(...this.split(m[3]), seen);
      if (inner.why) return inner;
      const fn = m[2].toUpperCase();
      return {
        get: (r) => {
          const dt = toDate(inner.get(r), null);
          if (dt === undefined) throw new Error(`a date the check can’t read: “${inner.get(r)}”`);
          return datePart(fn, dt);
        },
      };
    }
    return { why: `the calculated field ${col} (${e.slice(0, 80)}) needs Qlik to evaluate` };
  }

  evaluate(check) {
    const metric = (this.s.metrics || []).find((m) => m.name === check.metric);
    if (!metric) return { why: `no metric named ${check.metric} in the summary` };
    const m = /^\s*(SUM|COUNT|COUNT_DISTINCT|AVG|AVERAGE|MIN|MAX)\s*\(\s*(DISTINCT\s+)?\$\{([^}]+)\}\s*\)\s*$/i.exec(metric.formula || '');
    if (!m) return { why: `the metric ${check.metric} (${String(metric.formula).slice(0, 80)}) needs Qlik to evaluate` };
    const fn = m[2] ? 'COUNT_DISTINCT' : m[1].toUpperCase() === 'COUNT' ? 'COUNT_NONEMPTY' : m[1].toUpperCase();
    const [tname, col] = this.split(m[3]);
    const val = this.column(tname, col);
    if (val.why) return val;
    const keys = [];
    for (const ref of check.by || []) {
      const [t, c] = this.split(ref);
      if (t !== tname) return { why: `grouped by ${ref}, from another table` };
      const k = this.column(t, c);
      if (k.why) return k;
      keys.push(k);
    }
    return { values: grouped(this.rows(tname).rows, (r) => keys.map((k) => k.get(r)).join('\u0001'), val.get, fn, null) };
  }
}

// ---------------------------------------------------------------- compare

function compare(expected, actual, tol, total) {
  const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])];
  const close = (e, a) => e === a || (e !== null && a !== null && Math.abs(a - e) <= tol * Math.max(Math.abs(e), 1e-9));
  const bad = keys.filter((k) => !close(expected[k] ?? null, actual[k] ?? null));
  const show = (k) => (total ? 'total' : k.split('\u0001').map((x) => x || '(blank)').join(' / '));
  return {
    ok: !bad.length,
    groups: keys.length,
    mismatches: bad.slice(0, 5).map((k) => ({ group: show(k), expected: expected[k] ?? null, actual: actual[k] ?? null })),
    mismatchCount: bad.length,
    summary: (o) => (total ? o[''] ?? null : { groups: Object.keys(o).length, total: round(Object.values(o).reduce((a, b) => a + (b || 0), 0)) }),
  };
}

function run(buildDir, summaryPath, dataDir, tol, kind = '.qvf', sourceName = 'Qlik') {
  const project = checkPbip(buildDir);
  if (summaryPath === '-' || dataDir === '-') return { project, checks: [] }; // no source data: the project check only
  const summary = readJson(summaryPath);
  const target = new Target(buildDir);
  const source = new Source(summary, dataDir);
  const checks = [];
  for (const c of summary.parity_checks || []) {
    const r = { id: c.id, status: 'not_run', expected: null, actual: null, diff: null, note: '' };
    try {
      const e = source.evaluate(c);
      const a = e.why ? null : target.evaluate(c, (ref) => source.split(ref));
      if (e.why || a.why) {
        r.note = `skipped offline: ${e.why || a.why}; check it in Power BI Desktop`;
      } else {
        const cmp = compare(e.values, a.values, tol, !(c.by || []).length);
        r.status = cmp.ok ? 'pass' : 'fail';
        r.expected = cmp.summary(e.values);
        r.actual = cmp.summary(a.values);
        r.diff = cmp.ok ? null : { mismatches: cmp.mismatchCount, of: cmp.groups, first: cmp.mismatches };
        r.note = `${cmp.groups > 1 ? `${cmp.groups} groups` : 'the total'} computed from the ${kind} data: the ${sourceName} formula vs the Power BI measure [${a.measure}]`
          + (cmp.ok ? '' : `; ${cmp.mismatchCount} differ`);
      }
    } catch (err) {
      r.note = `skipped offline: ${err.message}; check it in Power BI Desktop`;
    }
    checks.push(r);
  }
  return { project, checks };
}

const [buildDir, summaryPath, dataDir, tol, kind, sourceName] = process.argv.slice(2);
if (!buildDir || !summaryPath || !dataDir) {
  process.stderr.write('usage: node datacheck.mjs <build folder> <bi-summary.json | -> <source data folder | -> [tolerance] [.qvf|.twbx] [source name]\n');
  process.exit(2);
}
try {
  process.stdout.write(JSON.stringify(run(buildDir, summaryPath, dataDir, Number(tol) || 0.005, kind || '.qvf', sourceName || 'Qlik')));
} catch (e) {
  process.stdout.write(JSON.stringify({ error: String(e && e.message ? e.message : e) }));
  process.exit(1);
}
