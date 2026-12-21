// ThoughtSpot (TML: model / worksheet + tables + liveboards / answers) -> bi-summary.json, directly: no Power BI model
// in between.
//
//   const { summary, residue } = await thoughtspotDirectToSummary(input, { sources, dialect, name, extract });
//
//   TML files --loadTml + parseTsFormula (ATA's, unchanged)--> TML objects + formula trees --this file + formula.mjs--> neutral
//
// - model tables -> tables (one per model table / alias: a role-played table keeps its own name and reads the physical
//   table it plays); the columns are the physical columns the model uses, named after the model column that shows them;
// - joins -> relationships (several column pairs -> a multi-column relationship; ONE_TO_MANY -> the many side first);
// - formulas -> calculated fields (row level) or metrics (aggregate; formula.mjs: *_if -> metric filters, group_* ->
//   grain, cumulative / moving / rank -> window); a MEASURE column -> a metric with its aggregation ("Total Net Revenue");
// - parameters -> parameters; model filters -> global filters; RLS rules -> security;
// - liveboards / answers -> pages, visuals (answer columns -> fields, search-query filters -> visual filters, sort / top N),
//   liveboard filters -> filter controls, note tiles -> text.
// Each formula keeps its ThoughtSpot text as source_expression ('thoughtspot formula'). Whatever has no exact neutral
// form is an unresolved item with a gap (residue[] for the fallback lane). `sources` maps ThoughtSpot connection names
// (or '*') to the warehouse, as ATA's --sources.

import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadTml } from '../via-powerbi/vendor/thoughtspot.mjs';
import { N, Residue, render, tidy, english, pretty, refsIn, structureEnglish } from '../../../summary/neutral.mjs';
import { parseFormula, classify, lowerRow, lowerMetric } from './formula.mjs';
import { parseSearch, relativeKeyword } from './search.mjs';

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';
const hash = (...p) => createHash('sha1').update(p.join('|')).digest('hex').slice(0, 8);
const up = (s) => String(s ?? '').toUpperCase();

const TYPE_OF = { VARCHAR: 'text', CHAR: 'text', STRING: 'text', TEXT: 'text', BOOL: 'boolean', BOOLEAN: 'boolean', INT32: 'integer', INT64: 'integer', INTEGER: 'integer', BIGINT: 'integer', DOUBLE: 'number', FLOAT: 'number', DECIMAL: 'number', NUMBER: 'number', DATE: 'date', DATE_TIME: 'timestamp', DATETIME: 'timestamp', TIMESTAMP: 'timestamp', TIME: 'text' };
const CONN_CLASS = { RDBMS_SNOWFLAKE: 'snowflake', SNOWFLAKE: 'snowflake', RDBMS_REDSHIFT: 'redshift', RDBMS_POSTGRES: 'postgres', RDBMS_GCP_BIGQUERY: 'bigquery', RDBMS_DATABRICKS: 'databricks', RDBMS_AZURE_SQL_DATAWAREHOUSE: 'sqlserver', RDBMS_SQL_SERVER: 'sqlserver', RDBMS_ORACLE: 'oracle', RDBMS_MYSQL: 'mysql', RDBMS_TERADATA: 'teradata' };
// column aggregation property -> neutral aggregate, ThoughtSpot's label for it in answers, its formula function
const AGG_PROP = { SUM: 'SUM', AVERAGE: 'AVG', AVG: 'AVG', COUNT: 'COUNT', COUNT_DISTINCT: 'COUNT_DISTINCT', UNIQUE_COUNT: 'COUNT_DISTINCT', MIN: 'MIN', MAX: 'MAX', MEDIAN: 'MEDIAN', STD_DEVIATION: 'STDDEV', STDDEV: 'STDDEV', VARIANCE: 'VARIANCE' };
const LABEL = { SUM: 'Total', AVG: 'Average', COUNT: 'Number of', COUNT_DISTINCT: 'Unique Number of', MIN: 'Minimum', MAX: 'Maximum', MEDIAN: 'Median', STDDEV: 'Std Deviation', VARIANCE: 'Variance' };
const TS_FN = { SUM: 'sum', AVG: 'average', COUNT: 'count', COUNT_DISTINCT: 'unique count', MIN: 'min', MAX: 'max', MEDIAN: 'median', STDDEV: 'stddev', VARIANCE: 'variance' };
const AGG_PREFIX = [
  ['Unique Number of ', 'COUNT_DISTINCT'], ['Unique Count of ', 'COUNT_DISTINCT'], ['Unique Count ', 'COUNT_DISTINCT'], ['Total ', 'SUM'], ['Sum of ', 'SUM'], ['Average ', 'AVG'], ['Avg ', 'AVG'],
  ['Number of ', 'COUNT'], ['Count of ', 'COUNT'], ['Count ', 'COUNT'], ['Minimum ', 'MIN'], ['Min ', 'MIN'], ['Maximum ', 'MAX'], ['Max ', 'MAX'],
  ['Median ', 'MEDIAN'], ['Std Deviation ', 'STDDEV'], ['Standard Deviation ', 'STDDEV'], ['Variance ', 'VARIANCE'],
];
// answer date buckets -> [label, summary type, neutral formula]
const BUCKET = {
  hourly: ['Hour', 'timestamp', (x) => N.call('DATE_TRUNC', [N.str('hour'), x])],
  daily: ['Day', 'date', (x) => N.call('DATE_TRUNC', [N.str('day'), x])],
  weekly: ['Week', 'date', (x) => N.call('DATE_TRUNC', [N.str('week'), x])],
  monthly: ['Month', 'date', (x) => N.call('DATE_TRUNC', [N.str('month'), x])],
  quarterly: ['Quarter', 'date', (x) => N.call('DATE_TRUNC', [N.str('quarter'), x])],
  yearly: ['Year', 'integer', (x) => N.call('YEAR', [x])],
};
const BUCKET_WORD = { hour: 'hourly', hourly: 'hourly', day: 'daily', daily: 'daily', week: 'weekly', weekly: 'weekly', month: 'monthly', monthly: 'monthly', quarter: 'quarterly', quarterly: 'quarterly', year: 'yearly', yearly: 'yearly' };
const CHART = {
  KPI: 'kpi', COLUMN: 'column', ADVANCED_COLUMN: 'column', STACKED_COLUMN: 'stacked_column', BAR: 'bar', STACKED_BAR: 'stacked_bar', LINE: 'line', AREA: 'area', STACKED_AREA: 'area',
  PIE: 'pie', DONUT: 'donut', SCATTER: 'scatter', BUBBLE: 'bubble', PIVOT_TABLE: 'pivot', TABLE: 'table', LINE_COLUMN: 'combo', LINE_STACKED_COLUMN: 'combo', COMBO: 'combo',
  FUNNEL: 'funnel', WATERFALL: 'waterfall', TREEMAP: 'treemap', HEATMAP: 'heatmap', GEO_AREA: 'map_filled', GEO_EARTH_AREA: 'map_filled', GEO_BUBBLE: 'map_point', GEO_EARTH_BAR: 'map_point', GEO_HEATMAP: 'map_point',
};
const KIND_EN = { kpi: 'KPI', column: 'Column chart', bar: 'Bar chart', stacked_column: 'Stacked column chart', stacked_bar: 'Stacked bar chart', line: 'Line chart', area: 'Area chart', pie: 'Pie chart', donut: 'Donut chart', table: 'Table', pivot: 'Pivot table', scatter: 'Scatter plot', bubble: 'Bubble chart', map_point: 'Map', map_filled: 'Filled map', waterfall: 'Waterfall', funnel: 'Funnel', treemap: 'Treemap', heatmap: 'Heat map', combo: 'Combo chart' };

// ------------------------------------------------------------------ entry point

export async function thoughtspotDirectToSummary(input, { sources = {}, dialect, name: forcedName, extract } = {}) {
  const tml = loadTml([path.resolve(input)]);
  const r = new Reader(tml, { sources: sources || {}, dialect });
  r.build();
  const name = forcedName || tml.liveboards[0]?.name || tml.answers[0]?.name || r.model?.name || 'ThoughtSpot Migration';
  return r.summary(name, path.resolve(input), extract);
}

// ------------------------------------------------------------------ the reader

export class Reader {
  constructor(tml, { sources, dialect }) {
    this.tml = tml; this.sources = sources; this.dialect = dialect;
    this.gaps = []; this.notes = []; this.residue = []; this.openQuestions = [];
    this.tables = []; this.calcFields = []; this.metrics = []; this.relationships = []; this.parameters = []; this.filters = []; this.pages = [];
    this.security = []; this.parity = []; this.dataSources = []; this.dsKey = new Map();
    this.aliases = new Map();   // model table alias (and table_path id) -> alias record
    this.cols = new Map();      // model column / formula name (lower) -> entry
    this.formulasById = new Map();
    this.params = new Map();    // parameter id / name (lower) -> summary parameter
    this.metricNames = new Set(); this.metricKey = new Map(); this.buckets = new Map();
    this.inferred = [];
  }

  gap(item, text, severity = 'degraded', suggestion) { if (!this.gaps.some((g) => g.item === item && g.english === text)) this.gaps.push({ item, english: text, severity, ...(suggestion ? { suggestion } : {}) }); }
  note(t) { if (!this.notes.includes(t)) this.notes.push(t); }

  build() {
    const model = this.pickModel();
    if (!model) {
      this.gap('model', 'No model or worksheet TML in the input: export the liveboard with its associated objects.', 'blocker');
      return;
    }
    this.model = model.kind === 'worksheet' ? normalizeWorksheet(model) : model;
    this.addTables();
    this.registerColumns();
    this.addJoins();
    this.addParameters();
    for (const e of new Set(this.cols.values())) if (e.kind === 'formula') this.formulaOut(e);
    for (const e of new Set(this.cols.values())) if (e.isMeasure) this.defaultMetric(e);
    this.modelFilters();
    this.addSecurity();
    for (const lb of this.tml.liveboards) this.liveboard(lb);
    for (const a of this.tml.answers) this.answerPage(a);
    if (!this.tml.liveboards.length && !this.tml.answers.length) this.gap('report', 'No liveboards or answers in the input: only the model is migrated.', 'cosmetic');
    for (const a of new Set(this.aliases.values())) this.finalizeTable(a);
    if (this.inferred.length) this.gap('connection', `No table TML for ${this.inferred.join(', ')}: each is read as a warehouse table of the same name in the sources' database / schema, with column types guessed from the column names. Export the model with its associated objects (tables) for the exact names and types.`, 'degraded', 'Re-export with associated objects, or check the column types in the target.');
  }

  // one model per run: the one the liveboards' answers read (else the first)
  pickModel() {
    const { models } = this.tml;
    if (models.length <= 1) return models[0];
    const used = new Map();
    for (const a of [...this.tml.liveboards.flatMap((lb) => (lb.visualizations || []).map((v) => v.answer).filter(Boolean)), ...this.tml.answers]) {
      for (const t of a.tables || []) for (const m of models) if (m.guid === t.fqn || m.name === t.name || m.name === t.id) used.set(m, (used.get(m) || 0) + 1);
    }
    const pick = [...used.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] || models[0];
    this.gap('model', `${models.length} models / worksheets in the input; only '${pick.name}' is migrated (${models.filter((m) => m !== pick).map((m) => m.name).join(', ')} left out). Migrate one model per run.`, 'degraded');
    return pick;
  }

  // ---------------------------------------------------------------- tables
  tableTml(mt) {
    const T = this.tml.tables;
    return T.get(mt.name) || [...T.values()].find((x) => x.guid && x.guid === mt.fqn) || null;
  }

  addTables() {
    const m = this.model;
    const paths = new Map((m.table_paths || []).map((tp) => [tp.id, tp]));
    const seen = [];
    for (const mt of m.model_tables || []) {
      const alias = mt.alias || mt.name;
      let tt = this.tableTml(mt);
      // a role-played table: the same table object (fqn) as an earlier model table, or a table_path onto another table
      const twin = seen.find((x) => mt.fqn && x.mt.fqn === mt.fqn && x.name !== alias);
      const viaPath = paths.get(alias)?.table;
      if (!tt && viaPath && viaPath !== alias) tt = this.tml.tables.get(viaPath) || null;
      const physName = tt?.db_table || tt?.name || twin?.physName || (viaPath && viaPath !== alias ? viaPath : mt.name);
      if (!tt && twin) tt = twin.tt;
      const a = { name: this.uniqueTable(alias), alias, mt, tt, physName, cols: new Map(), columns: [], role: twin || (viaPath && viaPath !== alias) ? physName : null };
      if (!tt) this.inferred.push(alias);
      const conn = this.connFor(tt);
      a.dialect = String(this.dialect || conn?.class || '').toLowerCase();
      a.dataSource = conn ? this.dataSource(conn, tt?.connection?.name || '*', tt?.db || conn.dbname) : undefined;
      if (conn && !conn.server) this.openQuestions.push({ question: `Which server should the ThoughtSpot connection ${tt?.connection?.name || '*'} (${conn.class}) use? It isn't in the export.`, blocking: false, answer: null });
      if (tt?.rls_rules) a.rls = tt.rls_rules;
      this.aliases.set(alias, a);
      if (mt.name !== alias && !this.aliases.has(mt.name)) this.aliases.set(mt.name, a);
      seen.push(a);
    }
    // worksheet / model table_paths ids name a table too
    for (const [id, tp] of paths) if (!this.aliases.has(id) && this.aliases.has(tp.table)) this.aliases.set(id, this.aliases.get(tp.table));
  }

  uniqueTable(label) { this.tableNames ||= new Set(); let n = label; let k = 2; while (this.tableNames.has(n.toLowerCase())) n = `${label} (${k++})`; this.tableNames.add(n.toLowerCase()); return n; }

  connFor(tt) {
    const cname = tt?.connection?.name || '*';
    const pick = this.sources[cname] || this.sources['*'];
    if (!pick) {
      const cls = CONN_CLASS[up(tt?.connection?.type)];
      this.gap(`connection:${cname}`, `ThoughtSpot connection '${cname}'${cls ? ` (${cls})` : ''}: the export doesn't say which warehouse it is. Pick the database connection for it in BI Migrator (Connect tab), or pass sources.`, 'degraded', 'Add the warehouse details so the tables can be read.');
      return null;
    }
    return { ...pick, class: pick.class || CONN_CLASS[up(tt?.connection?.type)] || this.dialect || 'snowflake' };
  }

  dataSource(conn, cname, database) {
    if (!this.dsKey.has(cname)) {
      const c = { class: conn.class, ...(conn.server ? { server: conn.server } : {}), ...(conn.warehouse ? { warehouse: conn.warehouse } : {}), ...(conn.dbname ? { dbname: conn.dbname } : {}), ...(conn.httpPath ? { httpPath: conn.httpPath } : {}), ...(conn.port ? { port: conn.port } : {}) };
      const id = `ds-${this.dataSources.length + 1}`;
      this.dsKey.set(cname, id);
      this.dataSources.push({ id, type: conn.class, ...(conn.server ? { host: conn.server } : {}), ...(conn.schema ? { schema: conn.schema } : {}), ...(conn.warehouse ? { warehouse: conn.warehouse } : {}), english: '', connection: c });
    }
    const ds = this.dataSources.find((d) => d.id === this.dsKey.get(cname));
    if (database && !ds.database) { ds.database = database; ds.connection.dbname = database; }
    ds.english = `${ds.type} connection '${cname}'${ds.host ? ` to ${ds.host}` : ''}${ds.database ? `, database ${ds.database}` : ''}`;
    return ds.id;
  }

  alias(name) {
    const a = this.aliases.get(name) || [...new Set(this.aliases.values())].find((x) => x.physName === name);
    if (!a) throw new Residue(`table ${name} isn't in the model`);
    return a;
  }

  // the summary column for physical column `col` of alias `a` (made on first use)
  physCol(a, col) {
    if (a.cols.has(col)) return a.cols.get(col);
    const pc = (a.tt?.columns || []).find((c) => c.name === col);
    const mc = this.exposer.get(`${a.alias}::${col}`) || this.exposer.get(`${a.mt.name}::${col}`);
    const isMeasure = up(mc?.properties?.column_type) === 'MEASURE';
    const dt = pc ? TYPE_OF[up(pc.db_column_properties?.data_type)] : undefined;
    const type = dt || guessType(col, isMeasure);
    const taken = (n) => a.columns.some((c) => c.name.toLowerCase() === n.toLowerCase());
    let name = mc?.name || col; let k = 2; while (taken(name)) name = `${mc?.name || col} (${k++})`;
    const keyLike = /(_KEY|_ID|^ID)$/i.test(col) || this.joinCols?.has(`${a.alias}::${col}`);
    const c = {
      name, physical_name: pc?.db_column_name || col, type,
      role: isMeasure ? 'measure_base' : keyLike ? 'key' : type === 'date' || type === 'timestamp' ? 'date' : 'dimension',
      ...(!mc || mc.properties?.is_hidden ? { hidden: true } : {}), ...(mc?.properties?.format_pattern ? { format: mc.properties.format_pattern } : {}),
      ...(mc?.description ? { english: String(mc.description) } : {}),
    };
    a.columns.push(c); a.cols.set(col, c);
    return c;
  }

  // ---------------------------------------------------------------- model columns
  registerColumns() {
    const m = this.model;
    for (const f of m.formulas || []) { this.formulasById.set(f.id || f.name, f); }
    // the model column a physical column is named after: an attribute over it, else the first measure
    this.exposer = new Map();
    const isAttr = (c) => up(c.properties?.column_type) !== 'MEASURE';
    for (const c of m.columns || []) {
      if (!c.column_id || !String(c.column_id).includes('::')) continue;
      const prev = this.exposer.get(c.column_id);
      if (!prev || (isAttr(c) && !isAttr(prev))) this.exposer.set(c.column_id, c);
    }
    this.joinCols = new Set();
    for (const mt of m.model_tables || []) for (const j of mt.joins || []) for (const x of String(this.joinOn(mt, j).on || '').matchAll(/\[([^\]:]+)::([^\]]+)\]/g)) this.joinCols.add(`${x[1]}::${x[2]}`);
    for (const c of m.columns || []) {
      const props = c.properties || {};
      const isMeasure = up(props.column_type) === 'MEASURE';
      const agg = isMeasure ? (props.aggregation ? AGG_PROP[up(props.aggregation)] || null : 'SUM') : (props.aggregation && AGG_PROP[up(props.aggregation)]) || null;
      const key = c.name.toLowerCase();
      if (this.cols.has(key)) { this.gap(`column:${c.name}`, `Two model columns are named ${c.name}; the second is left out.`, 'degraded'); continue; }
      const fid = c.formula_id || (c.column_id && !String(c.column_id).includes('::') ? c.column_id : null);
      if (fid) {
        const f = this.formulasById.get(fid) || (m.formulas || []).find((x) => x.name === c.name);
        if (!f) { this.gap(`column:${c.name}`, `Model column ${c.name}: formula ${fid} isn't in the model.`, 'degraded'); continue; }
        this.cols.set(key, { kind: 'formula', f, name: c.name, isMeasure, agg: isMeasure ? agg || 'SUM' : null, aggSet: !!props.aggregation, props, hidden: !!props.is_hidden });
        continue;
      }
      if (!c.column_id) { this.gap(`column:${c.name}`, `Model column ${c.name} has neither a column nor a formula.`, 'degraded'); continue; }
      const [t, col] = String(c.column_id).split('::');
      let a;
      try { a = this.alias(t); } catch (e) { this.gap(`column:${c.name}`, `Model column ${c.name}: ${e.message}.`, 'degraded'); continue; }
      const pc = this.physCol(a, col);
      let ref = `${a.name}.${pc.name}`; let type = pc.type;
      if (pc.name !== c.name && !isMeasure) {
        // a second attribute over the same warehouse column: a field equal to it
        const e = this.calcField(a.name, { name: c.name, type, ast: N.ref(ref), source: `[${c.column_id}]`, hidden: !!props.is_hidden, format: props.format_pattern, sourceRef: c.name });
        ref = e.ref;
      }
      this.cols.set(key, { kind: 'col', name: c.name, ref, type, isMeasure, agg, props, hidden: !!props.is_hidden, column_id: c.column_id });
    }
    // formulas that no model column shows can still be read by name
    for (const f of m.formulas || []) {
      const key = String(f.name || '').toLowerCase();
      if (!key || this.cols.has(key) || [...this.cols.values()].some((e) => e.f === f)) continue;
      this.cols.set(key, { kind: 'formula', f, name: f.name, isMeasure: false, agg: null, props: {}, hidden: true, unlisted: true });
    }
  }

  // ---------------------------------------------------------------- joins -> relationships
  joinOn(mt, j) {
    if (j.on || j['on']) return { on: j.on || j['on'], type: j.type, cardinality: j.cardinality };
    // a join defined on the table TML (`joins_with`), referenced by name from the model
    const tt = this.tableTml(mt);
    const ref = j.referencing_join || j.name;
    const dj = (tt?.joins_with || []).find((x) => (ref && x.name === ref) || (!ref && (x.destination?.name || x.destination) === j.with));
    return dj ? { on: dj.on, type: j.type || dj.type, cardinality: j.cardinality || (dj.is_one_to_one ? 'ONE_TO_ONE' : dj.cardinality) } : {};
  }

  addJoins() {
    for (const mt of this.model.model_tables || []) {
      const from = this.aliases.get(mt.alias || mt.name);
      for (const j of mt.joins || []) {
        const where = `join ${mt.alias || mt.name} -> ${j.with}`;
        const to = this.aliases.get(j.with);
        if (!from || !to) { this.gap(`join:${where}`, `${where}: ${j.with} isn't a table of the model; the relationship isn't built.`, 'degraded'); continue; }
        const { on, type, cardinality } = this.joinOn(mt, j);
        if (!on) { this.gap(`join:${where}`, `${where}: the export doesn't carry its ON condition; the relationship isn't built.`, 'degraded', 'Export the tables with the model (associated objects), or relate the tables by hand.'); continue; }
        const pairs = [...String(on).matchAll(/\[([^\]:]+)::([^\]]+)\]\s*=\s*\[([^\]:]+)::([^\]]+)\]/g)];
        if (!pairs.length || String(on).replace(/\[[^\]]+\]\s*=\s*\[[^\]]+\]/g, '').replace(/\band\b|\s|\(|\)/gi, '') !== '') {
          this.gap(`join:${where}`, `${where}: its condition (${on}) isn't column equalities joined by AND; the relationship isn't built.`, 'degraded', 'Relate the tables by hand, or land the join as a view.');
          continue;
        }
        let cols;
        try {
          cols = pairs.map(([, t1, c1, t2, c2]) => {
            const [x, y] = this.aliases.get(t1) === from || t1 === from.alias ? [[t1, c1], [t2, c2]] : [[t2, c2], [t1, c1]];
            if (this.alias(x[0]) !== from || this.alias(y[0]) !== to) throw new Residue(`it links tables other than ${from.name} and ${to.name}`);
            return [`${from.name}.${this.physCol(from, x[1]).name}`, `${to.name}.${this.physCol(to, y[1]).name}`];
          });
        } catch (e) { if (!(e instanceof Residue)) throw e; this.gap(`join:${where}`, `${where}: ${e.message}; the relationship isn't built.`, 'degraded'); continue; }
        const card = up(cardinality || 'MANY_TO_ONE');
        const flip = card === 'ONE_TO_MANY';
        const fromCols = cols.map((p) => p[flip ? 1 : 0]); const toCols = cols.map((p) => p[flip ? 0 : 1]);
        const [ft, tt] = flip ? [to, from] : [from, to];
        const jt = up(type || 'LEFT_OUTER');
        const join = jt === 'INNER' ? 'inner' : jt === 'FULL_OUTER' ? 'full' : 'left';
        if (jt === 'RIGHT_OUTER') this.note(`${where} is a RIGHT_OUTER join; the summary relates the tables like a left join from ${ft.name} (rows of ${tt.name} with no match are not kept).`);
        const r = {
          from: fromCols.length === 1 ? fromCols[0] : fromCols, to: toCols.length === 1 ? toCols[0] : toCols,
          cardinality: card === 'ONE_TO_ONE' ? 'one_to_one' : card === 'MANY_TO_MANY' ? 'many_to_many' : 'many_to_one', join, active: true, english: '', source_ref: `${mt.alias || mt.name}->${j.with}`,
        };
        if (this.relationships.some((x) => this.tableOf(x.from) === ft.name && this.tableOf(x.to) === tt.name)) r.active = false;
        const by = fromCols.map((c) => c.split('.').slice(1).join('.')).join(' and ');
        r.english = `Each ${ft.name} row belongs to ${r.cardinality === 'many_to_many' ? 'many' : 'one'} ${tt.name} (by ${by})${join !== 'left' ? `; ${join} join` : ''}${r.active ? '' : '; inactive (a second path between the same tables)'}.`;
        if (flip) this.note(`${where}: a ONE_TO_MANY join; the summary relates ${ft.name} (many) to ${tt.name} (one).`);
        if (r.cardinality === 'many_to_many') this.note(`${where} is many-to-many; check how the target relates the tables (a bridge table may be needed).`);
        this.relationships.push(r);
      }
    }
  }

  tableOf(ref) { return String([ref].flat()[0]).split('.')[0]; }

  // the table every other one is reached from through many-to-one relationships (the fact), else the first
  pickHome(tables) {
    const ts = [...new Set(tables.filter(Boolean))];
    if (ts.length <= 1) return ts[0];
    const reaches = (x, y, seen = new Set()) => {
      if (x === y) return true;
      if (seen.has(x)) return false; seen.add(x);
      return this.relationships.filter((r) => r.active !== false && this.tableOf(r.from) === x).some((r) => reaches(this.tableOf(r.to), y, seen));
    };
    return ts.find((t) => ts.every((u) => reaches(t, u))) || null;
  }

  // ---------------------------------------------------------------- parameters
  addParameters() {
    for (const p of this.model.parameters || []) {
      const dt = up(p.data_type);
      const type = /INT|DOUBLE|FLOAT|DECIMAL|NUMBER/.test(dt) ? 'number' : /DATE/.test(dt) ? 'date' : /BOOL/.test(dt) ? 'boolean' : 'text';
      const val = (v) => (type === 'number' ? Number(v) : type === 'boolean' ? /^true$/i.test(String(v)) : String(v));
      const choices = (p.list_config?.choices || []).map((c) => (typeof c === 'object' ? c.value ?? c.display_name : c)).filter((c) => c !== undefined);
      const rc = p.range_config;
      const allowed = choices.length ? { kind: 'list', values: choices.map(val) } : rc && (rc.range_min !== undefined || rc.range_max !== undefined) ? { kind: 'range', ...(rc.range_min !== undefined ? { min: Number(rc.range_min) } : {}), ...(rc.range_max !== undefined ? { max: Number(rc.range_max) } : {}) } : { kind: 'any' };
      const def = p.default_value !== undefined ? val(p.default_value) : choices.length ? val(choices[0]) : null;
      const sp = { id: `prm-${slug(p.name)}-${hash(p.id || p.name)}`, name: p.name, english: `Parameter ${p.name}${choices.length ? `: one of ${choices.slice(0, 8).join(', ')}` : ''}${def !== null ? ` (default ${def})` : ''}.`, type, default: def, allowed, used_by: [], source_ref: p.id || p.name };
      this.parameters.push(sp);
      if (p.id) this.params.set(String(p.id).toLowerCase(), sp);
      this.params.set(String(p.name).toLowerCase(), sp);
    }
  }

  // ---------------------------------------------------------------- formula environment
  env() {
    return {
      ref: (name) => this.resolve(name),
      kindOfRef: (name) => this.kindOfRef(name),
      typeOf: (n) => this.typeOf(n),
      helper: (s, node) => this.helperMetric(s, node),
    };
  }

  resolve(name) {
    if (String(name).includes('::')) {
      const [t, col] = String(name).split('::');
      const a = this.alias(t);
      const c = this.physCol(a, col);
      const mc = this.exposer.get(`${a.alias}::${col}`);
      const agg = up(mc?.properties?.column_type) === 'MEASURE' ? AGG_PROP[up(mc.properties.aggregation || 'SUM')] : null;
      return { kind: 'col', ref: `${a.name}.${c.name}`, type: c.type, agg };
    }
    const p = this.params.get(String(name).toLowerCase());
    if (p) { this.usedParams?.add(p); return { kind: 'param', name: p.name, type: p.type }; }
    const e = this.cols.get(String(name).toLowerCase()) || [...new Set(this.cols.values())].find((x) => x.kind === 'formula' && x.f.id === name);
    if (!e) throw new Residue(`[${name}] isn't a column, formula or parameter of the model`);
    if (e.kind === 'col') return { kind: 'col', ref: e.ref, type: e.type, agg: e.isMeasure ? e.agg : null };
    const out = this.formulaOut(e);
    if (!out) throw new Residue(`it reads [${name}], which depends on itself`);
    if (out.unresolved) throw new Residue(`it reads [${name}], which isn't converted`);
    if (out.kind === 'metric') return { kind: 'metric', name: out.name };
    return { kind: 'field', ref: out.ref, type: out.type, agg: e.isMeasure ? e.agg : null };
  }

  kindOfRef(name) {
    if (String(name).includes('::') || this.params.has(String(name).toLowerCase())) return 'row';
    const e = this.cols.get(String(name).toLowerCase()) || [...new Set(this.cols.values())].find((x) => x.kind === 'formula' && x.f.id === name);
    if (!e || e.kind !== 'formula') return 'row';
    if (e.cls === undefined) {
      e.cls = 'row'; // cycle guard
      try { e.cls = this.formulaKind(e, parseFormula(e.f.expr)); } catch (err) { if (!(err instanceof Residue)) throw err; e.cls = e.isMeasure ? 'agg' : 'row'; }
    }
    return e.cls;
  }

  colType(ref) {
    const [t, ...rest] = String(ref).split('.');
    const c = rest.join('.');
    const a = [...new Set(this.aliases.values())].find((x) => x.name === t);
    const col = a?.columns.find((x) => x.name === c);
    if (col) return col.type;
    return this.calcFields.find((x) => x.table === t && x.name === c)?.type;
  }

  typeOf(n) {
    if (!n) return undefined;
    switch (n.t) {
      case 'num': return Number.isInteger(n.v) ? 'integer' : 'number';
      case 'str': return 'text';
      case 'bool': return 'boolean';
      case 'null': return undefined;
      case 'ref':
        if (n.name.startsWith('metric:')) return 'number';
        if (n.name.startsWith('param:')) return this.parameters.find((p) => p.name === n.name.slice(6))?.type;
        return this.colType(n.name);
      case 'bin':
        if (['=', '<>', '<', '<=', '>', '>=', 'AND', 'OR'].includes(n.op)) return 'boolean';
        if (n.op === '||') return 'text';
        if (n.op === '/') return 'number';
        { const a = this.typeOf(n.l); const b = this.typeOf(n.r); if ((a === 'date' || a === 'timestamp') && (n.op === '+' || n.op === '-') && b !== a) return a; return a === 'integer' && b === 'integer' ? 'integer' : 'number'; }
      case 'not': case 'isnull': case 'in': case 'like': return 'boolean';
      case 'neg': return this.typeOf(n.e);
      case 'case': return n.whens.map(([, v]) => this.typeOf(v)).find(Boolean) || this.typeOf(n.else);
      case 'cast': return { TEXT: 'text', NUMBER: 'number', INTEGER: 'integer', DATE: 'date', TIMESTAMP: 'timestamp', BOOLEAN: 'boolean' }[n.type];
      case 'call': {
        const f = n.fn;
        if (['DATE_TRUNC', 'DATEADD'].includes(f)) { const t = this.typeOf(n.args[f === 'DATEADD' ? 2 : 1]); return t === 'timestamp' && !(f === 'DATE_TRUNC' && ['day', 'week', 'month', 'quarter', 'year'].includes(n.args[0]?.v)) ? 'timestamp' : 'date'; }
        if (f === 'CURRENT_DATE') return 'date';
        if (f === 'CURRENT_TIMESTAMP') return 'timestamp';
        if (['YEAR', 'MONTH', 'QUARTER', 'DAY', 'HOUR', 'DAYOFWEEK', 'DATEDIFF', 'LENGTH', 'POSITION', 'TRUNC', 'COUNT', 'COUNT_DISTINCT'].includes(f)) return 'integer';
        if (['UPPER', 'LOWER', 'TRIM', 'LEFT', 'RIGHT', 'SUBSTR', 'MONTHNAME_FULL', 'DAYNAME_FULL', 'MONTHNAME', 'DAYNAME'].includes(f)) return 'text';
        if (f === 'CONTAINS') return 'boolean';
        if (['COALESCE', 'GREATEST', 'LEAST', 'MIN', 'MAX'].includes(f)) return n.args.map((x) => this.typeOf(x)).find(Boolean);
        return 'number';
      }
      default: return undefined;
    }
  }

  // ---------------------------------------------------------------- formulas
  // entry -> { kind: 'field', ref, type } | { kind: 'metric', name } (+ unresolved) ; null while in progress
  formulaOut(e) {
    if (e.out !== undefined) return e.out;
    e.out = null;
    const f = e.f;
    const src = String(f.expr ?? '');
    const prevCurrent = this.current; const prevParams = this.usedParams;
    this.current = { name: f.name, k: 0, entry: e }; this.usedParams = new Set();
    try {
      let ast; let cls;
      try { ast = parseFormula(src); cls = this.formulaKind(e, ast); } catch (err) {
        if (!(err instanceof Residue)) throw err;
        e.out = this.unresolvedForKind(e, err.message, src);
        return e.out;
      }
      e.cls = cls;
      // helper metrics made for a formula that then fails are dropped with it
      const mark = this.metrics.length;
      const drop = () => { for (const m of this.metrics.splice(mark)) this.metricNames.delete(m.name.toLowerCase()); };
      if (cls === 'agg') e.out = this.formulaMetric(e, ast, drop);
      else e.out = this.formulaField(e, ast, cls, drop);
      return e.out;
    } finally { this.current = prevCurrent; this.usedParams = prevParams; }
  }

  // classify, where a MEASURE formula over group functions only is a metric (an attribute one is read per row)
  formulaKind(e, ast) {
    const c = classify(ast, this.env());
    return c === 'lod' && e.isMeasure ? 'agg' : c;
  }

  unresolvedForKind(e, reason, src) {
    // a formula that doesn't parse: a metric when ThoughtSpot aggregates it as written, else a field
    if (e.isMeasure && /\b(sum|average|count|unique|min|max|cumulative|moving|group_|rank)\w*\s*\(/i.test(src)) return this.unresolvedMetric(e, reason);
    const t = /\[([^\]:]+)::/.exec(src)?.[1];
    let table; try { table = t ? this.alias(t).name : null; } catch { table = null; }
    return this.unresolvedField(table || [...this.aliases.values()][0]?.name, e, reason);
  }

  formulaField(e, ast, cls, drop = () => {}) {
    const f = e.f;
    let r;
    try { r = lowerRow(ast, this.env()); } catch (err) {
      if (!(err instanceof Residue)) throw err;
      drop();
      return this.unresolvedField(this.homeOfAst(ast), e, err.message);
    }
    const refs = refsIn(r.ast);
    const tables = refs.filter((x) => !x.includes(':')).map((x) => x.split('.')[0]);
    for (const m of refs.filter((x) => x.startsWith('metric:'))) tables.push(...(this.metrics.find((y) => y.name === m.slice(7))?.grain?.dimensions || []).map((d) => d.split('.')[0]));
    let home = this.pickHome(tables);
    if (!home && tables.length) { drop(); return this.unresolvedField(tables[0], e, `it reads ${[...new Set(tables)].join(', ')}, which aren't related many-to-one`); }
    home ||= [...this.aliases.values()][0]?.name;
    const type = this.typeOf(r.ast) || 'text';
    const item = this.calcField(home, {
      name: f.name, type, ast: r.ast, source: f.expr, hidden: e.hidden, format: e.props?.format_pattern, sourceRef: f.name,
      confidence: r.notes.length ? 'interpreted' : 'exact', notes: r.notes.join('; '),
      english: cls === 'lod' ? `${pretty(f.name)}: ${english(r.ast)}, per ${home} row (read at a fixed level of detail).` : undefined,
    });
    for (const p of this.usedParams) p.used_by.push(`${home}.${item.item.name}`);
    return { kind: 'field', ref: item.ref, type };
  }

  homeOfAst(ast) {
    const ts = [];
    const visit = (n) => { if (!n || typeof n !== 'object') return; if (n.t === 'ref' && n.name.includes('::')) { try { ts.push(this.alias(n.name.split('::')[0]).name); } catch { /* unknown */ } } for (const v of Object.values(n)) { if (Array.isArray(v)) v.forEach((x) => (Array.isArray(x) ? x.forEach(visit) : visit(x))); else if (v && typeof v === 'object') visit(v); } };
    visit(ast);
    return this.pickHome(ts) || ts[0] || [...this.aliases.values()][0]?.name;
  }

  calcField(table, { name, type, ast, formula, source, hidden, format, english: en, notes, confidence = 'exact', sortBy, sourceRef }) {
    const n = this.uniqueField(table, name);
    const id = `cf-${slug(table)}-${slug(n)}-${hash(table, n)}`;
    const item = {
      id, name: n, table, type, english: en || (ast ? `${pretty(n)}: ${english(ast)}, per ${table} row.` : `${pretty(n)}.`),
      formula: formula !== undefined ? formula : ast ? tidy(render(ast)) : null, confidence, source_expression: String(source ?? ''), source_language: 'thoughtspot formula',
      source_ref: `${this.model?.name || 'model'}.${sourceRef || name}`, ...(hidden ? { hidden: true } : {}), ...(format ? { format } : {}), ...(notes ? { notes } : {}), ...(sortBy ? { sort_by: sortBy } : {}),
    };
    this.calcFields.push(item);
    return { ref: `${table}.${n}`, item };
  }

  uniqueField(table, base) {
    const a = [...new Set(this.aliases.values())].find((x) => x.name === table);
    const taken = (n) => (a?.columns || []).some((c) => c.name.toLowerCase() === n.toLowerCase()) || this.calcFields.some((f) => f.table === table && f.name.toLowerCase() === n.toLowerCase());
    let n = base; let k = 2; while (taken(n)) n = `${base} (${k++})`;
    return n;
  }

  unresolvedField(table, e, reason) {
    const f = e.f;
    const { item, ref } = this.calcField(table, { name: f.name, type: e.isMeasure ? 'number' : 'text', formula: null, source: f.expr, hidden: e.hidden, confidence: 'unresolved', english: `Not converted automatically: ${reason}.`, sourceRef: f.name });
    this.residue.push({ id: item.id, kind: 'calculated_field', name: item.name, table, source_expression: item.source_expression, reason });
    this.gap(item.id, `Field ${table}.${item.name} (${item.source_expression.replace(/\s+/g, ' ').slice(0, 160)}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one.');
    return { kind: 'field', ref, type: item.type, unresolved: true };
  }

  uniqueMetric(base) {
    let n = base; let k = 2;
    while (this.metricNames.has(n.toLowerCase())) n = `${base} (${k++})`;
    this.metricNames.add(n.toLowerCase());
    return n;
  }

  metricHome(r) {
    const refs = [r.ast, ...(r.filters || [])].flatMap((x) => refsIn(x));
    const tables = refs.filter((x) => !x.includes(':')).map((x) => x.split('.')[0]);
    tables.push(...[...(r.grain?.dimensions || []), ...(r.window?.order_by || [])].map((d) => d.split('.')[0]));
    if (!tables.length) for (const m of refs.filter((x) => x.startsWith('metric:'))) { const h = this.metrics.find((y) => y.name === m.slice(7))?.home_table; if (h) tables.push(h); }
    return this.pickHome(tables) || tables[0] || [...this.aliases.values()][0]?.name;
  }

  // structured result -> metric item fields
  metricItem(name, r, { source, sourceRef, format, hidden, notes = [] }) {
    const filters = (r.filters || []).map((x) => tidy(render(x)));
    const st = structureEnglish({ filters, grain: r.grain, window: r.window }, r.filters || []);
    const e = english(r.ast);
    const extra = r.window?.type === 'moving_average' ? `, averaged over the ${r.window.frame.preceding} previous and ${r.window.frame.following} next rows` : r.grain?.type === 'exclude' ? `, ignoring the answer's split by ${r.grain.dimensions.map((d) => pretty(d.split('.').slice(1).join('.'))).join(', ')}` : '';
    const allNotes = [...(r.notes || []), ...notes];
    return {
      id: `m-${slug(name)}-${hash(this.model?.name || '', name)}`, name, english: `${e[0].toUpperCase()}${e.slice(1)}${st ? `, ${st}` : ''}${extra}.`,
      formula: tidy(render(r.ast)), home_table: this.metricHome(r), ...(format ? { format } : {}), ...(filters.length ? { filters } : {}),
      ...(r.grain ? { grain: r.grain } : {}), ...(r.window ? { window: r.window } : {}),
      confidence: allNotes.length ? 'interpreted' : 'exact', source_expression: String(source), source_language: 'thoughtspot formula', source_ref: `${this.model?.name || 'model'}.${sourceRef || name}`,
      ...(hidden ? { hidden: true } : {}), ...(allNotes.length ? { notes: [...new Set(allNotes)].join('; ') } : {}),
    };
  }

  formulaMetric(e, ast, drop = () => {}) {
    const f = e.f;
    let r;
    try { r = lowerMetric(ast, this.env()); } catch (err) {
      if (!(err instanceof Residue)) throw err;
      drop();
      return this.unresolvedMetric(e, err.message);
    }
    const name = this.uniqueMetric(f.name);
    const item = this.metricItem(name, r, { source: f.expr, sourceRef: f.name, format: e.props?.format_pattern, hidden: e.hidden });
    this.metrics.push(item);
    for (const p of this.usedParams) p.used_by.push(name);
    return { kind: 'metric', name };
  }

  // a group / window call inside a larger formula -> a hidden helper metric "<formula> (part n)"
  helperMetric(s, node) {
    const cur = this.current || { name: 'Formula', k: 0 };
    const name = this.uniqueMetric(`${cur.name} (part ${++cur.k})`);
    const src = node ? tsText(node) : cur.name;
    this.metrics.push(this.metricItem(name, s, { source: src, sourceRef: `${cur.name} part ${cur.k}`, hidden: true }));
    return name;
  }

  unresolvedMetric(e, reason) {
    const f = e.f;
    const name = this.uniqueMetric(f.name);
    const src = String(f.expr ?? '');
    const t = /\[([^\]:]+)::/.exec(src)?.[1];
    let home; try { home = t ? this.alias(t).name : undefined; } catch { home = undefined; }
    const item = { id: `m-${slug(name)}-${hash(this.model?.name || '', name)}`, name, english: `Not converted automatically: ${reason}.`, formula: null, home_table: home || [...this.aliases.values()][0]?.name, confidence: 'unresolved', source_expression: src, source_language: 'thoughtspot formula', source_ref: `${this.model?.name || 'model'}.${f.name}`, ...(e.props?.format_pattern ? { format: e.props.format_pattern } : {}), ...(e.hidden ? { hidden: true } : {}) };
    this.metrics.push(item);
    this.residue.push({ id: item.id, kind: 'metric', name, source_expression: src, reason });
    this.gap(item.id, `Metric "${name}" (${src.replace(/\s+/g, ' ').slice(0, 160)}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one; the target gets a named placeholder until then.');
    return { kind: 'metric', name, unresolved: true };
  }

  // ---------------------------------------------------------------- aggregated columns
  // agg over a column / field ref -> metric name (one per aggregate and column)
  aggMetric(ref, agg, { name, hidden, format, source } = {}) {
    const key = `${agg}|${ref}`;
    if (this.metricKey.has(key)) return this.metricKey.get(key);
    const col = ref.split('.').slice(1).join('.');
    const mname = this.uniqueMetric(name || `${LABEL[agg]} ${col}`);
    const ast = N.call(agg, [N.ref(ref)]);
    this.metrics.push(this.metricItem(mname, { ast }, { source: source || `${TS_FN[agg]} ( [${col}] )`, sourceRef: mname, format, hidden }));
    this.metricKey.set(key, mname);
    return mname;
  }

  // a MEASURE column (or a row-level formula marked MEASURE): ThoughtSpot aggregates it with its aggregation
  defaultMetric(e) {
    if (e.defaultMetric !== undefined) return e.defaultMetric;
    e.defaultMetric = null;
    if (!e.agg) return null;
    let ref; let pending = false;
    if (e.kind === 'col') ref = e.ref;
    else {
      const out = this.formulaOut(e);
      if (!out || out.kind !== 'field') return null;
      ref = out.ref; pending = !!out.unresolved;
    }
    e.defaultMetric = this.aggMetric(ref, e.agg, { name: `${LABEL[e.agg]} ${e.name}`, hidden: e.hidden, format: e.props?.format_pattern, source: `${TS_FN[e.agg]} ( [${e.name}] )` });
    // the aggregate itself is exact; its values come once the unresolved field it reads is filled
    if (pending) this.metrics.find((m) => m.name === e.defaultMetric).notes = `reads ${ref}, which isn't converted yet (see its gap)`;
    return e.defaultMetric;
  }

  // ---------------------------------------------------------------- model filters, security
  modelFilters() {
    for (const f of this.model.filters || []) {
      const colName = [].concat(f.column || [])[0];
      const fid = `f-model-${slug(colName)}-${hash('model', colName, JSON.stringify(f.values || []))}`;
      let b; let cond;
      try {
        b = this.bindColumn(colName);
        cond = this.filterCondition(b, opOf(f.oper), (f.values || []).map(String));
      } catch (e) { if (!(e instanceof Residue)) throw e; cond = undefined; }
      if (!cond) { this.gap(`filter:${fid}`, `The model always filters ${colName} ${f.oper} ${(f.values || []).join(', ')}; it isn't converted.`, 'degraded', 'Apply it as a data source filter in the target.'); continue; }
      this.filters.push({ id: fid, scope: 'global', applies_to: [], field: b.ref, english: `Every query on the model keeps only rows where ${english(cond)}.`, condition: tidy(render(cond)), control: { kind: 'none' }, source_ref: `${this.model.name}:filter:${colName}` });
    }
  }

  addSecurity() {
    const rules = [];
    for (const mt of this.model.model_tables || []) for (const r of [].concat(mt.rls_rules?.rules || mt.rls_rules || [])) rules.push({ table: mt.alias || mt.name, expr: r?.expr ?? r });
    for (const a of new Set(this.aliases.values())) for (const r of [].concat(a.rls?.rules || a.rls || [])) rules.push({ table: a.alias, expr: r?.expr ?? r });
    for (const { table, expr } of rules) {
      const e = String(expr ?? '').trim();
      const m = /^\[([^\]]+)\]\s*=\s*ts_username$/i.exec(e) || /^ts_username\s*=\s*\[([^\]]+)\]$/i.exec(e);
      let col = null;
      if (m) { try { const r = this.resolve(m[1].includes('::') ? m[1] : m[1]); if (r.kind === 'col' || r.kind === 'field') col = r.ref; } catch { col = null; } }
      if (!col) { this.gap(`security:${table}`, `Table ${table}: the row-level security rule "${e}" isn't converted${/ts_groups/i.test(e) ? ' (it checks the user\'s ThoughtSpot groups, which have no neutral form)' : ''}.`, 'blocker', 'Recreate the row-level security in the target (roles / groups).'); continue; }
      const rule = `\${${col}} = \${user:email}`;
      if (this.security.some((s) => s.rule === rule)) continue;
      this.security.push({ kind: 'row_level', english: `People see only the ${table} rows whose ${pretty(col.split('.').slice(1).join('.'))} is their user name.`, rule, applies_to: [col.split('.')[0]], source_expression: e, source_ref: `${table}.rls_rules` });
      this.note(`Row-level security on ${table}: ThoughtSpot's ts_username is the user's login name; the summary compares it with the signed-in user's email (the usual login in the targets). Check that they match.`);
    }
  }

  // ---------------------------------------------------------------- answers
  // a model column name -> { ref, type } (an attribute, or the column of a measure)
  bindColumn(name) {
    const r = this.resolve(name);
    if (r.kind === 'col' || r.kind === 'field') return { ref: r.ref, type: r.type };
    throw new Residue(`${name} is ${r.kind === 'metric' ? 'an aggregate formula' : 'a parameter'}`);
  }

  // a date bucket of a date column -> a calculated field
  bucketField(colName, bucket) {
    const b = this.bindColumn(colName);
    if (!['date', 'timestamp'].includes(b.type)) throw new Residue(`${colName} isn't a date, so it has no ${bucket} bucket`);
    const key = `${b.ref}|${bucket}`;
    if (this.buckets.has(key)) return this.buckets.get(key);
    const [label, type, fx] = BUCKET[bucket];
    const [table, ...c] = b.ref.split('.');
    const ast = fx(N.ref(b.ref));
    if (bucket === 'weekly') this.note(`${colName} (Week): the summary starts weeks on Monday; ThoughtSpot uses the week start set for the cluster / calendar.`);
    const e = this.calcField(table, { name: `${c.join('.')} (${label})`, type, ast, source: `[${colName}].${bucket}`, format: bucket === 'monthly' ? 'mmm yyyy' : undefined, sourceRef: `${colName}.${bucket}` });
    this.buckets.set(key, e.ref);
    return e.ref;
  }

  // answer column name -> 'Table.Column' | 'metric:Name' (Residue when it can't be bound)
  bind(name, q = { buckets: new Map(), vs: [] }) {
    const nm = String(name);
    const bm = /^(hourly|daily|weekly|monthly|quarterly|yearly|hour|day|week|month|quarter|year)\s*\((.+)\)$/i.exec(nm);
    if (bm && this.cols.has(bm[2].toLowerCase())) return this.bucketField(bm[2], BUCKET_WORD[bm[1].toLowerCase()]);
    const e = this.cols.get(nm.toLowerCase());
    if (e) {
      const bucket = [...q.buckets.entries()].find(([c]) => c.toLowerCase() === nm.toLowerCase())?.[1];
      if (bucket) return this.bucketField(e.name, bucket);
      if (e.kind === 'col') return e.isMeasure ? `metric:${this.defaultMetric(e) || this.aggMetric(e.ref, 'SUM')}` : e.ref;
      const out = this.formulaOut(e);
      if (!out) throw new Residue(`${nm} depends on itself`);
      if (out.kind === 'metric') return `metric:${out.name}`;
      if (e.isMeasure) { const m = this.defaultMetric(e); if (m) return `metric:${m}`; }
      return out.ref;
    }
    // "Total Net Revenue (this year)" in a `[d].'this year' vs [d].'last year'` answer
    const cm = /^(.*)\s\(([^()]+)\)$/.exec(nm);
    const vs = cm && q.vs.find((v) => v.keywords.some((k) => k.toLowerCase() === cm[2].toLowerCase()));
    if (vs) {
      const base = this.bind(cm[1], q);
      if (!base.startsWith('metric:')) throw new Residue(`${nm}: a period comparison of something that isn't a measure`);
      return `metric:${this.periodMetric(base.slice(7), vs.col, cm[2])}`;
    }
    for (const [pre, agg] of AGG_PREFIX) {
      if (!nm.startsWith(pre)) continue;
      const be = this.cols.get(nm.slice(pre.length).toLowerCase());
      if (!be) continue;
      let ref;
      if (be.kind === 'col') ref = be.ref;
      else {
        const out = this.formulaOut(be);
        if (!out || out.kind !== 'field') throw new Residue(`${nm}: ${pre.trim().toLowerCase()} of an aggregate formula`);
        ref = out.ref;
      }
      if (be.isMeasure && be.agg === agg) return `metric:${this.defaultMetric(be)}`;
      return `metric:${this.aggMetric(ref, agg, { name: nm, format: be.props?.format_pattern })}`;
    }
    throw new Residue(`answer column '${nm}' doesn't match a model column`);
  }

  // metric restricted to a ThoughtSpot date keyword on a date column ("this year")
  periodMetric(base, colName, keyword) {
    const key = `period|${base}|${colName}|${keyword.toLowerCase()}`;
    if (this.metricKey.has(key)) return this.metricKey.get(key);
    const b = this.bindColumn(colName);
    const cond = this.filterCondition(b, 'keyword', [keyword]);
    if (!cond) throw new Residue(`date keyword '${keyword}' has no exact neutral form`);
    const name = this.uniqueMetric(`${base} (${keyword})`);
    const r = { ast: N.ref(`metric:${base}`), filters: [cond] };
    const item = this.metricItem(name, r, { source: `[${colName}].'${keyword}'`, sourceRef: name, format: this.metrics.find((m) => m.name === base)?.format });
    item.english = `"${base}" for ${pretty(b.ref.split('.').slice(1).join('.'))} in ${keyword}.`;
    this.metrics.push(item);
    this.metricKey.set(key, name);
    return name;
  }

  // a filter of `b` ({ ref, type }) -> neutral condition (undefined when it has no exact form)
  filterCondition(b, op, values) {
    const x = N.ref(b.ref);
    const isDate = b.type === 'date' || b.type === 'timestamp';
    const lit = (v) => {
      const s = String(v);
      if (b.type === 'number' || b.type === 'integer') return /^-?\d+(\.\d+)?$/.test(s) ? N.num(Number(s)) : undefined;
      if (b.type === 'boolean') return /^(true|false)$/i.test(s) ? N.bool(/^true$/i.test(s)) : undefined;
      if (isDate) return /^\d{4}-\d{2}-\d{2}/.test(s) ? N.cast(N.str(s.slice(0, 10)), 'DATE') : undefined;
      return N.str(s);
    };
    if (op === 'keyword') {
      const kw = String(values[0]).trim();
      if (!isDate) { const l = lit(kw); return l && N.bin('=', x, l); }
      if (/^\d{4}$/.test(kw)) return N.bin('=', N.call('YEAR', [x]), N.num(Number(kw)));
      const rel = relativeKeyword(kw);
      if (!rel) return undefined;
      if (rel.unit === 'week') this.note('A relative-date filter on weeks: the summary starts weeks on Monday; ThoughtSpot uses the week start set for the cluster / calendar.');
      if (/^last\s+\d+/i.test(kw)) this.note(`ThoughtSpot's "${kw}" is read as the complete ${rel.unit}s before the current one; confirm with parity.`);
      const start = (k) => N.call('DATEADD', [N.str(rel.unit), N.num(k), N.call('DATE_TRUNC', [N.str(rel.unit), N.call('CURRENT_DATE', [])])]);
      return N.bin('AND', N.bin('>=', x, start(rel.first)), N.bin('<', x, start(rel.last + 1)));
    }
    const ls = values.map(lit);
    if (!ls.length || ls.some((l) => l === undefined)) return undefined;
    switch (op) {
      case '=': return ls.length === 1 ? N.bin('=', x, ls[0]) : N.in(x, ls);
      case '!=': return ls.length === 1 ? N.bin('<>', x, ls[0]) : N.in(x, ls, true);
      case '>': case '>=': case '<': case '<=': return N.bin(op, x, ls[0]);
      case 'between': return ls.length === 2 ? N.bin('AND', N.bin('>=', x, ls[0]), N.bin('<=', x, ls[1])) : undefined;
      default: return undefined;
    }
  }

  // ---------------------------------------------------------------- liveboards
  liveboard(lb) {
    const page = { id: `p-${slug(lb.name || 'liveboard')}-${hash(lb.guid || lb.name)}`, name: lb.name || 'Liveboard', english: '', visuals: [], source_ref: String(lb.guid || lb.name) };
    const tiles = new Map((lb.layout?.tiles || []).map((t) => [t.visualization_id, t]));
    for (const v of lb.visualizations || []) {
      const t = tiles.get(v.id);
      const position = t ? { col: Math.max(0, Math.min(11, Number(t.x) || 0)), row: Number(t.y) || 0, width: Math.max(1, Math.min(12 - Math.max(0, Math.min(11, Number(t.x) || 0)), Number(t.width) || 6)), height: Number(t.height) || 6 } : undefined;
      const ans = v.answer || {};
      const vid = `v-${slug(page.id)}-${slug(v.id || ans.name)}-${hash(page.id, v.id || ans.name)}`;
      const note = v.note_tile || ans.note_tile;
      if (note || (!ans.search_query && !ans.answer_columns)) {
        const text = String(note?.html_parsed_string || note?.html || '').replace(/<\/(p|h\d|div|li)>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\n{2,}/g, '\n').trim();
        if (text || ans.name) page.visuals.push({ id: vid, title: '', kind: 'text', english: 'Text block.', fields: {}, text: text || ans.name, ...(position ? { position } : {}), source_ref: v.id });
        continue;
      }
      this.answerVisual(page, ans, { vid, position, sourceRef: v.id });
    }
    this.liveboardFilters(lb, page);
    for (const p of lb.parameters || []) {
      const sp = this.params.get(String(p.id || '').toLowerCase()) || this.params.get(String(p.name || '').toLowerCase());
      const val = [].concat(p.values || [])[0];
      if (sp && val !== undefined && String(val) !== String(sp.default)) this.note(`${page.name}: the liveboard sets parameter ${sp.name} to ${val} (its default is ${sp.default}); set it on the page in the target.`);
    }
    const titled = page.visuals.filter((x) => x.title).map((x) => x.title);
    page.english = `${page.visuals.length} visual(s)${titled.length ? `: ${titled.slice(0, 6).join(', ')}${titled.length > 6 ? ', …' : ''}` : ''}.`;
    this.pages.push(page);
  }

  liveboardFilters(lb, page) {
    const controls = [];
    for (const f of lb.filters || []) {
      const colName = [].concat(f.column || [])[0];
      const fid = `f-${slug(page.id)}-${slug(colName)}-${hash(page.id, colName)}`;
      let b;
      try { b = this.bindColumn(colName); } catch (e) { if (!(e instanceof Residue)) throw e; this.gap(`filter:${fid}`, `${page.name}: liveboard filter on ${colName} isn't converted (${e.message}).`, 'degraded'); continue; }
      const isDate = b.type === 'date' || b.type === 'timestamp';
      const control = { kind: isDate ? 'date_range' : b.type === 'number' || b.type === 'integer' ? 'range' : 'multi_select' };
      const op = opOf(f.oper);
      const vals = (f.values || []).map(String);
      if (vals.length) {
        if (op === '=' && control.kind === 'multi_select') control.default = vals;
        else this.gap(`filter:${fid}`, `${page.name}: liveboard filter ${colName} starts at ${f.oper} ${vals.join(', ')} in ThoughtSpot; set that default by hand.`, 'cosmetic');
      }
      const applies = page.visuals.filter((v) => !['text', 'filter_control'].includes(v.kind)).map((v) => v.id);
      controls.push({ fid, title: colName, field: b.ref });
      this.filters.push({ id: fid, scope: 'page', applies_to: [page.id], field: b.ref, english: `People can filter ${pretty(b.ref.split('.').slice(1).join('.'))} on every visual of the page.`, condition: null, control, source_ref: `${lb.guid || lb.name}:filter:${colName}` });
      // parity checks run with the saved selection
      const cond = vals.length ? this.filterCondition(b, op, vals) : null;
      if (cond) for (const pc of this.parity.filter((p) => applies.includes(p.source_ref))) (pc.filters ||= []).push(tidy(render(cond)));
    }
    if (controls.length) {
      const per = Math.min(4, controls.length); const w = Math.floor(12 / per); const band = Math.ceil(controls.length / per) * 2;
      for (const v of page.visuals) if (v.position) v.position.row += band;
      page.visuals.unshift(...controls.map((c, k) => ({ id: `v-${slug(page.id)}-control-${slug(c.title)}-${hash(page.id, c.fid)}`, title: c.title, kind: 'filter_control', english: `Filter control on ${pretty(c.field.split('.').slice(1).join('.'))}.`, fields: { values: [c.field] }, filters: [c.fid], position: { col: (k % per) * w, row: Math.floor(k / per) * 2, width: w, height: 2 }, source_ref: `filter:${c.title}` })));
    }
  }

  answerPage(a) {
    const page = { id: `p-${slug(a.name || 'answer')}-${hash(a.guid || a.name)}`, name: a.name || 'Answer', english: '', visuals: [], source_ref: String(a.guid || a.name) };
    this.answerVisual(page, a, { vid: `v-${slug(page.id)}-answer-${hash(page.id)}`, position: { col: 0, row: 0, width: 12, height: 12 }, sourceRef: a.guid || a.name });
    page.english = `${page.visuals.length} visual(s)${page.visuals[0]?.title ? `: ${page.visuals[0].title}` : ''}.`;
    this.pages.push(page);
  }

  answerVisual(page, ans, { vid, position, sourceRef }) {
    const title = ans.name || '';
    const where = `${page.name}${title ? ` / ${title}` : ''}`;
    const t0 = (ans.tables || [])[0];
    if (t0 && this.model && !(t0.fqn === this.model.guid || t0.name === this.model.name || t0.id === this.model.name)) this.gap(`visual:${vid}`, `${where}: the answer reads ${t0.name || t0.fqn}, not the migrated model ${this.model.name}.`, 'degraded');
    const q = parseSearch(ans.search_query || '');
    let names = (ans.answer_columns || []).map((c) => c.name);
    if (!names.length) names = q.columns.map((c) => (q.buckets.has(c) ? `${BUCKET[q.buckets.get(c)][0]}(${c})` : c));
    const bound = new Map();
    for (const n of names) {
      try { bound.set(n, this.bind(n, q)); } catch (e) {
        if (!(e instanceof Residue)) throw e;
        this.gap(`visual:${vid}`, `${where}: ${n} isn't shown (${e.message}).`, 'degraded', 'Add it in the target.');
      }
    }
    for (const w of q.unknown) this.gap(`visual:${vid}`, `${where}: the search keyword "${w}" isn't converted.`, 'degraded', 'Rebuild it in the target (a filter, a visual calculation or a sort).');
    const state = parseJson(ans.chart?.client_state_v2);
    const chartType = up(ans.chart?.type || 'TABLE');
    let kind = ans.display_mode === 'TABLE_MODE' ? 'table' : CHART[chartType];
    if (!kind) { kind = 'table'; this.gap(`visual:${vid}`, `${where}: chart type ${chartType} is shown as a table.`, 'cosmetic'); }
    if (kind === 'pie' && state?.chartProperties?.chartSpecific?.pieChartProperties?.isDonut) kind = 'donut';
    const format = {};
    if (chartType === 'STACKED_AREA') format.stacked = true;
    if (state?.chartProperties?.chartSpecific?.stackedChartProperties?.isStackedAsPercent) format.percent = true;
    if (kind !== 'table' && state?.chartProperties?.referenceLines?.length) this.gap(`visual:${vid}`, `${where}: its reference line(s) (${state.chartProperties.referenceLines.map((r) => r.label || r.value).join(', ')}) aren't migrated.`, 'cosmetic', 'Add them in the target.');
    if (state?.chartProperties?.chartSpecific?.kpiProperties?.comparisonType) this.gap(`visual:${vid}`, `${where}: the KPI's comparison (${state.chartProperties.chartSpecific.kpiProperties.comparisonType}${state.chartProperties.chartSpecific.kpiProperties.comparisonPeriod ? `, ${state.chartProperties.chartSpecific.kpiProperties.comparisonPeriod}` : ''}) isn't migrated.`, 'cosmetic');
    const tstate = parseJson(ans.table?.client_state_v2);
    if ((tstate?.columnProperties || []).some((c) => c.columnProperty?.conditionalFormatting)) this.gap(`visual:${vid}`, `${where}: conditional formatting isn't migrated.`, 'cosmetic', 'Add it in the target.');
    const refs = names.filter((n) => bound.has(n)).map((n) => bound.get(n));
    const dims = [...new Set(refs.filter((r) => !r.startsWith('metric:')))]; const meas = [...new Set(refs.filter((r) => r.startsWith('metric:')))];
    const axes = (ans.chart?.axis_configs || []);
    const pick = (role) => [...new Set(axes.flatMap((ax) => [].concat(ax[role] || [])).map((n) => bound.get(n)).filter(Boolean))];
    const ax = { x: pick('x'), y: pick('y'), color: pick('color'), size: pick('size') };
    const fields = {};
    const restDims = (excl) => dims.filter((d) => !excl.includes(d));
    switch (kind) {
      case 'kpi': fields.values = meas.slice(0, 1); if (meas.length > 1) this.note(`${where}: a KPI with ${meas.length} measures shows the first.`); break;
      case 'table': fields.values = refs; break;
      case 'pivot': {
        const cols = ax.color.filter((d) => !d.startsWith('metric:'));
        fields.rows = (ax.x.filter((d) => !d.startsWith('metric:')).length ? ax.x.filter((d) => !d.startsWith('metric:')) : restDims(cols));
        fields.columns = cols.length ? cols : restDims(fields.rows);
        fields.values = meas; break;
      }
      case 'scatter': case 'bubble': {
        const xs = ax.x.filter((r) => r.startsWith('metric:')); const ys = ax.y.filter((r) => r.startsWith('metric:'));
        const rest = meas.filter((m) => !xs.includes(m) && !ys.includes(m) && !ax.size.includes(m));
        fields.x = (xs.length ? xs : rest.splice(0, 1)).slice(0, 1); fields.y = (ys.length ? ys : rest.splice(0, 1)).slice(0, 1);
        const size = ax.size.filter((r) => r.startsWith('metric:'));
        if (size.length) fields.size = size.slice(0, 1);
        const col = ax.color.filter((d) => !d.startsWith('metric:'));
        if (col.length) fields.color = col; else fields.detail = dims;
        if (col.length && restDims(col).length) fields.detail = restDims(col);
        break;
      }
      case 'map_filled': fields.x = dims; fields.y = meas.slice(0, 1); break;
      case 'map_point': fields.x = dims; fields.size = (ax.size.length ? ax.size : meas).slice(0, 1); break;
      default: {
        const color = ax.color.filter((d) => !d.startsWith('metric:'));
        fields.x = ax.x.filter((d) => !d.startsWith('metric:')).length ? ax.x.filter((d) => !d.startsWith('metric:')) : restDims(color);
        fields.y = ax.y.filter((r) => r.startsWith('metric:')).length ? ax.y.filter((r) => r.startsWith('metric:')) : meas;
        if (color.length) fields.color = color;
        // answer columns the chart doesn't plot stay as tooltips
        const tip = meas.filter((m) => !fields.y.includes(m));
        if (tip.length) fields.tooltip = tip;
      }
    }
    for (const k of Object.keys(fields)) if (!fields[k]?.length) delete fields[k];
    if (!Object.keys(fields).length) { this.gap(`visual:${vid}`, `${where}: no answer column could be shown; the visual isn't migrated.`, 'degraded'); return; }
    if (['geo', 'map_filled', 'map_point'].includes(kind)) this.note(`${where}: set the location column's geographic role (state, city, latitude / longitude) in the target.`);
    const v = { id: vid, title, kind, english: visualEnglish(kind, fields), fields, ...(Object.keys(format).length ? { format } : {}), ...(position ? { position } : {}), source_ref: String(sourceRef ?? '') };
    // sort and top N
    const sort = [];
    for (const s of q.sort) {
      try {
        const r = s.bucket ? this.bucketField(s.col, s.bucket) : this.bind(s.col, q);
        sort.push({ by: r, direction: s.dir || (r.startsWith('metric:') ? 'desc' : 'asc') });
      } catch (e) { if (!(e instanceof Residue)) throw e; this.gap(`visual:${vid}`, `${where}: sort by ${s.col} isn't converted (${e.message}).`, 'cosmetic'); }
    }
    for (const sc of tstate?.sortInfo || []) {
      const r = bound.get(sc.columnId);
      if (r && !sort.some((x) => x.by === r)) sort.push({ by: r, direction: sc.isAscending ? 'asc' : 'desc' });
    }
    if (sort.length && kind !== 'kpi') v.sort = sort;
    if (q.top) {
      const by = sort.find((s) => s.by.startsWith('metric:'))?.by || meas[0];
      if (by && dims.length) { v.top_n = { n: q.top.n, by, field: dims[0] }; if (!v.sort) v.sort = [{ by, direction: q.top.end === 'bottom' ? 'asc' : 'desc' }]; if (q.top.end === 'bottom') this.note(`${where}: bottom ${q.top.n} is kept as top_n over ${by.slice(7)} sorted ascending.`); }
      else this.gap(`visual:${vid}`, `${where}: ${q.top.end} ${q.top.n} isn't converted (no measure to rank by).`, 'cosmetic');
    }
    // the answer's own filters (search query)
    const own = [];
    for (const f of q.filters) {
      let b;
      try { b = this.bindColumn(f.col); } catch (e) {
        if (!(e instanceof Residue)) throw e;
        this.gap(`visual:${vid}`, `${where}: the filter on ${f.col} isn't applied (${/aggregate formula/.test(e.message) ? 'a filter on a measure: add a visual-level measure filter' : e.message}).`, 'degraded');
        continue;
      }
      const e2 = this.cols.get(String(f.col).toLowerCase());
      if (e2?.isMeasure) { this.gap(`visual:${vid}`, `${where}: the filter on the measure ${f.col} (${f.op} ${(f.values || [f.keyword]).join(', ')}) isn't applied.`, 'degraded', 'Add a visual-level filter on the metric in the target.'); continue; }
      const op = f.op === 'relative' ? 'keyword' : f.op;
      const vals = f.op === 'relative' ? [f.keyword] : f.values;
      const cond = this.filterCondition(b, op, vals);
      if (!cond) { this.gap(`visual:${vid}`, `${where}: the filter ${f.col} ${f.op === 'relative' ? `'${f.keyword}'` : `${f.op} ${vals.join(', ')}`} has no exact neutral form; it isn't applied.`, 'degraded', 'Set the filter by hand in the target.'); continue; }
      if (b.type === 'text' && (op === '=' || op === '!=')) this.note('ThoughtSpot matches search values whatever their case; the summary compares them as written (most warehouses compare text case-sensitively).');
      const fid = `f-${slug(vid)}-${hash(vid, f.col, JSON.stringify(vals), op)}`;
      const isList = (op === '=' || op === '!=') && !(b.type === 'date' || b.type === 'timestamp');
      const entry = { id: fid, scope: 'visual', applies_to: [vid], field: b.ref, english: `${filterEnglish(b, op, vals, cond)}.`, condition: tidy(render(cond)), control: { kind: op === 'keyword' && (b.type === 'date' || b.type === 'timestamp') ? 'relative_date' : 'none' }, ...(isList ? { values: vals, ...(op === '!=' ? { exclude: true } : {}) } : {}), source_ref: `${sourceRef}:${f.col}` };
      this.filters.push(entry);
      own.push(entry);
      (v.filters ||= []).push(fid);
    }
    page.visuals.push(v);
    if (meas.length) this.parity.push({ id: `pc-${slug(vid)}-${hash(page.id, vid)}`, english: `${title || kind}: ${meas.map((m) => m.slice(7)).join(', ')}${dims.length ? ` by ${dims.map((x) => pretty(x.split('.').slice(1).join('.'))).join(', ')}` : ''}.`, metric: meas[0].slice(7), by: dims, ...(own.length ? { filters: own.map((f) => f.condition) } : {}), source_ref: vid });
  }

  // ---------------------------------------------------------------- tables, summary
  finalizeTable(a) {
    if (a.summaryTable) return;
    const tt = a.tt;
    const t = { id: `t-${slug(a.name)}-${hash(a.name)}`, name: a.name, english: '', columns: a.columns, source_ref: a.alias === a.physName ? a.physName : `${a.physName} as ${a.alias}` };
    const conn = a.dataSource ? this.dataSources.find((d) => d.id === a.dataSource) : null;
    const load = (relation) => (a.dataSource ? { load: [{ kind: 'warehouse', data_source: a.dataSource, relation }] } : {});
    const sql = tt?.sql_query || tt?.sql_view;
    if (sql) t.physical = { sql, ...load({ kind: 'sql', sql }) };
    else {
      const database = tt?.db || conn?.connection?.dbname || conn?.database;
      const schema = tt?.schema || this.sources[tt?.connection?.name || '*']?.schema || this.sources['*']?.schema;
      const rel = { kind: 'table', ...(database ? { database } : {}), ...(schema ? { schema } : {}), table: a.physName };
      t.physical = { ...(database ? { database } : {}), ...(schema ? { schema } : {}), table: a.physName, ...load(rel) };
    }
    if (a.dataSource) t.data_source = a.dataSource;
    const from = sql ? 'a SQL query' : [t.physical.database, t.physical.schema, a.physName].filter(Boolean).join('.');
    t.english = `${a.name}: the ThoughtSpot table ${a.physName}${a.role ? ` (role-played as ${a.alias})` : ''}, from ${from}.`;
    if (!t.columns.length) { t.columns.push({ name: 'Row', type: 'integer', hidden: true, role: 'dimension', physical_name: '1' }); this.gap(`table:${a.name}`, `${a.name} has no columns the model uses.`, 'cosmetic'); }
    a.summaryTable = t;
    this.tables.push(t);
  }

  summary(name, input, extract) {
    const visible = this.metrics.filter((m) => !m.hidden).length;
    const s = {
      summary_version: '1.0',
      source: { tool: 'thoughtspot', object_type: 'liveboard', object_name: name, extract: input },
      purpose: { english: `ThoughtSpot liveboard "${name}": ${this.pages.length} page(s)${this.pages.length ? ` (${this.pages.map((p) => p.name).slice(0, 8).join(', ')})` : ''} over ${this.tables.length} table(s) of the model ${this.model?.name || '?'}, with ${visible} metric(s).`, audience: '' },
      data_sources: this.dataSources,
      tables: this.tables, relationships: this.relationships,
      calculated_fields: this.calcFields,
      metrics: this.metrics, parameters: this.parameters, filters: this.filters, pages: this.pages,
      interactions: [],
      security: this.security,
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

// worksheet TML -> the model shape (model_tables + joins, columns, formulas); table_paths ids stay table names
export function normalizeWorksheet(ws) {
  const paths = new Map((ws.table_paths || []).map((tp) => [tp.id, tp]));
  const model_tables = (ws.tables || []).map((t) => ({ name: t.name, fqn: t.fqn, joins: [] }));
  for (const j of ws.joins || []) {
    const src = j.source || j.$source; const dst = j.destination;
    const tbl = model_tables.find((x) => x.name === src) || model_tables[0];
    tbl?.joins.push({ with: dst, on: j.on || j['on'], type: j.type, cardinality: j.is_one_to_one ? 'ONE_TO_ONE' : 'MANY_TO_ONE', name: j.name, referencing_join: j.name });
  }
  const columns = (ws.worksheet_columns || []).map((c) => {
    if (c.formula_id) return { name: c.name, formula_id: c.formula_id, properties: c.properties || {} };
    const [pathId, col] = String(c.column_id || '').split('::');
    if (col === undefined) return { name: c.name, formula_id: c.column_id, properties: c.properties || {} };
    return { name: c.name, column_id: `${paths.get(pathId)?.table || pathId}::${col}`, properties: c.properties || {} };
  });
  return { ...ws, kind: 'worksheet', model_tables, columns, formulas: ws.formulas || [], table_paths: ws.table_paths || [] };
}

// a filter in words: "Order Date in this year", "Region is one of West, East"
function filterEnglish(b, op, vals, cond) {
  const col = pretty(b.ref.split('.').slice(1).join('.'));
  if (op === 'keyword') return `${col} in ${vals[0]}`;
  if (op === '=' || op === '!=') return `${col} ${op === '!=' ? 'is not' : 'is'} ${vals.length > 1 ? 'one of ' : ''}${vals.slice(0, 8).join(', ')}${vals.length > 8 ? ', …' : ''}`;
  return `${col}: ${english(cond)}`;
}

function guessType(col, isMeasure) {
  if (isMeasure) return 'number';
  if (/(^|_)(DATE|DT)$|^DATE$/i.test(col)) return 'date';
  if (/(^|_)(TIMESTAMP|TS)$|_AT$/i.test(col)) return 'timestamp';
  if (/(AMOUNT|AMT|PRICE|COST|REVENUE|PROFIT|SALES|QTY|QUANTITY|PCT|PERCENT|RATE|MARGIN|DISCOUNT|TOTAL|COUNT)$/i.test(col)) return 'number';
  return 'text';
}

const opOf = (oper) => {
  const o = String(oper || '=').toLowerCase().trim();
  if (['=', 'eq', 'in', 'is'].includes(o)) return '=';
  if (['!=', '<>', 'ne', 'not in', 'not_in', 'is not'].includes(o)) return '!=';
  if (['>', 'gt'].includes(o)) return '>';
  if (['>=', 'ge'].includes(o)) return '>=';
  if (['<', 'lt'].includes(o)) return '<';
  if (['<=', 'le'].includes(o)) return '<=';
  if (o === 'between') return 'between';
  return o;
};

function parseJson(s) { if (!s || typeof s !== 'string') return s && typeof s === 'object' ? s : null; try { return JSON.parse(s); } catch { return null; } }

// a formula sub-tree back to ThoughtSpot text (for a helper metric's source_expression)
export function tsText(n) {
  switch (n?.t) {
    case 'num': return String(n.v);
    case 'str': return `'${n.v}'`;
    case 'bool': return n.v ? 'true' : 'false';
    case 'null': return 'null';
    case 'ref': return `[${n.name}]`;
    case 'paren': return `( ${tsText(n.a)} )`;
    case 'un': return n.op === 'NOT' ? `not ${tsText(n.a)}` : `-${tsText(n.a)}`;
    case 'bin': return `${tsText(n.a)} ${n.op.toLowerCase()} ${tsText(n.b)}`;
    case 'in': return `${tsText(n.a)}${n.not ? ' not' : ''} in { ${n.list.map(tsText).join(' , ')} }`;
    case 'tsset': return `{ ${n.items.map(tsText).join(' , ')} }`;
    case 'case': return `if ( ${tsText(n.whens[0][0])} ) then ${tsText(n.whens[0][1])}${n.else ? ` else ${tsText(n.else)}` : ''}`;
    case 'call': return `${n.fn.replace(/^TS_/, '').toLowerCase()} ( ${n.args.map(tsText).join(' , ')} )`;
    default: return '';
  }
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
