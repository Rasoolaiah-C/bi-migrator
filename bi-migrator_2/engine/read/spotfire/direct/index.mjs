// Spotfire analysis -> bi-summary.json, read directly: no Power BI model, no DAX in between.
//
//   const { summary, residue } = await spotfireDirectToSummary(input, { sources, name, extract, dialect });
//
//   loading  ATA's loader (read/spotfire/via-powerbi/vendor/spotfire.mjs `loadSpotfire`, unchanged): the neutral manifest
//            written by the Spotfire manifest exporter (Spotfire.Dxp.Application) + its source map
//   parsing  expr.mjs: Spotfire expressions (calculated columns, axis custom expressions, OVER, filter expressions)
//   lowering lower.mjs: -> neutral formula + grain / window; what has no neutral form -> unresolved + gap + residue
//   here     data tables -> tables / columns / data sources, relations -> relationships, document properties ->
//            parameters, filtering schemes and page filters -> filter controls, visual filters -> visual filters,
//            pages -> pages on the 12-column grid, visualizations -> visuals, scripts / data functions / mods /
//            bookmarks / security signals -> gaps
//
// `input`: an export file, a folder of export files, or an upload folder holding one (any depth).
// `sources` is the same file as ATA's --sources ({ "<table source_id | name | *>": { class, server, warehouse, dbname } }).
// `dialect` is accepted for the same call shape as the ATA route; the neutral summary needs none.

import fs from 'node:fs';
import path from 'node:path';
import { loadSpotfire } from '../via-powerbi/vendor/spotfire.mjs';
import { pretty } from '../../../summary/neutral.mjs';
import { splitAxis, parseExpr, label, SpotfireSyntaxError } from './expr.mjs';
import { SpotfireLowering, hasAgg, typeOfData, hash, slug } from './lower.mjs';
import { Residue } from '../../../summary/neutral.mjs';

const EXPORT = /\.json$/i;
const PROVIDER = { snowflake: 'snowflake', 'sql server': 'sqlserver', sqlserver: 'sqlserver', 'microsoft sql server': 'sqlserver', postgresql: 'postgres', postgres: 'postgres', redshift: 'redshift', 'amazon redshift': 'redshift', oracle: 'oracle', mysql: 'mysql', bigquery: 'bigquery', 'google bigquery': 'bigquery', databricks: 'databricks', teradata: 'teradata' };
const KIND = {
  kpi: 'kpi', 'bar chart': 'column', 'line chart': 'line', 'area chart': 'area', 'combination chart': 'combo', 'pie chart': 'pie', 'donut chart': 'donut',
  'scatter plot': 'scatter', '3d scatter plot': 'scatter', table: 'table', 'summary table': 'table', 'graphical table': 'table', 'cross table': 'pivot', 'heat map': 'heatmap',
  treemap: 'treemap', 'map chart': 'map', waterfall: 'waterfall', 'waterfall chart': 'waterfall', 'box plot': 'box', 'text area': 'text',
};
const CONTROL = { list: 'multi_select', checkbox: 'multi_select', hierarchy: 'multi_select', radio: 'single_select', item: 'single_select', range: 'range', 'date-range': 'date_range', text: 'search', lookup: 'search' };
const KIND_EN = { kpi: 'KPI', column: 'Column chart', bar: 'Bar chart', line: 'Line chart', area: 'Area chart', combo: 'Combo chart', pie: 'Pie chart', donut: 'Donut chart', table: 'Table', pivot: 'Pivot table', scatter: 'Scatter plot', treemap: 'Treemap', heatmap: 'Heatmap', map_point: 'Map', map_filled: 'Filled map', box: 'Box plot', waterfall: 'Waterfall chart', filter_control: 'Filter control' };
const AGG_TEXT = /\b(Sum|Avg|Count|UniqueCount|Min|Max|Median|StdDev|Var|First|Last|Percentile|CountBig|P\d+|Q1|Q3)\s*\(/i;
const PARAM_TYPE = { string: 'text', real: 'number', singlereal: 'number', decimal: 'number', currency: 'number', integer: 'integer', long: 'integer', boolean: 'boolean', date: 'date', datetime: 'timestamp', time: 'text' };

function filesUnder(dir, depth = 6, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth > 0 && !/^(node_modules|\.git|__pycache__)$/.test(e.name)) filesUnder(f, depth - 1, out); } else out.push(f);
  }
  return out;
}

// the export paths under `input`: itself when it is a file or holds export files, else every folder below it that does
export function exportInputs(input) {
  if (!fs.existsSync(input)) throw new Error(`spotfire: ${input} not found`);
  if (!fs.statSync(input).isDirectory()) return [path.resolve(input)];
  const has = (d) => fs.readdirSync(d).some((f) => EXPORT.test(f) && fs.statSync(path.join(d, f)).isFile());
  if (has(input)) return [path.resolve(input)];
  const dirs = [...new Set(filesUnder(input).filter((f) => EXPORT.test(f)).map((f) => path.dirname(f)))];
  if (!dirs.length) throw new Error(`spotfire: no export files (${EXPORT}) under ${input}`);
  return dirs.map((d) => path.resolve(d));
}

export async function spotfireDirectToSummary(input, { sources = {}, name: forcedName, extract } = {}) {
  const loaded = loadSpotfire(exportInputs(input));
  if (!loaded.manifests.length) throw new Error(`spotfire: no Spotfire manifest (spotfire_neutral_manifest) under ${input}; export it with the spotfire-manifest-exporter`);
  const sm = loaded.sourceMap;
  const name = forcedName || loaded.manifests[0].source?.name || 'Spotfire Migration';
  const gaps = []; const notes = []; const questions = [];
  const gap = (item, english, severity = 'degraded', suggestion) => gaps.push({ item: String(item), english, severity, ...(suggestion ? { suggestion } : {}) });
  const note = (t) => { if (!notes.includes(t)) notes.push(t); };
  const unsupported = (x, what) => {
    for (const u of x?.unsupported || []) gap(x.source_id || what, `${what}: ${typeof u === 'string' ? u : u.message || u.reason || u.name || JSON.stringify(u)} is not exported and not migrated.`, 'cosmetic');
    for (const e of x?.export_errors || []) note(`${what}: the export reported ${e.message || e.code || JSON.stringify(e)}`);
  };

  // ------------------------------------------------------------------ document properties -> parameters
  const params = new Map(); const parameters = [];
  for (const m of loaded.manifests) for (const dp of m.document_properties || []) {
    if (!dp?.name || params.has(dp.name)) continue;
    const type = PARAM_TYPE[String(dp.value_type || 'string').toLowerCase().replace(/\s+/g, '')] || 'text';
    const typed = (v) => (v === null || v === undefined ? null : ['number', 'integer'].includes(type) && Number.isFinite(Number(v)) ? Number(v) : type === 'boolean' ? /^true$/i.test(String(v)) : String(v));
    const values = (dp.values || []).map(typed).filter((v) => v !== null);
    const p = { id: `prm-${slug(dp.name)}-${hash(dp.name)}`, name: dp.name, english: `Document property ${dp.name} (${type})${dp.redacted ? '; its value is redacted in the export' : dp.value !== undefined && dp.value !== null ? `; ${dp.value} by default` : ''}.`, type, default: dp.redacted ? null : typed(dp.value), allowed: values.length > 1 ? { kind: 'list', values } : { kind: 'any' }, used_by: [], source_ref: dp.source_id || dp.name };
    params.set(dp.name, p); parameters.push(p);
    if (dp.redacted) gap(p.source_ref, `Document property ${dp.name} is redacted in the export; its default value is not migrated.`, 'cosmetic', 'Set the parameter\'s default by hand.');
    unsupported(dp, `document property ${dp.name}`);
  }

  // ------------------------------------------------------------------ data tables -> tables, data sources
  const recs = new Map(); const tableNames = new Set();
  const tableOf = (x) => {
    if (!x) return null;
    if (recs.has(x)) return recs.get(x);
    const lc = String(x).toLowerCase();
    return [...recs.values()].find((r) => r.name.toLowerCase() === lc || r.id.toLowerCase() === lc || r.id.toLowerCase() === `table:${lc}` || r.srcName.toLowerCase() === lc) || null;
  };
  const L = new SpotfireLowering({ tableOf, params }, { gap });
  const dataSources = []; const dsByKey = new Map();
  const dataSource = (conn, provider) => {
    const c = Object.fromEntries(['class', 'server', 'warehouse', 'dbname', 'httpPath', 'port', 'schema'].filter((k) => conn[k] !== undefined && conn[k] !== null).map((k) => [k, conn[k]]));
    const key = JSON.stringify(c);
    if (dsByKey.has(key)) return dsByKey.get(key);
    const id = `ds-${dataSources.length + 1}`;
    dataSources.push({ id, type: c.class, ...(c.server ? { host: c.server } : {}), ...(c.dbname ? { database: c.dbname } : {}), ...(c.schema || sm?.schema ? { schema: c.schema || sm.schema } : {}), ...(c.warehouse ? { warehouse: c.warehouse } : {}), english: `${c.class} connection${provider ? ` (${provider} in Spotfire)` : ''}${c.server ? ` to ${c.server}` : ''}${c.dbname ? `, database ${c.dbname}` : ''}`, connection: c });
    if (!c.server) questions.push({ question: `Which server should the ${c.class} connection${c.dbname ? ` (${c.dbname})` : ''} use? It isn't in the export or the sources map.`, blocking: false, answer: null });
    dsByKey.set(key, id);
    return id;
  };
  const tables = [];
  const keyCols = new Set();
  for (const m of loaded.manifests) for (const r of m.model?.relations || []) for (const side of [r.left, r.right]) for (const id of side?.column_ids || []) keyCols.add(id);

  for (const m of loaded.manifests) for (const t of m.model?.tables || []) {
    let tname = t.name || t.source_id; let k = 2;
    while (tableNames.has(tname.toLowerCase())) tname = `${t.name} (${k++})`;
    tableNames.add(tname.toLowerCase());
    const rec = { id: t.source_id || t.name, name: tname, srcName: t.name || '', cols: new Map(), byId: new Map(), t };
    recs.set(rec.id, rec);
    for (const c of t.columns || []) { const ty = typeOfData(c.data_type); rec.cols.set(c.name, { type: ty, calc: !!c.calculated }); if (c.source_id) rec.byId.set(c.source_id, c.name); }

    const src = t.source || {};
    const smt = sm?.tables?.[t.source_id] || sm?.tables?.[t.name];
    const pick = sources[t.source_id] || sources[t.name] || sources['*'];
    const kind = String(src.kind || '').toLowerCase();
    const landed = ['embedded', 'on-demand', 'data-function', 'information-link'].includes(kind);
    const what = kind === 'embedded' ? 'embedded data' : kind === 'on-demand' ? `on-demand ${src.provider || 'information link'}` : kind === 'data-function' ? `data function output (${src.provider || 'script'})` : kind === 'information-link' ? 'an information link' : null;
    let physical; let english; let dsId;
    const cls = pick?.class || PROVIDER[String(src.provider || '').toLowerCase()];
    if (landed && !smt) {
      physical = { table: tname };
      english = `${what} in Spotfire, not in the source map`;
      gap(`table:${tname}`, `Table ${tname}: ${what} — Spotfire holds the rows itself; there is no warehouse table to read.`, 'degraded', 'Land it in the warehouse and add it to the source map.');
    } else if (!cls) {
      physical = { table: smt?.table || tname };
      english = `provider ${src.provider || 'unknown'} with no known connection`;
      gap(`table:${tname}`, `Table ${tname}: provider ${src.provider || '?'} has no known warehouse connection.`, 'degraded', 'Pass sources with { "*": { "class": "snowflake", "server": "...", "dbname": "..." } }.');
    } else {
      const conn = { ...(pick || {}), class: cls, server: pick?.server || src.server, warehouse: pick?.warehouse, dbname: pick?.dbname || smt?.database || sm?.database || src.database };
      dsId = dataSource(conn, src.provider);
      if (landed) note(`table ${tname}: ${what} in Spotfire — read from ${smt.table} in the warehouse (source map); check it is refreshed the same way`);
      if (smt?.sql) {
        physical = { sql: smt.sql, load: [{ kind: 'warehouse', data_source: dsId, relation: { kind: 'sql', sql: smt.sql } }] };
        english = `custom SQL on ${cls}`;
      } else {
        const database = conn.dbname; const schema = smt?.schema || sm?.schema || pick?.schema; const table = smt?.table || pick?.table || t.name;
        physical = { ...(database ? { database } : {}), ...(schema ? { schema } : {}), table, load: [{ kind: 'warehouse', data_source: dsId, relation: { kind: 'table', ...(database ? { database } : {}), ...(schema ? { schema } : {}), table } }] };
        english = `from ${[database, schema, table].filter(Boolean).join('.')}`;
        if (!smt && !pick?.table) gap(`table:${tname}`, `Table ${tname} is not in the source map; the warehouse table name is a guess (${table}).`, 'degraded', 'Add it to the source map.');
      }
    }
    // transformations Spotfire applies after loading (pivot, unpivot, calculated / replaced values ...)
    const ops = (t.source_operations || []).filter((o) => !/^DataSourceOperation$/i.test(o.operation_type || ''));
    for (const o of ops) {
      if (smt) note(`table ${tname}: Spotfire applies "${o.name || o.operation_type}" (${o.operation_type}) after loading; the source map points at ${smt.table || 'custom SQL'}, which must already hold the transformed rows`);
      else gap(o.source_id || `table:${tname}`, `Table ${tname}: the Spotfire transformation "${o.name || o.operation_type}" (${o.operation_type}${o.details ? ` ${JSON.stringify(o.details)}` : ''}) is not migrated.`, 'degraded', 'Apply it in the warehouse (a view) and point the source map at it.');
    }
    unsupported(t, `table ${tname}`);
    const cols = (t.columns || []).filter((c) => !c.calculated).map((c) => {
      unsupported(c, `column ${tname}.${c.name}`);
      const type = typeOfData(c.data_type);
      const role = keyCols.has(c.source_id) || /(^|[\s_])id$/i.test(c.name) ? 'key' : ['date', 'timestamp'].includes(type) ? 'date' : ['number', 'integer'].includes(type) ? 'measure_base' : 'dimension';
      if (String(c.data_type || '').toLowerCase() === 'time') note(`column ${tname}.${c.name} is a time of day; it is carried as text`);
      return { name: c.name, ...(c.external_name && c.external_name !== c.name ? { physical_name: c.external_name } : {}), type, role };
    });
    if (!cols.length) gap(`table:${tname}`, `Table ${tname} has no columns read from its source.`, 'degraded');
    tables.push({ id: `t-${slug(tname)}-${hash(tname)}`, name: tname, english: `Table ${tname}: ${english}.`, ...(dsId ? { data_source: dsId } : {}), physical, columns: cols, source_ref: rec.id });
  }

  // ------------------------------------------------------------------ calculated columns
  for (const rec of recs.values()) for (const c of (rec.t.columns || []).filter((x) => x.calculated)) {
    if (!c.expression) { gap(c.source_id || `calc:${rec.name}.${c.name}`, `Calculated column ${rec.name}.${c.name} has no expression in the export.`, 'degraded'); rec.cols.delete(c.name); continue; }
    L.calcColumn(rec, c);
  }

  // ------------------------------------------------------------------ relations -> relationships
  const relationships = [];
  for (const m of loaded.manifests) for (const r of m.model?.relations || []) {
    const A = tableOf(r.left?.table_id); const B = tableOf(r.right?.table_id);
    const rn = r.name || r.source_id;
    if (!A || !B) { gap(r.source_id || `relation:${rn}`, `Relation ${rn}: a data table it joins is not in the export.`, 'degraded'); continue; }
    const lc = (r.left.column_ids || []).map((id) => A.byId.get(id)); const rc = (r.right.column_ids || []).map((id) => B.byId.get(id));
    if (!lc.length || lc.length !== rc.length || lc.some((x) => !x) || rc.some((x) => !x)) { gap(r.source_id || `relation:${rn}`, `Relation ${rn}: its key columns are missing from the export.`, 'degraded'); continue; }
    if (A === B && lc.every((x, i) => x === rc[i])) { gap(r.source_id || `relation:${rn}`, `Relation ${rn} joins ${A.name} to itself on the same column${lc.length > 1 ? 's' : ''}; it adds nothing and is not migrated.`, 'cosmetic'); continue; }
    if (A === B) { gap(r.source_id || `relation:${rn}`, `Relation ${rn} joins ${A.name} to itself (${lc.join(', ')} -> ${rc.join(', ')}); a self-relation needs a second copy of the table in the target.`, 'degraded', 'Add a copy of the table and relate to it.'); continue; }
    const unresolvedKey = [...lc.map((c) => [A, c]), ...rc.map((c) => [B, c])].find(([t, c]) => L.calcFields.some((f) => f.table === t.name && f.name === c && !f.formula));
    if (unresolvedKey) { gap(r.source_id || `relation:${rn}`, `Relation ${rn}: its key column ${unresolvedKey[0].name}.${unresolvedKey[1]} is not converted.`, 'degraded'); continue; }
    const type = String(r.relation_type || 'ManyToOne').toLowerCase();
    let from = lc.map((c) => `${A.name}.${c}`); let to = rc.map((c) => `${B.name}.${c}`); let ft = A; let tt = B;
    if (type === 'onetomany') { [from, to] = [to, from]; [ft, tt] = [tt, ft]; }
    const cardinality = type === 'manytomany' ? 'many_to_many' : type === 'onetoone' ? 'one_to_one' : 'many_to_one';
    const by = (xs) => xs.map((x) => x.split('.').slice(1).join('.')).join(' and ');
    relationships.push({ from: from.length === 1 ? from[0] : from, to: to.length === 1 ? to[0] : to, cardinality, active: true, english: cardinality === 'many_to_many' ? `${ft.name} and ${tt.name} share ${by(from)} values (many to many).` : `Each ${ft.name} row belongs to one ${tt.name} (by ${by(from)}${by(to) !== by(from) ? ` = ${by(to)}` : ''}).`, source_ref: r.source_id || rn });
    unsupported(r, `relation ${rn}`);
  }

  // ------------------------------------------------------------------ filters
  const filters = [];
  const colRef = (f, rec) => {
    const r2 = tableOf(f.table) || rec;
    if (!r2 || !f.column) return null;
    const cn = r2.cols.has(f.column) ? f.column : [...r2.cols.keys()].find((c) => c.toLowerCase() === String(f.column).toLowerCase());
    if (!cn) return null;
    if (L.calcFields.some((x) => x.table === r2.name && x.name === cn && !x.formula)) return { ref: `${r2.name}.${cn}`, type: r2.cols.get(cn).type, rec: r2, unresolved: true };
    return { ref: `${r2.name}.${cn}`, type: r2.cols.get(cn).type, rec: r2 };
  };
  const lit = (v, type) => {
    if (v === null || v === undefined || v === '(Empty)') return null;
    const s = String(v);
    if (['number', 'integer'].includes(type) && /^-?\d+(\.\d+)?$/.test(s)) return s;
    if (type === 'boolean' && /^(true|false)$/i.test(s)) return s.toUpperCase();
    if (['date', 'timestamp'].includes(type) && /^\d{4}-\d{2}-\d{2}/.test(s)) return /\d{2}:\d{2}/.test(s) ? `CAST('${s.replace('T', ' ').replace(/Z$/, '').slice(0, 19)}' AS TIMESTAMP)` : `CAST('${s.slice(0, 10)}' AS DATE)`;
    return `'${s.replace(/'/g, "''")}'`;
  };
  const rangeOf = (f) => { const st = f.state_summary || {}; const lo = st.min ?? st.from ?? st.low ?? f.low ?? f.from; const hi = st.max ?? st.to ?? st.high ?? f.high ?? f.to; return lo === undefined && hi === undefined ? null : { min: lo ?? null, max: hi ?? null }; };
  const exclude = (f) => String(f.selection_mode || 'Include').toLowerCase() === 'exclude';
  const ftype = (f) => String(f.filter_type || '').toLowerCase();

  // a filtering-scheme / page filter: a control people use; its saved state is the control's default
  const controlFilter = (f, scope, appliesTo, where) => {
    const c = colRef(f, null);
    if (!c) { gap(f.source_id || `filter:${where}/${f.name}`, `${where}: filter ${f.name || f.column} on ${f.column || 'an expression'} not migrated (${f.column ? 'the column is not in the export' : 'a filter on an expression'}).`, 'degraded'); return null; }
    const kind = CONTROL[ftype(f)] || 'multi_select';
    if (!CONTROL[ftype(f)]) gap(f.source_id || `filter:${where}/${f.name}`, `${where}: Spotfire ${f.filter_type || 'unknown'} filter on ${f.column} is shown as a multi-select control.`, 'cosmetic');
    let def; let state = '';
    const st = f.state_summary || {};
    if (['list', 'checkbox', 'radio', 'item', 'hierarchy'].includes(ftype(f)) && f.values?.length && !st.includeAllValues) { def = exclude(f) ? { exclude: f.values.map(String) } : f.values.map(String); state = `; saved selection: ${exclude(f) ? 'all but ' : ''}${f.values.slice(0, 8).join(', ')}${f.values.length > 8 ? ', …' : ''}`; }
    else if (['range', 'date-range'].includes(ftype(f)) && rangeOf(f)) { def = rangeOf(f); state = `; saved range ${def.min ?? '…'} to ${def.max ?? '…'}`; }
    else if (ftype(f) === 'text' && st.text) { def = st.text; state = `; saved search "${st.text}"`; }
    if (f.expression) gap(f.source_id || `filter:${where}/${f.name}`, `${where}: filter ${f.name || f.column} also has the expression ${f.expression}; only the column control is migrated.`, 'cosmetic');
    const id = `f-${slug(where)}-${slug(f.name || f.column)}-${hash(where, f.source_id || f.name, scope)}`;
    const out = { id, scope, applies_to: appliesTo, field: c.ref, english: `People can pick ${pretty(f.column)} values${state}.`, condition: null, control: { kind, ...(def !== undefined ? { default: def } : {}) }, source_ref: f.source_id || `${where}:${f.name}` };
    filters.push(out);
    unsupported(f, `filter ${f.name || f.column}`);
    return out;
  };

  const globals = [];
  for (const m of loaded.manifests) (m.presentation?.filtering_schemes || []).forEach((fsch, i) => {
    const isDefault = /^default/i.test(fsch.name || '') || i === 0;
    if (!isDefault && (fsch.filters || []).length) gap(fsch.source_id || `filtering-scheme:${fsch.name}`, `Filtering scheme ${fsch.name}: the export doesn't say which pages use it; its filters (${fsch.filters.map((f) => f.name || f.column).join(', ')}) become report-wide controls with its saved selections as their defaults.`, 'degraded', 'Move these controls to the pages that used the scheme.');
    for (const f of fsch.filters || []) {
      const out = controlFilter(f, 'global', [], `scheme ${fsch.name}`);
      if (out) globals.push({ f, out, table: tableOf(f.table)?.name, sid: f.source_id });
    }
    unsupported(fsch, `filtering scheme ${fsch.name}`);
  });

  // a visual's own filter: a fixed condition on the visual
  const visualFilter = (f, rec, vid, title) => {
    const where = `${title}`;
    const c = colRef(f, rec);
    const base = { scope: 'visual', applies_to: [vid], control: { kind: 'none' }, source_ref: f.source_id || `${vid}:${f.name}` };
    const id = `f-${slug(vid)}-${slug(f.name || f.column || 'expr')}-${hash(vid, f.source_id || f.name)}`;
    if (c && !c.unresolved && ['list', 'checkbox', 'radio', 'item', 'hierarchy'].includes(ftype(f)) && f.values?.length) {
      const vals = f.values.map((v) => lit(v, c.type)); const nonNull = vals.filter(Boolean); const neg = exclude(f);
      const parts = [];
      if (nonNull.length) parts.push(`\${${c.ref}} ${neg ? 'NOT IN' : 'IN'} (${nonNull.join(', ')})`);
      if (nonNull.length < vals.length) parts.push(`\${${c.ref}} IS${neg ? ' NOT' : ''} NULL`);
      return { id, ...base, field: c.ref, english: `${pretty(f.column)} ${neg ? 'is not' : 'is'} one of ${f.values.slice(0, 8).join(', ')}${f.values.length > 8 ? ', …' : ''}.`, condition: parts.join(neg ? ' AND ' : ' OR '), values: f.values.map(String), ...(neg ? { exclude: true } : {}) };
    }
    if (c && !c.unresolved && ['range', 'date-range'].includes(ftype(f)) && rangeOf(f)) {
      const r = rangeOf(f); const lo = lit(r.min, c.type); const hi = lit(r.max, c.type);
      const parts = [...(lo !== null ? [`\${${c.ref}} >= ${lo}`] : []), ...(hi !== null ? [`\${${c.ref}} <= ${hi}`] : [])];
      if (parts.length) return { id, ...base, field: c.ref, english: `${pretty(f.column)} between ${r.min ?? '…'} and ${r.max ?? '…'}.`, condition: parts.join(' AND '), control: { kind: ftype(f) === 'date-range' ? 'date_range' : 'range' } };
    }
    if (f.expression) {
      try {
        const { condition, notes: ns } = L.condition(rec, f.expression);
        if (ns.length) gap(f.source_id || `filter:${where}`, `${where}: filter ${f.expression}: ${ns.join('; ')}.`, 'cosmetic');
        const fld = c?.ref || parseRefs(condition)[0];
        if (fld) return { id, ...base, field: fld, english: `Only where ${f.expression}.`, condition };
      } catch (e) { if (!(e instanceof Residue) && !(e instanceof SpotfireSyntaxError)) throw e; gap(f.source_id || `filter:${where}`, `${where}: filter expression ${f.expression} not migrated: ${e.message}.`, 'degraded'); return null; }
    }
    const st = f.state_summary || {};
    if (ftype(f) === 'text' && st.text) { gap(f.source_id || `filter:${where}`, `${where}: text search "${st.text}" on ${f.column} not migrated (Spotfire's search is case-insensitive with * wildcards).`, 'degraded', 'Add a "contains" filter on the visual.'); return null; }
    if (!c) { gap(f.source_id || `filter:${where}`, `${where}: filter ${f.name || f.column} not migrated (column ${f.column} is not in the export).`, 'degraded'); return null; }
    if (c.unresolved) { gap(f.source_id || `filter:${where}`, `${where}: filter on ${c.ref} not migrated (the column is not converted).`, 'degraded'); return null; }
    return null; // no saved state: an open filter
  };

  // ------------------------------------------------------------------ pages and visuals
  const pages = []; const parity = [];
  const grid = (lay, top) => {
    if (!lay || lay.status === 'unavailable' || lay.x === undefined) return null;
    const col = Math.max(0, Math.min(11, Math.round(lay.x * 12)));
    return { col, row: Math.max(0, Math.round(lay.y * 18)) + top, width: Math.max(1, Math.min(12 - col, Math.round(lay.width * 12))), height: Math.max(1, Math.round(lay.height * 18)) };
  };

  function visual(v, page, top) {
    const title = v.name || v.title || '';
    const where = `${page.name} / ${title || v.source_id}`;
    const vnote = (t, sev = 'cosmetic', suggestion) => gap(v.source_id || `visual:${where}`, `${where}: ${t}`, sev, suggestion);
    const vt = String(v.visual_type || '').toLowerCase();
    const id = `v-${slug(title || vt)}-${hash(page.id, v.source_id || title)}`;
    const position = grid(v.layout, top);
    unsupported(v, `visual ${where}`);
    if (vt === 'text area') {
      const text = String(v.text || v.description || '').replace(/<[^>]+>/g, '').trim() || title;
      return { id, title: '', kind: 'text', english: 'Text block.', fields: {}, text, ...(position ? { position } : {}), source_ref: v.source_id };
    }
    if (v.mod_id || vt === 'spotfire mod') { vnote(`Spotfire mod ${v.mod_id || 'custom'} not migrated.`, 'degraded', 'Pick a visual in the target or build a custom one.'); return null; }
    let kind = KIND[vt];
    if (kind === undefined) { vnote(`${v.visual_type || 'unknown'} visualization has no neutral kind; shown as a table.`, 'degraded'); kind = 'table'; }
    if (vt === '3d scatter plot') vnote('3D scatter plot shown as a 2D scatter plot (the Z axis is dropped).');
    if (vt === 'graphical table') vnote('graphical table (sparklines, icons, bullet graphs) shown as a plain table.');
    const rec = tableOf(v.data_table_id);
    if (!rec) { vnote(`its data table ${v.data_table_id || '(none)'} is not in the export; not migrated.`, 'degraded'); return null; }

    // every axis part, dimensions first (an OVER expression navigates them)
    const AX = new Map();
    // the axis type, unless it is the generic Category / Values: then the axis name (X, Y, Size, Cell values ...)
    const axKey = (a) => {
      const norm = (x) => String(x || '').toLowerCase().replace(/[^a-z]/g, '');
      const t = norm(a.axis_type); const k = !t || t === 'category' || t === 'values' ? norm(a.name) || t : t;
      return { category: 'x', values: 'y', cellvalues: 'y', marker: 'markerby' }[k] || k;
    };
    const parts = [];
    for (const a of v.axes || []) {
      const key = axKey(a);
      if (!AX.has(key)) AX.set(key, { dims: [], meas: [], axis: a });
      for (const p of splitAxis(a.expression)) {
        if (/^\[Axis\.[^\]]+\]$/i.test(p.text)) continue;
        if (/^\s*$/.test(p.text)) continue;
        let agg;
        try { agg = hasAgg(parseExpr(p.text)); } catch { agg = AGG_TEXT.test(p.text); }
        parts.push({ a, key, text: p.text, agg, categorical: p.categorical });
      }
    }
    for (const p of parts.filter((x) => !x.agg)) {
      const d = L.dimension(rec, p.text, p.a.source_id || v.source_id);
      AX.get(p.key).dims.push(d.ref);
    }
    const axes = new Map([...AX].filter(([, x]) => x.dims.length).map(([k, x]) => [k, x.dims]));
    const visualDims = [...new Set([...axes.values()].flat())];
    for (const p of parts.filter((x) => x.agg)) {
      const m = L.metric(rec, p.text, { axes, visualDims, sourceRef: p.a.source_id || v.source_id });
      AX.get(p.key).meas.push(`metric:${m.name}`);
    }
    const D = (k) => AX.get(k)?.dims || []; const M = (k) => AX.get(k)?.meas || [];
    const uniq = (xs) => [...new Set(xs)];
    const fields = {}; const format = {};
    const values = uniq([...M('y'), ...M('values')]);
    switch (kind) {
      case 'kpi':
        fields.values = values.length ? values : uniq([...AX.values()].flatMap((x) => x.meas)).slice(0, 1);
        if (M('comparison').length) { fields.values = uniq([...fields.values, ...M('comparison')]); vnote(`the KPI's comparison value (${M('comparison').map((x) => x.slice(7)).join(', ')}) is shown as a second value.`); }
        break;
      case 'column': case 'line': case 'area': case 'waterfall': case 'combo':
        fields.x = D('x'); fields.y = values; fields.color = D('color');
        if (kind !== 'combo' && values.length > 1 && fields.color.length) { vnote('color on a chart with several values: the colors split the values, not a column.'); fields.color = []; }
        break;
      case 'pie': case 'donut':
        fields.x = uniq([...D('color'), ...D('x')]).slice(0, 1); fields.y = uniq([...M('size'), ...values]).slice(0, 1);
        break;
      case 'scatter':
        fields.x = M('x').slice(0, 1); fields.y = values.slice(0, 1); fields.size = M('size').slice(0, 1); fields.color = D('color'); fields.detail = D('markerby');
        if (!fields.x.length && D('x').length) fields.x = D('x').slice(0, 1);
        if (!fields.y.length && D('y').length) fields.y = D('y').slice(0, 1);
        break;
      case 'table':
        fields.values = uniq((v.axes || []).flatMap((a) => [...AX.get(axKey(a)).dims, ...AX.get(axKey(a)).meas]));
        if (!values.length && !M('columns').length) note(`${where}: a table of rows; rows that are identical in every shown column collapse into one in a target that groups`);
        break;
      case 'pivot':
        fields.rows = D('rows'); fields.columns = D('columns'); fields.values = uniq([...values, ...M('columns'), ...M('rows')]);
        break;
      case 'heatmap':
        fields.x = D('x'); fields.y = D('y'); fields.color = uniq([...M('color'), ...values]).slice(0, 1);
        break;
      case 'treemap': {
        const h = uniq([...D('hierarchy'), ...D('x'), ...D('color')]);
        fields.x = h.slice(0, 1); fields.detail = h.slice(1); fields.y = uniq([...M('size'), ...values]).slice(0, 1);
        break;
      }
      case 'box':
        fields.x = D('x'); fields.y = uniq([...D('y'), ...values]).slice(0, 1);
        break;
      case 'map': {
        if (D('longitude').length || D('latitude').length) {
          kind = 'map_point'; fields.x = D('longitude'); fields.y = D('latitude'); fields.size = M('size'); fields.color = uniq([...D('color'), ...M('color')]);
          vnote('map: set the longitude / latitude columns\' geographic roles in the target.');
        } else {
          kind = 'map_filled'; fields.x = uniq([...D('geography'), ...D('x')]).slice(0, 1); fields.y = uniq([...M('color'), ...values, ...M('size')]).slice(0, 1);
          vnote('map: set the location column\'s geographic role in the target.');
        }
        break;
      }
      default: break;
    }
    for (const k of ['trellis', 'panels']) if (D(k).length || M(k).length) vnote(`small multiples (trellis) on ${[...D(k), ...M(k)].join(', ')} not migrated.`);
    const tip = uniq([...D('tooltip'), ...M('tooltip'), ...D('label'), ...M('label')]);
    if (tip.length) fields.tooltip = tip;
    const used = new Set(['x', 'y', 'values', 'color', 'size', 'rows', 'columns', 'markerby', 'hierarchy', 'comparison', 'geography', 'longitude', 'latitude', 'trellis', 'panels', 'tooltip', 'label']);
    for (const [k, x] of AX) if (!used.has(k) && (x.dims.length || x.meas.length)) vnote(`the ${x.axis.name || k} axis (${x.axis.expression}) is not migrated.`);
    for (const k of Object.keys(fields)) if (!fields[k]?.length) delete fields[k];
    if (!Object.keys(fields).length) { vnote('no fields could be bound; not migrated.', 'degraded'); return null; }
    if (['column', 'line', 'area', 'pie', 'donut', 'treemap', 'combo', 'waterfall'].includes(kind) && !fields.y) {
      const all = uniq([...(fields.x || []), ...(fields.color || []), ...(fields.detail || [])]);
      for (const k of Object.keys(fields)) delete fields[k];
      fields.values = all; kind = 'table'; vnote('chart has no aggregated value; shown as a table.');
    }
    if (kind === 'column' && fields.color) note(`${where}: Spotfire's bar layout (stacked or side by side) isn't in the export; check the target's bars are laid out the same way`);
    const out = { id, title, kind, english: visualEnglish(kind, fields), fields, ...(position ? { position } : {}), source_ref: v.source_id };
    if (Object.keys(format).length) out.format = format;
    // sort
    for (const a of v.axes || []) {
      if (!a.sort?.direction) continue;
      const dir = /^desc/i.test(a.sort.direction) ? 'desc' : 'asc';
      const all = Object.values(fields).flat();
      const by = /^value$/i.test(a.sort.by || '') ? (fields.y || fields.values || []).find((r) => r.startsWith('metric:'))
        : all.find((r) => r.split(/[.:]/).pop().toLowerCase() === String(a.sort.by || '').toLowerCase()) || (!a.sort.by ? AX.get(axKey(a))?.dims[0] : null);
      if (by) out.sort = [{ by, direction: dir }]; else vnote(`sort by ${a.sort.by} not migrated.`);
    }
    // the visual's own filters
    const own = [];
    for (const f of v.filters || []) { const vf = visualFilter(f, rec, id, where); if (vf) own.push(vf); }
    if (own.length) { filters.push(...own); out.filters = own.map((f) => f.id); }
    // parity: the numbers the target must reproduce
    const ms = uniq(Object.entries(fields).filter(([k]) => k !== 'tooltip').flatMap(([, l]) => l).filter((r) => r.startsWith('metric:')));
    const good = ms.filter((r) => L.metrics.find((x) => x.name === r.slice(7))?.formula);
    const by = uniq(['x', 'rows', 'columns', 'color', 'detail'].flatMap((k) => fields[k] || []).filter((r) => !r.startsWith('metric:')));
    if (good.length) parity.push({ id: `pc-${slug(id)}`, english: `${title || kind}: ${good.map((r) => r.slice(7)).join(', ')}${by.length ? ` by ${by.map((d) => pretty(d.split('.').slice(1).join('.'))).join(', ')}` : ''}.`, metric: good[0].slice(7), by, ...(own.some((f) => f.condition) ? { filters: own.filter((f) => f.condition).map((f) => f.condition) } : {}), source_ref: id });
    return out;
  }

  for (const m of loaded.manifests) for (const p of m.presentation?.pages || []) {
    const pname = p.name || p.title || p.source_id;
    const page = { id: `p-${slug(pname)}-${hash(p.source_id || pname)}`, name: pname, english: '', visuals: [], source_ref: p.source_id || pname };
    const tablesHere = new Set((p.visuals || []).map((v) => tableOf(v.data_table_id)?.name).filter(Boolean));
    // the filter panel: report-wide controls on this page's tables, then the page's own filters
    const controls = [];
    for (const g of globals) if (!g.table || tablesHere.has(g.table)) controls.push(g.out);
    const covered = new Set(globals.map((g) => g.sid).filter(Boolean));
    for (const f of p.filters || []) {
      if (f.source_id && covered.has(f.source_id)) { const g = globals.find((x) => x.sid === f.source_id); if (!controls.includes(g.out)) controls.push(g.out); continue; }
      const out = controlFilter(f, 'page', [page.id], pname);
      if (out) controls.push(out);
    }
    controls.forEach((f, i) => {
      const lab = pretty(f.field.split('.').slice(1).join('.'));
      page.visuals.push({ id: `v-${f.id.slice(2)}-${hash(page.id)}`, title: lab, kind: 'filter_control', english: `Filter control on ${lab}.`, fields: { values: [f.field] }, filters: [f.id], position: { col: (i % 4) * 3, row: Math.floor(i / 4) * 2, width: 3, height: 2 }, source_ref: f.source_ref });
    });
    const top = Math.ceil(controls.length / 4) * 2;
    let next = top;
    for (const v of p.visuals || []) {
      const out = visual(v, page, top);
      if (!out) continue;
      if (!out.position) { out.position = { col: 0, row: next, width: 12, height: 8 }; }
      next = Math.max(next, out.position.row + out.position.height);
      page.visuals.push(out);
    }
    unsupported(p, `page ${pname}`);
    const titled = page.visuals.filter((x) => x.title && x.kind !== 'filter_control').map((x) => x.title);
    page.english = `${p.description ? `${p.description}. ` : ''}${page.visuals.length} visual(s)${titled.length ? `: ${titled.slice(0, 6).join(', ')}${titled.length > 6 ? ', …' : ''}` : ''}.`;
    pages.push(page);
  }
  if (!pages.length) gap('report', 'The analysis has no pages; only the data model is migrated.', 'cosmetic');

  // ------------------------------------------------------------------ automation, bookmarks, security, export notes
  for (const m of loaded.manifests) {
    const auto = Array.isArray(m.automation) ? { scripts: m.automation } : (m.automation || {});
    for (const x of auto.scripts || []) if (x?.name && x.enabled !== false) gap(x.source_id || `script:${x.name}`, `${x.language || 'IronPython'} script "${x.name}" is not migrated${x.redacted ? ' (its body is redacted in the export)' : ''}.`, 'degraded', 'Rebuild what it does with the target\'s actions, bookmarks or buttons.');
    for (const x of auto.data_functions || []) gap(x.source_id || `data-function:${x.name}`, `Data function "${x.name}" (${x.engine || x.language || 'script'}) is not migrated${(x.outputs || []).length ? `; its outputs (${x.outputs.map((o) => o.binding || o.name || o).join(', ')}) are not available` : ''}.`, 'degraded', 'Run it upstream and land its outputs in the warehouse.');
    for (const x of auto.mods || []) note(`mod ${x.name}${x.version ? ` ${x.version}` : ''} is in the analysis; visuals built on it are listed as gaps`);
    for (const b of m.bookmarks || []) gap(b.source_id || `bookmark:${b.name}`, `Bookmark "${b.name}" is not migrated.`, 'cosmetic', 'Recreate it as a bookmark or saved view in the target.');
    const sec = (m.security?.signals || []).filter((x) => !['absent', 'none'].includes(String(x.status || '').toLowerCase()));
    if (sec.length || m.security?.requires_manual_review) gap('security', `Security needs review: ${sec.map((x) => `${x.name} (${x.status}${x.detail ? `: ${x.detail}` : ''})`).join('; ') || 'the export asks for a manual review'}. No row-level rule is in the export, so every viewer sees every row until the target's security is set up.`, 'blocker', 'Recreate the row-level security in the target before sharing it.');
    for (const e of [...(m.export_errors || []), ...(m.source?.export_errors || [])]) note(`export: ${e.message || e.code}`);
    for (const w of m.export?.warnings || []) note(`export: ${typeof w === 'string' ? w : w.message || JSON.stringify(w)}`);
    for (const u of [...(m.unsupported || []), ...(m.source?.unsupported || [])]) gap(u.source_id || 'analysis', `The export lists ${typeof u === 'string' ? u : u.name || u.message || JSON.stringify(u)} as unsupported; not migrated.`, 'degraded');
  }

  // ------------------------------------------------------------------ summary
  const interactions = pages.some((p) => p.visuals.filter((v) => v.kind !== 'filter_control' && v.kind !== 'text').length > 1)
    ? [{ kind: 'highlight', from: '*', english: 'Marking data points in one visual highlights the same rows in the other visuals on that data table (Spotfire marking).' }]
    : [];
  const visible = L.metrics.filter((x) => !x.hidden).length;
  const summary = {
    summary_version: '1.0',
    source: { tool: 'spotfire', object_type: 'analysis', object_name: name, extract: path.resolve(input) },
    purpose: { english: `Spotfire analysis "${name}": ${pages.length} page(s)${pages.length ? ` (${pages.map((p) => p.name).slice(0, 8).join(', ')})` : ''} over ${tables.length} data table(s), with ${visible} metric(s).`, audience: '' },
    data_sources: dataSources,
    tables, relationships,
    calculated_fields: L.calcFields,
    metrics: L.metrics,
    parameters,
    filters, pages, interactions,
    security: [],
    parity_checks: parity,
    gaps,
    open_questions: questions,
    review_notes: notes,
  };
  if (extract) reconcile(summary, extract);
  return { summary, residue: L.residue };
}

const parseRefs = (formula) => [...String(formula).matchAll(/\$\{([^}]+)\}/g)].map((m) => m[1]).filter((r) => !/^(metric|param|field):/.test(r));

function visualEnglish(kind, fields) {
  const all = Object.entries(fields).filter(([r]) => r !== 'tooltip').flatMap(([, l]) => l);
  const ms = [...new Set(all.filter((r) => r.startsWith('metric:')))].map((m) => `"${m.slice(7)}"`);
  const ds = [...new Set(all.filter((r) => !r.startsWith('metric:')))].map((d) => pretty(d.split('.').slice(1).join('.')));
  return `${KIND_EN[kind] || kind}${ms.length ? ` of ${ms.join(', ')}` : ''}${ds.length ? ` by ${ds.join(' and ')}` : ''}.`;
}

// every item a Read agent's 01-read/source-extract.json lists is accounted for in the summary
function reconcile(s, ex) {
  const text = JSON.stringify(s);
  const seen = (id) => text.includes(JSON.stringify(String(id)).slice(1, -1));
  const tag = (item, id) => { if (item) { (item.source_refs ||= []).push(String(id)); return true; } return false; };
  const lc = (x) => String(x ?? '').toLowerCase();
  const byName = (list, n, key = 'name') => list.find((x) => lc(x[key]) === lc(n));
  const lost = (id, what) => s.gaps.push({ item: String(id), english: `Source ${what} has no counterpart in this summary.`, severity: 'degraded', suggestion: 'Rebuild it by hand if it matters, or sign the gap off.' });
  const visuals = s.pages.flatMap((p) => p.visuals);
  for (const t of ex.tables || []) if (!seen(t.id) && !tag(byName(s.tables, t.name), t.id)) lost(t.id, `table ${t.name}`);
  for (const c of ex.calculations || []) if (!seen(c.id) && !tag(byName(s.metrics, c.name) || byName(s.calculated_fields, c.name), c.id)) lost(c.id, `calculation ${c.name}`);
  for (const p of ex.parameters || []) if (!seen(p.id) && !tag(byName(s.parameters || [], p.name), p.id)) lost(p.id, `parameter ${p.name}`);
  for (const f of ex.filters || []) if (!seen(f.id)) lost(f.id, `filter ${f.name || f.id}`);
  for (const pg of ex.pages || []) {
    if (!seen(pg.id) && !tag(byName(s.pages, pg.name || pg.title), pg.id)) lost(pg.id, `page ${pg.name || pg.title || pg.id}`);
    for (const v of pg.visuals || []) if (!seen(v.id) && !tag(byName(visuals, v.title || v.name, 'title'), v.id)) lost(v.id, `visual ${v.title || v.name || v.id}`);
  }
}

export { label };
