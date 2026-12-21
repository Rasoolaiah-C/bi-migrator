// Omni (model files + dashboard documents) -> bi-summary.json, directly: no Power BI model, no DAX in between.
//
//   const { summary, residue } = await omniDirectToSummary(input, { sources, dialect, name, extract });
//
//   Omni files --loadOmni (ATA's loader + YAML parser, unchanged; load.mjs adds the document export shapes)-->
//   views / topics / relationships / dashboards --this file + sql.mjs (looker-direct's lowerSql)--> neutral summary
//
// - views -> tables (schema + table_name -> warehouse table; `sql:` -> the table's SQL; query views -> unreadable);
// - dimensions: a bare column ("ID") -> a column; any other SQL -> a calculated field in the neutral language, or,
//   when it has no neutral form but reads only its own view, a column the warehouse computes as written (exact);
//   bin_boundaries / groups -> CASE fields; timeframes (field[month] ...) -> one calculated field per timeframe;
// - measures -> metrics (count / count_distinct / sum / average / min / max / median / percentile / *_distinct_on,
//   `filters:` -> metric filters, level_of_detail -> grain, SQL over other measures -> ${metric:...}); a measure of a
//   view joined under one topic base is worked out over the rows that join (filter_tables), as Omni's joins do;
// - relationships.yaml -> relationships (several column pairs -> one relationship with column lists);
// - topics: access_filters -> security, always_where_* -> filters on the topic's visuals, the rest -> gaps;
// - dashboard documents -> pages, visuals (layout, sorts, limits, tile filters) and filter controls.
// Whatever has no exact neutral form is an unresolved item with a gap (residue[] for the fallback lane); a reading
// that rests on an assumption is `interpreted`, with the assumption in `notes`.
// `sources` maps the Omni connection (or "*") to a warehouse, as ATA's --sources: Omni model files carry no server.

import path from 'node:path';
import { createHash } from 'node:crypto';
import { N, Residue, render, tidy, english, pretty, refsIn, structureEnglish } from '../../../summary/neutral.mjs';
import { loadProject } from './load.mjs';
import { lowerOmniSql, omniFilter, TEMPLATED } from './sql.mjs';

const LANG = 'omni sql';
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';
const hash = (...p) => createHash('sha1').update(p.join('|')).digest('hex').slice(0, 8);
export const humanize = (s) => String(s).replace(/_+/g, ' ').trim().split(/\s+/).map((w) => (/^id$/i.test(w) ? 'ID' : w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const FIELD = /^(?:([A-Za-z0-9_]+)\.)?([A-Za-z0-9_]+)(?:\[([a-z_]+)\])?$/;
const PLAIN = /^\s*(?:"([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_$]*))\s*$/;
const QUOTE = { bigquery: '`', mysql: '`', databricks: '`' };

// Omni named formats -> summary (Excel-style) formats
const FMT = {
  usdcurrency: '$#,##0.00', usdcurrency_0: '$#,##0', usdcurrency_1: '$#,##0.0', usdcurrency_2: '$#,##0.00', currency: '$#,##0.00', currency_0: '$#,##0', currency_2: '$#,##0.00',
  eurcurrency: '€#,##0.00', eurcurrency_0: '€#,##0', eurcurrency_2: '€#,##0.00', gbpcurrency: '£#,##0.00', gbpcurrency_0: '£#,##0', gbpcurrency_2: '£#,##0.00',
  number: '#,##0.##', number_0: '#,##0', number_1: '#,##0.0', number_2: '#,##0.00', number_3: '#,##0.000', number_4: '#,##0.0000',
  percent: '0.00%', percent_0: '0%', percent_1: '0.0%', percent_2: '0.00%', percent_3: '0.000%', percent_4: '0.0000%', id: '0',
};
const fmtOf = (f) => (f?.format && FMT[String(f.format)]) || undefined;
const DAYS = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };

// Omni timeframe -> [label, summary type, neutral formula over the base]
const TF = {
  date: ['Date', 'date', (b) => N.call('DATE_TRUNC', [N.str('day'), b])],
  week: ['Week', 'date', null], // depends on the week start
  month: ['Month', 'date', (b) => N.call('DATE_TRUNC', [N.str('month'), b])],
  quarter: ['Quarter', 'date', (b) => N.call('DATE_TRUNC', [N.str('quarter'), b])],
  year: ['Year', 'integer', (b) => N.call('YEAR', [b])],
  hour: ['Hour', 'timestamp', (b) => N.call('DATE_TRUNC', [N.str('hour'), b])],
  minute: ['Minute', 'timestamp', (b) => N.call('DATE_TRUNC', [N.str('minute'), b])],
  month_name: ['Month Name', 'text', (b) => N.call('MONTHNAME_FULL', [b]), 'month_num'],
  day_of_week_name: ['Day of Week', 'text', (b) => N.call('DAYNAME_FULL', [b]), 'day_of_week'],
  month_num: ['Month Number', 'integer', (b) => N.call('MONTH', [b])],
  hour_of_day: ['Hour of Day', 'integer', (b) => N.call('HOUR', [b])],
  // Monday = 1 ... Sunday = 7, from the neutral DAYOFWEEK (0 = Sunday)
  day_of_week: ['Day of Week Number', 'integer', (b) => N.bin('+', N.call('MOD', [N.bin('+', N.call('DAYOFWEEK', [b]), N.num(6)), N.num(7)]), N.num(1))],
  day_of_month: ['Day of Month', 'integer', (b) => N.call('DAY', [b])],
  day_of_year: ['Day of Year', 'integer', (b) => N.bin('+', N.call('DATEDIFF', [N.str('day'), N.call('DATE_TRUNC', [N.str('year'), b]), b]), N.num(1))],
  quarter_of_year: ['Quarter of Year', 'integer', (b) => N.call('QUARTER', [b])],
  year_num: ['Year Number', 'integer', (b) => N.call('YEAR', [b])],
  quarter_num: ['Quarter Number', 'integer', (b) => N.call('QUARTER', [b])],
};
const CHART = {
  line: 'line', bar: 'bar', column: 'column', area: 'area', scatter: 'scatter', point: 'scatter', pointsizecolor: 'scatter', pie: 'pie', donut: 'donut',
  kpi: 'kpi', singlevalue: 'kpi', single_value: 'kpi', table: 'table', pivot: 'pivot', heatmap: 'heatmap', map: 'map_point', regionmap: 'map_filled', funnel: 'funnel', treemap: 'treemap',
  columnstacked: 'stacked_column', 'stacked-column': 'stacked_column', barstacked: 'stacked_bar', 'stacked-bar': 'stacked_bar', areastacked: 'area', linestacked: 'line',
  barline: 'combo', columnline: 'combo', markdown: 'text', text: 'text',
};
const KIND_EN = { kpi: 'KPI', column: 'Column chart', bar: 'Bar chart', stacked_column: 'Stacked column chart', stacked_bar: 'Stacked bar chart', line: 'Line chart', area: 'Area chart', pie: 'Pie chart', donut: 'Donut chart', table: 'Table', pivot: 'Pivot table', scatter: 'Scatter plot', map_point: 'Map', map_filled: 'Filled map', funnel: 'Funnel', heatmap: 'Heatmap', treemap: 'Treemap', combo: 'Combo chart' };
const AGG = { sum: 'SUM', average: 'AVG', avg: 'AVG', min: 'MIN', max: 'MAX', median: 'MEDIAN', count_distinct: 'COUNT_DISTINCT' };
const OUTER = { sum: 'sum', average: 'avg', avg: 'avg', min: 'min', max: 'max', median: 'median' };
const NUMERIC_AGG = new Set(['sum', 'average', 'avg', 'median', 'percentile', 'sum_distinct_on', 'average_distinct_on', 'median_distinct_on', 'percentile_distinct_on']);

// ------------------------------------------------------------------ entry point

export async function omniDirectToSummary(input, { sources = {}, dialect, name: forcedName, extract } = {}) {
  const proj = loadProject(input);
  if (!proj.views.size && !proj.dashboards.length) throw new Error(`omni: no Omni model files (*.view) or dashboard documents under ${input}`);
  const r = new Reader(proj, { sources: sources || {}, dialect });
  r.build();
  const name = forcedName || proj.dashboards[0]?.document?.name || [...proj.topics.values()][0]?.label || 'Omni Migration';
  return r.summary(name, path.resolve(input), extract);
}

export class Reader {
  constructor(proj, { sources, dialect }) {
    this.proj = proj; this.sources = sources; this.forcedDialect = dialect;
    this.gaps = []; this.notes = []; this.residue = []; this.openQuestions = [];
    this.tables = []; this.calcFields = []; this.metrics = []; this.relationships = []; this.parameters = []; this.filters = []; this.pages = [];
    this.security = []; this.parity = []; this.interactions = [];
    this.dataSources = [];
    this.views = new Map(); this.metricNames = new Set(); this.tableNames = new Set(); this.refType = new Map();
    for (const g of proj.gaps || []) this.gap('parse', `Couldn't read ${g.detail}.`, 'degraded');
  }

  gap(item, text, severity = 'degraded', suggestion) { if (!this.gaps.some((g) => g.item === item && g.english === text)) this.gaps.push({ item, english: text, severity, ...(suggestion ? { suggestion } : {}) }); }
  note(t) { if (!this.notes.includes(t)) this.notes.push(t); }

  // ---------------------------------------------------------------- what is used
  build() {
    const p = this.proj;
    const used = new Set(); const tfUse = new Map();
    const noteRef = (ref, base) => {
      const m = FIELD.exec(String(ref ?? ''));
      if (!m) return;
      const v = m[1] || base; if (!v) return;
      used.add(v);
      if (m[3]) { const k = `${v}.${m[2]}`; if (!tfUse.has(k)) tfUse.set(k, new Set()); tfUse.get(k).add(m[3]); }
    };
    for (const t of p.topics.values()) { if (t.base_view) used.add(t.base_view); for (const j of Object.keys(flatJoins(t.joins))) used.add(j); }
    for (const r of p.relationships) { used.add(r.join_from_view); used.add(r.join_to_view); }
    for (const d of p.dashboards) {
      for (const qp of d.dashboard.queryPresentations || []) {
        const q = qp.query || {};
        if (q.table) used.add(q.table);
        for (const f of [...(q.fields || []), ...Object.keys(q.filters || {}), ...(q.sorts || []).map((s) => s.column_name)]) noteRef(f, q.table);
      }
      for (const f of Object.values(d.filterConfig || {})) noteRef(f?.field);
      for (const m of Object.values(d.dashboard?.metadata?.tileFilterMap || {})) for (const f of Object.values(m || {})) noteRef(f);
    }
    if (!used.size) for (const v of p.views.keys()) used.add(v);
    this.tfUse = tfUse;
    const unused = [...p.views.keys()].filter((v) => !used.has(v));
    if (unused.length) this.note(`${unused.length} Omni view(s) not used by a topic, relationship or dashboard were left out: ${unused.join(', ')}.`);
    for (const v of used) if (v && !p.views.has(v)) this.gap(`view:${v}`, `View ${v} is referenced but isn't in the Omni model files.`, 'degraded', 'Add the view file to the export.');
    this.bases = new Set([...[...p.topics.values()].map((t) => t.base_view), ...p.dashboards.flatMap((d) => (d.dashboard.queryPresentations || []).map((q) => q.query?.table))].filter(Boolean));
    this.numeric = this.numericDims();
    this.joinedViews = new Set([...p.topics.values()].flatMap((t) => Object.keys(flatJoins(t.joins))));
    for (const d of p.dashboards) for (const qp of d.dashboard.queryPresentations || []) for (const f of qp.query?.fields || []) { const v = FIELD.exec(String(f))?.[1]; if (v && v !== qp.query?.table) this.joinedViews.add(v); }
    this.weekStart = DAYS[String(p.model?.week_start_day || '').toLowerCase()];
    const names = [...used].filter((v) => v && p.views.has(v));
    for (const v of names) this.materialize(v);
    const cvs = [...this.views.values()];
    // plain columns first (expressions then read them by their dimension's name), then everything else
    for (const cv of cvs) this.dimsOf(cv, true);
    for (const cv of cvs) this.dimsOf(cv, false);
    for (const cv of cvs) this.declaredTimeframes(cv);
    this.addRelationships();
    // a view joined (never a base) under exactly one base: Omni works its measures out over the rows that join
    const joinedFrom = new Map();
    const link = (v, b) => { if (v && b && v !== b) { if (!joinedFrom.has(v)) joinedFrom.set(v, new Set()); joinedFrom.get(v).add(b); } };
    for (const t of p.topics.values()) for (const j of Object.keys(flatJoins(t.joins))) link(j, t.base_view);
    for (const d of p.dashboards) for (const qp of d.dashboard.queryPresentations || []) for (const f of qp.query?.fields || []) link(FIELD.exec(String(f))?.[1], qp.query?.table);
    for (const [v, bs] of joinedFrom) { const cv = this.views.get(v); if (cv && !this.bases.has(v) && bs.size === 1 && this.views.has([...bs][0])) cv.bakedBase = [...bs][0]; }
    for (const cv of cvs) for (const mn of Object.keys(cv.def.measures || {})) this.measure(cv, mn, null);
    this.topics();
    if (p.model?.access_grants) this.gap('security:access_grants', `The Omni model limits fields or topics to users with access grants (${Object.keys(p.model.access_grants).join(', ')}); the summary has no field-level permissions: everyone who can see a table sees all its fields.`, 'blocker', 'Restrict those fields in the target (object-level security) or leave them out.');
    for (const d of p.dashboards) this.dashboard(d);
    if (!p.dashboards.length) this.gap('report', 'No dashboard documents in the input: only the model is migrated.', 'cosmetic');
    for (const cv of cvs) this.finalizeTable(cv);
  }

  // dimensions used as the value of a numeric aggregate (sum / average / ...) hold numbers
  numericDims() {
    const out = new Set();
    for (const [vn, v] of this.proj.views) for (const m of Object.values(v.measures || {})) {
      if (!NUMERIC_AGG.has(String(m?.aggregate_type || ''))) continue;
      const r = /^\s*\$\{(?:([A-Za-z0-9_]+)\.)?([A-Za-z0-9_]+)\}\s*$/.exec(String(m.sql || ''));
      if (r) out.add(`${r[1] || vn}.${r[2]}`);
    }
    return out;
  }

  // ---------------------------------------------------------------- tables
  conn() {
    if (this.connPicked !== undefined) return this.connPicked;
    const cname = this.proj.model?.connection || this.proj.model?.connection_id || '*';
    const pick = this.sources[cname] || this.sources['*'] || Object.values(this.sources)[0];
    if (!pick) {
      this.gap('connection', 'The Omni model files don\'t say which warehouse the model reads. Pick the database connection for it in BI Migrator (Connect tab), or pass sources.', 'degraded', 'Add the warehouse details so the tables can be read.');
      this.connPicked = null;
      return null;
    }
    const c = { ...pick };
    const connection = { class: c.class, ...(c.server ? { server: c.server } : {}), ...(c.warehouse ? { warehouse: c.warehouse } : {}), ...(c.dbname ? { dbname: c.dbname } : {}), ...(c.httpPath ? { httpPath: c.httpPath } : {}), ...(c.port ? { port: c.port } : {}) };
    this.dataSources.push({ id: 'ds-1', type: c.class, ...(c.server ? { host: c.server } : {}), ...(c.dbname ? { database: c.dbname } : {}), ...(c.schema ? { schema: c.schema } : {}), ...(c.warehouse ? { warehouse: c.warehouse } : {}), english: `${c.class} connection${c.server ? ` to ${c.server}` : ''}${c.dbname ? `, database ${c.dbname}` : ''} (the Omni model's connection)`, connection });
    if (!c.server) this.openQuestions.push({ question: `Which server should the Omni connection (${c.class}) use? It isn't in the export.`, blocking: false, answer: null });
    this.connPicked = c;
    return c;
  }

  uniqueTable(label) { let n = label; let k = 2; while (this.tableNames.has(n.toLowerCase())) n = `${label} (${k++})`; this.tableNames.add(n.toLowerCase()); return n; }

  materialize(name) {
    const def = this.proj.views.get(name);
    const label = def.label ? String(def.label) : humanize(name.replace(/\.query$/, ''));
    const conn = this.conn();
    const cv = { name, def, label, table: this.uniqueTable(label), dialect: String(this.forcedDialect || conn?.class || '').toLowerCase(), columns: [], byPhys: new Map(), computed: [], fields: new Map(), measures: new Map(), inProgress: new Set() };
    cv.dataSource = conn ? 'ds-1' : undefined;
    if (def.query && !def.sql) cv.src = { unreadable: `it's a query view (built from an Omni query${def.query.base_view || def.query.table ? ` on ${def.query.base_view || def.query.table}` : ''})` };
    else if (def.sql && !def.table_name) cv.src = TEMPLATED.test(String(def.sql)) ? { unreadable: 'its SQL uses Omni templating' } : { sql: String(def.sql).trim() };
    else if (def.table_name) {
      const schema = def.schema || def.folderSchema;
      const db = def.catalog || def.database;
      cv.src = { table: [db, schema, def.table_name].filter(Boolean).map(String) };
    } else cv.src = { table: [name] };
    if (cv.src.unreadable) this.gap(`table:${cv.table}`, `${cv.table}: ${cv.src.unreadable}. The table has no source the target can read.`, 'degraded', 'Land it as a warehouse table or view and point the table at it.');
    if (def.required_access_grants) this.gap(`grant:${cv.table}`, `${cv.table} is limited to users with the access grant(s) ${[].concat(def.required_access_grants).join(', ')}; the target shows it to everyone who can see the report.`, 'degraded', 'Restrict it in the target (object-level security).');
    this.views.set(name, cv);
  }

  phys(cv, col, quoted) {
    if (quoted) return col;
    if (cv.dialect === 'snowflake' || cv.dialect === 'oracle') return col.toUpperCase();
    if (cv.dialect === 'postgres' || cv.dialect === 'redshift') return col.toLowerCase();
    return col;
  }

  labelsOf(cv) {
    cv.labels ||= new Set(Object.entries(cv.def.dimensions || {}).map(([dn, d]) => this.dimLabel(dn, d).toLowerCase()));
    return cv.labels;
  }

  dimLabel(dn, d) { return d?.label ? String(d.label) : humanize(dn); }

  uniqueColumn(cv, base) {
    const taken = (n) => cv.columns.some((c) => c.name.toLowerCase() === n.toLowerCase()) || this.calcFields.some((f) => f.table === cv.table && f.name.toLowerCase() === n.toLowerCase());
    let n = base; let k = 2; while (taken(n)) n = `${base} (${k++})`;
    return n;
  }

  // a warehouse column of the view's table (made on first use: a plain dimension names it, else a hidden raw column)
  rawColumn(cv, col, quoted, { name, type, hidden = true, format, role } = {}) {
    const p = this.phys(cv, col, quoted);
    const have = cv.byPhys.get(p);
    if (have) { if (type && have.guessed && have.type === 'text' && type !== 'text') { have.type = type; have.guessed = false; this.refType.set(`${cv.table}.${have.name}`, type); } return have; }
    const raw = name || (this.labelsOf(cv).has(p.toLowerCase()) ? `${p} (raw)` : p);
    const c = { name: this.uniqueColumn(cv, raw), physical_name: p, token: quoted ? `"${col}"` : col, type: type || 'text', guessed: !type, role: role || (type === 'date' || type === 'timestamp' ? 'date' : 'dimension'), ...(hidden ? { hidden: true } : {}), ...(format ? { format } : {}) };
    cv.columns.push(c); cv.byPhys.set(p, c);
    this.refType.set(`${cv.table}.${c.name}`, c.type);
    return c;
  }

  // the summary table, once every column it reads is known
  finalizeTable(cv) {
    const t = { id: `t-${slug(cv.table)}-${hash(cv.table)}`, name: cv.table, english: '', columns: cv.columns.map(({ token, guessed, named, computed, ...c }) => ({ ...c, type: this.refType.get(`${cv.table}.${c.name}`) || c.type })), source_ref: cv.name };
    const load = (relation) => (cv.dataSource ? { load: [{ kind: 'warehouse', data_source: cv.dataSource, relation }] } : {});
    const q = QUOTE[cv.dialect] || '"';
    const qi = (s) => `${q}${String(s).replace(new RegExp(q, 'g'), q + q)}${q}`;
    const fromOf = () => (cv.src.sql ? `(${cv.src.sql})` : cv.src.table.join('.'));
    let physical;
    if (cv.src.unreadable) physical = { load: [{ kind: 'unreadable', path: cv.name, format: 'Omni view' }] };
    else if (cv.computed.length) {
      const sql = `SELECT ${[...cv.columns.filter((c) => !c.computed).map((c) => `${cv.name}.${c.token} AS ${qi(c.physical_name)}`), ...cv.computed.map((c) => `${c.sql} AS ${qi(c.physical)}`)].join(', ')} FROM ${fromOf()} AS ${cv.name}`;
      physical = { sql, ...load({ kind: 'sql', sql }) };
    } else if (cv.src.sql) physical = { sql: cv.src.sql, ...load({ kind: 'sql', sql: cv.src.sql }) };
    else {
      const [table, schema, database] = [...cv.src.table].reverse();
      const db = database || this.connPicked?.dbname;
      const rel = { kind: 'table', ...(db ? { database: db } : {}), ...(schema ? { schema } : {}), table };
      physical = { ...(db ? { database: db } : {}), ...(schema ? { schema } : {}), table, ...load(rel) };
    }
    const what = cv.src.unreadable ? 'no readable source' : cv.computed.length ? `a SQL query over ${cv.src.sql ? 'the view\'s SQL' : cv.src.table.join('.')}` : cv.src.sql ? 'the view\'s SQL query' : cv.src.table.join('.');
    t.english = `${cv.table}: the Omni view ${cv.name}, from ${what}.`;
    if (cv.dataSource) t.data_source = cv.dataSource;
    t.physical = physical;
    if (!t.columns.length) { t.columns.push({ name: 'Row', type: 'integer', hidden: true, role: 'dimension', physical_name: '1' }); this.gap(`table:${cv.table}`, `${cv.table} has no dimensions.`, 'cosmetic'); }
    this.tables.push(t);
  }

  // ---------------------------------------------------------------- dimensions
  dimsOf(cv, plainOnly) {
    for (const [dn, d] of Object.entries(cv.def.dimensions || {})) {
      if (plainOnly && !this.isPlain(d, dn)) continue;
      try { this.dim(cv, dn); } catch (e) { if (!(e instanceof Residue)) throw e; }
    }
  }

  isPlain(d, dn) { return !d?.bin_boundaries && !d?.groups && PLAIN.test(this.dimSql(d, dn)) && !/^(true|false|null)$/i.test(this.dimSql(d, dn).trim()); }
  dimSql(d, dn) { return d?.sql !== undefined && d?.sql !== null ? String(d.sql) : `"${dn}"`; }

  // the declared type (when the view says) or what the field's use and name suggest
  dimType(cv, dn, d) {
    const t = String(d?.type || '').toLowerCase();
    if (/^(string|text)$/.test(t)) return 'text';
    if (/^(number|numeric|integer|int|float|decimal)$/.test(t)) return 'number';
    if (t === 'date') return 'date';
    if (/^(time|timestamp|datetime)$/.test(t)) return 'timestamp';
    if (/^(boolean|yesno|bool)$/.test(t)) return 'boolean';
    if (d?.timeframes || this.tfUse.get(`${cv.name}.${dn}`)?.size || /(_at|_date|_time|^date|_ts)$/i.test(dn)) return 'timestamp';
    if (this.numeric.has(`${cv.name}.${dn}`) || /currency|number|percent/.test(String(d?.format || '')) || /(price|amount|revenue|cost|qty|quantity|total|margin|units|_pct|count|sales)$/i.test(dn)) return 'number';
    return null;
  }

  // a dimension (or `field[timeframe]`) of view `cv` -> { kind, ref, type, unresolved? }; throws Residue for an unknown name
  dim(cv, fname, tf) {
    if (tf && tf !== 'raw') return this.timeframe(cv, fname, tf);
    if (cv.fields.has(fname)) return cv.fields.get(fname);
    const d = cv.def.dimensions?.[fname];
    if (d === undefined) throw new Residue(`unknown dimension ${cv.name}.${fname}`);
    if (cv.inProgress.has(fname)) throw new Residue(`circular reference through ${cv.name}.${fname}`);
    cv.inProgress.add(fname);
    try { cv.fields.set(fname, this.makeDim(cv, fname, d || {})); } finally { cv.inProgress.delete(fname); }
    return cv.fields.get(fname);
  }

  makeDim(cv, dn, d) {
    const label = this.dimLabel(dn, d);
    const hidden = !!d.hidden;
    const format = fmtOf(d);
    const sql = this.dimSql(d, dn);
    const declared = this.dimType(cv, dn, d);
    if (d.required_access_grants) this.gap(`grant:${cv.table}.${label}`, `${cv.table}.${label} is limited to users with the access grant(s) ${[].concat(d.required_access_grants).join(', ')}; the target shows it to everyone who can see the table.`, 'degraded', 'Restrict it in the target (object-level security).');
    const plain = this.isPlain(d, dn) && PLAIN.exec(sql);
    if (plain) {
      const col = plain[1] || plain[2] || plain[3]; const quoted = !plain[3];
      const p = this.phys(cv, col, quoted);
      const have = cv.byPhys.get(p);
      if (have) {
        // a second dimension on the same warehouse column (or one an expression already read): a field equal to it
        if (declared && have.guessed) { have.type = declared; have.guessed = false; this.refType.set(`${cv.table}.${have.name}`, declared); }
        return this.calcField(cv, { name: label, type: this.refType.get(`${cv.table}.${have.name}`) || have.type, ast: N.ref(`${cv.table}.${have.name}`), source: sql, hidden, format, omniName: dn });
      }
      const type = declared || 'text';
      const c = this.rawColumn(cv, col, quoted, { name: label, type, hidden, format, role: d.primary_key || /(^id|_id|_key)$/i.test(dn) ? 'key' : type === 'date' || type === 'timestamp' ? 'date' : type === 'number' ? 'measure_base' : 'dimension' });
      c.named = true; c.guessed = !declared;
      if (d.description) c.english = oneLine(d.description);
      return { kind: 'column', ref: `${cv.table}.${c.name}`, type, time: type === 'date' || type === 'timestamp' };
    }
    let ast; let type; const notes = [];
    try {
      if (TEMPLATED.test(sql)) throw new Residue('it uses Omni templating ({{ }} / {% %}: user attributes or filter values)');
      const x = this.lower(cv, sql, 'row');
      if (d.bin_boundaries) {
        ast = binCase(x, [].concat(d.bin_boundaries).map(Number));
        type = 'text';
        notes.push('bins labelled "< lo", ">= lo and < hi" and ">= hi" (Omni\'s own bin labels may read differently; the bins are the same)');
      } else if (d.groups) {
        ({ ast } = this.groupCase(x, d, this.typeOf(x)));
        if (d.else === undefined) notes.push('values in no group are left empty (the view sets no `else` label)');
        type = 'text';
      } else { ast = x; type = declared && declared !== 'timestamp' ? declared : this.typeOf(x) || declared || 'text'; }
      if (this.joinedViews.has(cv.name) && absorbsNull(ast)) notes.push(`Omni works it out on the joined rows, so a row with no matching ${cv.table} row gets the value the formula gives for an empty input; the summary works it out per ${cv.table} row, so such rows show it empty`);
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      const computed = this.computedColumn(cv, dn, d, label, declared || 'text', hidden, format, e.message);
      if (computed) return computed;
      return this.unresolvedField(cv, dn, label, declared || 'text', e.message, sql, hidden);
    }
    return this.calcField(cv, { name: label, type, ast, source: sql, hidden, format, omniName: dn, notes });
  }

  groupCase(x, d, xType) {
    const whens = [];
    for (const g of [].concat(d.groups)) {
      if (!g || g.name === undefined) throw new Residue('a group without a name');
      const { ast, notes } = omniFilter(x, g.filter ?? g.is ?? null, xType || 'text');
      if (notes.length) throw new Residue(`group ${g.name}: ${notes.join('; ')}`);
      whens.push([ast || N.bool(true), N.str(String(g.name))]);
    }
    if (!whens.length) throw new Residue('groups without any group');
    return { ast: N.case(whens, d.else !== undefined ? N.str(String(d.else)) : null) };
  }

  // a dimension whose SQL has no neutral form but reads only its own view: the warehouse computes it as written
  computedColumn(cv, dn, d, label, type, hidden, format, why) {
    if (d.bin_boundaries || d.groups || cv.src.unreadable || !cv.dataSource || TEMPLATED.test(this.dimSql(d, dn))) return null;
    let sql;
    try { sql = this.sqlText(cv, this.dimSql(d, dn), [dn]); } catch { return null; }
    const physical = dn;
    const c = { name: this.uniqueColumn(cv, label), physical_name: physical, token: physical, type, role: 'dimension', computed: true, named: true, ...(hidden ? { hidden: true } : {}), ...(format ? { format } : {}), english: `Computed by the warehouse as in Omni: ${oneLine(sql).slice(0, 200)}` };
    cv.columns.push(c); cv.computed.push({ physical, sql });
    this.refType.set(`${cv.table}.${c.name}`, type);
    this.note(`${cv.table}.${c.name}: the warehouse computes it with the Omni SQL as written (${why}).`);
    return { kind: 'column', ref: `${cv.table}.${c.name}`, type };
  }

  // Omni's own textual expansion: ${view.field} of the same view -> (its SQL); another view's field can't be inlined
  sqlText(cv, sql, stack = []) {
    if (TEMPLATED.test(sql)) throw new Residue('templating');
    return String(sql).replace(/\$\{([^}]+)\}/g, (_, ref) => {
      const m = FIELD.exec(ref);
      if (!m || m[3]) throw new Residue(`\${${ref}}`);
      if ((m[1] || cv.name) !== cv.name) throw new Residue(`reads another view (\${${ref}})`);
      const d = cv.def.dimensions?.[m[2]];
      if (d === undefined) throw new Residue(`\${${ref}} isn't a dimension of this view`);
      if (stack.includes(m[2])) throw new Residue(`circular reference through ${m[2]}`);
      return `(${this.sqlText(cv, this.dimSql(d, m[2]), [...stack, m[2]])})`;
    });
  }

  calcField(cv, { name, type, ast, source, hidden, format, english: en, notes = [], confidence, omniName, sortBy }) {
    const n = this.uniqueColumn(cv, name);
    const id = `cf-${slug(cv.table)}-${slug(n)}-${hash(cv.table, n)}`;
    const conf = confidence || (notes.length ? 'interpreted' : 'exact');
    const item = { id, name: n, table: cv.table, type, english: en || (ast ? `${pretty(n)}: ${english(ast)}, per ${cv.table} row.` : `${pretty(n)}.`), formula: ast ? tidy(render(ast)) : null, confidence: conf, source_expression: String(source), source_language: LANG, source_ref: `${cv.name}.${omniName || name}`, ...(hidden ? { hidden: true } : {}), ...(format ? { format } : {}), ...(notes.length ? { notes: notes.join('; ') } : {}), ...(sortBy ? { sort_by: sortBy } : {}) };
    this.calcFields.push(item);
    this.refType.set(`${cv.table}.${n}`, type);
    return { kind: 'field', ref: `${cv.table}.${n}`, type, item, time: type === 'date' || type === 'timestamp' };
  }

  unresolvedField(cv, dn, name, type, reason, source, hidden) {
    const e = this.calcField(cv, { name, type, ast: null, source, hidden, confidence: 'unresolved', english: `Not converted automatically: ${reason}.`, omniName: dn });
    this.residue.push({ id: e.item.id, kind: 'calculated_field', name: e.item.name, table: cv.table, source_expression: String(source), reason });
    this.gap(e.item.id, `Field ${cv.table}.${e.item.name} (${oneLine(source).slice(0, 160)}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one.');
    return { ...e, unresolved: true };
  }

  // ---------------------------------------------------------------- timeframes
  declaredTimeframes(cv) {
    for (const [dn, d] of Object.entries(cv.def.dimensions || {})) {
      const tfs = new Set([...[].concat(d?.timeframes || []).map(String), ...(this.tfUse.get(`${cv.name}.${dn}`) || [])]);
      for (const tf of tfs) if (tf !== 'raw') { try { this.timeframe(cv, dn, tf); } catch (e) { if (!(e instanceof Residue)) throw e; } }
    }
  }

  timeframe(cv, dn, tf, helper = false) {
    const key = `${dn}[${tf}]`;
    if (cv.fields.has(key)) return cv.fields.get(key);
    const base = this.dim(cv, dn);
    const d = cv.def.dimensions?.[dn] || {};
    const label = this.dimLabel(dn, d);
    const spec = TF[tf];
    let e;
    if (base.unresolved) e = this.unresolvedField(cv, `${dn}[${tf}]`, `${label} (${spec?.[0] || humanize(tf)})`, spec?.[1] || 'text', `its base dimension ${dn} isn't converted`, `${this.dimSql(d, dn)} [${tf}]`, d.hidden);
    else if (!spec) e = this.unresolvedField(cv, `${dn}[${tf}]`, `${label} (${humanize(tf)})`, 'text', `the timeframe ${tf} has no neutral form`, `${this.dimSql(d, dn)} [${tf}]`, d.hidden);
    else {
      // the base holds dates / times
      const bt = base.type === 'date' ? 'date' : 'timestamp';
      if (base.kind === 'column') { const c = cv.columns.find((x) => `${cv.table}.${x.name}` === base.ref); if (c && (c.guessed || c.type === 'text')) { c.type = bt; c.guessed = false; c.role = c.role === 'key' ? c.role : 'date'; this.refType.set(base.ref, bt); } }
      const b = N.ref(base.ref);
      const notes = [];
      let ast;
      if (tf === 'week') {
        const ws = this.weekStart;
        if (ws === undefined) notes.push('weeks start on Monday (Omni takes the week start from the model / connection settings, which the export doesn\'t carry)');
        ast = (ws ?? 1) === 1 ? N.call('DATE_TRUNC', [N.str('week'), b]) : N.call('DATEADD', [N.str('day'), N.neg(N.call('MOD', [N.bin('+', N.call('DAYOFWEEK', [b]), N.num(7 - ws)), N.num(7)])), N.call('DATE_TRUNC', [N.str('day'), b])]);
      } else ast = spec[2](b);
      const type = tf === 'hour' || tf === 'minute' ? bt : spec[1];
      const sortHelper = spec[3];
      let sortBy;
      if (sortHelper) sortBy = this.timeframe(cv, dn, sortHelper, true).item?.name;
      const wanted = [].concat(d.timeframes || []).map(String).includes(tf) || this.tfUse.get(`${cv.name}.${dn}`)?.has(tf);
      e = this.calcField(cv, { name: `${label} (${spec[0]})`, type, ast, source: `${this.dimSql(d, dn)} [${tf}]`, hidden: d.hidden || (helper && !wanted), omniName: `${dn}[${tf}]`, notes, sortBy });
    }
    cv.fields.set(key, e);
    return e;
  }

  // ---------------------------------------------------------------- lowering
  ctx(cv, mode, base) {
    return {
      dialect: cv.dialect, mode,
      tableCol: (col, quoted, hint) => N.ref(`${cv.table}.${this.rawColumn(cv, col, quoted, { type: hintType(hint) }).name}`),
      ref: (name, hint) => {
        if (name === 'TABLE') throw new Residue('${TABLE} without a column');
        const m = FIELD.exec(name);
        if (!m) throw new Residue(`reference \${${name}}`);
        const target = m[1] ? this.views.get(m[1]) : cv;
        if (!target) throw new Residue(`\${${name}}: ${m[1]} isn't a view of the model`);
        if (target.def.measures?.[m[2]] !== undefined && !m[3]) {
          if (mode !== 'measure') throw new Residue(`measure \${${name}} used in a row-level expression`);
          const mn = this.measure(target, m[2], base);
          if (!mn) throw new Residue(`measure \${${name}} isn't converted`);
          return N.ref(`metric:${mn}`);
        }
        const e = this.dim(target, m[2], m[3]);
        if (e.unresolved) throw new Residue(`\${${name}} isn't converted`);
        if (e.kind === 'column' && hint) { const c = target.columns.find((x) => `${target.table}.${x.name}` === e.ref); if (c?.guessed && hintType(hint)) { c.type = hintType(hint); c.guessed = false; this.refType.set(e.ref, c.type); e.type = c.type; } }
        return N.ref(e.ref);
      },
    };
  }

  lower(cv, sql, mode, base = null) { return lowerOmniSql(sql, this.ctx(cv, mode, base)); }

  typeOf(n) {
    if (!n) return null;
    switch (n.t) {
      case 'num': return 'number';
      case 'str': return 'text';
      case 'bool': return 'boolean';
      case 'null': return null;
      case 'ref': return n.name.startsWith('metric:') ? 'number' : this.refType.get(n.name) || null;
      case 'bin': return ['+', '-', '*', '/'].includes(n.op) ? (['date', 'timestamp'].includes(this.typeOf(n.l)) && ['+', '-'].includes(n.op) ? this.typeOf(n.l) : 'number') : n.op === '||' ? 'text' : 'boolean';
      case 'not': case 'in': case 'like': case 'isnull': return 'boolean';
      case 'neg': return 'number';
      case 'cast': return { TEXT: 'text', INTEGER: 'integer', NUMBER: 'number', DATE: 'date', TIMESTAMP: 'timestamp', BOOLEAN: 'boolean' }[n.type] || null;
      case 'case': return [...n.whens.map((w) => w[1]), n.else].map((x) => this.typeOf(x)).find(Boolean) || null;
      case 'call': {
        const f = n.fn;
        if (['DATE_TRUNC'].includes(f)) return this.typeOf(n.args[1]) === 'date' ? 'date' : (['day', 'week', 'month', 'quarter', 'year'].includes(n.args[0]?.v) ? 'date' : 'timestamp');
        if (f === 'DATEADD') return this.typeOf(n.args[2]) || 'timestamp';
        if (f === 'CURRENT_DATE') return 'date';
        if (f === 'CURRENT_TIMESTAMP') return 'timestamp';
        if (['DATEDIFF', 'YEAR', 'QUARTER', 'MONTH', 'DAY', 'HOUR', 'MINUTE', 'DAYOFWEEK', 'LENGTH', 'COUNT', 'COUNT_DISTINCT'].includes(f)) return 'integer';
        if (['COALESCE', 'NULLIF', 'GREATEST', 'LEAST', 'MIN', 'MAX'].includes(f)) return n.args.map((x) => this.typeOf(x)).find(Boolean) || null;
        if (['UPPER', 'LOWER', 'TRIM', 'LEFT', 'RIGHT', 'SUBSTR', 'REPLACE', 'CONCAT', 'SPLIT_PART', 'MONTHNAME', 'DAYNAME', 'MONTHNAME_FULL', 'DAYNAME_FULL'].includes(f)) return 'text';
        if (['CONTAINS', 'STARTSWITH', 'ENDSWITH'].includes(f)) return 'boolean';
        return 'number';
      }
      default: return null;
    }
  }

  // ---------------------------------------------------------------- relationships
  addRelationships() {
    for (const r of this.proj.relationships) {
      const from = this.views.get(r.join_from_view); const to = this.views.get(r.join_to_view);
      const where = `relationship ${r.join_from_view} -> ${r.join_to_view}`;
      const item = `join:${r.join_from_view}.${r.join_to_view}`;
      if (!from || !to) { this.gap(item, `${where}: a view isn't in the model files; the relationship isn't built.`, 'degraded'); continue; }
      const jt = String(r.join_type || 'always_left').toLowerCase();
      if (/cross/.test(jt)) { this.gap(item, `${where}: a cross join isn't migrated.`, 'degraded'); continue; }
      const type = String(r.relationship_type || 'many_to_one');
      let pairs;
      try { pairs = this.joinPairs(r, from, to); } catch (e) {
        if (!(e instanceof Residue)) throw e;
        this.gap(item, `${where}: ${e.message}; the relationship isn't built.`, 'degraded', 'Relate the tables in the target by hand (or add a combined key column).');
        continue;
      }
      // `from` is the many side
      const flip = type === 'one_to_many';
      const [fromCols, toCols] = flip ? [pairs.map((p) => p[1]), pairs.map((p) => p[0])] : [pairs.map((p) => p[0]), pairs.map((p) => p[1])];
      const [fromT, toT] = flip ? [to, from] : [from, to];
      const card = type === 'one_to_one' ? 'one_to_one' : type === 'many_to_many' ? 'many_to_many' : 'many_to_one';
      const join = /inner/.test(jt) ? 'inner' : /full/.test(jt) ? 'full' : 'left';
      const rel = { from: fromCols.length === 1 ? fromCols[0] : fromCols, to: toCols.length === 1 ? toCols[0] : toCols, cardinality: card, join, active: true, english: '' };
      if (flip && join === 'inner') rel.join = 'inner';
      const same = this.relationships.find((x) => JSON.stringify([x.from, x.to]) === JSON.stringify([rel.from, rel.to]) || JSON.stringify([x.from, x.to]) === JSON.stringify([rel.to, rel.from]));
      if (same) continue;
      if (this.relationships.some((x) => tableOf(x.from) === fromT.table && tableOf(x.to) === toT.table && x.active !== false)) rel.active = false;
      const by = fromCols.map((c) => c.split('.').slice(1).join('.')).join(' and ');
      rel.english = `Each ${fromT.table} row belongs to ${card === 'many_to_many' ? 'many' : 'one'} ${toT.table} (by ${by})${join !== 'left' ? `; ${join} join` : ''}${rel.active ? '' : '; inactive (a second path between the same tables)'}.`;
      rel.source_ref = `${r.join_from_view}->${r.join_to_view}`;
      if (flip) this.note(`${where}: one_to_many; the summary relates ${fromT.table} (many) to ${toT.table} (one).`);
      if (r.where_sql || r.where) this.gap(item, `${where}: its join condition filter (${oneLine(r.where_sql || r.where)}) isn't applied.`, 'degraded', 'Apply it as a filter on the joined table.');
      this.relationships.push(rel);
    }
  }

  // on_sql -> [[fromRef, toRef], ...]; only ${a.x} = ${b.y} equalities joined by AND
  joinPairs(r, from, to) {
    if (!r.on_sql) throw new Residue('no on_sql');
    if (/\bBETWEEN\b|\bOR\b/i.test(String(r.on_sql))) throw new Residue(`on_sql '${oneLine(r.on_sql)}' isn't field = field equalities joined by AND`);
    return splitAnd(String(r.on_sql)).map((c) => {
      const m = /^\s*\(?\s*\$\{([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\}\s*=\s*\$\{([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\}\s*\)?\s*$/.exec(c);
      if (!m) throw new Residue(`on_sql '${oneLine(c)}' isn't a field = field equality`);
      let [, v1, f1, v2, f2] = m;
      if (v1 === to.name && v2 === from.name) [v1, f1, v2, f2] = [v2, f2, v1, f1];
      if (v1 !== from.name || v2 !== to.name) throw new Residue(`on_sql '${oneLine(c)}' doesn't link ${from.name} to ${to.name}`);
      const a = this.dim(from, f1); const b = this.dim(to, f2);
      if (a.unresolved || b.unresolved) throw new Residue(`a join key (${f1} / ${f2}) isn't converted`);
      return [a.ref, b.ref];
    });
  }

  // ---------------------------------------------------------------- metrics
  uniqueMetric(base, cv) {
    let n = base;
    if (this.metricNames.has(n.toLowerCase())) n = `${base} (${cv.label})`;
    let k = 2; const b = n; while (this.metricNames.has(n.toLowerCase())) n = `${b} (${k++})`;
    this.metricNames.add(n.toLowerCase());
    return n;
  }

  // the metric for measure `mn` of `cv` asked from a query whose base view is `base` -> its name (null: not made)
  measure(cv, mn, base) {
    const ctxBase = base && base !== cv.name && base !== cv.bakedBase && this.views.has(base) ? base : null;
    const key = `${mn}::${ctxBase || ''}`;
    if (cv.measures.has(key)) return cv.measures.get(key)?.name ?? null;
    const m = cv.def.measures?.[mn];
    if (m === undefined) return null;
    const md = m || {};
    cv.measures.set(key, null); // cycle guard
    const label = md.label ? String(md.label) : humanize(mn);
    const baseCv = ctxBase && this.views.get(ctxBase);
    const name = this.uniqueMetric(baseCv ? `${label} (${baseCv.label})` : label, cv);
    const source = md.sql !== undefined && md.sql !== null ? String(md.sql) : `aggregate_type: ${md.aggregate_type || 'count'}`;
    const item = { id: `m-${slug(name)}-${hash(cv.table, name)}`, name, home_table: cv.table, source_expression: source, source_language: LANG, source_ref: `${cv.name}.${mn}`, ...(fmtOf(md) ? { format: fmtOf(md) } : {}), ...(md.hidden ? { hidden: true } : {}), ...(md.description ? { description: oneLine(md.description) } : {}) };
    const rec = { name, item: null };
    cv.measures.set(key, rec);
    if (md.required_access_grants) this.gap(`grant:${name}`, `Metric "${name}" is limited to users with the access grant(s) ${[].concat(md.required_access_grants).join(', ')}; the target shows it to everyone.`, 'degraded', 'Restrict it in the target (object-level security).');
    try {
      const r = this.measureLogic(cv, mn, md, name, ctxBase);
      const over = baseCv || (cv.bakedBase && this.views.get(cv.bakedBase));
      const ft = over && over !== cv ? [over.table] : null;
      if (ft) r.english = r.english.replace(/\.$/, `, over the ${cv.table} rows that join to ${ft[0]} rows (the topic's rows).`);
      rec.item = { ...item, english: r.english, formula: tidy(render(r.ast)), ...(r.filters?.length ? { filters: r.filters } : {}), ...(ft ? { filter_tables: ft } : {}), ...(r.grain ? { grain: r.grain } : {}), confidence: r.notes.length ? 'interpreted' : 'exact', ...(r.notes.length ? { notes: r.notes.join('; ') } : {}) };
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      if (ctxBase) { cv.measures.set(key, null); this.metricNames.delete(name.toLowerCase()); return null; }
      rec.item = { ...item, english: `Not converted automatically: ${e.message}.`, formula: null, confidence: 'unresolved' };
      this.residue.push({ id: item.id, kind: 'metric', name, source_expression: source, reason: e.message });
      this.gap(item.id, `Metric "${name}" (${oneLine(source).slice(0, 160)}) has no automatic translation: ${e.message}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one; the target gets a named placeholder until then.');
    }
    delete rec.item.description;
    this.metrics.push(rec.item);
    return name;
  }

  // a row value of `cv` for an aggregate: reads only its table, or becomes a hidden field on it
  rowValue(cv, sql, metricName) {
    const ast = this.lower(cv, sql, 'row');
    const tables = new Set(refsIn(ast).map((r) => r.split('.')[0]));
    if ([...tables].every((t) => t === cv.table)) return ast;
    const e = this.calcField(cv, { name: `${metricName} (value)`, type: this.typeOf(ast) || 'number', ast, source: sql, hidden: true, omniName: `${metricName} value`, english: `The row value ${metricName} aggregates: ${english(ast)}, per ${cv.table} row (read through the relationships).` });
    return N.ref(e.ref);
  }

  measureLogic(cv, mn, m, name, base) {
    const agg = String(m.aggregate_type || '').toLowerCase();
    const sql = m.sql !== undefined && m.sql !== null ? String(m.sql) : null;
    if (sql && TEMPLATED.test(sql)) throw new Residue('it uses Omni templating ({{ }} / {% %})');
    const notes = [];
    const filters = this.measureFilters(cv, m, notes);
    const out = (ast, extra = {}) => {
      const r = { ast, filters: filters.map((x) => tidy(render(x))), notes, ...extra };
      const s = structureEnglish({ filters: r.filters, grain: r.grain }, filters);
      const e = english(ast);
      r.english = `${e[0].toUpperCase()}${e.slice(1)}${s ? `, ${s}` : ''}.`;
      return r;
    };
    const value = () => {
      if (!sql) throw new Residue(`aggregate_type ${agg} without sql`);
      return this.rowValue(cv, sql, name);
    };
    let core;
    switch (agg) {
      case 'count':
        if (sql) { notes.push('aggregate_type count with sql read as counting the rows where the SQL value is not empty'); core = N.call('COUNT', [value()]); } else core = N.call('COUNT', [N.num(1)]);
        break;
      case 'sum': case 'average': case 'avg': case 'min': case 'max': case 'median': case 'count_distinct':
        core = N.call(AGG[agg], [value()]);
        break;
      case 'percentile': {
        const p = Number(m.percentile);
        if (Number.isNaN(p)) throw new Residue('percentile without a numeric percentile');
        core = N.call('PERCENTILE', [value(), N.num(p / 100)]);
        break;
      }
      case 'sum_distinct_on': case 'average_distinct_on': {
        const k = /^\s*\$\{([^}]+)\}\s*$/.exec(String(m.custom_primary_key_sql || ''));
        if (!k) throw new Residue(`${agg}: custom_primary_key_sql must be a field reference`);
        const key = this.lower(cv, `\${${k[1]}}`, 'row');
        if (key.t !== 'ref') throw new Residue(`${agg}: the distinct key isn't a plain field`);
        if (m.level_of_detail) throw new Residue(`${agg} with level_of_detail`);
        return out(N.call('MAX', [value()]), { grain: { type: 'include', dimensions: [key.name], aggregate: agg === 'sum_distinct_on' ? 'sum' : 'avg' } });
      }
      case 'list': throw new Residue('aggregate_type list (a list of the distinct values) has no neutral form');
      case '': {
        if (!sql) throw new Residue('a measure without sql or aggregate_type');
        if (filters.length) throw new Residue('filters on a measure without aggregate_type');
        if (m.level_of_detail) throw new Residue('level_of_detail on a measure without aggregate_type');
        const ast = this.lower(cv, sql, 'measure', base);
        if (!hasAggOrMetric(ast)) throw new Residue('its SQL aggregates nothing');
        const bare = bareFields(ast);
        if (bare.length) throw new Residue(`it reads ${bare.join(', ')} outside an aggregate (a value per row inside a measure)`);
        return out(ast);
      }
      default: throw new Residue(`aggregate_type ${agg}`);
    }
    const lod = m.level_of_detail;
    if (!lod) return out(core);
    // level_of_detail: fixed [dims] / always_include [dims] (+ an inner aggregate_type)
    const dimsOf = (list) => [].concat(list || []).map((f) => {
      const x = FIELD.exec(String(f));
      const t = x && (x[1] ? this.views.get(x[1]) : cv);
      if (!t) throw new Residue(`level_of_detail field ${f}`);
      const e = this.dim(t, x[2], x[3]);
      if (e.unresolved) throw new Residue(`level_of_detail field ${f} isn't converted`);
      return e.ref;
    });
    notes.push(`Omni level_of_detail ${JSON.stringify(lod)} read as the neutral grain`);
    if (lod.fixed !== undefined) {
      if (lod.aggregate_type) throw new Residue('level_of_detail fixed with its own aggregate_type');
      return out(core, { grain: { type: 'fixed', dimensions: dimsOf(lod.fixed), ...(lod.cancel_query_filters ? {} : { keep_selections: true }) } });
    }
    if (lod.always_include !== undefined) {
      const outer = OUTER[agg];
      if (!outer) throw new Residue(`level_of_detail always_include under aggregate_type ${agg}`);
      const inner = String(lod.aggregate_type || agg).toLowerCase();
      if (!AGG[inner]) throw new Residue(`level_of_detail aggregate_type ${inner}`);
      const v = core.args[0];
      return out(N.call(AGG[inner], [v]), { grain: { type: 'include', dimensions: dimsOf(lod.always_include), aggregate: outer } });
    }
    throw new Residue(`level_of_detail ${JSON.stringify(lod)}`);
  }

  // `filters: { view.field: { is: ... } }` -> neutral conditions (assumptions -> notes)
  measureFilters(cv, m, notes) {
    const out = [];
    for (const [k, cond] of Object.entries(m.filters || {})) {
      const x = FIELD.exec(k);
      const t = x && (x[1] ? this.views.get(x[1]) : cv);
      if (!t) throw new Residue(`metric filter on ${k}: the field isn't in the model`);
      if (t.def.measures?.[x[2]] !== undefined && !x[3]) throw new Residue(`metric filter on the measure ${k}`);
      const e = this.dim(t, x[2], x[3]);
      if (e.unresolved) throw new Residue(`metric filter on ${k}: the field isn't converted`);
      const r = omniFilter(N.ref(e.ref), cond, this.refType.get(e.ref) || e.type);
      notes.push(...r.notes);
      if (r.ast) out.push(r.ast);
    }
    return out;
  }

  // ---------------------------------------------------------------- topics
  topicNamed(n) {
    if (!n) return null;
    const lc = String(n).toLowerCase();
    for (const [k, t] of this.proj.topics) if (k.toLowerCase() === lc || String(t.label || '').toLowerCase() === lc) return { key: k, t };
    return null;
  }

  topics() {
    this.topicFilters = new Map(); // topic key -> [{ field, ast, text }]
    for (const [tn, t] of this.proj.topics) {
      const baseCv = this.views.get(t.base_view);
      for (const af of [].concat(t.access_filters || [])) {
        const where = `Topic ${tn}: access_filters on ${af.field} (user attribute ${af.user_attribute})`;
        const x = FIELD.exec(String(af.field || ''));
        const tv = x && (x[1] ? this.views.get(x[1]) : baseCv);
        let e = null;
        try { e = tv && this.dim(tv, x[2], x[3]); } catch (err) { if (!(err instanceof Residue)) throw err; }
        if (!e || e.unresolved || !af.user_attribute) { this.gap(`security:${tn}`, `${where} isn't converted.`, 'blocker', 'Recreate the row-level security in the target.'); continue; }
        const rule = `\${${e.ref}} = \${user:attribute:${af.user_attribute}}`;
        const bypass = [].concat(af.values_for_unfiltered || []);
        if (!this.security.some((s) => s.rule === rule)) {
          this.security.push({ id: `sec-${slug(tn)}-${hash(tn, af.field, af.user_attribute)}`, kind: 'row_level', english: `People see only the rows whose ${pretty(e.ref.split('.').slice(1).join('.'))} matches their ${af.user_attribute} user attribute (topic ${tn})${bypass.length ? `; in Omni, people whose attribute is ${bypass.map((v) => `"${v}"`).join(' or ')} see every row` : ''}.`, rule, applies_to: [e.ref.split('.')[0]], source_expression: `access_filters: { field: ${af.field}, user_attribute: ${af.user_attribute}${bypass.length ? `, values_for_unfiltered: [${bypass.join(', ')}]` : ''} }`, source_ref: `${tn}.access_filters` });
        }
        if (bypass.length) this.gap(`security:${tn}`, `${where}: people whose ${af.user_attribute} attribute is ${bypass.map((v) => `"${v}"`).join(' or ')} see every row in Omni; the summary's rule has no such exception.`, 'degraded', 'Add the unfiltered value(s) to the role in the target (for example a role without the filter for those users).');
      }
      if (t.required_access_grants) this.gap(`grant:topic:${tn}`, `Topic ${tn} is limited to users with the access grant(s) ${[].concat(t.required_access_grants).join(', ')}; the target has no such restriction.`, 'degraded', 'Restrict the rebuilt content in the target.');
      if (t.default_filters) this.gap(`topic:${tn}`, `Topic ${tn} starts new queries filtered on ${Object.keys(t.default_filters).join(', ')} (default_filters, removable by the user); dashboards keep their own saved filters, nothing else carries them.`, 'cosmetic');
      if (t.fields) this.note(`Topic ${tn} lists which fields people can pick (${oneLine(JSON.stringify(t.fields)).slice(0, 120)}); the summary keeps every field of its views.`);
      // always_where_sql / always_where_filters: every query of the topic is filtered -> filters on its visuals
      const conds = [];
      if (baseCv && t.always_where_sql) {
        try { conds.push({ ast: this.lower(baseCv, String(t.always_where_sql), 'row'), text: String(t.always_where_sql) }); } catch (e) {
          if (!(e instanceof Residue)) throw e;
          this.gap(`topic:${tn}`, `Topic ${tn} always filters its rows (always_where_sql: ${oneLine(t.always_where_sql)}), which has no neutral form (${e.message}); it isn't applied.`, 'degraded', 'Apply the condition as a data source filter where this topic\'s content is rebuilt.');
        }
      }
      for (const [k, cond] of Object.entries(t.always_where_filters || {})) {
        try {
          const x = FIELD.exec(k);
          const tv = x && (x[1] ? this.views.get(x[1]) : baseCv);
          if (!tv) throw new Residue(`${k} isn't in the model`);
          const e = this.dim(tv, x[2], x[3]);
          if (e.unresolved) throw new Residue(`${k} isn't converted`);
          const r = omniFilter(N.ref(e.ref), cond, this.refType.get(e.ref) || e.type);
          if (r.notes.length) throw new Residue(r.notes.join('; '));
          if (r.ast) conds.push({ ast: r.ast, text: `${k}: ${JSON.stringify(cond)}` });
        } catch (e) {
          if (!(e instanceof Residue)) throw e;
          this.gap(`topic:${tn}`, `Topic ${tn} always filters on ${k} (${JSON.stringify(cond)}), which isn't converted (${e.message}).`, 'degraded', 'Apply it as a data source filter where this topic\'s content is rebuilt.');
        }
      }
      if (conds.length) {
        this.topicFilters.set(tn, conds);
        this.gap(`topic:${tn}`, `Topic ${tn} always filters its rows (${conds.map((c) => oneLine(c.text)).join('; ')}): the summary filters the visuals built on the topic; the metrics themselves don't carry the condition elsewhere.`, 'cosmetic');
      }
    }
  }

  // ---------------------------------------------------------------- dashboards
  // 'view.field[tf]' asked from base view `base` -> 'Table.Column' | 'metric:Name' (Residue when it can't be bound)
  bind(ref, base) {
    const m = FIELD.exec(String(ref));
    if (!m) throw new Residue(`field ${ref}`);
    const cv = this.views.get(m[1] || base);
    if (!cv) throw new Residue(`view ${m[1] || base} isn't converted`);
    if (cv.def.measures?.[m[2]] !== undefined && !m[3]) {
      const n = this.measure(cv, m[2], base);
      if (!n) throw new Residue(`measure ${ref} isn't converted`);
      return `metric:${n}`;
    }
    const e = this.dim(cv, m[2], m[3]);
    if (e.unresolved) throw new Residue(`${ref} isn't converted`);
    return e.ref;
  }

  typeOfRef(r) { return r.startsWith('metric:') ? 'number' : this.refType.get(r) || 'text'; }

  dashboard(d) {
    const dash = d.dashboard;
    const pname = d.document?.name || d.file || 'Dashboard';
    const pid = d.document?.identifier || d.file || pname;
    const page = { id: `p-${slug(pid)}-${hash(pid)}`, name: pname, english: '', visuals: [], source_ref: String(pid) };
    const where = (t) => `${page.name}${t ? ` / ${t}` : ''}`;
    const layout = new Map((dash.metadata?.layouts?.lg || dash.metadata?.layouts?.md || []).map((l) => [String(l.i), l]));
    for (const qp of dash.queryPresentations || []) {
      const title = qp.name || '';
      const vid = `v-${slug(page.id)}-${slug(qp.id || title)}-${hash(page.id, qp.id, title)}`;
      const l = layout.get(String(qp.id));
      const position = l ? (() => { const col = Math.max(0, Math.min(11, Math.round((l.x || 0) / 2))); return { col, row: l.y || 0, width: Math.max(1, Math.min(12 - col, Math.round((l.w || 2) / 2))), height: l.h || 6 }; })() : undefined;
      const ct = String(qp.visConfig?.chartType || qp.query?.visConfig?.chartType || (qp.markdown ? 'markdown' : 'table'));
      if (qp.markdown !== undefined || qp.type === 'markdown' || /^(markdown|text)$/i.test(ct)) {
        page.visuals.push({ id: vid, title, kind: 'text', english: 'Text block.', fields: {}, text: stripMarkdown(qp.markdown ?? qp.text ?? title) || title, ...(position ? { position } : {}), source_ref: String(qp.id) });
        continue;
      }
      const q = qp.query || {};
      if (qp.isSql || q.userEditedSQL || q.sql) { this.gap(`visual:${vid}`, `${where(title)}: a SQL tile (its own SQL query) isn't migrated.`, 'degraded', 'Rebuild it on a table or view holding that query.'); continue; }
      const base = q.table;
      if (!this.views.has(base)) { this.gap(`visual:${vid}`, `${where(title)}: its view ${base} isn't converted.`, 'degraded'); continue; }
      let kind = CHART[ct.toLowerCase()];
      const format = {};
      if (!kind) { kind = 'table'; this.gap(`visual:${vid}`, `${where(title)}: chart type ${ct} is shown as a table.`, 'cosmetic'); }
      if (/^(areastacked|linestacked)$/i.test(ct)) format.stacked = true;
      const dims = []; const meas = []; const piv = [];
      for (const ref of q.fields || []) {
        try {
          const b = this.bind(ref, base);
          if (b.startsWith('metric:')) meas.push(b); else if ((q.pivots || []).includes(ref)) piv.push(b); else dims.push(b);
        } catch (e) {
          if (!(e instanceof Residue)) throw e;
          this.gap(`visual:${vid}`, `${where(title)}: ${ref} isn't shown (${e.message}).`, 'degraded', 'Add it in the target.');
        }
      }
      for (const c of q.calculations || []) this.gap(`visual:${vid}`, `${where(title)}: the table calculation ${c.label || c.field || c.calc_name || ''} (${oneLine(c.expression || c.sql_expression || c.formula || '')}) isn't migrated.`, 'degraded', 'Add it in the target (a visual calculation / table calculation).');
      if (kind === 'table' && piv.length) kind = 'pivot';
      const fields = {};
      switch (kind) {
        case 'kpi': fields.values = meas.slice(0, 1); if (meas.length > 1) this.note(`${where(title)}: a KPI with ${meas.length} measures shows the first.`); if (dims.length) this.note(`${where(title)}: the KPI's breakdown by ${dims.join(', ')} isn't carried over.`); break;
        case 'table': fields.values = [...dims, ...meas]; break;
        case 'pivot': fields.rows = dims; fields.columns = piv; fields.values = meas; break;
        case 'scatter': fields.detail = dims; fields.color = piv; fields.x = meas.slice(0, 1); fields.y = meas.slice(1, 2); if (meas[2]) fields.size = [meas[2]]; break;
        case 'heatmap': fields.x = dims.slice(0, 1); fields.y = [...dims.slice(1, 2), ...piv].slice(0, 1); fields.color = meas.slice(0, 1); break;
        case 'map_point': fields.x = dims; fields.size = meas.slice(0, 1); fields.color = piv; break;
        case 'map_filled': fields.x = dims; fields.y = meas.slice(0, 1); break;
        case 'pie': case 'donut': case 'funnel': case 'treemap': fields.x = [...dims, ...piv]; fields.y = meas; break;
        default: fields.x = dims; fields.y = meas; fields.color = piv;
      }
      for (const k of Object.keys(fields)) if (!fields[k]?.length) delete fields[k];
      if (!Object.keys(fields).length) { this.gap(`visual:${vid}`, `${where(title)}: no field could be shown; the visual isn't migrated.`, 'degraded'); continue; }
      const v = { id: vid, title, kind, english: visualEnglish(kind, fields), fields, ...(Object.keys(format).length ? { format } : {}), ...(position ? { position } : {}), source_ref: String(qp.id) };
      const sort = [];
      for (const s of q.sorts || []) { try { sort.push({ by: this.bind(s.column_name, base), direction: s.sort_descending ? 'desc' : 'asc' }); } catch { /* reported with the fields */ } }
      if (sort.length && kind !== 'kpi') v.sort = sort;
      const lim = Number(q.limit);
      if (lim && sort[0]?.by.startsWith('metric:') && sort[0].direction === 'desc' && dims.length && kind !== 'kpi' && lim < 500) v.top_n = { n: lim, by: sort[0].by, field: dims[0] };
      // the tile's own filters, then the topic's always-on filters
      for (const [ref, cond] of Object.entries(q.filters || {})) {
        let b;
        try { b = this.bind(ref, base); } catch (e) { if (!(e instanceof Residue)) throw e; this.gap(`visual:${vid}`, `${where(title)}: filter ${ref} ${JSON.stringify(cond)} isn't applied (${e.message}).`, 'degraded'); continue; }
        if (b.startsWith('metric:')) { this.gap(`visual:${vid}`, `${where(title)}: filter on the measure ${ref} ${JSON.stringify(cond)} isn't applied.`, 'degraded', 'Add a visual-level filter on the metric in the target.'); continue; }
        let r;
        try { r = omniFilter(N.ref(b), cond, this.typeOfRef(b)); } catch (e) { if (!(e instanceof Residue)) throw e; this.gap(`visual:${vid}`, `${where(title)}: filter ${ref} ${JSON.stringify(cond)} has no exact neutral form (${e.message}); it isn't applied.`, 'degraded', 'Set the filter by hand in the target.'); continue; }
        if (!r.ast) continue;
        if (r.notes.length) this.note(`${where(title)}: filter ${ref}: ${r.notes.join('; ')}.`);
        this.addVisualFilter(v, b, r.ast, `${qp.id}:${ref}`);
      }
      const topic = this.topicNamed(q.join_paths_from_topic_name || qp.topicName) || [...this.proj.topics].map(([k, t]) => ({ key: k, t })).find((x) => x.t.base_view === base);
      for (const c of (topic && this.topicFilters.get(topic.key)) || []) {
        const field = refsIn(c.ast)[0];
        if (field) this.addVisualFilter(v, field, c.ast, `${topic.key}:always_where`);
      }
      page.visuals.push(v);
      if (meas.length) this.parity.push({ id: `pc-${slug(vid)}-${hash(page.id, vid)}`, english: `${title || kind}: ${meas.map((x) => x.slice(7)).join(', ')}${dims.length ? ` by ${dims.map((x) => pretty(x.split('.').slice(1).join('.'))).join(', ')}` : ''}.`, metric: meas[0].slice(7), by: dims, ...(v.filters?.length ? { filters: v.filters.map((fid) => this.filters.find((f) => f.id === fid)?.condition).filter(Boolean) } : {}), source_ref: vid });
    }
    this.dashboardFilters(d, page, where);
    const titled = page.visuals.filter((x) => x.title).map((x) => x.title);
    page.english = `${page.visuals.length} visual(s)${titled.length ? `: ${titled.slice(0, 6).join(', ')}${titled.length > 6 ? ', …' : ''}` : ''}.`;
    this.pages.push(page);
  }

  addVisualFilter(v, field, ast, sourceRef) {
    const fid = `f-${slug(v.id)}-${hash(v.id, sourceRef, render(ast))}`;
    if (this.filters.some((f) => f.id === fid)) return;
    this.filters.push({ id: fid, scope: 'visual', applies_to: [v.id], field, english: `${pretty(field.split('.').slice(1).join('.'))}: ${english(ast)}.`, condition: tidy(render(ast)), control: { kind: 'none' }, source_ref: sourceRef });
    (v.filters ||= []).push(fid);
  }

  // filterConfig + tileFilterMap -> page filter controls on the tiles that listen, in a band above the tiles
  dashboardFilters(d, page, where) {
    const tfm = d.dashboard.metadata?.tileFilterMap || {};
    const controls = [];
    for (const [fkey, f] of Object.entries(d.filterConfig || {})) {
      if (!f || typeof f !== 'object') continue;
      const label = f.label || humanize(fkey);
      const fid = `f-${slug(page.id)}-${slug(fkey)}-${hash(page.id, fkey)}`;
      const tiles = Object.entries(tfm).filter(([, m]) => m && m[fkey]);
      const refs = [...new Set(tiles.map(([, m]) => m[fkey]))];
      const ref = refs[0] || f.field;
      if (!ref) { this.gap(`filter:${fid}`, `${where()}: dashboard filter '${label}' has no field.`, 'cosmetic'); continue; }
      let b;
      try { b = this.bind(ref, FIELD.exec(String(ref))?.[1]); } catch (e) {
        if (!(e instanceof Residue)) throw e;
        this.gap(`filter:${fid}`, `${where()}: dashboard filter '${label}' (${ref}) isn't converted (${e.message}).`, 'degraded');
        continue;
      }
      if (b.startsWith('metric:')) { this.gap(`filter:${fid}`, `${where()}: dashboard filter '${label}' filters a measure; not converted.`, 'degraded'); continue; }
      if (refs.length > 1) this.gap(`filter:${fid}`, `${where()}: dashboard filter '${label}' is mapped to different fields per tile (${refs.join(', ')}); the summary filters ${b} on all of them.`, 'cosmetic');
      const applies = tiles.map(([tid]) => page.visuals.find((v) => v.source_ref === String(tid))?.id).filter(Boolean);
      const type = this.typeOfRef(b);
      const ftype = String(f.type || '').toLowerCase();
      const control = { kind: ftype === 'date' || type === 'date' || type === 'timestamp' ? 'date_range' : ftype === 'number' || type === 'number' || type === 'integer' ? 'range' : f.multiple === false ? 'single_select' : 'multi_select' };
      const def = f.default ?? f.defaultValue ?? (f.values?.length ? { is: f.values } : undefined);
      if (def !== undefined && def !== null && def !== '') {
        const isList = typeof def === 'object' && !Array.isArray(def) && Object.keys(def).length === 1 && def.is !== undefined && ![].concat(def.is).includes(null);
        if (isList && control.kind !== 'date_range') control.default = [].concat(def.is).map(String);
        else {
          if (def?.kind && control.kind === 'date_range') control.kind = 'relative_date';
          this.gap(`filter:${fid}`, `${where()}: dashboard filter '${label}' starts at ${JSON.stringify(def)} in Omni; set that default by hand.`, 'cosmetic');
        }
      }
      controls.push({ fid, title: label, field: b });
      const visualCount = page.visuals.filter((v) => !['text', 'filter_control'].includes(v.kind)).length;
      this.filters.push({ id: fid, scope: 'page', applies_to: applies.length ? applies : [page.id], field: b, english: `People can filter ${pretty(b.split('.').slice(1).join('.'))}${applies.length && applies.length < visualCount ? ` on ${applies.length} of the page's visuals` : ''}.`, condition: null, control, source_ref: `${page.source_ref}:${fkey}` });
    }
    if (controls.length) {
      const per = Math.min(4, controls.length); const w = Math.floor(12 / per); const band = Math.ceil(controls.length / per) * 2;
      for (const v of page.visuals) if (v.position) v.position.row += band;
      page.visuals.unshift(...controls.map((c, k) => ({ id: `v-${slug(page.id)}-control-${slug(c.title)}-${hash(page.id, c.fid)}`, title: c.title, kind: 'filter_control', english: `Filter control on ${pretty(c.field.split('.').slice(1).join('.'))}.`, fields: { values: [c.field] }, filters: [c.fid], position: { col: (k % per) * w, row: Math.floor(k / per) * 2, width: w, height: 2 }, source_ref: `${page.source_ref}:filter:${c.title}` })));
    }
  }

  // ---------------------------------------------------------------- the summary
  summary(name, input, extract) {
    const visible = this.metrics.filter((m) => !m.hidden).length;
    const s = {
      summary_version: '1.0',
      source: { tool: 'omni', object_type: 'dashboard', object_name: name, extract: input },
      purpose: { english: `Omni dashboard "${name}": ${this.pages.length} page(s)${this.pages.length ? ` (${this.pages.map((p) => p.name).slice(0, 8).join(', ')})` : ''} over ${this.tables.length} table(s), with ${visible} metric(s).`, audience: '' },
      data_sources: this.dataSources,
      tables: this.tables, relationships: this.relationships,
      calculated_fields: this.calcFields,
      metrics: this.metrics, parameters: this.parameters, filters: this.filters, pages: this.pages,
      interactions: this.interactions,
      security: this.security,
      parity_checks: this.parity,
      gaps: this.gaps,
      open_questions: dedupe(this.openQuestions, (q) => q.question),
      review_notes: this.notes,
    };
    if (extract) reconcile(s, extract);
    return { summary: s, residue: this.residue };
  }
}

// ------------------------------------------------------------------ helpers

function flatJoins(j, out = {}) { for (const [k, v] of Object.entries(j || {})) { out[k] = true; if (v && typeof v === 'object') flatJoins(v, out); } return out; }
const tableOf = (ref) => String([ref].flat()[0]).split('.')[0];
const hintType = (h) => (['number', 'date', 'timestamp', 'integer', 'boolean'].includes(h) ? h : undefined);

// bin_boundaries [b0, b1, ...] -> CASE: "< b0", ">= b0 and < b1", ..., ">= bn"
export function binCase(x, bounds) {
  const b = bounds.filter((n) => !Number.isNaN(n)).sort((p, q) => p - q);
  if (!b.length) throw new Residue('bin_boundaries without numbers');
  const whens = [[N.isnull(x), N.null()], [N.bin('<', x, N.num(b[0])), N.str(`< ${b[0]}`)]];
  for (let i = 0; i < b.length - 1; i++) whens.push([N.bin('<', x, N.num(b[i + 1])), N.str(`>= ${b[i]} and < ${b[i + 1]}`)]);
  return N.case(whens, N.str(`>= ${b[b.length - 1]}`));
}

export function splitAnd(sql) {
  const out = []; let depth = 0; let cur = ''; let q = null;
  const s = String(sql);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { cur += c; if (c === q) q = null; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === '(') depth++; else if (c === ')') depth--;
    if (depth === 0 && /\s/.test(c) && /^\s+AND\s+/i.test(s.slice(i))) { const m = /^\s+AND\s+/i.exec(s.slice(i)); out.push(cur); cur = ''; i += m[0].length - 1; continue; }
    cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

// a row formula that turns an empty input into a value (COALESCE, IS NULL, CASE ... ELSE)
function absorbsNull(ast) {
  let found = false;
  const walk = (n) => {
    if (!n || typeof n !== 'object' || found) return;
    if ((n.t === 'call' && ['COALESCE', 'ZEROIFNULL', 'IFNULL', 'NVL'].includes(n.fn)) || n.t === 'isnull') { found = true; return; }
    if (n.t === 'case' && n.else && n.else.t !== 'null') { found = true; return; }
    for (const v of Object.values(n)) { if (Array.isArray(v)) v.forEach((x) => (Array.isArray(x) ? x.forEach(walk) : walk(x))); else if (v && typeof v === 'object') walk(v); }
  };
  walk(ast);
  return found;
}

const AGGS = new Set(['SUM', 'AVG', 'MIN', 'MAX', 'COUNT', 'COUNT_DISTINCT', 'MEDIAN', 'STDDEV', 'STDDEV_POP', 'VARIANCE', 'VAR_POP', 'PERCENTILE']);

// column / field references that no aggregate encloses
function bareFields(ast) {
  const out = [];
  const walk = (n, inAgg) => {
    if (!n || typeof n !== 'object') return;
    if (n.t === 'ref') { if (!inAgg && !n.name.startsWith('metric:') && !n.name.startsWith('param:')) out.push(`\${${n.name}}`); return; }
    const agg = inAgg || (n.t === 'call' && AGGS.has(n.fn));
    for (const v of Object.values(n)) { if (Array.isArray(v)) v.forEach((x) => (Array.isArray(x) ? x.forEach((y) => walk(y, agg)) : walk(x, agg))); else if (v && typeof v === 'object') walk(v, agg); }
  };
  walk(ast, false);
  return [...new Set(out)];
}

function hasAggOrMetric(ast) {
  let found = false;
  const walk = (n) => { if (!n || typeof n !== 'object') return; if ((n.t === 'call' && AGGS.has(n.fn)) || (n.t === 'ref' && n.name.startsWith('metric:'))) found = true; for (const v of Object.values(n)) { if (Array.isArray(v)) v.forEach((x) => (Array.isArray(x) ? x.forEach(walk) : walk(x))); else if (v && typeof v === 'object') walk(v); } };
  walk(ast);
  return found;
}

function visualEnglish(kind, fields) {
  const all = Object.entries(fields).filter(([r]) => r !== 'tooltip').flatMap(([, l]) => l);
  const ms = all.filter((r) => r.startsWith('metric:')).map((m) => `"${m.slice(7)}"`);
  const ds = [...new Set(all.filter((r) => !r.startsWith('metric:')))].map((d) => pretty(d.split('.').slice(1).join('.')));
  return `${KIND_EN[kind] || kind}${ms.length ? ` of ${ms.join(', ')}` : ''}${ds.length ? ` by ${ds.join(' and ')}` : ''}.`;
}

const stripMarkdown = (s) => String(s ?? '').replace(/<[^>]+>/g, '').replace(/^#+\s*/gm, '').replace(/[*_`]/g, '').trim();
const dedupe = (list, key) => list.filter((x, i) => list.findIndex((y) => key(y) === key(x)) === i);

// every item of 01-read/source-extract.json is tied to a summary item or listed as a gap (as the other readers do)
function reconcile(s, ex) {
  const text = JSON.stringify(s);
  const seen = (id) => text.includes(JSON.stringify(String(id)).slice(1, -1));
  const lc = (x) => String(x ?? '').toLowerCase();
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
