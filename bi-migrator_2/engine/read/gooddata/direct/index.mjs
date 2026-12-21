// GoodData Cloud / .CN declarative workspace layout (LDM + MAQL metrics + insights + dashboards) -> bi-summary.json,
// directly: no Power BI model in between.
//
//   const { summary, residue } = await gooddataDirectToSummary(input, { sources, name, extract, dialect });
//
//   export files --loadWorkspace (ATA's, unchanged)--> LDM / metrics / insights / dashboards --maql.mjs + lower.mjs + this file--> neutral
//
// - datasets -> tables (a data-source table or a SQL dataset); attributes, labels and facts -> columns (named after their
//   GoodData titles; a fact named like a metric gets " (fact)"), reference columns -> hidden key columns;
// - references -> relationships (several source columns -> a multi-column relationship; multivalue -> many_to_many);
//   date-instance references -> date columns, and each date granularity a visual or metric uses -> a calculated field
//   ("Date - Month/Year" = DATE_TRUNC('month', …));
// - MAQL metrics -> metrics (lower.mjs: WHERE -> filters, BY ALL -> ignore_filters_on, BY -> fixed grain,
//   FOR PREVIOUS -> time_intelligence, nested SELECT with its own clauses -> hidden helper metrics);
// - dashboards -> pages (layout sections on GoodData's 12-column grid), insights -> visuals (buckets -> fields, insight
//   filters -> visual filters, sort items -> sort, ranking filter -> top N), measure filters / arithmetic / same-period-
//   last-year measures -> metrics, dashboard filters -> filter controls, rich text -> text, drills -> interactions.
// Every metric keeps its MAQL as source_expression ('maql'). Whatever has no exact neutral form is an unresolved item with
// a gap (residue[] for the fallback lane) or a gap. `sources` maps GoodData data source ids (or '*') to warehouses, as
// ATA's --sources.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadWorkspace } from '../via-powerbi/vendor/gooddata.mjs';
import { N, Residue, render, tidy, english, pretty, refsIn, structureEnglish } from '../../../summary/neutral.mjs';
import { parseMaql, maqlText } from './maql.mjs';
import { lowerMetric, TRUNC, CYCLIC } from './lower.mjs';

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';
const hash = (...p) => createHash('sha1').update(p.join('|')).digest('hex').slice(0, 8);
const lc = (s) => String(s ?? '').toLowerCase();

const TYPE = { STRING: 'text', TEXT: 'text', INT: 'integer', INTEGER: 'integer', NUMERIC: 'number', NUMBER: 'number', DOUBLE: 'number', DATE: 'date', TIMESTAMP: 'timestamp', TIMESTAMP_TZ: 'timestamp', BOOLEAN: 'boolean' };
const GRAN = /^(.+)\.(minute|hour|day|week|month|quarter|year|minuteOfHour|hourOfDay|dayOfWeek|dayOfMonth|dayOfYear|weekOfYear|monthOfYear|quarterOfYear)$/;
const GRAN_TITLE = { minute: 'Minute', hour: 'Hour', day: 'Date', week: 'Week/Year', month: 'Month/Year', quarter: 'Quarter/Year', year: 'Year', minuteOfHour: 'Minute of Hour', hourOfDay: 'Hour of Day', dayOfWeek: 'Day of Week', dayOfMonth: 'Day of Month', dayOfYear: 'Day of Year', weekOfYear: 'Week of Year', monthOfYear: 'Month of Year', quarterOfYear: 'Quarter of Year' };
// GDC.time.<x> -> neutral date unit
const UNIT = { year: 'year', quarter: 'quarter', month: 'month', week: 'week', week_us: 'week', week_in_year: 'week', date: 'day', day: 'day', hour: 'hour', minute: 'minute' };
const AGG_FN = { sum: ['SUM', 'Sum of'], avg: ['AVG', 'Avg'], min: ['MIN', 'Min'], max: ['MAX', 'Max'], median: ['MEDIAN', 'Median'], count: ['COUNT_DISTINCT', 'Count of'], approximate_count: ['COUNT_DISTINCT', 'Count of'], runsum: null };
const KIND_EN = { kpi: 'KPI', column: 'Column chart', bar: 'Bar chart', stacked_column: 'Stacked column chart', stacked_bar: 'Stacked bar chart', line: 'Line chart', area: 'Area chart', pie: 'Pie chart', donut: 'Donut chart', table: 'Table', pivot: 'Pivot table', scatter: 'Scatter plot', bubble: 'Bubble chart', map_point: 'Map', map_filled: 'Filled map', waterfall: 'Waterfall', funnel: 'Funnel', treemap: 'Treemap', heatmap: 'Heat map', combo: 'Combo chart' };
const EXPORT = /\.json$/i;

// ------------------------------------------------------------------ entry point

export async function gooddataDirectToSummary(input, { sources = {}, name: forcedName, extract, dialect } = {}) {
  const inputs = exportInputs(path.resolve(input));
  const ws = loadWorkspace(inputs);
  if (!ws.datasets.length && !ws.metrics.length && !ws.insights.length && !ws.dashboards.length) throw new Error(`gooddata: no GoodData declarative layout (ldm / analytics) in ${input}`);
  const r = new Reader(ws, loadExtras(inputs), { sources: sources || {}, dialect });
  r.build();
  const name = forcedName || ws.dashboards[0]?.title || 'GoodData Migration';
  return r.summary(name, path.resolve(input), extract);
}

// the export paths under `input`: itself when it is a file or holds export files, else every folder below it that does
export function exportInputs(input) {
  if (!fs.statSync(input).isDirectory()) return [input];
  const has = (d) => fs.readdirSync(d).some((f) => EXPORT.test(f) && fs.statSync(path.join(d, f)).isFile());
  if (has(input)) return [input];
  const dirs = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) { const p = path.join(d, e.name); if (has(p)) dirs.push(p); walk(p); } };
  walk(input);
  if (!dirs.length) throw new Error(`gooddata: no export files (${EXPORT}) under ${input}`);
  return dirs;
}

// what ATA's loadWorkspace leaves out, read from the same files (only to report it)
function loadExtras(inputs) {
  const files = inputs.flatMap((p) => (fs.statSync(p).isDirectory() ? fs.readdirSync(p).map((f) => path.join(p, f)) : [p])).filter((f) => EXPORT.test(f));
  const ex = { parameters: [], attributeHierarchies: [], dashboardPlugins: [], exportDefinitions: [], userDataFilters: [], workspaceDataFilters: [] };
  for (const f of files) {
    let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    const an = j.analytics || j.analyticsModel?.analytics || {};
    for (const k of ['parameters', 'attributeHierarchies', 'dashboardPlugins', 'exportDefinitions']) ex[k].push(...(an[k] || []));
    ex.userDataFilters.push(...(j.userDataFilters || []));
    ex.workspaceDataFilters.push(...(j.workspaceDataFilters || j.ldm?.workspaceDataFilters || []));
  }
  return ex;
}

// ------------------------------------------------------------------ the reader

export class Reader {
  constructor(ws, extras, { sources, dialect }) {
    this.ws = ws; this.extras = extras; this.sources = sources; this.dialect = dialect;
    this.gaps = []; this.notes = []; this.residue = []; this.openQuestions = [];
    this.tables = []; this.calcFields = []; this.metrics = []; this.relationships = []; this.filters = []; this.pages = [];
    this.parity = []; this.dataSources = []; this.dsKey = new Map(); this.interactions = [];
    this.recs = new Map();     // dataset id -> { name, cols: Map(sourceColumn -> column), columns, d }
    this.attrs = new Map();    // attribute / label id -> { table, column, type, title }
    this.facts = new Map();    // fact id -> { table, column, title }
    this.dates = new Map();    // date instance id -> [{ table, column, type }]
    this.mstate = new Map();   // metric id -> { name, unresolved } (null while in progress)
    this.metricNames = new Set(); this.metricKey = new Map(); this.buckets = new Map(); this.tableNames = new Set();
    this.homeHint = null;
    this.metricTitles = new Set(ws.metrics.map((m) => lc(m.title || m.id)));
  }

  gap(item, text, severity = 'degraded', suggestion) { if (!this.gaps.some((g) => g.item === item && g.english === text)) this.gaps.push({ item, english: text, severity, ...(suggestion ? { suggestion } : {}) }); }
  note(t) { if (!this.notes.includes(t)) this.notes.push(t); }

  build() {
    if (!this.ws.datasets.length) this.gap('model', 'No logical data model (ldm) in the input: export the workspace declarative layout with its LDM.', 'blocker');
    for (const d of this.ws.datasets) this.dataset(d);
    for (const d of this.ws.datasets) this.references(d);
    for (const m of this.ws.metrics) this.metricOut(m.id);
    this.placed = new Set();
    for (const db of this.ws.dashboards) this.dashboard(db);
    if (!this.ws.dashboards.length && this.ws.insights.length) this.insightsPage();
    const unplaced = this.ws.insights.filter((i) => !this.placed.has(i.id));
    if (unplaced.length) this.gap('insights', `${unplaced.length} insight(s) are on no dashboard and are not migrated: ${unplaced.map((i) => i.title || i.id).slice(0, 10).join(', ')}${unplaced.length > 10 ? ', …' : ''}.`, 'cosmetic', 'Add them to a page by hand if they matter.');
    if (!this.ws.dashboards.length && !this.ws.insights.length) this.gap('report', 'No dashboards or insights in the input: only the model is migrated.', 'cosmetic');
    this.extrasGaps();
    for (const rec of this.recs.values()) this.finalizeTable(rec);
  }

  extrasGaps() {
    const ex = this.extras;
    if (ex.parameters.length) this.gap('parameters', `${ex.parameters.length} workspace parameter(s) (${ex.parameters.map((p) => p.title || p.id).join(', ')}) are not migrated; metrics that read them are unresolved.`, 'degraded');
    if (ex.attributeHierarchies.length) this.gap('hierarchies', `${ex.attributeHierarchies.length} custom attribute hierarchy(ies) (drill paths: ${ex.attributeHierarchies.map((h) => h.title || h.id).join(', ')}) are not migrated.`, 'cosmetic', 'Recreate the drill paths in the target.');
    if (ex.dashboardPlugins.length) this.gap('plugins', `${ex.dashboardPlugins.length} dashboard plugin(s) (custom code: ${ex.dashboardPlugins.map((p) => p.title || p.id).join(', ')}) have no neutral form.`, 'degraded');
    if (ex.exportDefinitions.length) this.gap('exports', `${ex.exportDefinitions.length} export definition(s) (scheduled exports) are not migrated.`, 'cosmetic');
    if (ex.userDataFilters.length || ex.workspaceDataFilters.length) this.gap('security', `${ex.userDataFilters.length + ex.workspaceDataFilters.length} user / workspace data filter(s) (row-level security) are not migrated.`, 'blocker', 'Recreate the row-level security in the target (roles / groups).');
  }

  // ---------------------------------------------------------------- datasets -> tables
  uniqueTable(label) { let n = label; let k = 2; while (this.tableNames.has(lc(n))) n = `${label} (${k++})`; this.tableNames.add(lc(n)); return n; }

  dataSource(conn, dsId) {
    if (!this.dsKey.has(dsId)) {
      const c = { class: conn.class, ...(conn.server ? { server: conn.server } : {}), ...(conn.warehouse ? { warehouse: conn.warehouse } : {}), ...(conn.dbname ? { dbname: conn.dbname } : {}), ...(conn.httpPath ? { httpPath: conn.httpPath } : {}), ...(conn.port ? { port: conn.port } : {}) };
      const id = `ds-${this.dataSources.length + 1}`;
      this.dsKey.set(dsId, id);
      this.dataSources.push({ id, type: conn.class, ...(conn.server ? { host: conn.server } : {}), ...(conn.dbname ? { database: conn.dbname } : {}), ...(conn.schema ? { schema: conn.schema } : {}), ...(conn.warehouse ? { warehouse: conn.warehouse } : {}), english: `${conn.class} connection '${dsId}'${conn.server ? ` to ${conn.server}` : ''}${conn.dbname ? `, database ${conn.dbname}` : ''}`, connection: c });
      if (!conn.server) this.openQuestions.push({ question: `Which server should the GoodData data source ${dsId} (${conn.class}) use? It isn't in the sources.`, blocking: false, answer: null });
    }
    return this.dsKey.get(dsId);
  }

  dataset(d) {
    const name = this.uniqueTable(d.title || d.id);
    const src = d.dataSourceTableId; const sql = d.sql;
    const dsId = src?.dataSourceId || sql?.dataSourceId || '*';
    const pick = this.sources[dsId] || this.sources['*'];
    let conn = null;
    if (!pick) this.gap(`connection:${dsId}`, `GoodData data source '${dsId}': the export doesn't say which warehouse it is. Pick the database connection for it in BI Migrator (Connect tab), or pass sources.`, 'degraded', 'Add the warehouse details so the tables can be read.');
    else conn = { ...pick, class: pick.class || this.dialect || 'snowflake' };
    const rec = { id: d.id, name, d, cols: new Map(), columns: [], dataSource: conn ? this.dataSource(conn, dsId) : undefined, conn };
    const grain = new Set((d.grain || []).map((g) => g.id));
    const add = (col, label, type, extra = {}) => {
      if (rec.cols.has(col)) return rec.cols.get(col);
      let n = label; let k = 2;
      while (rec.columns.some((c) => lc(c.name) === lc(n))) n = `${label} (${k++})`;
      const c = { name: n, physical_name: col, type, ...extra };
      rec.columns.push(c); rec.cols.set(col, c);
      return c;
    };
    const titled = (title, suffix) => (this.metricTitles.has(lc(title)) ? `${title} (${suffix})` : title);
    for (const a of d.attributes || []) {
      const lbl = (a.labels || [])[0];
      const col = a.sourceColumn || lbl?.sourceColumn;
      if (!col) { this.gap(`attribute:${a.id}`, `Attribute ${a.title || a.id} of ${name} has no source column; it isn't migrated.`, 'degraded'); continue; }
      const type = TYPE[String(a.sourceColumnDataType || lbl?.sourceColumnDataType || 'STRING').toUpperCase()] || 'text';
      const c = add(col, titled(a.title || a.id, 'attribute'), type, { role: grain.has(a.id) ? 'key' : type === 'date' || type === 'timestamp' ? 'date' : 'dimension', ...(a.description ? { english: String(a.description) } : {}) });
      const e = { table: name, column: c.name, type: c.type, title: a.title || a.id };
      this.attrs.set(a.id, e);
      for (const l of a.labels || []) {
        if (!l.sourceColumn || l.sourceColumn === col) { this.attrs.set(l.id, { ...e, title: l.title || e.title }); continue; }
        const lt = TYPE[String(l.sourceColumnDataType || 'STRING').toUpperCase()] || 'text';
        const lc2 = add(l.sourceColumn, titled(l.title || l.id, 'attribute'), lt, { role: 'dimension', ...(l.description ? { english: String(l.description) } : {}) });
        this.attrs.set(l.id, { table: name, column: lc2.name, type: lc2.type, title: l.title || e.title });
        if (/^(GEO_|HYPERLINK|IMAGE)/i.test(String(l.valueType || ''))) this.note(`${name}.${lc2.name} is a ${l.valueType} label in GoodData; set its geographic role / URL type in the target.`);
      }
      if (a.sortColumn && a.sortColumn !== col) this.note(`${name}.${c.name} sorts by ${a.sortColumn}${a.sortDirection ? ` (${a.sortDirection})` : ''} in GoodData; set that sort in the target.`);
    }
    for (const f of d.facts || []) {
      if (!f.sourceColumn) { this.gap(`fact:${f.id}`, `Fact ${f.title || f.id} of ${name} has no source column; it isn't migrated.`, 'degraded'); continue; }
      const type = TYPE[String(f.sourceColumnDataType || 'NUMERIC').toUpperCase()] === 'integer' ? 'integer' : 'number';
      const c = add(f.sourceColumn, titled(f.title || f.id, 'fact'), type, { role: 'measure_base', ...(f.description ? { english: String(f.description) } : {}) });
      this.facts.set(f.id, { table: name, column: c.name, title: f.title || f.id });
    }
    for (const r of d.references || []) {
      for (const s of r.sources || []) add(s.column, s.column, TYPE[String(s.dataType || 'STRING').toUpperCase()] || 'text', { role: 'key', hidden: true });
      for (const c of r.sourceColumns || []) add(c, c, 'text', { role: 'key', hidden: true });
    }
    if ((d.aggregatedFacts || []).length) this.gap(`table:${name}`, `${name}: ${d.aggregatedFacts.length} aggregated fact(s) (pre-aggregated table for aggregate awareness) are not migrated; the summary reads the detailed table.`, 'cosmetic');
    if (d.workspaceDataFilterColumns?.length || d.workspaceDataFilterReferences?.length) this.gap(`security:${name}`, `${name}: workspace data filters (row-level security on ${[...(d.workspaceDataFilterColumns || []).map((c) => c.name), ...(d.workspaceDataFilterReferences || []).map((c) => c.filterId?.id)].filter(Boolean).join(', ') || 'a column'}) are not migrated.`, 'blocker', 'Recreate the row-level security in the target (roles / groups).');
    this.recs.set(d.id, rec);
  }

  // ---------------------------------------------------------------- references -> relationships
  references(d) {
    const rec = this.recs.get(d.id);
    for (const r of d.references || []) {
      const id = r.identifier?.id;
      const isDate = r.identifier?.type === 'dateInstance' || this.ws.dateInstances.some((x) => x.id === id);
      const srcs = (r.sources || []).length ? r.sources : (r.sourceColumns || []).map((c) => ({ column: c }));
      if (isDate) {
        const s = srcs[0];
        const c = s && rec.cols.get(s.column);
        if (!c) { this.gap(`reference:${d.id}->${id}`, `${rec.name}: the date reference to ${id} has no source column.`, 'degraded'); continue; }
        c.type = String(s.dataType || '').toUpperCase().startsWith('TIMESTAMP') ? 'timestamp' : 'date'; c.role = 'date';
        if (!this.dates.has(id)) this.dates.set(id, []);
        this.dates.get(id).push({ table: rec.name, column: c.name, type: c.type });
        continue;
      }
      const where = `${rec.name} -> ${id}`;
      const target = this.ws.datasets.find((x) => x.id === id);
      const trec = this.recs.get(id);
      if (!target || !trec) { this.gap(`reference:${d.id}->${id}`, `Reference ${where}: dataset ${id} isn't in the LDM; the relationship isn't built.`, 'degraded'); continue; }
      const grain = target.grain || [];
      const pairs = [];
      let bad = null;
      srcs.forEach((s, k) => {
        const from = rec.cols.get(s.column);
        const tid = s.target?.id || grain[k]?.id;
        const to = this.attrs.get(tid);
        if (!from || !to || to.table !== trec.name) bad ||= `column ${s.column} -> ${tid || '?'} not found`;
        else pairs.push([`${rec.name}.${from.name}`, `${trec.name}.${to.column}`]);
      });
      if (bad || !pairs.length) { this.gap(`reference:${d.id}->${id}`, `Reference ${where}: ${bad || 'no source columns'}; the relationship isn't built.`, 'degraded', 'Relate the tables by hand.'); continue; }
      const toCol = trec.columns.find((c) => pairs.some(([, t]) => t === `${trec.name}.${c.name}`));
      if (toCol && toCol.role === 'dimension') toCol.role = 'key';
      const rel = {
        from: pairs.length === 1 ? pairs[0][0] : pairs.map((p) => p[0]), to: pairs.length === 1 ? pairs[0][1] : pairs.map((p) => p[1]),
        cardinality: r.multivalue ? 'many_to_many' : 'many_to_one', join: 'left', active: true, english: '', source_ref: `${d.id}->${id}`,
      };
      if (this.relationships.some((x) => tableOf(x.from) === rec.name && tableOf(x.to) === trec.name)) rel.active = false;
      rel.english = `Each ${rec.name} row belongs to ${r.multivalue ? 'many' : 'one'} ${trec.name} (by ${pairs.map((p) => p[0].split('.').slice(1).join('.')).join(' and ')})${rel.active ? '' : '; inactive (a second path between the same tables)'}.`;
      if (r.multivalue) this.note(`${where} is a multivalue (many-to-many) reference; check how the target relates the tables (a bridge table may be needed).`);
      this.relationships.push(rel);
    }
  }

  // the table every other one is reached from through many-to-one relationships (the fact), else null
  pickHome(tables) {
    const ts = [...new Set(tables.filter(Boolean))];
    if (ts.length <= 1) return ts[0];
    const reaches = (x, y, seen = new Set()) => {
      if (x === y) return true;
      if (seen.has(x)) return false; seen.add(x);
      return this.relationships.filter((r) => r.active !== false && tableOf(r.from) === x).some((r) => reaches(tableOf(r.to), y, seen));
    };
    return ts.find((t) => ts.every((u) => reaches(t, u))) || null;
  }

  firstTable() { return [...this.recs.values()][0]?.name; }

  // ---------------------------------------------------------------- columns, date granularities
  label(id) {
    if (!id) return null;
    const direct = this.attrs.get(id) || this.dateGran(id);
    if (direct) return direct;
    if (id.includes('.')) { const p = id.slice(0, id.lastIndexOf('.')); return this.attrs.get(p) || this.dateGran(p); }
    return null;
  }

  // `<dateInstance>.<granularity>` -> a calculated field on the date column of the hinted (or first) referencing table
  dateGran(id) {
    const m = GRAN.exec(id);
    if (!m || !this.dates.has(m[1])) return null;
    const [, inst, gran] = m;
    const r = this.dateRef(inst);
    const key = `${r.table}|${r.column}|${gran}`;
    if (!this.buckets.has(key)) {
      const x = N.ref(`${r.table}.${r.column}`);
      let ast; let type;
      if (TRUNC[gran]) { ast = N.call('DATE_TRUNC', [N.str(TRUNC[gran]), x]); type = gran === 'hour' || gran === 'minute' ? 'timestamp' : 'date'; }
      else if (gran === 'year') { ast = N.call('YEAR', [x]); type = 'integer'; }
      else if (gran === 'dayOfYear') { ast = N.bin('+', N.call('DATEDIFF', [N.str('day'), N.call('DATE_TRUNC', [N.str('year'), x]), x]), N.num(1)); type = 'integer'; }
      else { ast = N.call(CYCLIC[gran], [x]); type = 'integer'; }
      const di = this.ws.dateInstances.find((x2) => x2.id === inst) || {};
      const pattern = di.granularitiesFormatting?.titlePattern || '%titleBase - %granularityTitle';
      const title = pattern.replace('%titleBase', di.granularitiesFormatting?.titleBase || di.title || inst).replace('%granularityTitle', GRAN_TITLE[gran]);
      const notes = ['week', 'weekOfYear'].includes(gran) ? 'weeks start on Monday in the summary; GoodData uses the workspace week start (Sunday by default) — check with parity'
        : gran === 'dayOfWeek' ? "day-of-week numbering follows the target's DAYOFWEEK; GoodData numbers from the workspace week start — check with parity" : '';
      const item = this.calcField(r.table, { name: title, type, ast, source: `{attribute/${inst}.${gran}}`, format: gran === 'month' ? 'mmm yyyy' : undefined, sourceRef: `${inst}.${gran}`, notes, confidence: notes ? 'interpreted' : 'exact' });
      this.buckets.set(key, { table: r.table, column: item.item.name, type, title, gran, instance: inst });
    }
    return this.buckets.get(key);
  }

  // the column of a date instance on the hinted table (else on the first that references it)
  dateRef(inst, tables = []) {
    const refs = this.dates.get(inst) || [];
    const pick = refs.find((x) => tables.includes(x.table)) || refs.find((x) => x.table === this.homeHint) || refs[0];
    if (refs.length > 1 && !refs.some((x) => tables.includes(x.table) || x.table === this.homeHint)) this.note(`The date ${inst} is referenced by ${refs.map((x) => x.table).join(', ')}; where nothing ties a use of it to one of them, the summary reads ${pick.table}.${pick.column}.`);
    return pick;
  }

  // MAQL / insight reference -> { ref, type, table, gran?, instance? } (Residue when it isn't in the LDM)
  col(kind, id) {
    if (kind === 'fact') { const f = this.facts.get(id); if (!f) throw new Residue(`{fact/${id}} isn't in the LDM`); return { ref: `${f.table}.${f.column}`, type: 'number', table: f.table, title: f.title }; }
    if (kind === 'attribute' || kind === 'label' || kind === 'date') {
      const l = this.label(id);
      if (!l) throw new Residue(`{${kind}/${id}} isn't in the LDM`);
      return { ref: `${l.table}.${l.column}`, type: l.type, table: l.table, title: l.title, ...(l.gran ? { gran: l.gran, instance: l.instance } : {}) };
    }
    throw new Residue(`{${kind}/${id}} isn't a fact or attribute`);
  }

  calcField(table, { name, type, ast, source, format, sourceRef, notes, confidence = 'exact' }) {
    const rec = [...this.recs.values()].find((r) => r.name === table);
    const taken = (n) => (rec?.columns || []).some((c) => lc(c.name) === lc(n)) || this.calcFields.some((f) => f.table === table && lc(f.name) === lc(n));
    let n = name; let k = 2; while (taken(n)) n = `${name} (${k++})`;
    const item = {
      id: `cf-${slug(table)}-${slug(n)}-${hash(table, n)}`, name: n, table, type, english: `${pretty(n)}: ${english(ast)}, per ${table} row.`,
      formula: tidy(render(ast)), confidence, source_expression: String(source ?? ''), source_language: 'maql', source_ref: sourceRef || n,
      ...(format ? { format } : {}), ...(notes ? { notes } : {}),
    };
    this.calcFields.push(item);
    return { ref: `${table}.${n}`, item };
  }

  // ---------------------------------------------------------------- metrics
  uniqueMetric(base) { let n = base; let k = 2; while (this.metricNames.has(lc(n))) n = `${base} (${k++})`; this.metricNames.add(lc(n)); return n; }

  env() {
    return {
      col: (kind, id) => this.col(kind, id),
      metric: (id) => {
        const out = this.metricOut(id);
        if (out === undefined) throw new Residue(`{metric/${id}} isn't in the export`);
        if (out === null) throw new Residue(`{metric/${id}} depends on itself`);
        if (out.unresolved) throw new Residue(`it reads the metric "${out.name}", which isn't converted`);
        return out.name;
      },
      datasetTable: (id) => { const r = this.recs.get(id); if (!r) throw new Residue(`{dataset/${id}} isn't in the LDM`); return r.name; },
      helper: (r, node) => this.helperMetric(r, node),
      dateRaw: (inst, tables) => { const r = this.dateRef(inst, tables); return `${r.table}.${r.column}`; },
    };
  }

  // the table a metric's MAQL reads first (for date granularities), else the home of the first metric it reads
  homeOfMaql(maql) {
    for (const [, t, x] of String(maql).matchAll(/\{(fact|attribute|label)\/([^}]+)\}/g)) {
      const tb = t === 'fact' ? this.facts.get(x)?.table : this.attrs.get(x)?.table || this.attrs.get(x.slice(0, x.lastIndexOf('.')))?.table;
      if (tb) return tb;
    }
    for (const [, x] of String(maql).matchAll(/\{metric\/([^}]+)\}/g)) {
      const o = this.mstate.get(x) || this.metricOut(x);
      const h = o && this.metrics.find((m) => m.name === o.name)?.home_table;
      if (h) return h;
    }
    return null;
  }

  // metric id -> { name, unresolved? }; null while in progress, undefined when unknown
  metricOut(id) {
    if (this.mstate.has(id)) return this.mstate.get(id);
    const m = this.ws.metrics.find((x) => x.id === id);
    if (!m) return undefined;
    this.mstate.set(id, null);
    const maql = String(m.content?.maql ?? '');
    const name = this.uniqueMetric(m.title || id);
    const prev = { hint: this.homeHint, current: this.current };
    this.current = { name, k: 0 };
    const mark = this.metrics.length;
    let out;
    try {
      this.homeHint = this.homeOfMaql(maql) || prev.hint;
      const r = lowerMetric(parseMaql(maql), this.env());
      const item = this.metricItem(name, r, { source: maql, sourceRef: id, format: gdFormat(m.content?.format), description: m.description });
      this.metrics.push(item);
      out = { name };
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      // helper metrics made for a metric that then fails are dropped with it
      for (const x of this.metrics.splice(mark)) this.metricNames.delete(lc(x.name));
      this.metricNames.add(lc(name));
      out = this.unresolvedMetric(name, maql, e.message, { sourceRef: id, format: gdFormat(m.content?.format) });
    } finally { this.homeHint = prev.hint; this.current = prev.current; }
    this.mstate.set(id, out);
    return out;
  }

  metricHome(r) {
    const refs = [r.ast, ...(r.filters || [])].flatMap((x) => refsIn(x));
    const tables = refs.filter((x) => !x.includes(':')).map((x) => x.split('.')[0]);
    tables.push(...[...(r.grain?.dimensions || []), ...(r.time_intelligence ? [r.time_intelligence.date] : [])].map((d) => d.split('.')[0]));
    if (!tables.length) for (const m of refs.filter((x) => x.startsWith('metric:'))) { const h = this.metrics.find((y) => y.name === m.slice(7))?.home_table; if (h) tables.push(h); }
    return this.pickHome(tables) || tables[0] || this.firstTable();
  }

  metricItem(name, r, { source, sourceRef, format, hidden, description, language = 'maql' }) {
    const filters = (r.filters || []).map((x) => tidy(render(x)));
    const st = structureEnglish({ filters, grain: r.grain }, r.filters || []);
    const e = english(r.ast);
    const ti = r.time_intelligence ? `, for the ${r.time_intelligence.type === 'prior_year' ? 'same period a year earlier' : `period ${r.time_intelligence.n} ${r.time_intelligence.unit}${r.time_intelligence.n > 1 ? 's' : ''} earlier`} (by ${pretty(r.time_intelligence.date.split('.').slice(1).join('.'))})` : '';
    const ft = r.filter_tables ? `, only for values with rows in ${r.filter_tables.join(', ')}` : '';
    const notes = [...new Set(r.notes || [])];
    const text = `${e[0].toUpperCase()}${e.slice(1)}${st ? `, ${st}` : ''}${ti}${ft}.`;
    return {
      id: `m-${slug(name)}-${hash('gooddata', name)}`, name, english: description ? `${String(description).trim()} (${text})` : text,
      formula: tidy(render(r.ast)), home_table: this.metricHome(r), ...(format ? { format } : {}), ...(filters.length ? { filters } : {}),
      ...(r.grain ? { grain: r.grain } : {}), ...(r.time_intelligence ? { time_intelligence: r.time_intelligence } : {}), ...(r.filter_tables ? { filter_tables: r.filter_tables } : {}),
      confidence: notes.length ? 'interpreted' : 'exact', source_expression: String(source), source_language: language, source_ref: String(sourceRef ?? name),
      ...(hidden ? { hidden: true } : {}), ...(notes.length ? { notes: notes.join('; ') } : {}),
    };
  }

  // a nested (SELECT … BY / WHERE / FOR …) inside a larger metric -> a hidden helper metric "<metric> (part n)"
  helperMetric(r, node) {
    const cur = this.current || { name: 'Metric', k: 0 };
    const name = this.uniqueMetric(`${cur.name} (part ${++cur.k})`);
    this.metrics.push(this.metricItem(name, r, { source: maqlText(node), sourceRef: `${cur.name} part ${cur.k}`, hidden: true }));
    return name;
  }

  unresolvedMetric(name, src, reason, { sourceRef, format, home } = {}) {
    const item = { id: `m-${slug(name)}-${hash('gooddata', name)}`, name, english: `Not converted automatically: ${reason}.`, formula: null, home_table: home || this.homeOfMaql(src) || this.firstTable(), confidence: 'unresolved', source_expression: src, source_language: 'maql', source_ref: String(sourceRef ?? name), ...(format ? { format } : {}) };
    if (!item.home_table) delete item.home_table;
    this.metrics.push(item);
    this.residue.push({ id: item.id, kind: 'metric', name, source_expression: src, reason });
    this.gap(item.id, `Metric "${name}" (${src.replace(/\s+/g, ' ').slice(0, 160)}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one; the target gets a named placeholder until then.');
    return { name, unresolved: true };
  }

  // an aggregation of a fact / attribute picked in an insight -> a metric (one per aggregate and column)
  aggMetric(c, fn, label, srcText) {
    const key = `${fn}|${c.ref}`;
    if (this.metricKey.has(key)) return this.metricKey.get(key);
    const name = this.uniqueMetric(label);
    this.metrics.push(this.metricItem(name, { ast: N.call(fn, [N.ref(c.ref)]) }, { source: srcText, sourceRef: name }));
    this.metricKey.set(key, name);
    return name;
  }

  // a metric derived in an insight (measure filters, arithmetic, previous period) -> a metric
  derivedMetric(key, label, r, src, notes = []) {
    if (this.metricKey.has(key)) return this.metricKey.get(key);
    const name = this.uniqueMetric(label);
    const item = this.metricItem(name, { ...r, notes: [...(r.notes || []), ...notes] }, { source: src, sourceRef: key, language: 'gooddata insight' });
    this.metrics.push(item);
    this.metricKey.set(key, name);
    return name;
  }

  // ---------------------------------------------------------------- filters
  // a value list on a column -> neutral condition (undefined when a value can't be typed)
  valueCond(c, vals, exclude) {
    const x = N.ref(c.ref);
    const lit = (v) => {
      const s = String(v);
      if (c.type === 'number' || c.type === 'integer') return /^-?\d+(\.\d+)?$/.test(s) ? N.num(Number(s)) : undefined;
      if (c.type === 'boolean') return /^(true|false)$/i.test(s) ? N.bool(/^true$/i.test(s)) : undefined;
      if (c.type === 'date' || c.type === 'timestamp') return /^\d{4}-\d{2}-\d{2}/.test(s) ? N.cast(N.str(s.slice(0, 10)), 'DATE') : undefined;
      return N.str(s);
    };
    const nul = vals.some((v) => v === null);
    const ls = vals.filter((v) => v !== null).map(lit);
    if (ls.some((l) => l === undefined)) return undefined;
    let cond = ls.length === 1 ? N.bin(exclude ? '<>' : '=', x, ls[0]) : ls.length ? N.in(x, ls, exclude) : null;
    if (nul) cond = exclude ? (cond ? N.bin('AND', N.isnull(x, true), cond) : N.isnull(x, true)) : (cond ? N.bin('OR', N.isnull(x), cond) : N.isnull(x));
    return cond;
  }

  // date range [from, to] on a date column (inclusive days)
  rangeCond(c, from, to) {
    const x = N.ref(c.ref);
    const d = (s) => N.cast(N.str(String(s).slice(0, 10)), 'DATE');
    const parts = [];
    if (from) parts.push(N.bin('>=', x, d(from)));
    if (to) parts.push(c.type === 'timestamp' ? N.bin('<', x, N.call('DATEADD', [N.str('day'), N.num(1), d(to)])) : N.bin('<=', x, d(to)));
    return parts.length === 2 ? N.bin('AND', ...parts) : parts[0];
  }

  // periods from..to relative to the current one (0 = this one)
  relativeCond(c, unit, from, to) {
    const x = N.ref(c.ref);
    const now = unit === 'hour' || unit === 'minute' ? N.call('CURRENT_TIMESTAMP', []) : N.call('CURRENT_DATE', []);
    const base = N.call('DATE_TRUNC', [N.str(unit), now]);
    const at = (k) => (k ? N.call('DATEADD', [N.str(unit), N.num(k), base]) : base);
    if (unit === 'week') this.note('Relative date filters on weeks: the summary starts weeks on Monday; GoodData uses the workspace week start.');
    return N.bin('AND', N.bin('>=', x, at(from)), N.bin('<', x, at(to + 1)));
  }

  // an insight / measure filter -> { cond, field, english, values?, exclude?, kind } | { gap } | null (no filter)
  filterOf(f, tables = []) {
    const [kind, d] = Object.entries(f || {})[0] || [];
    if (kind === 'positiveAttributeFilter' || kind === 'negativeAttributeFilter') {
      const id = d.displayForm?.identifier?.id || d.displayForm?.localIdentifier;
      const l = this.label(id);
      if (!l) return { gap: `the filter on ${id} isn't in the LDM` };
      const raw = kind.startsWith('neg') ? d.notIn : d.in;
      const vals = Array.isArray(raw) ? raw : raw?.values || raw?.uris || [];
      const exclude = kind.startsWith('neg');
      if (!vals.length) return exclude ? null : { gap: `the filter on ${l.title} keeps no value` };
      if (vals.some((v) => /^\/gdc\/md\//.test(String(v)))) return { gap: `the filter on ${l.title} lists element URIs (legacy GoodData), not values` };
      const c = { ref: `${l.table}.${l.column}`, type: l.type };
      const cond = this.valueCond(c, vals, exclude);
      if (!cond) return { gap: `the filter on ${l.title} (${vals.join(', ')}) has values that don't fit its type` };
      return { cond, field: c.ref, values: vals.map((v) => (v === null ? null : String(v))), exclude, english: `${pretty(l.title)} ${exclude ? 'is not' : 'is'} ${vals.length > 1 ? 'one of ' : ''}${vals.slice(0, 8).map((v) => (v === null ? '(empty)' : v)).join(', ')}${vals.length > 8 ? ', …' : ''}`, control: 'none' };
    }
    if (kind === 'absoluteDateFilter' || kind === 'relativeDateFilter') {
      const inst = d.dataSet?.identifier?.id;
      if (!this.dates.has(inst)) return { gap: `the date filter on ${inst || '?'} reads a date that isn't in the LDM` };
      const r = this.dateRef(inst, tables);
      const c = { ref: `${r.table}.${r.column}`, type: r.type };
      if (kind === 'absoluteDateFilter') {
        if (!d.from && !d.to) return null;
        return { cond: this.rangeCond(c, d.from, d.to), field: c.ref, english: `${pretty(r.column)} from ${d.from ? String(d.from).slice(0, 10) : 'the start'} to ${d.to ? String(d.to).slice(0, 10) : 'today'}`, control: 'date_range' };
      }
      const g = String(d.granularity || '').replace(/^GDC\.time\./, '');
      const unit = UNIT[g];
      if (!unit) return { gap: `the relative date filter by ${d.granularity} has no neutral unit` };
      if (!Number.isInteger(d.from) || !Number.isInteger(d.to)) return null;
      return { cond: this.relativeCond(c, unit, d.from, d.to), field: c.ref, english: `${pretty(r.column)} in the ${unit}s ${d.from} to ${d.to} from the current one`, control: 'relative_date', unit, from: d.from, to: d.to };
    }
    if (kind === 'measureValueFilter') return { gap: 'its filter on a measure value (measure value filter; add a visual-level filter on the metric in the target)' };
    if (kind === 'rankingFilter') return { ranking: d };
    return { gap: `the ${kind || 'unknown'} filter isn't converted` };
  }

  // ---------------------------------------------------------------- insights -> visuals
  // bucket measure item -> 'metric:Name' (or throws Residue with what's missing)
  measureRef(it, local, where) {
    const mm = it.measure; const def = mm.definition || {};
    const label = mm.alias || mm.title;
    if (def.measureDefinition) {
      const md = def.measureDefinition; const ref = md.item?.identifier || {};
      let base;
      if (ref.type === 'metric') {
        const o = this.metricOut(ref.id);
        if (!o) throw new Residue(`metric ${ref.id} isn't in the export`);
        base = o.name;
      } else {
        const c = this.col(ref.type === 'fact' ? 'fact' : ref.type === 'attribute' ? 'attribute' : 'label', ref.id);
        const agg = lc(md.aggregation || (ref.type === 'fact' ? 'sum' : 'count'));
        const a = AGG_FN[agg];
        if (!a) throw new Residue(`the ${agg} aggregation of ${c.title || ref.id} (a running total) has no neutral metric form`);
        const fn = ref.type === 'fact' ? a[0] : 'COUNT_DISTINCT';
        if (agg === 'approximate_count') this.note(`${where}: an approximate count in GoodData is counted exactly in the summary.`);
        base = this.aggMetric(c, fn, label && !this.metricTitles.has(lc(label)) ? label : `${a[1]} ${c.title || ref.id}`, `SELECT ${a[0] === 'COUNT_DISTINCT' ? 'COUNT' : a[0]}({${ref.type}/${ref.id}})`);
      }
      if (md.computeRatio) this.gap(`visual:${where}`, `${where}: ${label || base} is shown as a share of the total in GoodData; the summary shows its value.`, 'degraded', 'Show it as a percent of the total in the target.');
      const fl = (md.filters || []).map((f) => this.filterOf(f, [this.metrics.find((m) => m.name === base)?.home_table]));
      const real = fl.filter(Boolean);
      if (real.some((x) => x.gap || x.ranking)) throw new Residue(`its measure filter isn't converted (${real.find((x) => x.gap)?.gap || 'a ranking filter'})`);
      if (real.length) {
        const conds = real.map((x) => x.cond);
        return this.derivedMetric(`filtered|${base}|${conds.map((c) => render(c)).join('|')}`, label && lc(label) !== lc(base) ? label : `${base} (filtered)`, { ast: N.ref(`metric:${base}`), filters: conds }, JSON.stringify({ measure: ref, filters: md.filters }));
      }
      return base;
    }
    if (def.arithmeticMeasure) {
      const am = def.arithmeticMeasure;
      const ids = am.measureIdentifiers || [];
      const parts = ids.map((x) => { if (!local.has(x)) throw new Residue(`it reads the measure ${x}, which isn't shown`); return N.ref(`metric:${local.get(x)}`); });
      if (parts.length < 2) throw new Residue('an arithmetic measure over fewer than two measures');
      const op = lc(am.operator);
      const fold = (o) => parts.slice(1).reduce((a, b) => N.bin(o, a, b), parts[0]);
      const ast = op === 'sum' ? fold('+') : op === 'difference' ? fold('-') : op === 'multiplication' ? fold('*') : op === 'ratio' ? fold('/') : op === 'change' && parts.length === 2 ? N.bin('/', N.bin('-', parts[0], parts[1]), parts[1]) : null;
      if (!ast) throw new Residue(`the arithmetic operator ${am.operator}`);
      return this.derivedMetric(`arith|${op}|${ids.map((x) => local.get(x)).join('|')}`, label || `${op} of ${ids.map((x) => local.get(x)).join(', ')}`, { ast }, `${am.operator}(${ids.map((x) => local.get(x)).join(', ')})`);
    }
    if (def.popMeasureDefinition) {
      const p = def.popMeasureDefinition;
      const base = local.get(p.measureIdentifier);
      if (!base) throw new Residue(`it compares the measure ${p.measureIdentifier}, which isn't shown`);
      const c = this.col('attribute', p.popAttribute?.identifier?.id);
      if (c.gran !== 'year' || !c.instance) throw new Residue(`a same-period comparison by ${p.popAttribute?.identifier?.id} (not a year)`);
      const date = `${this.dateRef(c.instance, [this.metrics.find((m) => m.name === base)?.home_table]).table}.${this.dateRef(c.instance, [this.metrics.find((m) => m.name === base)?.home_table]).column}`;
      return this.derivedMetric(`pop|${base}|${date}`, label || `${base} - SP year ago`, { ast: N.ref(`metric:${base}`), time_intelligence: { type: 'prior_year', date } }, `samePeriodPreviousYear(${base})`, ['the same period a year earlier than the dates the visual shows — check with parity']);
    }
    if (def.previousPeriodMeasure) {
      const p = def.previousPeriodMeasure;
      const base = local.get(p.measureIdentifier);
      const dd = (p.dateDataSets || [])[0];
      const unit = this.periodUnit;
      if (!base || !dd || !unit || !this.dates.has(dd.dataSet?.identifier?.id)) throw new Residue('a previous-period measure (its period is the length of the date filter, which isn\'t fixed here)');
      const r = this.dateRef(dd.dataSet.identifier.id, [this.metrics.find((m) => m.name === base)?.home_table]);
      const n = dd.periodsAgo || 1;
      return this.derivedMetric(`pp|${base}|${unit}|${n}`, label || `${base} - period ago`, { ast: N.ref(`metric:${base}`), time_intelligence: { type: 'prior_period', date: `${r.table}.${r.column}`, n, unit } }, `previousPeriod(${base}, ${n})`, [`the ${unit} ${n} before, as the insight's date filter is by ${unit} — check with parity`]);
    }
    throw new Residue(`a ${Object.keys(def)[0] || 'measure'} of an unknown kind`);
  }

  attrRef(it) {
    const a = it.attribute;
    const id = a.displayForm?.identifier?.id;
    const l = this.label(id);
    if (!l) throw new Residue(`the attribute ${id} isn't in the LDM`);
    return `${l.table}.${l.column}`;
  }

  insight(page, id, { pos, widget = {}, dash = { conds: [], filters: [] }, titleOverride } = {}) {
    const ins = this.ws.insights.find((x) => x.id === id);
    if (!ins) { this.gap(`visual:${page.id}`, `${page.name}: insight ${id} isn't in the export.`, 'degraded', 'Export the workspace with every insight the dashboard shows.'); return null; }
    this.placed.add(id);
    const c = ins.content || {};
    const title = titleOverride ?? ins.title ?? id;
    const vid = `v-${slug(page.id)}-${slug(widget.localIdentifier || id)}-${hash(page.id, widget.localIdentifier || id, String(page.visuals.length))}`;
    const where = `${page.name} / ${title || id}`;
    const type = String(c.visualizationUrl || '').replace(/^local:/, '');
    const B = Object.fromEntries((c.buckets || []).map((b) => [b.localIdentifier, b.items || []]));
    const ctrl = c.properties?.controls || {};
    // the insight's own date filter granularity (a previous-period measure is shifted by it)
    const rel = (c.filters || []).map((f) => f.relativeDateFilter).find(Boolean);
    this.periodUnit = rel ? UNIT[String(rel.granularity || '').replace(/^GDC\.time\./, '')] : null;
    const local = new Map();
    const measureItems = (c.buckets || []).flatMap((b) => (b.items || []).filter((i) => i.measure).map((i) => ({ i, bucket: b.localIdentifier })));
    // base measures first, then the ones derived from them (arithmetic, previous period), until nothing more resolves
    let pending = measureItems; let k = 0;
    while (pending.length && k++ < 5) {
      const next = [];
      for (const m of pending) {
        try { local.set(m.i.measure.localIdentifier, this.measureRef(m.i, local, where)); } catch (e) {
          if (!(e instanceof Residue)) throw e;
          if (/isn't shown$/.test(e.message) && k < 5) next.push(m); else this.gap(`visual:${vid}`, `${where}: the measure ${m.i.measure.alias || m.i.measure.title || m.i.measure.localIdentifier} isn't shown (${e.message}).`, 'degraded', 'Add it in the target.');
        }
      }
      if (next.length === pending.length) { for (const m of next) this.gap(`visual:${vid}`, `${where}: the measure ${m.i.measure.alias || m.i.measure.title || m.i.measure.localIdentifier} isn't shown (it reads a measure that isn't shown).`, 'degraded'); break; }
      pending = next;
    }
    const mOf = (bucket) => (B[bucket] || []).filter((i) => i.measure && local.has(i.measure.localIdentifier)).map((i) => `metric:${local.get(i.measure.localIdentifier)}`);
    const meas = [...new Set(measureItems.filter((m) => local.has(m.i.measure.localIdentifier)).map((m) => `metric:${local.get(m.i.measure.localIdentifier)}`))];
    // date granularities in the insight go on the table of its first measure
    this.homeHint = meas.length ? this.metrics.find((m) => m.name === meas[0].slice(7))?.home_table : this.homeHint;
    const attrLocal = new Map();
    const aOf = (...buckets) => buckets.flatMap((b) => (B[b] || []).filter((i) => i.attribute).map((i) => {
      try { const r = this.attrRef(i); attrLocal.set(i.attribute.localIdentifier, r); return r; } catch (e) { if (!(e instanceof Residue)) throw e; this.gap(`visual:${vid}`, `${where}: ${e.message}; it isn't shown.`, 'degraded'); return null; }
    }).filter(Boolean));
    const view = aOf('view', 'trend', 'attribute', 'attributes', 'rows', 'location', 'latitude', 'longitude', 'area');
    const stack = aOf('stack', 'segment', 'columns', 'color');
    const fields = {}; const format = {};
    let kind;
    const fallback = (why) => { kind = 'table'; fields.values = [...view, ...stack, ...meas]; this.gap(`visual:${vid}`, `${where}: ${why}; it is shown as a table.`, 'cosmetic', 'Pick the closest chart in the target.'); };
    switch (type) {
      case 'headline': kind = 'kpi'; fields.values = meas.slice(0, 1); if (meas.length > 1) this.gap(`visual:${vid}`, `${where}: the headline's comparison measure (${meas.slice(1).map((m) => m.slice(7)).join(', ')}) isn't shown.`, 'cosmetic', 'Add a comparison to the KPI in the target.'); break;
      case 'bar': case 'column': {
        const stacked = stack.length > 0 || !!ctrl.stackMeasures || !!ctrl.stackMeasuresToPercent;
        kind = stacked ? `stacked_${type}` : type; fields.x = view; fields.y = meas; if (stack.length) fields.color = stack;
        if (ctrl.stackMeasuresToPercent) format.percent = true;
        break;
      }
      case 'line': kind = 'line'; fields.x = view; fields.y = meas; if (stack.length) fields.color = stack; break;
      case 'area': kind = 'area'; fields.x = view; fields.y = meas; if (stack.length) fields.color = stack; if (stack.length || meas.length > 1 ? ctrl.stackMeasures !== false : ctrl.stackMeasures) format.stacked = true; if (ctrl.stackMeasuresToPercent) format.percent = true; break;
      case 'combo': case 'combo2': {
        kind = 'combo'; fields.x = view; const p = mOf('measures'); const s = mOf('secondary_measures'); fields.y = [...p, ...s];
        const t = (x, d) => (lc(x || d) === 'column' ? 'bar' : lc(x || d));
        format.measure_series = [...p.map(() => t(ctrl.primaryChartType, 'column')), ...s.map(() => t(ctrl.secondaryChartType, 'line'))];
        if (stack.length) fields.color = stack;
        break;
      }
      case 'pie': case 'donut': kind = type; if (view.length) { fields.x = view; fields.y = meas.slice(0, 1); } else fields.y = meas; break;
      case 'table': case 'pivotTable': {
        const cols = aOf('columns').length ? stack.filter((s) => (B.columns || []).some((i) => i.attribute && attrLocal.get(i.attribute.localIdentifier) === s)) : [];
        if (cols.length) { kind = 'pivot'; fields.rows = view; fields.columns = cols; fields.values = meas; } else { kind = 'table'; fields.values = [...view, ...stack, ...meas]; }
        if ((ctrl.totals || []).length || (c.properties?.totals || []).length) this.gap(`visual:${vid}`, `${where}: its totals / subtotals aren't migrated.`, 'cosmetic', 'Turn totals on in the target.');
        break;
      }
      case 'repeater': kind = 'table'; fields.values = [...view, ...stack, ...meas]; this.gap(`visual:${vid}`, `${where}: a repeater (one row per value with inline charts) is shown as a table.`, 'cosmetic'); break;
      case 'scatter': kind = 'scatter'; fields.x = mOf('measures').slice(0, 1); fields.y = mOf('secondary_measures').slice(0, 1); fields.detail = view; if (stack.length) fields.color = stack; break;
      case 'bubble': kind = 'scatter'; fields.x = mOf('measures').slice(0, 1); fields.y = mOf('secondary_measures').slice(0, 1); fields.size = mOf('tertiary_measures').slice(0, 1); fields.detail = view; break;
      case 'heatmap': kind = 'heatmap'; fields.x = stack; fields.y = view; fields.color = meas.slice(0, 1); break;
      case 'treemap': kind = 'treemap'; fields.x = view; fields.y = meas.slice(0, 1); if (stack.length) fields.color = stack; break;
      case 'funnel': case 'pyramid': kind = 'funnel'; fields.x = view; fields.y = meas.slice(0, 1); break;
      case 'waterfall': kind = 'waterfall'; fields.x = view; fields.y = meas; break;
      case 'pushpin': kind = 'map_point'; fields.x = view; fields.size = (mOf('size').length ? mOf('size') : meas).slice(0, 1); if (mOf('color').length) fields.color = mOf('color').slice(0, 1); else if (stack.length) fields.color = stack; this.note(`${where}: set the location column's geographic role (latitude / longitude, state, city) in the target.`); break;
      case 'geo': case 'choropleth': case 'geoChart': kind = 'map_filled'; fields.x = view; fields.y = meas.slice(0, 1); this.note(`${where}: set the area column's geographic role in the target.`); break;
      case 'bullet': fallback('a bullet chart (measure against target and comparative values) has no neutral kind'); break;
      default: fallback(`the visualization type ${type || '?'} has no neutral kind`);
    }
    for (const key of Object.keys(fields)) if (!fields[key]?.length) delete fields[key];
    if (!Object.keys(fields).length) { this.gap(`visual:${vid}`, `${where}: nothing in it could be shown; the visual isn't migrated.`, 'degraded'); return null; }
    if (ctrl.dataLabels?.visible === true) format.show_labels = true;
    const v = { id: vid, title: title || '', kind, english: visualEnglish(kind, fields), fields, ...(Object.keys(format).length ? { format } : {}), ...(pos ? { position: pos } : {}), source_ref: String(widget.localIdentifier || id) };
    // sort
    const sort = [];
    for (const s of [...(c.properties?.sortItems || []), ...(c.sorts || [])]) {
      if (s.attributeSortItem) { const r = attrLocal.get(s.attributeSortItem.attributeIdentifier); if (r && !sort.some((x) => x.by === r)) sort.push({ by: r, direction: lc(s.attributeSortItem.direction) === 'desc' ? 'desc' : 'asc' }); }
      else if (s.measureSortItem) {
        const lid = (s.measureSortItem.locators || []).map((x) => x.measureLocatorItem?.measureIdentifier).find(Boolean);
        const r = lid && local.has(lid) ? `metric:${local.get(lid)}` : null;
        if ((s.measureSortItem.locators || []).some((x) => x.attributeLocatorItem)) this.gap(`visual:${vid}`, `${where}: its sort by a measure within one column value isn't migrated.`, 'cosmetic');
        else if (r && !sort.some((x) => x.by === r)) sort.push({ by: r, direction: lc(s.measureSortItem.direction) === 'asc' ? 'asc' : 'desc' });
      }
    }
    if (sort.length && kind !== 'kpi') v.sort = sort;
    // the insight's own filters
    const tables = meas.map((m) => this.metrics.find((x) => x.name === m.slice(7))?.home_table).filter(Boolean);
    const own = [];
    for (const f of c.filters || []) {
      const vf = this.filterOf(f, tables);
      if (!vf) continue;
      if (vf.gap) { this.gap(`visual:${vid}`, `${where}: ${vf.gap}; it isn't applied.`, 'degraded', 'Set the filter by hand in the target.'); continue; }
      if (vf.ranking) {
        const rf = vf.ranking;
        const by = local.get(rf.measure?.localIdentifier);
        const on = (rf.attributes || []).map((a) => attrLocal.get(a.localIdentifier)).find(Boolean) || view[0];
        if (by && on && Number.isInteger(rf.value)) { v.top_n = { n: rf.value, by: `metric:${by}`, field: on }; if (!v.sort) v.sort = [{ by: `metric:${by}`, direction: rf.operator === 'BOTTOM' ? 'asc' : 'desc' }]; if (rf.operator === 'BOTTOM') this.note(`${where}: bottom ${rf.value} is kept as top_n over ${by} sorted ascending.`); }
        else this.gap(`visual:${vid}`, `${where}: its ${lc(rf.operator || 'top')} ${rf.value} ranking filter isn't converted.`, 'degraded', 'Add a top N filter in the target.');
        continue;
      }
      const fid = `f-${slug(vid)}-${hash(vid, JSON.stringify(f))}`;
      const entry = { id: fid, scope: 'visual', applies_to: [vid], field: vf.field, english: `${vf.english}.`, condition: tidy(render(vf.cond)), control: { kind: vf.control === 'relative_date' ? 'relative_date' : 'none' }, ...(vf.values && !vf.values.includes(null) ? { values: vf.values, ...(vf.exclude ? { exclude: true } : {}) } : {}), source_ref: `${id}:filter:${own.length + 1}` };
      this.filters.push(entry);
      own.push(entry);
      (v.filters ||= []).push(fid);
    }
    // drills -> interactions
    for (const dr of widget.drills || []) this.drill(dr, v, page, where);
    page.visuals.push(v);
    if (meas.length) {
      const dims = [...new Set([...view, ...stack])];
      const ignored = widget.ignoreDashboardFilters || [];
      const dconds = dash.conds.filter((x) => !ignored.some((ig) => (ig.displayForm?.identifier?.id && ig.displayForm.identifier.id === x.labelId) || (ig.type === 'dateFilterReference' && x.date)));
      if (ignored.length) this.gap(`visual:${vid}`, `${where}: it ignores ${ignored.length} dashboard filter(s); in the target the page filters apply to it unless they are scoped away.`, 'cosmetic', 'Scope the page filter away from this visual.');
      const pf = [...own.map((f) => f.condition), ...dconds.map((x) => x.cond)];
      this.parity.push({ id: `pc-${slug(vid)}-${hash(page.id, vid)}`, english: `${title || kind}: ${meas.map((m) => m.slice(7)).join(', ')}${dims.length ? ` by ${dims.map((x) => pretty(x.split('.').slice(1).join('.'))).join(', ')}` : ''}.`, metric: meas[0].slice(7), by: dims, ...(pf.length ? { filters: pf } : {}), source_ref: vid });
    }
    return v;
  }

  drill(dr, v, page, where) {
    const t = dr.type;
    if (t === 'drillToDashboard') {
      const target = dr.target?.identifier?.id;
      const db = this.ws.dashboards.find((x) => x.id === target);
      if (!target || db?.id === page.source_ref) { this.interactions.push({ kind: 'cross_filter', from: v.id, english: `Clicking ${v.title || 'the visual'} filters this page.` }); return; }
      if (!db) { this.gap(`visual:${v.id}`, `${where}: it drills to dashboard ${target}, which isn't in the export.`, 'cosmetic'); return; }
      this.interactions.push({ kind: 'drill_through', from: v.id, to: `p-${slug(db.title || db.id)}-${hash(db.id)}`, english: `Clicking ${v.title || 'the visual'} opens the page ${db.title || db.id}, filtered to the clicked value.` });
    } else if (t === 'drillToCustomUrl' || t === 'drillToAttributeUrl') {
      this.interactions.push({ kind: 'url', from: v.id, ...(dr.target?.url ? { to: String(dr.target.url) } : {}), english: `Clicking ${v.title || 'the visual'} opens ${dr.target?.url ? `the link ${dr.target.url}` : 'the link stored in a hyperlink label'}.` });
    } else if (t === 'drillToInsight') {
      this.gap(`visual:${v.id}`, `${where}: it opens the insight ${dr.target?.identifier?.id} in an overlay on click; that drill isn't migrated.`, 'cosmetic', 'Add a drill-through page or tooltip in the target.');
    } else if (t === 'drillDown') {
      this.interactions.push({ kind: 'drill_down', from: v.id, english: `${v.title || 'The visual'} drills down to the next attribute of its hierarchy.` });
    } else this.gap(`visual:${v.id}`, `${where}: the ${t || 'unknown'} drill isn't migrated.`, 'cosmetic');
  }

  // ---------------------------------------------------------------- dashboards -> pages
  dashboard(db) {
    const c = db.content || {};
    const page = { id: `p-${slug(db.title || db.id)}-${hash(db.id)}`, name: db.title || db.id, english: '', visuals: [], source_ref: String(db.id) };
    const fcId = c.filterContextRef?.identifier?.id;
    const fc = this.ws.filterContexts.find((x) => x.id === fcId);
    if (fcId && !fc) this.gap(`page:${page.id}`, `${page.name}: its filter context ${fcId} isn't in the export; the dashboard filters aren't migrated.`, 'degraded');
    const dash = this.dashFilters(page, fc?.content?.filters || c.filterContext?.filters || []);
    let row = dash.controls.length ? Math.ceil(dash.controls.length / Math.min(4, dash.controls.length)) * 2 : 0;
    const layout = (sections) => {
      for (const sec of sections || []) {
        const h = sec.header || {};
        if (h.title || h.description) { page.visuals.push({ id: `v-${slug(page.id)}-header-${hash(page.id, String(row), h.title || '')}`, title: '', kind: 'text', english: 'Section header.', fields: {}, text: [h.title, h.description].filter(Boolean).join('\n'), position: { col: 0, row, width: 12, height: 1 }, source_ref: `${db.id}:section:${h.title || row}` }); row += 1; }
        let x = 0; let rowH = 0;
        for (const it of sec.items || []) {
          const wd = it.widget || {};
          const wtype = wd.type || it.type;
          const w = Math.max(1, Math.min(12, it.size?.xl?.gridWidth || (wtype === 'kpi' ? 2 : 6)));
          const hgt = Math.max(1, Math.round((it.size?.xl?.gridHeight || (wtype === 'kpi' ? 10 : 22)) / 2));
          if (x + w > 12) { x = 0; row += rowH; rowH = 0; }
          const pos = { col: x, row, width: w, height: hgt };
          this.widget(page, wd, pos, dash, db);
          x += w; rowH = Math.max(rowH, hgt);
        }
        row += rowH;
      }
    };
    layout(c.layout?.sections);
    if ((c.plugins || []).length) this.gap(`page:${page.id}`, `${page.name}: ${c.plugins.length} dashboard plugin(s) aren't migrated.`, 'degraded');
    page.visuals.unshift(...dash.controls);
    const titled = page.visuals.filter((v) => v.title && v.kind !== 'filter_control').map((v) => v.title);
    page.english = `${page.visuals.filter((v) => v.kind !== 'filter_control').length} visual(s)${titled.length ? `: ${titled.slice(0, 6).join(', ')}${titled.length > 6 ? ', …' : ''}` : ''}${dash.controls.length ? `; filters on ${dash.controls.map((x) => x.title).join(', ')}` : ''}.`;
    this.pages.push(page);
  }

  widget(page, wd, pos, dash, db) {
    const where = `${page.name} / ${wd.title || wd.type || 'widget'}`;
    switch (wd.type) {
      case 'insight': this.insight(page, wd.insight?.identifier?.id, { pos, widget: wd, dash, titleOverride: wd.title }); return;
      case 'richText': {
        const text = String(wd.content || '').replace(/^#{1,6}\s*/gm, '').replace(/[*_`]/g, '').trim();
        if (text) page.visuals.push({ id: `v-${slug(page.id)}-text-${hash(page.id, wd.localIdentifier || text, String(page.visuals.length))}`, title: '', kind: 'text', english: 'Text block.', fields: {}, text, position: pos, source_ref: String(wd.localIdentifier || `${db.id}:text`) });
        return;
      }
      case 'kpi': {
        const mid = wd.kpi?.metric?.identifier?.id;
        const o = mid && this.metricOut(mid);
        if (!o) { this.gap(`page:${page.id}`, `${where}: the KPI's metric ${mid || '?'} isn't in the export.`, 'degraded'); return; }
        const vid = `v-${slug(page.id)}-kpi-${hash(page.id, wd.localIdentifier || mid, String(page.visuals.length))}`;
        page.visuals.push({ id: vid, title: wd.title || o.name, kind: 'kpi', english: visualEnglish('kpi', { values: [`metric:${o.name}`] }), fields: { values: [`metric:${o.name}`] }, position: pos, source_ref: String(wd.localIdentifier || mid) });
        const cmp = wd.kpi?.comparisonType;
        if (cmp && cmp !== 'none') this.gap(`visual:${vid}`, `${where}: the KPI's ${cmp} comparison isn't migrated.`, 'cosmetic', 'Add a prior-period metric and a comparison in the target.');
        const ignored = wd.ignoreDashboardFilters || [];
        const pf = dash.conds.filter((x) => !ignored.some((ig) => ig.displayForm?.identifier?.id === x.labelId)).map((x) => x.cond);
        this.parity.push({ id: `pc-${slug(vid)}-${hash(page.id, vid)}`, english: `${wd.title || o.name}: ${o.name}.`, metric: o.name, by: [], ...(pf.length ? { filters: pf } : {}), source_ref: vid });
        return;
      }
      case 'visualizationSwitcher': {
        const vis = (wd.visualizations || []).map((x) => x.insight?.identifier?.id || x.identifier?.id).filter(Boolean);
        const v = vis[0] && this.insight(page, vis[0], { pos, widget: wd, dash, titleOverride: wd.title });
        for (const other of vis.slice(1)) this.placed.add(other);
        if (vis.length > 1) this.gap(`visual:${v?.id || page.id}`, `${where}: a visualization switcher; the summary shows ${vis[0]}, the alternatives ${vis.slice(1).join(', ')} aren't switchable.`, 'cosmetic', 'Add the alternatives as bookmarks or extra visuals in the target.');
        return;
      }
      case 'IDashboardLayout': {
        this.gap(`page:${page.id}`, `${where}: a nested layout (container) isn't migrated.`, 'degraded', 'Rebuild the container by hand.');
        return;
      }
      default: this.gap(`page:${page.id}`, `${where}: the dashboard widget type ${wd.type || '?'} isn't migrated.`, 'degraded');
    }
  }

  // filter context -> page filters + filter controls; conds = the saved selections (for parity)
  dashFilters(page, list) {
    const controls = []; const conds = [];
    for (const f of list) {
      const af = f.attributeFilter || f.dashboardAttributeFilter;
      const df = f.dateFilter;
      if (af) {
        const lid = af.displayForm?.identifier?.id;
        const l = this.label(lid);
        const title = af.title || l?.title || lid;
        if (!l) { this.gap(`filter:${page.id}:${lid}`, `${page.name}: the dashboard filter ${title} isn't in the LDM; it isn't migrated.`, 'degraded'); continue; }
        const field = `${l.table}.${l.column}`;
        const fid = `f-${slug(page.id)}-${slug(title)}-${hash(page.id, af.localIdentifier || lid)}`;
        const el = af.attributeElements || {};
        const vals = Array.isArray(el) ? el : el.values || el.uris || [];
        const neg = af.negativeSelection !== false;
        const single = lc(af.selectionMode) === 'single';
        const control = { kind: single ? 'single_select' : 'multi_select' };
        if (vals.length && !neg) control.default = single ? String(vals[0]) : vals.map(String);
        else if (vals.length) this.gap(`filter:${fid}`, `${page.name}: the dashboard filter ${title} starts excluding ${vals.join(', ')} in GoodData; set that default by hand.`, 'cosmetic');
        if (af.filterElementsBy?.length) this.gap(`filter:${fid}`, `${page.name}: the dashboard filter ${title} lists only values allowed by another filter (dependent filter); not migrated.`, 'cosmetic');
        this.filters.push({ id: fid, scope: 'page', applies_to: [page.id], field, english: `People can filter ${pretty(title)} on every visual of the page${vals.length ? ` (saved selection: ${neg ? 'all but ' : ''}${vals.slice(0, 8).join(', ')})` : ''}.`, condition: null, control, source_ref: String(af.localIdentifier || `${page.source_ref}:filter:${lid}`) });
        if (vals.length) { const cnd = this.valueCond({ ref: field, type: l.type }, vals, neg); if (cnd) conds.push({ labelId: lid, cond: tidy(render(cnd)) }); }
        controls.push({ fid, title, field });
      } else if (df) {
        const inst = df.dataSet?.identifier?.id || [...this.dates.keys()][0];
        if (!inst || !this.dates.has(inst)) { this.gap(`filter:${page.id}:date`, `${page.name}: the dashboard date filter reads a date that isn't in the LDM; it isn't migrated.`, 'degraded'); continue; }
        const r = this.dateRef(inst);
        const field = `${r.table}.${r.column}`;
        const fid = `f-${slug(page.id)}-date-${hash(page.id, inst, df.localIdentifier || '')}`;
        const g = String(df.granularity || '').replace(/^GDC\.time\./, '');
        const unit = UNIT[g];
        let control = { kind: 'date_range' }; let cond = null; let saved = 'all time';
        if (df.type === 'relative' && Number.isInteger(df.from) && Number.isInteger(df.to)) {
          if (!unit) { this.gap(`filter:${fid}`, `${page.name}: the dashboard date filter by ${df.granularity} has no neutral unit; its saved selection isn't migrated.`, 'cosmetic'); }
          else { control = { kind: 'relative_date', default: { unit, from: df.from, to: df.to } }; cond = this.relativeCond({ ref: field, type: r.type }, unit, df.from, df.to); saved = `${unit}s ${df.from} to ${df.to} from the current one`; }
        } else if (df.type === 'absolute' && (df.from || df.to)) {
          control = { kind: 'date_range', default: { min: df.from ? String(df.from).slice(0, 10) : null, max: df.to ? String(df.to).slice(0, 10) : null } };
          cond = this.rangeCond({ ref: field, type: r.type }, df.from, df.to); saved = `${String(df.from || '').slice(0, 10)} to ${String(df.to || '').slice(0, 10)}`;
        }
        this.filters.push({ id: fid, scope: 'page', applies_to: [page.id], field, english: `People can filter ${pretty(r.column)} by date on every visual of the page (saved selection: ${saved}).`, condition: null, control, source_ref: String(df.localIdentifier || `${page.source_ref}:filter:date`) });
        if (cond) conds.push({ date: true, cond: tidy(render(cond)) });
        controls.push({ fid, title: `${pretty(r.column)} (date)`, field });
      } else this.gap(`filter:${page.id}`, `${page.name}: the dashboard filter ${Object.keys(f)[0]} isn't migrated.`, 'cosmetic');
    }
    if (conds.length) this.note(`${page.name}: the dashboard filters' saved selections are the control defaults and the parity checks' filters; check the controls start there in the target.`);
    const per = Math.min(4, controls.length || 1); const w = Math.floor(12 / per);
    const vis = controls.map((ct, k) => ({ id: `v-${slug(page.id)}-control-${slug(ct.title)}-${hash(page.id, ct.fid)}`, title: ct.title, kind: 'filter_control', english: `Filter control on ${pretty(ct.field.split('.').slice(1).join('.'))}.`, fields: { values: [ct.field] }, filters: [ct.fid], position: { col: (k % per) * w, row: Math.floor(k / per) * 2, width: w, height: 2 }, source_ref: `filter:${ct.title}` }));
    return { controls: vis, conds };
  }

  // no dashboards: every insight on one page, two per row
  insightsPage() {
    const page = { id: `p-insights-${hash('insights')}`, name: 'Insights', english: '', visuals: [], source_ref: 'insights' };
    this.ws.insights.forEach((ins, k) => this.insight(page, ins.id, { pos: { col: (k % 2) * 6, row: Math.floor(k / 2) * 8, width: 6, height: 8 } }));
    page.english = `${page.visuals.length} visual(s), one per insight (the export has no dashboard).`;
    this.pages.push(page);
  }

  // ---------------------------------------------------------------- tables, summary
  finalizeTable(rec) {
    const d = rec.d; const conn = rec.conn;
    const t = { id: `t-${slug(rec.name)}-${hash(rec.name)}`, name: rec.name, english: '', columns: rec.columns, source_ref: String(d.id) };
    const load = (relation) => (rec.dataSource ? { load: [{ kind: 'warehouse', data_source: rec.dataSource, relation }] } : {});
    if (d.sql?.statement) t.physical = { sql: d.sql.statement, ...load({ kind: 'sql', sql: d.sql.statement }) };
    else {
      const src = d.dataSourceTableId || {};
      const p = Array.isArray(src.path) ? src.path : [];
      const table = p.length ? p[p.length - 1] : src.id || d.id;
      const schema = p.length >= 2 ? p[p.length - 2] : conn?.schema;
      const database = p.length >= 3 ? p[p.length - 3] : conn?.dbname;
      const rel = { kind: 'table', ...(database ? { database } : {}), ...(schema ? { schema } : {}), table };
      t.physical = { ...(database ? { database } : {}), ...(schema ? { schema } : {}), table, ...load(rel) };
    }
    if (rec.dataSource) t.data_source = rec.dataSource;
    const grain = (d.grain || []).map((g) => this.attrs.get(g.id)?.column).filter(Boolean);
    if (grain.length) t.grain = `one row per ${grain.join(' and ')}`;
    const from = t.physical.sql ? 'a SQL query' : [t.physical.database, t.physical.schema, t.physical.table].filter(Boolean).join('.');
    t.english = `${rec.name}: the GoodData dataset ${d.title || d.id}, from ${from}.${d.description ? ` ${d.description}` : ''}`;
    if (!t.columns.length) { t.columns.push({ name: 'Row', type: 'integer', hidden: true, role: 'dimension', physical_name: '1' }); this.gap(`table:${rec.name}`, `${rec.name} has no columns in the LDM.`, 'cosmetic'); }
    this.tables.push(t);
  }

  summary(name, input, extract) {
    const visible = this.metrics.filter((m) => !m.hidden).length;
    const s = {
      summary_version: '1.0',
      source: { tool: 'gooddata', object_type: 'workspace', object_name: name, extract: input },
      purpose: { english: `GoodData workspace "${name}": ${this.pages.length} page(s)${this.pages.length ? ` (${this.pages.map((p) => p.name).slice(0, 8).join(', ')})` : ''} over ${this.tables.length} table(s), with ${visible} metric(s).`, audience: '' },
      data_sources: this.dataSources,
      tables: this.tables, relationships: this.relationships,
      calculated_fields: this.calcFields,
      metrics: this.metrics, parameters: [], filters: this.filters, pages: this.pages,
      interactions: this.interactions,
      security: [],
      parity_checks: this.parity,
      gaps: this.gaps,
      open_questions: this.openQuestions.filter((q, i, l) => l.findIndex((y) => y.question === q.question) === i),
      review_notes: this.notes,
    };
    if (extract) reconcile(s, extract);
    return { summary: s, residue: this.residue };
  }
}

// ------------------------------------------------------------------ helpers

function tableOf(ref) { return String([ref].flat()[0]).split('.')[0]; }

// GoodData number format -> one plain section (conditional / colour sections dropped)
export function gdFormat(f) {
  if (!f) return undefined;
  return String(f).split(';')[0].replace(/\[[^\]]*\]/g, '').trim() || undefined;
}

function visualEnglish(kind, fields) {
  const all = Object.values(fields).flat();
  const ms = [...new Set(all.filter((r) => r.startsWith('metric:')))].map((m) => `"${m.slice(7)}"`);
  const ds = [...new Set(all.filter((r) => !r.startsWith('metric:')))].map((d) => pretty(d.split('.').slice(1).join('.')));
  return `${KIND_EN[kind] || kind}${ms.length ? ` of ${ms.join(', ')}` : ''}${ds.length ? ` by ${ds.join(' and ')}` : ''}.`;
}

// every item of 01-read/source-extract.json is tied to a summary item or listed as a gap (as the other direct readers do)
function reconcile(s, ex) {
  const text = JSON.stringify(s);
  const seen = (id) => text.includes(JSON.stringify(String(id)).slice(1, -1));
  const tag = (item, id) => { if (item) { (item.source_refs ||= []).push(String(id)); return true; } return false; };
  const byName = (list, n, key = 'name') => list.find((x) => lc(x[key]) === lc(n));
  const lost = (id, what) => ({ item: String(id), english: `Source ${what} has no counterpart in this summary: the compiler doesn't migrate it yet.`, severity: 'degraded', suggestion: 'Rebuild it by hand if it matters, or sign the gap off.' });
  const visuals = s.pages.flatMap((p) => p.visuals);
  for (const t of ex.tables || []) if (!seen(t.id) && !tag(byName(s.tables, t.name), t.id)) s.gaps.push(lost(t.id, `table ${t.name}`));
  for (const c of ex.calculations || []) if (!seen(c.id) && !tag(byName(s.metrics, c.name) || byName(s.calculated_fields, c.name), c.id)) s.gaps.push(lost(c.id, `${c.kind || 'calculation'} ${c.name}`));
  for (const p of ex.parameters || []) if (!seen(p.id) && !tag(byName(s.parameters || [], p.name), p.id)) s.gaps.push(lost(p.id, `parameter ${p.name}`));
  for (const f of ex.filters || []) if (!seen(f.id)) s.gaps.push(lost(f.id, `filter ${f.name || f.id}`));
  for (const pg of ex.pages || []) {
    if (!seen(pg.id) && !tag(byName(s.pages, pg.name || pg.title), pg.id)) s.gaps.push(lost(pg.id, `page ${pg.name || pg.title || pg.id}`));
    for (const v of pg.visuals || []) if (!seen(v.id) && !tag(byName(visuals, v.title || v.name, 'title'), v.id)) s.gaps.push(lost(v.id, `visual ${v.title || v.name || v.id}`));
  }
}
