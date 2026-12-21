// Neutral app spec -> Streamlit multi-page app files.
// Canonical copy: shared/lib/streamlit/ (vendored into every *-to-streamlit plugin).
//
// spec = {
//   name, source: 'Tableau' | 'Power BI', dialect: <sqlgen dialect>, connectionNote,
//   params:   { p_id: { label, kind: list|range|any, datatype, default, options, min, max, step } },
//   filters:  { f_id: { label, kind: multi|single|range|date, optionsSql, default } },
//   elements: { e_id: { kind, title, sql, columns: [names], filters: { f_id: colSql }, params: [p_id],
//                       chart: {...per kind}, types: { col: N|O|T|Q }, formats: { col: d3 }, text } },
//   pages:    [{ id, title, filters: [f_id], params: [p_id], rows: [[{ el, width }]] }],
// }
// SQL placeholders: {{p:<param id>}} binds a parameter; {where} is the sidebar-filter slot.

import fs from 'node:fs';
import path from 'node:path';
import { COMMON_PY, PARITY_EXPORT_PY } from './runtime-py.mjs';

// Write the generated files into dir, replacing a previous run but keeping the user's
// .streamlit/secrets.toml (the warehouse login is never generated).
export function writeApp(dir, files) {
  const secrets = path.join(dir, '.streamlit', 'secrets.toml');
  const kept = fs.existsSync(secrets) ? fs.readFileSync(secrets) : null;
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content.endsWith('\n') ? content : `${content}\n`);
  }
  if (kept) { fs.mkdirSync(path.dirname(secrets), { recursive: true }); fs.writeFileSync(secrets, kept); }
  return dir;
}

// SQLAlchemy text(): a bare ":name" is a bind parameter, so escape every literal colon.
export const sqlText = (sql) => String(sql).replace(/:/g, '\\:')
  .replace(/\{\{p\\:([A-Za-z_][A-Za-z0-9_]*)\}\}/g, ':$1')
  .replace(/\{where\\:([A-Za-z0-9_]+)\}/g, '{where:$1}');
export const paramRef = (pid) => `{{p:${pid}}}`;

export function pyStr(s) {
  s = String(s ?? '');
  if (/[\n"\\]/.test(s) && !s.includes('"""') && !/["\\]$/.test(s)) return `r"""${s.includes('\n') ? '\n' : ''}${s}${s.includes('\n') ? '\n' : ''}"""`;
  return JSON.stringify(s).replace(/\\u2028|\\u2029/g, ' ');
}

export function py(v) {
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'None';
  if (typeof v === 'string') return pyStr(v);
  if (Array.isArray(v)) return `[${v.map(py).join(', ')}]`;
  return `{${Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => `${pyStr(k)}: ${py(x)}`).join(', ')}}`;
}
const tuple = (a) => `(${a.map(py).join(', ')}${a.length === 1 ? ',' : ''})`;

export const slug = (s, max = 40) => String(s || '').normalize('NFKD').replace(/[^\w\s-]/g, '').trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/^(\d)/, '_$1').slice(0, max) || 'x';

// Source dashboard zones -> rows of st.columns. items: [{ z: { x, y, w, h } (pixels), el }].
// Zones whose vertical spans overlap share a row; widths stay proportional (12-column grid).
export function layoutRows(items, width) {
  const sorted = [...items].sort((a, b) => a.z.y - b.z.y || a.z.x - b.z.x);
  const rows = [];
  for (const it of sorted) {
    const row = rows.find((r) => it.z.y < r.bottom - Math.min(20, it.z.h / 3) && it.z.y >= r.top - 5);
    if (row) { row.items.push(it); row.bottom = Math.max(row.bottom, it.z.y + it.z.h); } else rows.push({ top: it.z.y, bottom: it.z.y + it.z.h, items: [it] });
  }
  return rows.map((r) => r.items.sort((a, b) => a.z.x - b.z.x).map((it) => ({ el: it.el, width: Math.max(1, Math.round((it.z.w / Math.max(1, width)) * 12)) })));
}

function uniq(base, used) {
  let n = base; let i = 2;
  while (used.has(n)) n = `${base}_${i++}`;
  used.add(n);
  return n;
}

// ------------------------------------------------------------------ queries.py

function queriesPy(spec, constName) {
  const L = [
    `"""Warehouse queries, filters and parameters of '${String(spec.name).replace(/"/g, "'")}'.`,
    '',
    `Translated from ${spec.source} by a *-to-streamlit converter (dialect: ${spec.dialect.name}).`,
    'Each query keeps {where}: the slot common.build_sql fills with the sidebar filters (bound',
    'parameters, never string-formatted). Edit the SQL here; pages only reference these names.',
    '"""',
    'from common import Filter, Param, Query',
    '',
    '# ----------------------------------------------------------------------------- parameters',
    '',
    'PARAMS = {',
  ];
  for (const [pid, p] of Object.entries(spec.params)) {
    const args = [`label=${py(p.label)}`, `kind=${py(p.kind)}`, `datatype=${py(p.datatype)}`, `default=${py(p.default)}`];
    if (p.options?.length) args.push(`options=${tuple(p.options)}`);
    for (const k of ['min', 'max', 'step']) if (p[k] !== undefined && p[k] !== null && p[k] !== '') args.push(`${k}=${py(Number.isFinite(Number(p[k])) ? Number(p[k]) : p[k])}`);
    L.push(`    ${py(pid)}: Param(${args.join(', ')}),`);
  }
  L.push('}', '', '# ----------------------------------------------------------------------------- filters', '', 'FILTERS = {');
  for (const [fid, f] of Object.entries(spec.filters)) {
    L.push(`    ${py(fid)}: Filter(`, `        label=${py(f.label)},`, `        kind=${py(f.kind)},`, `        options_sql=${pyStr(sqlText(f.optionsSql))},`);
    if (f.default !== undefined && f.default !== null) L.push(`        default=${f.kind === 'range' || f.kind === 'date' ? tuple(f.default) : py(f.default)},`);
    L.push('    ),');
  }
  L.push('}', '', '# ----------------------------------------------------------------------------- queries', '');
  for (const [eid, e] of Object.entries(spec.elements)) {
    if (!e.sql) continue;
    L.push(`# ${eid}: ${String(e.title || e.kind).replace(/\r?\n/g, ' ')}`);
    L.push(`${constName.get(eid)} = Query(`);
    L.push(`    sql=${pyStr(sqlText(e.sql))},`);
    L.push(`    columns=${tuple(e.columns)},`);
    const fl = Object.entries(e.filters || {});
    if (fl.length) {
      L.push('    filters={');
      for (const [fid, col] of fl) L.push(`        ${py(fid)}: ${pyStr(sqlText(col))},`);
      L.push('    },');
    }
    if (e.params?.length) L.push(`    params=${tuple(e.params)},`);
    if (e.scopes && Object.keys(e.scopes).length) L.push(`    scopes={${Object.entries(e.scopes).map(([k, v]) => `${py(k)}: ${tuple(v)}`).join(', ')}},`);
    L.push(')', '');
  }
  L.push('# element id -> query (parity_export.py runs them all)', 'QUERIES = {');
  for (const eid of Object.keys(spec.elements)) if (spec.elements[eid].sql) L.push(`    ${py(eid)}: ${constName.get(eid)},`);
  L.push('}', '');
  return L.join('\n');
}

// ------------------------------------------------------------------ pages

function chartCall(e, q) {
  const c = e.chart || {};
  const kw = (o) => Object.entries(o).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && !v.length) && !(typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length)).map(([k, v]) => `${k}=${py(v)}`).join(', ');
  const common = { title: e.title || undefined, types: e.types, formats: e.formats };
  const df = `run(Q.${q}, state)`;
  switch (e.kind) {
    case 'bar': return `bar_chart(${df}, ${kw({ x: c.x, y: c.y, color: c.color, horizontal: c.horizontal || undefined, stacked: c.stacked === false ? false : undefined, sort: c.sort, ...common })})`;
    case 'line': return `line_chart(${df}, ${kw({ x: c.x, y: c.y, color: c.color, ...common })})`;
    case 'area': return `line_chart(${df}, ${kw({ x: c.x, y: c.y, color: c.color, area: true, stacked: c.stacked === false ? false : undefined, ...common })})`;
    case 'pie': case 'donut': return `pie_chart(${df}, ${kw({ theta: c.theta, color: c.color, donut: e.kind === 'donut' || undefined, ...common })})`;
    case 'scatter': return `scatter_chart(${df}, ${kw({ x: c.x, y: c.y, color: c.color, size: c.size, detail: c.detail, ...common })})`;
    case 'heatmap': return `heatmap(${df}, ${kw({ x: c.x, y: c.y, color: c.color, text: c.text, ...common })})`;
    case 'kpi': return `kpi(${df}, ${kw({ measures: c.measures, title: e.title || undefined, formats: e.formats })})`;
    case 'pivot': return `pivot(${df}, ${kw({ rows: c.rows || [], cols: c.cols || [], values: c.values, title: e.title || undefined, formats: e.formats })})`;
    case 'map': return `map_points(${df}, ${kw({ lat: c.lat, lon: c.lon, title: e.title || undefined })})`;
    default: return `table(${df}, ${kw({ title: e.title || undefined, formats: e.formats })})`;
  }
}

function pagePy(spec, page, constName) {
  const used = new Set();
  const fns = ['run', 'sidebar'];
  const FN = { bar: 'bar_chart', line: 'line_chart', area: 'line_chart', pie: 'pie_chart', donut: 'pie_chart', scatter: 'scatter_chart', heatmap: 'heatmap', kpi: 'kpi', pivot: 'pivot', map: 'map_points', table: 'table' };
  for (const row of page.rows) for (const cell of row) { const e = spec.elements[cell.el]; if (e?.sql) used.add(FN[e.kind] || 'table'); }
  const L = [
    `"""${String(page.title).replace(/"""/g, "'''").replace(/\\/g, '/')} — migrated from ${spec.source}."""`,
    'import streamlit as st',
    '',
    'import queries as Q',
    `from common import ${[...fns, ...[...used].sort()].join(', ')}`,
    '',
    `st.header(${py(page.title)})`,
    `state = sidebar(${tuple(page.filters || [])}, ${tuple(page.params || [])}, page=${py(page.id)})`,
    '',
  ];
  for (const row of page.rows) {
    const cells = row.filter((c) => spec.elements[c.el]);
    if (!cells.length) continue;
    const body = (c) => {
      const e = spec.elements[c.el];
      if (e.kind === 'text') return [`st.markdown(${pyStr(e.text || '')})`];
      return [chartCall(e, constName.get(c.el))];
    };
    if (cells.length === 1) { L.push(...body(cells[0]), ''); continue; }
    L.push(`cols = st.columns(${py(cells.map((c) => Math.max(1, Math.round(c.width || 1))))})`);
    cells.forEach((c, i) => { L.push(`with cols[${i}]:`, ...body(c).map((x) => `    ${x}`)); });
    L.push('');
  }
  return L.join('\n');
}

// ------------------------------------------------------------------ app

export function generateApp(spec) {
  const constName = new Map();
  const usedConst = new Set(['PARAMS', 'FILTERS', 'QUERIES']);
  for (const [eid, e] of Object.entries(spec.elements)) if (e.sql) constName.set(eid, uniq(slug(e.title || eid, 48).toUpperCase(), usedConst));
  const files = {};
  const pageFile = new Map();
  const usedFile = new Set();
  for (const p of spec.pages) pageFile.set(p.id, `pages/${uniq(slug(p.title), usedFile)}.py`);
  for (const p of spec.pages) files[pageFile.get(p.id)] = pagePy(spec, p, constName);
  files['queries.py'] = queriesPy(spec, constName);
  files['common.py'] = COMMON_PY;
  files['parity_export.py'] = PARITY_EXPORT_PY;
  files['streamlit_app.py'] = [
    `"""${String(spec.name).replace(/"/g, "'").replace(/\\/g, '/')} — migrated from ${spec.source}.`,
    '',
    'Run:  streamlit run streamlit_app.py   (configure .streamlit/secrets.toml first)',
    '"""',
    'import streamlit as st',
    '',
    `st.set_page_config(page_title=${py(spec.name)}, layout="wide")`,
    '',
    'pages = [',
    ...spec.pages.map((p, i) => `    st.Page(${py(pageFile.get(p.id))}, title=${py(p.title)}${i === 0 ? ', default=True' : ''}),`),
    ']',
    'st.navigation(pages).run()',
    '',
  ].join('\n');
  if (!spec.pages.length) files['streamlit_app.py'] = files['streamlit_app.py'].replace('st.navigation(pages).run()', 'st.info("No pages were converted — see migration-report.md.")');
  files['requirements.txt'] = ['streamlit>=1.40', 'altair>=5', 'pandas>=2', 'sqlalchemy>=2', ...spec.dialect.packages].join('\n') + '\n';
  files['.streamlit/secrets.toml.example'] = [
    '# Copy to .streamlit/secrets.toml (never commit it) and fill in the warehouse login.',
    `# Source connection: ${String(spec.connectionNote || 'see migration-report.md').replace(/\r?\n/g, ' ')}`,
    '[connections.warehouse]',
    `url = ${JSON.stringify(spec.dialect.url)}`,
    '',
  ].join('\n');
  files['.gitignore'] = '.streamlit/secrets.toml\n__pycache__/\n';
  files['README.md'] = [
    `# ${spec.name}`, '',
    `Streamlit app migrated from ${spec.source}. Every chart runs its own SQL on the ${spec.dialect.name} warehouse.`, '',
    '```bash',
    'pip install -r requirements.txt',
    'cp .streamlit/secrets.toml.example .streamlit/secrets.toml   # then fill in the login',
    'streamlit run streamlit_app.py',
    'python parity_export.py --out ../parity-streamlit             # CSVs for the converter\'s parity gate',
    '```', '',
    '| File | What it holds |', '|---|---|',
    '| `streamlit_app.py` | page navigation |',
    '| `pages/*.py` | one file per source dashboard / report page: sidebar filters, layout, charts |',
    '| `queries.py` | every query (warehouse SQL), filter and parameter: edit the SQL here |',
    '| `common.py` | connection, filter binding, chart helpers (Altair) |',
    '| `parity_export.py` | runs every query with the source\'s saved filters and writes CSVs |', '',
  ].join('\n');
  return { files, pageFile: Object.fromEntries(pageFile), constName: Object.fromEntries(constName) };
}
