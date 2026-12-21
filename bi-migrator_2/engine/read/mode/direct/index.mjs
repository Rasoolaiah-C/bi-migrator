// Mode (report JSON) -> bi-summary.json, read directly: no Power BI model, no DAX in between.
//
//   const { summary, residue } = await modeDirectToSummary(input, { sources, dialect, name, extract });
//
//   loading   ATA's loader (read/mode/via-powerbi/vendor/mode.mjs loadReport, unchanged): the export / fixture shape
//             { report, queries, charts, filters, parameters } or the API shape with _embedded; query result CSVs
//             named <query token>.csv (or <query name>.csv) give the output columns of SELECT * and their types.
//             ATA's SELECT-list reader (vendor/powerbi/sqlreport.mjs selectOutputColumns) names the other columns.
//   queries   each query -> a table whose SQL is the query; Liquid `{{ p }}` -> ${param:p} where exact,
//             `{% form %}` blocks, report parameters and named report filters -> parameters (template.mjs)
//   charts    chart encodings -> metrics (plain aggregations over the query's columns, lowered to the neutral
//             language by looker-direct's lowerSql; SUM is Mode's default) and visuals; big number -> KPI,
//             pivot table -> pivot; a query with no chart shows its result grid as a table, as Mode does
//   report    one page per report, two charts to a row; report filters on a column -> page filters
// Python notebooks aren't converted (gaps). Anything without an exact neutral form is an unresolved item with a
// gap (residue[] for the fallback lane). `sources` maps Mode data source ids / names (or "*") to warehouses, the
// same file as ATA's --sources.
// `input`: a report .json, or a folder (an upload; searched recursively) holding report JSON(s) and result CSVs.

import fs from 'node:fs';
import path from 'node:path';
import { loadReport } from '../via-powerbi/vendor/mode.mjs';
import { selectOutputColumns, warehouseName } from '../../../lib/powerbi/sqlreport.mjs';
import { parseYaml } from '../../../lib/powerbi/yaml.mjs';
import { N, pretty, render, tidy, english } from '../../../summary/neutral.mjs';
import { SqlReader, filesUnder, neutralType, aggWord, gridPosition, opCondition, selectExprTypes } from './common.mjs';
import { bindTemplate, typeOfValue } from './template.mjs';

const CHART = {
  bar: 'column', column: 'column', 'horizontal bar': 'bar', 'stacked bar': 'stacked_column', 'horizontal stacked bar': 'stacked_bar', 'stacked horizontal bar': 'stacked_bar',
  line: 'line', area: 'area', 'stacked area': 'area', pie: 'pie', donut: 'donut', scatter: 'scatter', bubble: 'scatter', 'big number': 'kpi', 'big value': 'kpi',
  table: 'table', 'pivot table': 'pivot', pivot: 'pivot', 'line plus bar': 'combo', 'bar line': 'combo', 'bar plus line': 'combo', funnel: 'funnel', histogram: 'histogram', heatmap: 'heatmap',
};
const ADAPTER = { snowflake: 'snowflake', postgres: 'postgres', postgresql: 'postgres', redshift: 'redshift', bigquery: 'bigquery', mysql: 'mysql', sqlserver: 'sqlserver', databricks: 'databricks', oracle: 'oracle' };
const FORM = /\{%-?\s*form\s*-?%\}([\s\S]*?)\{%-?\s*endform\s*-?%\}/g;
const arr = (x) => (x === undefined || x === null ? [] : Array.isArray(x) ? x : [x]);

export function modeFiles(input) {
  if (!fs.existsSync(input)) throw new Error(`mode: ${input} not found`);
  if (!fs.statSync(input).isDirectory()) return [path.resolve(input)];
  const files = filesUnder(path.resolve(input)).filter((f) => /\.(json|csv)$/i.test(f));
  if (!files.some((f) => /\.json$/i.test(f))) throw new Error(`mode: no report .json under ${input}`);
  return files;
}

export async function modeDirectToSummary(input, { sources = {}, dialect, name: forcedName, extract } = {}) {
  const files = modeFiles(input);
  const data = loadReport(files);
  if (!data.reports.length) throw new Error(`mode: no Mode report JSON (report + queries, or the API shape) in ${input}`);
  const r = new ModeReader(data, { sources, dialect });
  for (const f of files.filter((x) => /\.json$/i.test(x))) r.notebooks(f);
  for (const rep of data.reports) r.report(rep);
  return r.summary({ name: forcedName || data.reports[0].name || 'Mode Migration', objectType: 'report', toolLabel: 'Mode', input: path.resolve(input), extract });
}

class ModeReader extends SqlReader {
  constructor(data, opts) { super('mode', opts); this.data = data; this.queries = new Map(); }

  // Mode notebooks (Python / R over the query results) aren't read
  notebooks(f) {
    let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return; }
    const nb = j.notebook || j.notebooks || j.report?.notebook || j._embedded?.notebook || j._embedded?.notebooks;
    const cells = arr(nb?.cells || nb?._embedded?.cells || nb).filter((c) => c && typeof c === 'object');
    if (nb) this.gap(`notebook:${path.basename(f)}`, `The report's Python notebook${cells.length ? ` (${cells.length} cell(s))` : ''} isn't converted: its code and the charts it draws have no neutral form.`, 'degraded', 'Rebuild the notebook logic as SQL in the query, or as calculated fields / metrics in the target.');
  }

  // every parameter the report defines: report parameters, named report filters, {% form %} blocks in the queries
  paramDefs(rep) {
    if (rep.$params) return rep.$params;
    const defs = new Map();
    const add = (name, o, src) => {
      if (!name || defs.has(name)) return;
      const def = o.default ?? o.default_value ?? o.value ?? o.defaultValue;
      const opts = Array.isArray(o.options) ? o.options : Array.isArray(o.options?.values) ? o.options.values : Array.isArray(o.values) ? o.values : null;
      const multi = /multi/i.test(String(o.type || o.input_type || '')) || Array.isArray(def);
      const type = typeOfValue(def ?? opts?.[0], o.type || o.input_type);
      const conv = (v) => (type === 'number' && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : v);
      defs.set(name, { name, label: o.label || o.title, type, multi, def: Array.isArray(def) ? def.map(conv) : def === undefined ? undefined : conv(def), allowed: opts?.length && opts.every((v) => typeof v !== 'object') ? { kind: 'list', values: opts.map(conv) } : (o.min !== undefined || o.max !== undefined) ? { kind: 'range', ...(o.min !== undefined ? { min: Number(o.min) } : {}), ...(o.max !== undefined ? { max: Number(o.max) } : {}) } : { kind: 'any' }, src });
    };
    for (const p of rep.params || []) add(p.name, p, 'report parameter');
    for (const f of rep.filters || []) if (f.name && !(f.column || f.field)) add(f.name, f, 'report filter');
    for (const q of rep.queries || []) {
      for (const m of String(q.raw_query || '').matchAll(FORM)) {
        let y; try { y = parseYaml(m[1]); } catch (e) { this.gap(`query:${q.token}`, `Query ${q.name || q.token}: its {% form %} block doesn't parse (${e.message}).`, 'degraded'); continue; }
        for (const [n, o] of Object.entries(y || {})) add(n, o && typeof o === 'object' ? o : { default: o }, `{% form %} in ${q.name || q.token}`);
      }
    }
    rep.$params = defs;
    return defs;
  }

  param(rep, name) {
    const d = this.paramDefs(rep).get(name);
    if (!d) return null;
    if (!d.summary) d.summary = this.addParameter({ name: d.name, label: d.label, type: d.type, def: d.def, allowed: d.allowed, multi: d.multi, sourceRef: `${rep.token || rep.name}:${d.name}` });
    return { name: d.summary.name, type: d.type, def: d.def, multi: d.multi };
  }

  query(rep, q, chartCols = []) {
    if (this.queries.has(q.token)) return this.queries.get(q.token);
    const name = q.name || q.token;
    const c = this.connection([q.data_source_id, q.data_source_name, q.data_source_token], 'Mode data source', ADAPTER);
    const dialect = String(this.dialectOpt || c?.dialect || '').toLowerCase();
    const body = String(q.raw_query || '').replace(FORM, '');
    const b = bindTemplate(body, { style: 'mode', param: (n) => this.param(rep, n) });
    const sql = b.sql.trim().replace(/;\s*$/, '');
    // output columns: declared > result CSV > the SELECT list > the columns the charts name
    const res = this.data.results.get(q.token) || this.data.results.get(q.name);
    let columns; let partial = false;
    if (q.columns?.length) columns = q.columns.map((x) => (typeof x === 'string' ? { name: x } : { name: x.name, declared: x.type }));
    else if (res?.length) columns = Object.keys(res[0]).map((n) => ({ name: n }));
    else {
      const sel = selectOutputColumns(b.raw ? body : sql);
      if (sel) columns = sel.map((x) => ({ name: warehouseName(x, dialect) }));
      else if (chartCols.length) { columns = [...new Set(chartCols)].map((n) => ({ name: n })); partial = true; }
    }
    if (!columns) {
      this.gap(`table:${name}`, `Query "${name}": its output columns are unknown (SELECT *), so it isn't migrated.`, 'degraded', 'Export the query results as <query token>.csv next to the report, or list the columns in the SELECT.');
      this.queries.set(q.token, null);
      return null;
    }
    const sample = (n) => (res || []).slice(0, 200).map((r) => r[n]);
    const exprT = res?.length ? {} : selectExprTypes(sql);
    const cols = columns.map((x) => { const t0 = neutralType(x.name, x.declared, sample(x.name)); return { name: x.name, type: !x.declared && exprOf(exprT, x.name) ? exprOf(exprT, x.name) : t0 }; });
    const en = `${name}: the Mode query "${name}"${dialect ? ` (${dialect} SQL)` : ''}, one row per result row${b.used.length ? `; it reads ${b.used.map((p) => `\${param:${p}}`).join(', ')}` : ''}.`;
    const t = this.addTable({ name, sql: b.raw ? body.trim() : sql, columns: cols, ds: c?.ds, english: en, sourceRef: q.token || name });
    t.query = q;
    for (const p of b.used) this.parameters.find((x) => x.name === p)?.used_by.push(t.name);
    for (const f of b.fixed) this.gap(`table:${t.name}`, `Query "${name}": {{ ${f.name} }} is fixed at its default (${JSON.stringify(this.paramDefs(rep).get(f.name)?.def)}) because ${f.why}; in Mode people could change it.`, 'degraded', 'Rewrite the SQL so the parameter is a whole value, then bind it to the parameter in the target.');
    for (const pr of b.problems) this.gap(`table:${t.name}`, `Query "${name}": ${pr}; the SQL is kept as written and won't run in the target until it's rewritten.`, b.raw ? 'blocker' : 'degraded', 'Rewrite the templated part as plain SQL with ${param:...} values.');
    if (partial) this.gap(`table:${t.name}`, `Query "${name}" selects * and no result CSV came with it: the table lists only the ${cols.length} column(s) its charts use.`, 'cosmetic', 'Export the query results as <query token>.csv next to the report to list every column.');
    if (!dialect) this.note(`Query "${name}": the warehouse dialect isn't known; the output column names are taken as written.`);
    this.queries.set(q.token, t);
    return t;
  }

  // column names a query's charts read (for SELECT * with no result CSV)
  chartColumns(rep, token) {
    const out = [];
    for (const ch of rep.charts.filter((c) => c.query_token === token)) {
      const v = ch.view || {};
      for (const x of [...arr(v.x ?? v.xAxis ?? v.category ?? v.rows), ...arr(v.color ?? v.series ?? v.group ?? v.columns), ...arr(v.y ?? v.yAxis ?? v.values ?? v.field)]) {
        const n = typeof x === 'object' ? x.column || x.name : x;
        if (n && n !== '*') out.push(String(n));
      }
    }
    for (const f of rep.filters || []) if ((f.column || f.field) && (f.query_token || f.query) === token) out.push(String(f.column || f.field));
    return out;
  }

  report(rep) {
    const page = this.page(rep.name || rep.token || 'Mode report', rep.token || rep.name);
    this.paramDefs(rep);
    for (const d of this.paramDefs(rep).values()) this.param(rep, d.name);
    const qs = new Map(rep.queries.map((q) => [q.token, q]));
    for (const q of rep.queries) this.query(rep, q, this.chartColumns(rep, q.token));
    let i = 0;
    for (const ch of rep.charts) {
      const q = qs.get(ch.query_token);
      const v = ch.view || {};
      const title = v.chartTitle || ch.title || ch.name || q?.name || '';
      const type = String(v.selectedChart || ch.chart_type || ch.type || 'table').toLowerCase();
      const where = `${page.name}${title ? ` / ${title}` : ''}`;
      if (/notebook|python|^r$/.test(type)) { this.gap(`visual:${ch.token}`, `${where}: a notebook chart (${type}) isn't converted.`, 'degraded', 'Rebuild it from the query in the target.'); continue; }
      if (!q) { this.gap(`visual:${ch.token}`, `${where}: the chart's query ${ch.query_token} isn't in the report.`, 'degraded'); continue; }
      const t = this.queries.get(q.token);
      if (!t) { this.gap(`visual:${ch.token}`, `${where}: its query "${q.name || q.token}" isn't migrated, so the chart isn't either.`, 'degraded'); continue; }
      let kind = CHART[type];
      if (!kind) { kind = 'table'; this.gap(`visual:${ch.token}`, `${where}: Mode chart type "${v.selectedChart || type}" is shown as a table.`, 'cosmetic', 'Pick the closest visual in the target.'); }
      const col = (n) => { const r = this.colOf(t, n); if (!r) this.gap(`visual:${ch.token}`, `${where}: column ${n} isn't in query "${q.name || q.token}"; it isn't shown.`, 'degraded'); return r ? `${t.name}.${r}` : null; };
      const meas = (n, agg) => {
        if (n === '*') return this.aggMetric(t, '*', 'rows', { sourceRef: `${ch.token}:*` });
        const r = this.colOf(t, n);
        if (!r) { col(n); return null; }
        let a = aggWord(agg); let note;
        if (!a) { a = 'sum'; if (kind === 'kpi') note = 'Mode\'s big number shows the column\'s value; the summary sums it (the same for a one-row result)'; }
        if (a === 'none') { a = 'sum'; note = 'Mode plots these values without aggregating them; the summary sums them per category (the same when each category has one row)'; }
        if (a === 'rows') return this.aggMetric(t, '*', 'rows', { sourceRef: `${ch.token}:${n}` });
        return this.aggMetric(t, r, a, { note, sourceRef: `${ch.token}:${n}` });
      };
      const name = (x) => (typeof x === 'object' ? x.column || x.name : x);
      const ys = arr(v.y ?? v.yAxis ?? v.values ?? v.field).map((y) => (typeof y === 'object' ? meas(y.column || y.name, y.aggregate || y.aggregation || y.agg) : meas(y, v.aggregate || v.aggregation))).filter(Boolean);
      const xs = arr(v.x ?? v.xAxis ?? v.category ?? v.rows).map((x) => col(name(x))).filter(Boolean);
      const color = arr(v.color ?? v.series ?? v.group ?? v.columns).map((x) => col(name(x))).filter(Boolean);
      const fields = {}; const format = {};
      switch (kind) {
        case 'kpi':
          fields.values = ys.slice(0, 1);
          if (ys.length > 1) this.note(`${where}: a big number with ${ys.length} values shows the first.`);
          if (v.comparison || v.compare || v.trend) this.gap(`visual:${ch.token}`, `${where}: the big number's comparison isn't carried over.`, 'cosmetic', 'Add the comparison in the target.');
          break;
        case 'table':
          fields.values = ys.length || xs.length ? [...xs, ...color, ...ys] : t.cols.map((c) => `${t.name}.${c.name}`);
          if (!ys.length && !xs.length) this.note(`${where}: a table of the raw result rows; targets that group by every column show identical rows once.`);
          break;
        case 'pivot': fields.rows = xs; fields.columns = color; fields.values = ys; break;
        case 'scatter': {
          fields.detail = color.length ? color : xs.filter((d) => t.cols.find((c) => `${t.name}.${c.name}` === d)?.type === 'text');
          if (ys.length > 1) { fields.x = ys.slice(0, 1); fields.y = ys.slice(1, 2); } else fields.y = ys;
          break;
        }
        case 'histogram':
          fields.x = xs.length ? xs : ys.length ? [] : [];
          fields.y = [this.aggMetric(t, '*', 'rows', { sourceRef: `${ch.token}:*` })];
          this.gap(`visual:${ch.token}`, `${where}: Mode bins the histogram's values; the summary counts rows per value and leaves the bin size to the target.`, 'cosmetic', 'Set the bin size in the target.');
          break;
        case 'pie': case 'donut': case 'funnel': fields.x = [...xs, ...color]; fields.y = ys; break;
        default: fields.x = xs; fields.y = ys; fields.color = color;
      }
      if (type === 'stacked area') format.stacked = true;
      if (/percent|100%/.test(String(v.stacking || v.stackType || ''))) format.percent = true;
      const vis = this.addVisual(page, { key: ch.token || title, title, kind, fields, format, position: gridPosition(i), sourceRef: ch.token });
      if (vis) i++;
    }
    // a query with no chart: Mode shows its result grid in the report
    const charted = new Set(rep.charts.map((c) => c.query_token));
    for (const q of rep.queries.filter((x) => !charted.has(x.token))) {
      const t = this.queries.get(q.token);
      if (!t || !t.cols.length) continue;
      const vis = this.addVisual(page, { key: `${q.token}-grid`, title: q.name || 'Query results', kind: 'table', fields: { values: t.cols.map((c) => `${t.name}.${c.name}`) }, position: gridPosition(i), sourceRef: q.token });
      if (vis) { i++; this.note(`${page.name} / ${q.name || q.token}: the query has no chart, so its result grid is a table (targets that group by every column show identical rows once).`); }
    }
    this.reportFilters(rep, page);
  }

  // report filters on a query column -> page filters on the charts over that query
  reportFilters(rep, page) {
    for (const f of rep.filters || []) {
      const colName = f.column || f.field;
      if (!colName) continue;
      const fid = `f-${page.id}-${String(f.name || colName).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
      const t = this.queries.get(f.query_token || f.query) || [...this.queries.values()].find((x) => x && this.colOf(x, colName));
      const c = t && this.colOf(t, colName);
      if (!c) { this.gap(`filter:${fid}`, `${page.name}: report filter "${f.name || colName}" (${colName}) isn't on a migrated query column.`, 'degraded'); continue; }
      const field = `${t.name}.${c}`;
      const type = t.cols.find((x) => x.name === c).type;
      const applies = page.visuals.filter((v) => Object.values(v.fields).flat().some((r) => r.startsWith(`${t.name}.`) || this.metrics.find((m) => `metric:${m.name}` === r)?.home_table === t.name)).map((v) => v.id);
      const vals = arr(f.values ?? f.default ?? f.default_value);
      const control = { kind: type === 'date' || type === 'timestamp' ? 'date_range' : type === 'number' || type === 'integer' ? 'range' : /single/i.test(String(f.type || '')) ? 'single_select' : 'multi_select', ...(vals.length && !(type === 'date' || type === 'timestamp') ? { default: vals.map(String) } : {}) };
      const cond = f.operator ? opCondition(N.ref(field), f.operator, vals, type) : null;
      if (cond === undefined) this.gap(`filter:${fid}`, `${page.name}: report filter "${f.name || colName}" (${f.operator} ${vals.join(', ')}) has no exact neutral form; it is a control with no preset condition.`, 'cosmetic');
      this.filters.push({ id: fid, scope: 'page', applies_to: applies.length ? applies : [page.id], field, english: cond ? `${pretty(c)}: ${english(cond)}; people can change it.` : `People can filter ${pretty(c)}.`, condition: cond ? renderCond(cond) : null, control, source_ref: `${rep.token}:${f.name || colName}` });
    }
  }
}

const renderCond = (c) => tidy(render(c));
const exprOf = (m, n) => m[n] ?? Object.entries(m).find(([k]) => k.toLowerCase() === String(n).toLowerCase())?.[1];
