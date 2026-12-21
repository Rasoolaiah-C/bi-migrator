// Mode report (SQL queries + charts) -> Power BI model + report.
//
// Each query becomes an import table whose Power Query is the query's SQL (native query on
// the mapped data source); each chart becomes a visual over that table with explicit
// aggregate measures (Mode charts aggregate their values, SUM by default); report
// filters / Liquid parameters are substituted with their defaults (warning) or reported.

import fs from 'node:fs';
import path from 'node:path';
import { PbiKit, hid, daxTable } from '../../../../lib/powerbi/kit.mjs';
import { selectOutputColumns, warehouseName, inferType, addQueryTable, aggKey } from '../../../../lib/powerbi/sqlreport.mjs';
import { parseCsv } from '../../../../lib/powerbi/parity.mjs';

const CHART = {
  bar: 'column', 'horizontal bar': 'bar', 'stacked bar': 'column', line: 'line', area: 'area', 'stacked area': 'area', pie: 'pie', donut: 'donut',
  scatter: 'scatter', 'big number': 'card', table: 'table', 'pivot table': 'matrix', 'line plus bar': 'combo', 'bar line': 'combo', funnel: 'funnel', histogram: 'column',
};
const ADAPTER = { snowflake: 'snowflake', postgres: 'postgres', postgresql: 'postgres', redshift: 'redshift', bigquery: 'bigquery', mysql: 'mysql', sqlserver: 'sqlserver', databricks: 'databricks', oracle: 'oracle', presto: null, athena: null, trino: null };
const arr = (x) => (x === undefined || x === null ? [] : Array.isArray(x) ? x : [x]);

// report JSON: { report, queries, charts, filters } (export / fixture) or the API shape with _embedded
export function loadReport(inputs) {
  const files = inputs.flatMap((p) => { const st = fs.statSync(p); return st.isDirectory() ? fs.readdirSync(p).map((f) => path.join(p, f)) : [p]; });
  const reports = []; const results = new Map();
  for (const f of files) {
    if (/\.csv$/i.test(f)) { results.set(path.basename(f, '.csv'), parseCsv(fs.readFileSync(f, 'utf8'))); continue; }
    if (!/\.json$/i.test(f)) continue;
    let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    if (j.report && j.queries) reports.push({ ...j.report, queries: j.queries, charts: j.charts || j.queries.flatMap((q) => (q.charts || []).map((c) => ({ ...c, query_token: q.token }))), filters: j.filters || [], params: j.parameters || j.report.parameters || [] });
    else if (j._embedded?.queries) {
      const qs = j._embedded.queries._embedded?.queries || [];
      reports.push({ token: j.token, name: j.name, queries: qs, charts: qs.flatMap((q) => (q._embedded?.charts?._embedded?.charts || q.charts || []).map((c) => ({ ...c, query_token: q.token }))), filters: [], params: [] });
    }
  }
  return { reports, results };
}

export class ModeConverter {
  constructor(input, { sources = {}, dialect } = {}) {
    this.input = input;
    this.kit = new PbiKit('mode-to-powerbi');
    this.sources = sources;
    this.dialectOpt = dialect;
    this.queries = new Map();
    this.charts = new Map(); // visualId -> source chart spec
  }
  warn(m) { this.kit.warn(m); }

  connFor(q) {
    const pick = this.sources[q.data_source_id] || this.sources[q.data_source_name] || this.sources['*'];
    if (!pick) { this.kit.gapOnce(`conn:${q.data_source_id}`, 'connection', `Mode data source ${q.data_source_id}: pass --sources with { "${q.data_source_id}": { "class": "snowflake", "server": "...", "warehouse": "...", "dbname": "..." } }`); return null; }
    const conn = { ...pick, class: pick.class || ADAPTER[String(pick.adapter || '').toLowerCase()] };
    if (!conn.class) { this.kit.gapOnce(`cls:${q.data_source_id}`, 'connection', `data source ${q.data_source_id} (${pick.adapter}) has no Power Query template — land the data or set "class"`); return null; }
    if (!conn.server) { this.kit.gapOnce(`srv:${q.data_source_id}`, 'connection', `data source ${q.data_source_id}: no server in --sources`); conn.server = '<server>'; }
    if (!conn.dbname && ['snowflake', 'postgres', 'redshift', 'sqlserver', 'mysql'].includes(conn.class)) { this.kit.gapOnce(`db:${q.data_source_id}`, 'connection', `data source ${q.data_source_id}: add "dbname" to --sources`); conn.dbname = '<DATABASE>'; }
    return conn;
  }

  // Liquid {{ param }} -> default value
  liquid(sql, rep) {
    const params = new Map();
    for (const p of [...rep.params, ...rep.filters]) if (p.name) params.set(p.name, p.default ?? p.default_value ?? p.value);
    let gap = null;
    const out = String(sql).replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (m, n) => {
      if (!params.has(n) || params.get(n) === undefined) { gap = n; return m; }
      this.warn(`query SQL parameter {{ ${n} }} replaced with its default '${params.get(n)}' — add a Power Query parameter if users change it`);
      return String(params.get(n));
    });
    if (gap || /\{%/.test(out)) return { gap: `Liquid template ${gap ? `{{ ${gap} }} has no default` : '{% %} block'} — rewrite the SQL with a fixed value or a Power Query parameter` };
    return { sql: out };
  }

  query(rep, q) {
    if (this.queries.has(q.token)) return this.queries.get(q.token);
    const conn = this.connFor(q);
    const dialect = this.dialectOpt || conn?.class || 'snowflake';
    const lq = this.liquid(q.raw_query || '', rep);
    let columns;
    const res = this.input.results.get(q.token) || this.input.results.get(q.name);
    if (q.columns?.length) columns = q.columns.map((c) => (typeof c === 'string' ? { name: c } : { name: c.name, type: c.type }));
    else if (res?.length) columns = Object.keys(res[0]).map((name) => ({ name }));
    else {
      const sel = selectOutputColumns(lq.sql || q.raw_query);
      if (sel) columns = sel.map((c) => ({ name: warehouseName(c, dialect) }));
    }
    const name = q.name || q.token;
    if (!columns) { this.kit.gap('model', `query '${name}': output columns unknown (SELECT *) — export the query results CSV next to the report (<query token>.csv)`, { table: name, formula: q.raw_query }); this.queries.set(q.token, null); return null; }
    const typed = columns.map((c) => ({ name: c.name, dataType: c.type ? mapType(c.type) : inferType(c.name, (res || []).slice(0, 200).map((r) => r[c.name])) }));
    let rel = { sql: lq.sql };
    if (lq.gap) { this.kit.gap('calc', `query '${name}': ${lq.gap}`, { table: name, formula: q.raw_query }); rel = { sql: q.raw_query }; }
    const t = addQueryTable(this.kit, { name, conn, sql: rel.sql, columns: typed });
    const out = { ...t, dialect, types: new Map(typed.map((c) => [c.name, c.dataType])), resolve: (c) => resolveCol(columns, c) };
    this.queries.set(q.token, out);
    return out;
  }

  build() {
    for (const rep of this.input.reports) this.report(rep);
    if (!this.input.reports.length) this.kit.gap('report', 'no Mode report JSON in the input');
    return this;
  }

  report(rep) {
    const page = this.kit.page(rep.name || rep.token, { id: hid('page', rep.token || rep.name) });
    const qs = new Map(rep.queries.map((q) => [q.token, q]));
    for (const q of rep.queries) this.query(rep, q);
    for (const c of rep.charts) {
      const q = qs.get(c.query_token);
      const t = q && this.query(rep, q);
      const v = c.view || {};
      const title = v.chartTitle || c.title || c.name || q?.name || '';
      if (!t) { if (q) this.kit.gap('visual', 'chart over a query that did not convert', { page: page.name, title }); continue; }
      const type = String(v.selectedChart || c.chart_type || 'table').toLowerCase();
      let kind = CHART[type];
      if (!kind) { this.kit.gap('visual', `Mode chart type '${v.selectedChart}' not converted (rendered as a table)`, { page: page.name, title }); kind = 'table'; }
      if (type === 'histogram') this.warn(`${title}: histogram -> column chart over the raw values (bin the column in Power Query)`);
      const col = (name) => { const r = t.resolve(name); if (!r) { this.kit.gap('visual', `column ${name} not in query '${q.name}'`, { page: page.name, title }); return null; } return r; };
      const dimB = (n) => { const r = col(n); return r && { kind: 'column', table: t.table, column: t.cols.get(r), label: r, sourceField: r }; };
      const measB = (n, agg) => {
        const a = aggKey(agg || 'sum');
        if (n === '*' || a === 'rows') { const m = this.kit.addMeasure(t.table, { name: `Count of rows (${t.table})`.slice(0, 100), dax: `COUNTROWS(${daxTable(t.table)})` }); return { kind: 'measure', table: t.table, measure: m, label: m, src: { col: '*', agg: 'rows', as: m } }; }
        const r = col(n); if (!r) return null;
        const ak = a === 'none' ? 'sum' : a || 'sum';
        const base = `${{ sum: 'Sum of', avg: 'Average of', min: 'Min of', max: 'Max of', count: 'Count of', countd: 'Distinct count of', median: 'Median of' }[ak]} ${r}`;
        const m = this.kit.aggMeasure(t.table, t.cols.get(r), ak, { name: this.kit.measureNames.has(base.toLowerCase()) ? `${base} (${t.table})` : base });
        if (a === 'none') this.warn(`${title}: un-aggregated values -> SUM per category`);
        return { kind: 'measure', table: t.table, measure: m, label: m, src: { col: r, agg: a === 'none' ? 'sum' : a || 'sum', as: m } };
      };
      const ys = arr(v.y ?? v.yAxis ?? v.values ?? v.field).map((y) => (typeof y === 'object' ? measB(y.column || y.name, y.aggregate || y.aggregation) : measB(y, v.aggregate || v.aggregation))).filter(Boolean);
      const xs = arr(v.x ?? v.xAxis ?? v.category ?? v.rows).map((x) => dimB(typeof x === 'object' ? x.column || x.name : x)).filter(Boolean);
      const color = arr(v.color ?? v.series ?? v.group ?? v.columns).map((x) => dimB(typeof x === 'object' ? x.column || x.name : x)).filter(Boolean);
      const spec = { title, kind, sourceId: c.token };
      if (kind === 'card') spec.values = ys.slice(0, 1);
      else if (kind === 'table') {
        if (!ys.length && !xs.length) { // Mode table: every column, raw rows
          spec.category = [...t.cols.keys()].map((n) => ({ kind: 'column', table: t.table, column: t.cols.get(n), label: n }));
          this.warn(`${title}: raw-row table -> Power BI table (identical rows collapse into one; add an index column if that matters)`);
        } else { spec.category = xs; spec.values = ys; }
      } else if (kind === 'matrix') { spec.rows = xs; spec.columns = color; spec.values = ys; }
      else if (kind === 'scatter') { spec.details = color.length ? color : xs.filter((x) => t.types.get(x.label) === 'string'); spec.x = ys.slice(0, 1); spec.y = ys.slice(1, 2); if (!spec.y.length) { spec.x = []; spec.y = ys.slice(0, 1); } }
      else if (kind === 'combo') { spec.category = xs; spec.y = ys.slice(0, 1); spec.y2 = ys.slice(1); spec.values = ys; }
      else { spec.category = xs; spec.series = color; spec.values = ys; spec.stacked = /stacked/.test(type); }
      const vis = this.kit.visual(page, spec);
      if (vis) this.charts.set(vis.id, { query: q.token, queryName: q.name, dims: [...xs, ...color].map((d) => ({ col: d.label, as: d.label })), measures: ys.map((y) => y.src) });
    }
    // a query with no chart: Mode shows its result grid in the report, so a table visual stands in
    const charted = new Set(rep.charts.map((c) => c.query_token));
    for (const q of rep.queries.filter((x) => !charted.has(x.token))) {
      const t = this.query(rep, q);
      if (!t || !t.cols.size) continue;
      const title = q.name || 'Query results';
      this.kit.visual(page, { title, kind: 'table', sourceId: q.token, category: [...t.cols.keys()].map((n) => ({ kind: 'column', table: t.table, column: t.cols.get(n), label: n })) });
      this.warn(`${title}: the query has no chart, so its result grid became a Power BI table (identical rows collapse into one; add an index column if that matters)`);
    }
  }

  result(name) {
    const res = this.kit.result(name, { queries: this.queries.size, charts: this.charts.size });
    for (const v of res.parityPlan) v.mode = this.charts.get(v.visualId);
    return res;
  }
}

function resolveCol(columns, name) {
  const n = String(name ?? '');
  const hit = columns.find((c) => c.name === n) || columns.find((c) => c.name.toLowerCase() === n.toLowerCase());
  return hit?.name;
}

function mapType(t) {
  const s = String(t).toLowerCase();
  if (/int/.test(s)) return 'int64';
  if (/(float|double|number|numeric|decimal|real)/.test(s)) return 'double';
  if (/(date|time)/.test(s)) return 'dateTime';
  if (/bool/.test(s)) return 'boolean';
  return 'string';
}

export async function convertMode(inputs, opts = {}) {
  const input = loadReport(inputs.map((p) => path.resolve(p)));
  const conv = new ModeConverter(input, opts).build();
  const name = opts.name || input.reports[0]?.name || 'Mode Migration';
  return { ...conv.result(name), input, conv };
}
