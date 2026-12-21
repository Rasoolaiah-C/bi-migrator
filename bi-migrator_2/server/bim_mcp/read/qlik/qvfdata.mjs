// The loaded data inside a .qvf, and the Data Manager geo clean-up. Used by qvf.mjs.
//
// A .qvf stores its data model column by column:
//   [field names] [table names] [table paths] [row counts] [field counts] [field numbers] [...]
//   one value list per field (its distinct values), then, per table, each field's rows as
//   bit-packed indexes into that list (least significant bit first, ceil(log2(n)) bits each).
// Everything is read only when every count and size lines up; otherwise nothing is written
// and the user points the migration at the data source instead.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ZHEAD = new Set([0x01, 0x5e, 0x9c, 0xda]);
const EMPTY = Buffer.alloc(0);

// every zlib stream in order, inflated, skipping anything inside a stream already read
function streams(buf) {
  const out = [];
  for (let i = 0; i < buf.length - 2; i++) {
    if (buf[i] !== 0x78 || !ZHEAD.has(buf[i + 1])) continue;
    let r;
    try { r = zlib.inflateSync(buf.subarray(i), { finishFlush: zlib.constants.Z_SYNC_FLUSH, info: true }); } catch { continue; }
    if (!r.buffer.length) continue;
    out.push(r.buffer);
    i += Math.max(1, r.engine.bytesWritten) - 1;
  }
  return out;
}

// a value list: 4 zero bytes, a uint32 count, then typed entries
//   01 int32 · 02 float64 · 04 text · 05 text + int32 · 06 text + float64
// text is a length byte (0xff: a uint32 length follows) and UTF-8 bytes
export function readList(b) {
  if (!b || b.length < 8 || b.readUInt32LE(0) !== 0) return null;
  const n = b.readUInt32LE(4);
  const vals = []; let p = 8;
  const text = () => {
    let len = b[p++];
    if (len === 0xff) { len = b.readUInt32LE(p); p += 4; }
    const s = b.toString('utf8', p, p + len); p += len; return s;
  };
  try {
    for (let k = 0; k < n; k++) {
      const t = b[p++];
      if (t === 1) { vals.push({ num: b.readInt32LE(p) }); p += 4; }
      else if (t === 2) { vals.push({ num: b.readDoubleLE(p) }); p += 8; }
      else if (t === 4) vals.push({ text: text() });
      else if (t === 5) { const s = text(); vals.push({ text: s, num: b.readInt32LE(p) }); p += 4; }
      else if (t === 6) { const s = text(); vals.push({ text: s, num: b.readDoubleLE(p) }); p += 8; }
      else return null;
      if (p > b.length) return null;
    }
  } catch { return null; }
  return b.length - p < 8 ? vals : null;
}

const bitsFor = (n) => (n <= 1 ? 0 : Math.ceil(Math.log2(n)));

function readIndexes(b, rows, width) {
  const out = new Array(rows);
  for (let r = 0; r < rows; r++) {
    let v = 0; const start = r * width;
    for (let k = 0; k < width; k++) { const p = start + k; v |= ((b[p >> 3] >> (p & 7)) & 1) << k; }
    out[r] = v;
  }
  return out;
}

const isNumList = (l) => !!l && l.length > 0 && l.every((v) => v.num !== undefined);

// [{ name, rows, cols: [{ name, syms, idx }] }], or null when anything doesn't line up
export function qvfTables(buf) {
  const bin = streams(buf).filter((d) => d[0] !== 0x7b); // JSON blocks are the app definition
  const fields = readList(bin[0]);
  if (!fields?.length || fields.some((f) => f.text === undefined)) return null;
  const names = readList(bin[1]);
  if (!names?.length || names.some((t) => t.text === undefined)) return null;
  let i = 2;
  while (i < bin.length && !isNumList(readList(bin[i]))) i++; // the table path(s)
  const rowCounts = readList(bin[i++]); const fieldCounts = readList(bin[i++]); const fieldNums = readList(bin[i++]);
  if (!isNumList(rowCounts) || !isNumList(fieldCounts) || !isNumList(fieldNums)) return null;
  if (rowCounts.length !== names.length || fieldCounts.length !== names.length) return null;
  if (fieldNums.length !== fieldCounts.reduce((a, c) => a + c.num, 0)) return null;
  // the symbol tables: as many value lists as there are fields, ending where the first
  // bit-packed index block (not a value list) begins
  let start = -1;
  for (let s = i; s + fields.length <= bin.length; s++) {
    let ok = !readList(bin[s + fields.length]);
    for (let k = 0; k < fields.length && ok; k++) ok = !!readList(bin[s + k]);
    if (ok) { start = s; break; }
  }
  if (start < 0) return null;
  const symbols = fields.map((_, k) => readList(bin[start + k]));
  i = start + fields.length;
  const tables = []; let fn = 0;
  for (let t = 0; t < names.length; t++) {
    const rows = rowCounts[t].num; const cols = [];
    for (let c = 0; c < fieldCounts[t].num; c++) {
      const f = fieldNums[fn++].num - 1; // field numbers are 1-based
      const syms = symbols[f];
      if (!syms) return null;
      const width = bitsFor(syms.length);
      let idx;
      if (!width) idx = new Array(rows).fill(0);
      else {
        const b = bin[i++]; const need = Math.ceil((rows * width) / 8);
        if (!b || b.length < need || b.length > need + 16) return null;
        idx = readIndexes(b, rows, width);
      }
      cols.push({ name: fields[f].text, syms, idx });
    }
    tables.push({ name: names[t].text, rows, cols });
  }
  return tables;
}

// a Qlik/Excel serial day number as an ISO date (yyyy-mm-dd)
function dateText(serial) {
  const d = new Date(Date.UTC(1899, 11, 30) + Math.round(serial * 86400000));
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// the script's LOAD for a table: field order, CROSSTABLE prefix, file delimiter and encoding
function loadStatement(script, name) {
  const m = new RegExp(`\\[${escRe(name)}\\]:\\s*(?:CROSSTABLE\\s*\\(([^)]*)\\)\\s*)?LOAD\\b([\\s\\S]*?)\\bFROM\\s+\\[lib://[^\\]]+\\]\\s*(?:\\(([^)]*)\\))?`, 'i').exec(script);
  if (!m) return { fields: [] };
  const fields = [...m[2].matchAll(/(?:\[([^\]]+)\]|([\w.$#]+))\s*(?:,|$)/g)].map((x) => x[1] || x[2]).filter((f) => f && !/^(DISTINCT)$/i.test(f));
  const spec = (m[3] || '').toLowerCase();
  const d = /delimiter\s+is\s+('([^']*)'|"([^"]*)"|(\w+))/.exec(spec);
  let delimiter = d ? (d[2] ?? d[3] ?? (d[4] === 'tab' ? '\t' : d[4] === 'spaces' ? ' ' : d[4])) : ',';
  if (delimiter === '\\t') delimiter = '\t';
  const out = { fields, delimiter, encoding: /\bunicode\b/.test(spec) ? 'utf16le' : 'utf8' };
  if (m[1]) {
    const [attr, data, n] = m[1].split(',').map((x) => x.trim().replace(/^\[|\]$/g, '').replace(/^'|'$/g, ''));
    out.crosstable = { attr: attr || 'Attribute', data: data || 'Data', n: Number(n) > 0 ? Number(n) : 1 };
  }
  return out;
}

// write each table the script loads FROM a lib:// text file back as that file; returns the folder
export function writeDataFiles(buf, script, loadModel, outDir, notes) {
  let tables = null;
  try { tables = qvfTables(buf); } catch { tables = null; }
  if (!tables) { notes.push('the loaded data couldn’t be read from this .qvf; point Portage at the data source on the Publish tab (Connect your data)'); return null; }
  const srcTables = loadModel?.qRoot?.qProperty?.tables || [];
  const dateFmt = {};
  for (const m of script.matchAll(/Date#?\(\s*\[?([^\],]+?)\]?\s*,\s*'([^']+)'\s*\)\s+AS\s+\[([^\]]+)\]/gi)) dateFmt[m[3]] = m[2];
  const dir = path.join(outDir, 'data');
  let written = 0;
  for (const t of tables) {
    const src = srcTables.find((s) => s.tableName === t.name || s.tableAlias === t.name);
    const fromScript = new RegExp(`\\[${escRe(t.name)}\\]:[\\s\\S]*?FROM\\s+\\[lib://[^/\\]]+/([^\\]]+)\\]`, 'i').exec(script);
    const file = src?.databaseName || fromScript?.[1];
    if (!file || !/\.(csv|txt)$/i.test(file) || /[\\/]|\.\./.test(file)) continue; // only plain text files, written as they were named
    // the file is written the way the script reads it (delimiter, encoding), so the
    // converted Power Query reads it with the same settings
    const load = loadStatement(script, t.name);
    const delim = load.delimiter || ',';
    const cell = (v) => (v.includes(delim) || /["\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const isDate = (c) => !!dateFmt[c.name];
    const text = (c, s) => {
      if (!s) return '';
      // dates go out as ISO (yyyy-mm-dd): the display text (e.g. DD/MM/YYYY) is
      // ambiguous to any reader, and the converter applies the Qlik format itself
      if (isDate(c) && s.num !== undefined) return dateText(s.num);
      if (s.text !== undefined) return cell(s.text);
      return String(s.num);
    };
    let header; let body;
    if (load.crosstable) {
      // CROSSTABLE stored the data unpivoted (qualifiers + attribute + data): pivot it back
      // into the source file's shape, one column per attribute value, in the script's order
      const ct = load.crosstable;
      const qual = load.fields.slice(0, ct.n).map((n) => t.cols.find((c) => c.name === n));
      const attr = t.cols.find((c) => c.name === ct.attr); const val = t.cols.find((c) => c.name === ct.data);
      if (qual.some((c) => !c) || !attr || !val) { notes.push(`${file}: the unpivoted (CROSSTABLE) data couldn’t be matched to its fields; point Portage at the original file instead`); continue; }
      const names = load.fields.slice(ct.n);
      const rows = new Map();
      for (let r = 0; r < t.rows; r++) {
        const key = qual.map((c) => text(c, c.syms[c.idx[r]])).join('\u0001');
        if (!rows.has(key)) rows.set(key, { q: qual.map((c) => text(c, c.syms[c.idx[r]])), v: {} });
        const a = attr.syms[attr.idx[r]];
        const an = String(a?.text ?? a?.num ?? '');
        rows.get(key).v[an.toLowerCase()] = text(val, val.syms[val.idx[r]]);
      }
      const extra = [...new Set([...rows.values()].flatMap((x) => Object.keys(x.v)))].filter((k) => !names.some((n) => n.toLowerCase() === k));
      if (extra.length) notes.push(`${file}: ${extra.length} attribute value(s) in the stored data aren’t fields of the load (${extra.slice(0, 3).join(', ')}) and were left out`);
      header = [...load.fields.slice(0, ct.n), ...names];
      body = [...rows.values()].map((x) => [...x.q, ...names.map((n) => x.v[n.toLowerCase()] ?? '')]);
    } else {
      const keep = src?.fields?.length ? src.fields.map((f) => f.name) : t.cols.map((c) => c.name).filter((n) => !/_GeoInfo$/.test(n));
      const cols = keep.map((n) => t.cols.find((c) => c.name === n)).filter(Boolean);
      if (!cols.length) continue;
      header = cols.map((c) => c.name);
      body = [];
      for (let r = 0; r < t.rows; r++) body.push(cols.map((c) => text(c, c.syms[c.idx[r]])));
    }
    const out = `${[header.map(cell).join(delim), ...body.map((row) => row.join(delim))].join('\r\n')}\r\n`;
    fs.mkdirSync(dir, { recursive: true });
    // 'unicode' in a Qlik file spec is UTF-16 LE (with a byte-order mark)
    fs.writeFileSync(path.join(dir, file), load.encoding === 'utf16le' ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(out, 'utf16le')]) : out);
    notes.push(`rebuilt ${file} from the data stored in the .qvf: ${body.length} rows, ${header.length} columns${load.crosstable ? ' (pivoted back from the CROSSTABLE load)' : ''}`);
    written++;
  }
  return written ? dir : null;
}

// Qlik's Data Manager adds country/city lookups that read Qlik's own geo QVDs to feed
// hidden *_GeoInfo fields for Qlik maps. Those files exist only inside Qlik, and Power BI
// places city and country names on maps itself, so the script copy given to the converter
// leaves them out. Only these generated statements are touched.
export function dropGeoLookups(script, notes) {
  if (!/__countryAliasesBase|__cityAliasesBase/.test(script)) return script;
  let s = script;
  s = s.replace(/^__(countryAliasesBase|countryGeoBase|cityAliasesBase|cityGeoBase):\s*\r?\nLOAD[\s\S]*?\(qvd\);[ \t]*\r?\n/gm, '');
  s = s.replace(/^__(countryName2IsoThree|countryCodeIsoThree2Polygon|countryCodeAndCityName2Key|cityKey2GeoPoint):\s*\r?\nMAPPING LOAD[\s\S]*?;[ \t]*\r?\n/gm, '');
  s = s.replace(/,\s*\r?\n\s*APPLYMAP\([^\r\n]*?AS\s+\[[^\]\r\n]*_GeoInfo\]/g, '');
  s = s.replace(/^TAG FIELD [^\r\n]*(\$geoname|_GeoInfo)[^\r\n]*\r?\n/gm, '');
  s = s.replace(/^DROP TABLES __countryAliasesBase[^\r\n]*\r?\n/gm, '');
  if (s !== script) notes.push('left out Qlik’s Data Manager geo lookups (countryAliases, countryGeo, cityAliases and cityGeo QVDs) and their hidden _GeoInfo fields: those files exist only inside Qlik, and Power BI maps city and country names itself');
  return s;
}
