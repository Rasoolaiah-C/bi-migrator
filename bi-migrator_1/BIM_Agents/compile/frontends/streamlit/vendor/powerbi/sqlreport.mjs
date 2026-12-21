// Helpers for SQL-first source tools (Mode, Hex, Metabase native questions, Streamlit):
// each SQL query becomes a Power BI table whose Power Query is that native query, each
// chart becomes a visual over the query's columns with explicit aggregate measures, and
// the source side of parity is the query result aggregated the way the chart shows it.
// Canonical copy: shared/lib/powerbi/ (vendored into every *-to-powerbi plugin).

// ------------------------------------------------------------------ SELECT list
// Output column names of the outermost SELECT; null when they can't be known (SELECT *).
export function selectOutputColumns(sql) {
  const s = String(sql || '');
  const toks = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '-' && s[i + 1] === '-') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (c === '/' && s[i + 1] === '*') { const j = s.indexOf('*/', i + 2); i = j < 0 ? s.length : j + 2; continue; }
    if (c === "'") { let j = i + 1; while (j < s.length && !(s[j] === "'" && s[j + 1] !== "'")) j += s[j] === "'" ? 2 : 1; toks.push({ k: 'str', v: s.slice(i, j + 1) }); i = j + 1; continue; }
    if (c === '"' || c === '`' || c === '[') { const end = c === '[' ? ']' : c; const j = s.indexOf(end, i + 1); toks.push({ k: 'qid', v: s.slice(i + 1, j < 0 ? s.length : j) }); i = j < 0 ? s.length : j + 1; continue; }
    const m = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(s.slice(i));
    if (m) { toks.push({ k: 'id', v: m[0] }); i += m[0].length; continue; }
    const n = /^\d+(\.\d+)?/.exec(s.slice(i));
    if (n) { toks.push({ k: 'num', v: n[0] }); i += n[0].length; continue; }
    if (c === '{' && s[i + 1] === '{') { const j = s.indexOf('}}', i); toks.push({ k: 'tpl', v: s.slice(i, j + 2) }); i = j < 0 ? s.length : j + 2; continue; }
    toks.push({ k: 'op', v: c }); i++;
  }
  // last SELECT at depth 0 (after CTEs); its list runs to the FROM at depth 0
  let depth = 0; let start = -1;
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.k === 'op' && t.v === '(') depth++;
    else if (t.k === 'op' && t.v === ')') depth--;
    else if (depth === 0 && t.k === 'id' && /^select$/i.test(t.v)) start = k + 1;
  }
  if (start < 0) return null;
  while (toks[start] && toks[start].k === 'id' && /^(distinct|all|top)$/i.test(toks[start].v)) { start += /^top$/i.test(toks[start].v) ? 2 : 1; }
  const items = []; let cur = []; depth = 0;
  for (let k = start; k < toks.length; k++) {
    const t = toks[k];
    if (t.k === 'op' && t.v === '(') depth++;
    if (t.k === 'op' && t.v === ')') depth--;
    if (depth === 0 && t.k === 'id' && /^(from|where|group|order|limit|having|union|into|qualify|window)$/i.test(t.v)) break;
    if (depth === 0 && t.k === 'op' && t.v === ',') { items.push(cur); cur = []; continue; }
    cur.push(t);
  }
  if (cur.length) items.push(cur);
  const out = [];
  for (const it of items) {
    const last = it[it.length - 1];
    if (!last) return null;
    if (last.k === 'op' && last.v === '*') return null;
    const asAt = it.findIndex((t, k) => t.k === 'id' && /^as$/i.test(t.v) && k === it.length - 2);
    if (asAt >= 0) { out.push({ name: last.v, quoted: last.k === 'qid' }); continue; }
    if (it.length === 1 && (last.k === 'id' || last.k === 'qid')) { out.push({ name: last.v, quoted: last.k === 'qid' }); continue; }
    // a.b / "a"."b"
    if (it.length >= 3 && it[it.length - 2].k === 'op' && it[it.length - 2].v === '.' && (last.k === 'id' || last.k === 'qid')) {
      const prefixOk = it.slice(0, -2).every((t) => t.k === 'id' || t.k === 'qid' || (t.k === 'op' && t.v === '.'));
      if (prefixOk) { out.push({ name: last.v, quoted: last.k === 'qid' }); continue; }
    }
    // expr alias (no AS)
    const prev = it[it.length - 2];
    if ((last.k === 'id' || last.k === 'qid') && prev && !(prev.k === 'op' && prev.v === '.')) { out.push({ name: last.v, quoted: last.k === 'qid' }); continue; }
    return null;
  }
  return out;
}

// how the warehouse names an unquoted output column
export function warehouseName(col, dialect) {
  if (col.quoted) return col.name;
  if (dialect === 'snowflake' || dialect === 'oracle') return col.name.toUpperCase();
  if (dialect === 'postgres' || dialect === 'redshift') return col.name.toLowerCase();
  return col.name;
}

export function inferType(name, values = []) {
  const vs = values.filter((v) => v !== null && v !== undefined && v !== '');
  if (vs.length) {
    if (vs.every((v) => typeof v === 'number' || /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(String(v)))) return vs.every((v) => /^-?\d+$/.test(String(v))) && !/(amount|price|revenue|rate|pct|ratio|avg)/i.test(name) ? 'int64' : 'double';
    if (vs.every((v) => /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(String(v)))) return 'dateTime';
    if (vs.every((v) => /^(true|false)$/i.test(String(v)))) return 'boolean';
    return 'string';
  }
  if (/(^|_)(date|day|month|week|year_start|time|timestamp|at)$|^date|_dt$/i.test(name) && !/^(year|month_num|day_of)/i.test(name)) return 'dateTime';
  if (/(count|total|sum|amount|revenue|price|cost|qty|quantity|value|avg|rate|pct|percent|margin|profit|sales|score|num|_n)$/i.test(name)) return 'double';
  if (/(^|_)(qty|quantity|amount|amt|revenue|profit|cost|price|days|count|total|units)(_|$)|^is_/i.test(name)) return 'double';
  return 'string';
}

// SQL query -> import table; columns: [{ name, dataType }] (source names)
export function addQueryTable(kit, { name, conn, sql, columns, description }) {
  const t = kit.addTable({ name, conn, rel: { kind: 'sql', sql }, description });
  const cols = new Map();
  for (const c of columns) cols.set(c.name, kit.addColumn(t.name, { name: c.label || c.name, dataType: c.dataType || 'string', sourceColumn: c.name }));
  return { table: t.name, cols };
}

// ------------------------------------------------------------------ source-side chart values
const AGG = {
  sum: (v) => (v.length ? v.reduce((a, b) => a + b, 0) : null),
  avg: (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null),
  min: (v) => (v.length ? Math.min(...v) : null),
  max: (v) => (v.length ? Math.max(...v) : null),
  count: (v, all) => all.filter((x) => x !== null && x !== undefined && x !== '').length,
  countd: (v, all) => new Set(all.filter((x) => x !== null && x !== undefined && x !== '').map(String)).size,
  median: (v) => { if (!v.length) return null; const s = [...v].sort((a, b) => a - b); const h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; },
  none: (v) => (v.length ? v[0] : null),
};
const numOf = (x) => (x === null || x === undefined || x === '' ? null : Number(x));

// rows: query result rows; dims: [{ col, as }]; measures: [{ col, agg, as }] (agg 'rows' = COUNT(*))
export function aggregateRows(rows, dims, measures) {
  const groups = new Map();
  for (const r of rows) {
    const k = JSON.stringify(dims.map((d) => r[d.col] ?? null));
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  return [...groups.values()].map((g) => {
    const o = {};
    for (const d of dims) o[d.as] = g[0][d.col] ?? null;
    for (const m of measures) {
      if (m.agg === 'rows') { o[m.as] = g.length; continue; }
      const all = g.map((r) => r[m.col]);
      const nums = all.map(numOf).filter((x) => x !== null && !Number.isNaN(x));
      o[m.as] = (AGG[m.agg] || AGG.sum)(nums, all);
    }
    return o;
  });
}

// kit aggregate keyword for a source aggregation name
export function aggKey(a) {
  const s = String(a || 'sum').toLowerCase().replace(/[^a-z]/g, '');
  return { sum: 'sum', total: 'sum', avg: 'avg', average: 'avg', mean: 'avg', min: 'min', minimum: 'min', max: 'max', maximum: 'max', count: 'count', countdistinct: 'countd', distinct: 'countd', countd: 'countd', uniquecount: 'countd', median: 'median', none: 'none', rows: 'rows', countrows: 'rows' }[s] || null;
}
