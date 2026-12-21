// Spotfire analysis (neutral manifest exported from Spotfire.Dxp.Application + source map)
// -> Power BI model + report.
//
// Data tables backed by a warehouse (imported / linked) become import tables on the tables the
// source map names; embedded, information-link and data-function tables are gaps; calculated
// columns and axis expressions go through the shared SQL -> DAX emitter (Spotfire syntax:
// [Column], If(), SN(), UniqueCount(), DateTrunc("month", …), "strings"); relations become
// relationships; pages become pages on the normalized layout; filtering-scheme filters become
// slicers (their saved selections applied in parity).

import fs from 'node:fs';
import path from 'node:path';
import { PbiKit, daxCol, daxTable, hid } from '../../../../lib/powerbi/kit.mjs';
import { parseSql, toDax, TranslationGap } from '../../../../lib/powerbi/sqlexpr.mjs';

const TYPE = { string: 'string', integer: 'int64', long: 'int64', decimal: 'double', real: 'double', double: 'double', datetime: 'dateTime', date: 'dateTime', time: 'string', boolean: 'boolean' };
const PROVIDER = { snowflake: 'snowflake', 'sql server': 'sqlserver', sqlserver: 'sqlserver', postgresql: 'postgres', postgres: 'postgres', redshift: 'redshift', oracle: 'oracle', mysql: 'mysql', bigquery: 'bigquery', databricks: 'databricks', teradata: 'teradata' };
const VIS = {
  kpi: 'card', 'bar chart': 'column', 'line chart': 'line', 'area chart': 'area', 'combination chart': 'combo', 'pie chart': 'pie', 'donut chart': 'donut',
  'scatter plot': 'scatter', table: 'table', 'graphical table': 'table', 'cross table': 'matrix', 'heat map': 'matrix', treemap: 'treemap', 'map chart': 'map',
  waterfall: 'waterfall', 'waterfall chart': 'waterfall', 'box plot': null, 'parallel coordinate plot': null, '3d scatter plot': null, 'summary table': 'table', 'text area': 'text',
};
const ROLE = { category: 'cat', x: 'cat', rows: 'cat', color: 'series', columns: 'col', trellis: 'gap', 'hierarchy': 'cat', values: 'val', y: 'val', size: 'size' };

// Spotfire expression text -> SQL-expression text (strings "x" -> 'x')
export function spotfireToSql(expr) {
  if (/\bOVER\b/i.test(expr)) throw new TranslationGap('OVER expression (cross-row calculation) — rebuild with CALCULATE / a visual calculation');
  if (/\$\{|\$map|\$csearch|\$esc/i.test(expr)) throw new TranslationGap('property / document-property expansion');
  return String(expr).replace(/"((?:[^"\\]|\\.)*)"/g, (_, v) => `'${v.replace(/'/g, "''")}'`);
}

// One Spotfire axis expression -> the translatable expressions it carries. Categorical
// axes are written `<[A]>`; a hierarchy `<[A] NEST [B]>` is one level per column; a
// multi-measure value axis is `Sum([A]), Sum([B])`; `BinByDateTime([D], "Year.Month", 1)`
// is a date truncation; `[Axis.Default.Names]` is the series-name legend of a
// multi-measure axis (no column of its own); `[Table].[Col]` drops the table qualifier.
const BIN_UNITS = { year: 'year', 'year.quarter': 'quarter', 'year.month': 'month', 'year.week': 'week', 'year.month.dayofmonth': 'day', 'year.month.day': 'day', 'year.quarter.month': 'month', 'year.quarter.month.dayofmonth': 'day', hour: 'hour', 'year.month.dayofmonth.hour': 'hour', minute: 'minute' };
function splitTop(text, sep) {
  const out = []; let depth = 0; let cur = ''; const up = text.toUpperCase(); const S = sep.toUpperCase();
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '[') depth++; else if (ch === ')' || ch === ']') depth--;
    if (depth === 0 && up.startsWith(S, i)) { out.push(cur); cur = ''; i += S.length - 1; continue; }
    cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}
export function expandAxis(expression) {
  let text = String(expression || '').trim();
  if (text.startsWith('<') && text.endsWith('>')) text = text.slice(1, -1).trim();
  const out = [];
  for (const part of splitTop(text, ',')) {
    for (let level of splitTop(part, ' NEST ')) {
      if (/^\[Axis\.[A-Za-z.]+\]$/i.test(level)) continue;
      level = level.replace(/\[([^\]]+)\]\.\[([^\]]+)\]/g, '[$1.$2]');   // `[Table].[Col]` -> one ref the resolver splits
      const m = /^BinByDateTime\s*\(\s*(\[[^\]]+\])\s*,\s*"([^"]+)"\s*,\s*\d+\s*\)$/i.exec(level);
      if (m) { const u = BIN_UNITS[m[2].toLowerCase()]; level = u ? `DateTrunc("${u}", ${m[1]})` : level; }
      if (/^Count\s*\(\s*\)$/i.test(level)) level = '(Row Count)';
      out.push(level);
    }
  }
  return out;
}

// DateTrunc("month", Order Date) -> Order Date (month); Year(Order Date) -> Order Date (year)
function dimName(label) {
  let m = /^DateTrunc\(\s*"(\w+)"\s*,\s*(.+)\)$/i.exec(label); if (m) return `${m[2].trim()} (${m[1].toLowerCase()})`;
  m = /^(Year|Quarter|Month|Week|Day|Hour|DayOfWeek|DayOfMonth)\((.+)\)$/i.exec(label); if (m) return `${m[2].trim()} (${m[1].toLowerCase()})`;
  return label;
}

export function loadSpotfire(inputs) {
  const files = inputs.flatMap((p) => { const st = fs.statSync(p); return st.isDirectory() ? fs.readdirSync(p).map((f) => path.join(p, f)) : [p]; }).filter((f) => /\.json$/i.test(f));
  const out = { manifests: [], sourceMap: null };
  for (const f of files) {
    let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    if (j.manifest_type === 'spotfire_neutral_manifest' || (j.model?.tables && j.presentation)) out.manifests.push(j);
    else if (j.tables && j.schema_version !== undefined) out.sourceMap = j;
  }
  return out;
}

export class SpotfireConverter {
  constructor(input, { sources = {}, dialect } = {}) {
    this.input = input;
    this.kit = new PbiKit('spotfire-to-powerbi');
    this.sources = sources;
    this.dialect = dialect || 'snowflake';
    this.tables = new Map(); // table source_id -> { table, cols: Map(name -> col), types, byId }
    this.checks = new Map();
  }
  warn(m) { this.kit.warn(m); }

  build() {
    for (const m of this.input.manifests) {
      for (const t of m.model.tables || []) this.table(t);
      for (const t of m.model.tables || []) this.calcColumns(t);
      for (const r of m.model.relations || []) this.relation(r);
      for (const dp of m.document_properties || []) this.warn(`document property ${dp.name} (${dp.value}) is not converted — expressions using it are gaps`);
      const auto = Array.isArray(m.automation) ? { scripts: m.automation } : (m.automation || {});
      for (const x of auto.scripts || []) if (x?.name && x.enabled !== false) this.kit.gap('report', `${x.language || 'IronPython'} script ${x.name} not converted — rebuild as bookmarks / buttons`);
      for (const x of auto.data_functions || []) this.kit.gap('model', `data function ${x.name} (${x.language || 'script'}) not converted — run it upstream and land its outputs (${(x.outputs || []).map((o) => o.binding || o.name).join(', ')}) in the warehouse`);
      for (const b of m.bookmarks || []) this.warn(`bookmark ${b.name} not converted — recreate as a Power BI bookmark`);
      for (const e of m.export_errors || []) this.warn(`export: ${e.message || e.code}`);
      const sec = (m.security?.signals || []).filter((x) => x.status !== 'absent' && x.status !== 'none');
      if (sec.length || m.security?.requires_manual_review) this.kit.gap('security', `security review: ${sec.map((x) => x.name).join(', ') || 'manual review required'} — every viewer sees every row until Power BI roles exist`);
      const slicers = this.filters(m);
      for (const p of m.presentation?.pages || []) this.page(p, slicers);
    }
    if (!this.input.manifests.length) this.kit.gap('report', 'no Spotfire manifest in the input (export it with the spotfire-manifest-exporter)');
    return this;
  }

  table(t) {
    const sm = this.input.sourceMap?.tables?.[t.source_id];
    const src = t.source || {};
    const pick = this.sources[t.source_id] || this.sources[t.name] || this.sources['*'];
    let conn = null; let rel = null;
    const kind = String(src.kind || '').toLowerCase();
    const landed = ['embedded', 'on-demand', 'data-function'].includes(kind);
    if (landed && sm) this.warn(`table ${t.name}: ${kind} in Spotfire — read from ${sm.table} in the warehouse (source map); check it is refreshed the same way`);
    if (landed && !sm) {
      this.kit.gap('connection', `table ${t.name}: ${kind === 'embedded' ? 'embedded data' : kind === 'on-demand' ? `on-demand ${src.provider || 'information link'}` : `data function (${src.provider || 'script'})`} — land it in the warehouse and add it to the source map`, { table: t.name });
    } else {
      const cls = pick?.class || PROVIDER[String(src.provider || '').toLowerCase()];
      if (!cls) this.kit.gap('connection', `table ${t.name}: provider ${src.provider || '?'} has no Power Query template — pass --sources`, { table: t.name });
      else {
        conn = { class: cls, server: pick?.server || src.server || '<server>', warehouse: pick?.warehouse, dbname: pick?.dbname || sm?.database || this.input.sourceMap?.database || src.database, ...pick };
        if (!sm && !pick?.table) this.kit.gap('connection', `table ${t.name}: not in the source map — the warehouse table name is a guess (${t.name})`, { table: t.name });
        rel = sm?.sql ? { kind: 'sql', sql: sm.sql } : { kind: 'table', database: conn.dbname, schema: sm?.schema || this.input.sourceMap?.schema || pick?.schema, table: sm?.table || pick?.table || t.name };
      }
    }
    const tb = this.kit.addTable({ name: t.name, conn, rel });
    const rec = { id: t.source_id, table: tb.name, cols: new Map(), types: new Map(), byId: new Map(), sel: [] };
    for (const c of (t.columns || []).filter((x) => !x.calculated)) {
      const dt = TYPE[String(c.data_type || '').toLowerCase()] || 'string';
      const n = this.kit.addColumn(tb.name, { name: c.name, dataType: dt, sourceColumn: c.external_name || c.name });
      rec.cols.set(c.name, n); rec.types.set(c.name, dt); rec.byId.set(c.source_id, n); rec.sel.push(c.external_name || c.name);
    }
    if (conn && rel?.kind === 'table') {
      const pm = this.pm.partitionM(conn, rel);
      if (pm.ok) { const lines = [...pm.expression]; const body = lines.slice(1, lines.lastIndexOf('in')); body[body.length - 1] = body[body.length - 1].replace(/,?$/, ','); tb.m = ['let', ...body, `    Selected = Table.SelectColumns(Data, {${rec.sel.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(', ')}})`, 'in', '    Selected']; }
    }
    this.tables.set(t.source_id, rec);
  }

  ctx(rec, mode) {
    return {
      mode, home: rec.table, dialect: this.dialect, warn: (w) => this.warn(w),
      reaches: (x, y) => this.kit.reaches(x, y), pickHome: () => rec.table,
      resolve: (n) => {
        if (n.t !== 'ref') return null;
        const [r2, cname] = this.qualified(n.name, rec);
        const c = r2.cols.get(cname);
        return c ? { kind: 'column', table: r2.table, column: c, type: { string: 'str', dateTime: 'date', boolean: 'bool' }[r2.types.get(cname)] || 'num' } : null;
      },
      fns: {
        SN: (n, sc, E) => E.call({ ...n, fn: 'COALESCE' }, sc),
        UNIQUECOUNT: (n, sc, E) => E.aggregate({ ...n, distinct: true }, 'COUNT', sc),
        STDDEV: (n, sc, E) => E.aggregate(n, 'STDDEV', sc),
        CONCATENATE: (n, sc, E) => E.call({ ...n, fn: 'CONCAT' }, sc),
        SUBSTRING: (n, sc, E) => E.call({ ...n, fn: 'SUBSTRING' }, sc),
        DATEPART: (n, sc, E) => E.call({ ...n, fn: 'DATE_PART' }, sc),
        FIRST: () => { throw new TranslationGap('First() (row order dependent)'); },
        LAST: () => { throw new TranslationGap('Last() (row order dependent)'); },
        RANK: () => { throw new TranslationGap('Rank() — use RANKX'); },
        STRING: (n, sc, E) => { const r = E.emit(n.args[0], sc); return { d: `CONVERT(${r.d}, STRING)`, ty: 'str', agg: r.agg }; },
        REAL: (n, sc, E) => { const r = E.emit(n.args[0], sc); return { d: `VALUE(${r.d})`, ty: 'num', agg: r.agg }; },
        INTEGER: (n, sc, E) => { const r = E.emit(n.args[0], sc); return { d: `INT(${r.d})`, ty: 'int', agg: r.agg }; },
      },
    };
  }

  // `[Table.Column]` (from a `[Table].[Column]` axis / expression ref) -> that table's
  // record; a plain `[Column]` is the visual's own table
  qualified(name, rec) {
    const i = String(name).indexOf('.');
    if (i > 0) {
      const tn = name.slice(0, i).toLowerCase(); const cn = name.slice(i + 1);
      const r2 = [...this.tables.entries()].find(([k, r]) => r && (String(r.table).toLowerCase() === tn || String(k).toLowerCase() === tn || String(k).toLowerCase() === `table:${tn}`))?.[1];
      if (r2 && r2.cols.has(cn)) return [r2, cn];
    }
    return [rec, name];
  }

  // a visual's own filters (list / checkbox / range / date-range) -> Power BI visual filters
  visualFilterOf(f, rec) {
    const r2 = (f.table && [...this.tables.entries()].find(([k]) => k === f.table)?.[1]) || rec;
    const col = f.column && r2?.cols.get(f.column);
    if (!col) return { gap: `${f.filter_type || 'filter'} on ${f.column || '?'}: column not converted` };
    const b = { kind: 'column', table: r2.table, column: col };
    const dt = r2.types.get(f.column) || 'string';
    const st = f.state_summary || {};
    const exclude = String(f.selection_mode || 'Include').toLowerCase() === 'exclude';
    if ((f.filter_type === 'list' || f.filter_type === 'checkbox' || f.filter_type === 'item' || f.filter_type === 'radio') && Array.isArray(f.values) && f.values.length) return { binding: b, [exclude ? 'exclude' : 'include']: f.values.map(String), dataType: dt };
    if ((f.filter_type === 'range' || f.filter_type === 'date-range') && (st.min !== undefined || st.max !== undefined || st.from !== undefined || st.to !== undefined)) {
      return { binding: b, range: { min: st.min ?? st.from, max: st.max ?? st.to }, dataType: f.filter_type === 'date-range' ? 'dateTime' : dt };
    }
    if (f.filter_type === 'text' && st.text) return { gap: `text search '${st.text}' on ${f.column} — add a visual filter (contains)` };
    if (f.expression) return { gap: `expression filter ${f.expression} not converted` };
    return null;   // no state: an open filter
  }

  calcColumns(t) {
    const rec = this.tables.get(t.source_id);
    for (const c of (t.columns || []).filter((x) => x.calculated)) {
      try {
        const r = toDax(parseSql(spotfireToSql(c.expression), { refs: [/^\[([^\]]+)\]/] }), this.ctx(rec, 'row'));
        const dt = TYPE[String(c.data_type || '').toLowerCase()] || (r.type === 'str' ? 'string' : r.type === 'date' ? 'dateTime' : 'double');
        const n = this.kit.addCalcColumn(rec.table, { name: c.name, dax: r.dax, dataType: dt });
        rec.cols.set(c.name, n); rec.types.set(c.name, dt); rec.byId.set(c.source_id, n);
      } catch (e) {
        if (!(e instanceof TranslationGap)) throw e;
        this.kit.gap('calc', `calculated column ${t.name}.${c.name}: ${e.message}`, { table: t.name, field: c.name, formula: c.expression });
      }
    }
  }

  relation(r) {
    const L = this.tables.get(r.left?.table_id); const R = this.tables.get(r.right?.table_id);
    if (!L || !R) return;
    const lc = (r.left.column_ids || []).map((id) => L.byId.get(id)); const rc = (r.right.column_ids || []).map((id) => R.byId.get(id));
    if (lc.length !== 1 || rc.length !== 1 || !lc[0] || !rc[0]) { this.kit.gap('model', `relation ${r.name}: ${lc.length} key columns (composite or missing) — not converted`); return; }
    const type = String(r.relation_type || 'ManyToOne');
    if (type === 'ManyToMany') { this.kit.gap('model', `relation ${r.name} is many-to-many — not converted`); return; }
    if (type === 'OneToMany') this.kit.addRelationship({ from: [R.table, rc[0]], to: [L.table, lc[0]] });
    else this.kit.addRelationship({ from: [L.table, lc[0]], to: [R.table, rc[0]], oneToOne: type === 'OneToOne' });
  }

  filters(m) {
    const out = [];
    for (const fs of m.presentation?.filtering_schemes || []) for (const f of fs.filters || []) {
      const rec = this.tables.get(f.table);
      const col = rec?.cols.get(f.column);
      if (!col) { this.kit.gap('visual', `filter ${f.name}: column ${f.column} not converted`); continue; }
      const b = { kind: 'column', table: rec.table, column: col, label: f.name, type: rec.types.get(f.column) };
      let saved = null;
      if (f.filter_type === 'list' || f.filter_type === 'checkbox' || f.filter_type === 'radio') {
        if (f.values?.length && !f.state_summary?.includeAllValues) saved = { binding: b, [f.selection_mode === 'Exclude' ? 'exclude' : 'include']: f.values.map(String), dataType: b.type };
      } else if (f.filter_type === 'range' && (f.low !== undefined || f.high !== undefined)) saved = { binding: b, range: { min: f.low, max: f.high }, dataType: b.type };
      else if (f.expression) this.kit.gap('visual', `filter ${f.name}: expression filter ${f.expression} not converted`);
      out.push({ b, saved, table: f.table, scheme: fs.name });
    }
    if (out.some((x) => x.saved)) this.warn('filtering-scheme selections become slicers; their saved values are applied in parity — set the slicers to them after the first refresh');
    return out;
  }

  // axis expression -> dimension / measure binding
  axis(a, rec, page, title) {
    const role = ROLE[String(a.axis_type || '').toLowerCase()];
    const expr = String(a.expression || '').trim();
    if (!expr || expr === '<>' || expr === '(Row Count)') return expr === '(Row Count)' ? this.rowCount(rec) : null;
    const label = expr.replace(/[[\]]/g, '');
    const isAgg = /^\s*(Sum|Avg|Count|UniqueCount|Min|Max|Median|StdDev|Var|First|Last|Percentile|Q1|Q3|CountBig)\s*\(/i.test(expr) || /\b(Sum|Avg|Count|UniqueCount|Min|Max|Median)\s*\(/i.test(expr);
    const ast = parseSql(spotfireToSql(expr), { refs: [/^\[([^\]]+)\]/] });
    if (isAgg) {
      const { dax } = toDax(ast, this.ctx(rec, 'measure'));
      this.measures ||= new Map();
      const key = `${rec.table}|${dax}`;
      if (!this.measures.has(key)) this.measures.set(key, this.kit.addMeasure(rec.table, { name: this.kit.measureNames.has(label.toLowerCase()) ? `${label} (${rec.table})` : label, dax, source: expr }));
      return { kind: 'measure', table: rec.table, measure: this.measures.get(key), label, role };
    }
    if (ast.t === 'ref') { const [r2, cn] = this.qualified(ast.name, rec); const c = r2.cols.get(cn); if (!c) throw new TranslationGap(`column ${ast.name} not in ${rec.table}`); return { kind: 'column', table: r2.table, column: c, label: cn, role, type: r2.types.get(cn) }; }
    // expression dimension (DateTrunc, Year, BinByDateTime …) -> calculated column
    this.dimCols ||= new Map();
    const key = `${rec.table}|${expr}`;
    if (!this.dimCols.has(key)) {
      const r = toDax(ast, this.ctx(rec, 'row'));
      this.dimCols.set(key, { col: this.kit.addCalcColumn(rec.table, { name: dimName(label), dax: r.dax, dataType: r.type === 'str' ? 'string' : r.type === 'date' ? 'dateTime' : r.type === 'int' ? 'int64' : 'double' }), type: r.type });
    }
    const d = this.dimCols.get(key);
    return { kind: 'column', table: rec.table, column: d.col, label, role, type: d.type };
  }

  rowCount(rec) {
    rec.rows ||= this.kit.addMeasure(rec.table, { name: `Row Count (${rec.table})`, dax: `COUNTROWS(${daxTable(rec.table)})` });
    return { kind: 'measure', table: rec.table, measure: rec.rows, label: 'Row Count', role: 'val' };
  }

  page(p, slicers) {
    const page = this.kit.page(p.name, { id: hid('page', p.source_id) });
    const tablesHere = new Set((p.visuals || []).map((v) => v.data_table_id));
    let k = 0;
    for (const s of slicers.filter((x) => tablesHere.has(x.table))) this.kit.visual(page, { kind: 'slicer', title: s.b.label, category: [s.b], dropdown: true, position: { x: 4 + (k++) * 318, y: 4, width: 310, height: 62 } });
    const top = k ? 70 : 0;
    for (const v of p.visuals || []) {
      const title = v.name || '';
      const vt = String(v.visual_type || '').toLowerCase();
      const L = v.layout?.status === 'available' ? v.layout : null;
      const pos = L ? { x: Math.round(L.x * 1280) + 4, y: Math.round(L.y * 720) + 4 + top, width: Math.max(80, Math.round(L.width * 1280) - 8), height: Math.max(60, Math.round(L.height * 720) - 8) } : null;
      if (vt === 'text area') { this.kit.visual(page, { kind: 'text', title: '', text: String(v.text || v.description || title).replace(/<[^>]+>/g, '').trim(), position: pos }); continue; }
      if (v.mod_id || vt === 'spotfire mod') { this.kit.gap('visual', `Spotfire mod ${title} (${v.mod_id || 'custom'}) not converted — pick a Power BI visual or custom visual`, { page: page.name, title }); continue; }
      const kind = VIS[vt];
      if (!kind) { this.kit.gap('visual', `${v.visual_type} not converted`, { page: page.name, title }); continue; }
      const rec = this.tables.get(v.data_table_id);
      if (!rec) { this.kit.gap('visual', `data table ${v.data_table_id} not converted`, { page: page.name, title }); continue; }
      const bs = [];
      for (const a of v.axes || []) {
        for (const part of expandAxis(a.expression)) {
          try { const b = this.axis({ ...a, expression: part }, rec, page, title); if (b) bs.push(b); } catch (e) { if (!(e instanceof TranslationGap)) throw e; this.kit.gap('visual', `${a.name}: ${e.message}`, { page: page.name, title, formula: a.expression }); }
        }
      }
      const vfs = [];
      for (const f of v.filters || []) {
        const vf = this.visualFilterOf(f, rec);
        if (vf?.gap) this.kit.gap('visual', `visual filter ${f.name || f.source_id}: ${vf.gap}`, { page: page.name, title });
        else if (vf) vfs.push(vf);
      }
      const dims = bs.filter((b) => b.kind === 'column'); const meas = bs.filter((b) => b.kind === 'measure');
      const cat = dims.filter((b) => b.role === 'cat'); const ser = dims.filter((b) => b.role === 'series'); const colD = dims.filter((b) => b.role === 'col');
      const spec = { title, kind, filters: vfs, parityFilters: slicers.filter((s) => s.saved && s.table === v.data_table_id).map((s) => s.saved), position: pos, sourceId: v.source_id };
      if (kind === 'card') spec.values = meas.slice(0, 1);
      else if (kind === 'table') { spec.category = dims; spec.values = meas; if (!meas.length) this.warn(`${title}: detail table -> table visual (identical rows collapse)`); }
      else if (kind === 'matrix') { spec.rows = [...cat, ...ser]; spec.columns = colD; spec.values = meas; }
      else if (kind === 'scatter') { spec.details = ser.length ? ser : cat; spec.x = meas.filter((m) => m.role === 'cat').concat(meas).slice(0, 1); spec.y = meas.slice(1, 2); spec.size = meas.filter((m) => m.role === 'size'); }
      else if (kind === 'pie' || kind === 'donut') { spec.category = [...ser, ...cat].slice(0, 1); spec.values = meas.slice(0, 1); }
      else if (kind === 'combo') { spec.category = cat.slice(0, 1); spec.y = meas.slice(0, 1); spec.y2 = meas.slice(1); spec.values = meas; }
      else { spec.category = cat.slice(0, 1); spec.series = ser.slice(0, 1); spec.values = meas; }
      if (kind === 'scatter') { spec.x = meas.slice(0, 1); spec.y = meas.slice(1, 2); }
      const out = this.kit.visual(page, spec);
      if (out) this.checks.set(out.id, { visual: v.source_id, table: rec.table });
    }
  }

  result(name) {
    const res = this.kit.result(name, { dataTables: this.tables.size, manifests: this.input.manifests.length });
    for (const v of res.parityPlan) v.spotfire = this.checks.get(v.visualId);
    return res;
  }
}

export async function convertSpotfire(inputs, opts = {}) {
  const input = loadSpotfire(inputs.map((p) => path.resolve(p)));
  const conv = new SpotfireConverter(input, opts);
  conv.pm = await import('../../../../lib/powerbi/mquery.mjs');
  conv.build();
  const name = opts.name || input.manifests[0]?.source?.name || 'Spotfire Migration';
  return { ...conv.result(name), input, conv };
}

export { daxCol };
