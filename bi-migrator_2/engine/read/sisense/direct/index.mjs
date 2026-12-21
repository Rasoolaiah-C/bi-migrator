// Sisense (ElastiCube / live data model export + dashboards with widget JAQL) -> bi-summary.json, directly: no Power BI
// model in between.
//
//   const { summary, residue } = await sisenseDirectToSummary(input, { sources, dialect, name, extract });
//
//   export files --loadSisense (ATA's, parsing only)--> models + dashboards --this file + jaql.mjs + model.mjs--> neutral
//
// - model datasets / tables -> tables (warehouse tables of live / database models; CSV / Excel extracts are read from the
//   folder `sources` names, else as warehouse tables of the same name once landed, with a gap saying so); custom
//   ElastiCube columns -> calculated fields (model.mjs); custom (SQL) tables -> a gap;
// - relations (groups of equal columns) -> many-to-one relationships (the "one" side inferred, as Sisense doesn't say);
// - widgets -> visuals: dimension panels -> fields, value items -> metrics (Sisense COUNT = distinct count, DUPCOUNT =
//   row count), formulas -> metrics (jaql.mjs: measured values -> metric filters, RSUM / RANK / CONTRIBUTION -> window,
//   PAST* / YTDSUM -> time_intelligence, SUM([dim], x) -> grain), date levels -> date bucket fields, widget filters ->
//   visual filters / top N; dashboards -> pages; dashboard filters -> page filters + filter controls.
// Each metric keeps its JAQL as source_expression ('jaql'). Whatever has no exact neutral form is an unresolved item with
// a gap (residue[] for the fallback lane). `sources` maps Sisense table names, providers (or '*') to the warehouse, as
// ATA's --sources.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadSisense } from '../via-powerbi/vendor/sisense.mjs';
import { N, Residue, render, tidy, english, pretty, refsIn, structureEnglish } from '../../../summary/neutral.mjs';
import { lowerMeasure, lowerFilter, AGG } from './jaql.mjs';
import { TYPE, JAQL_TYPE, PROVIDER, FILE_PROVIDERS, lowerCustomColumn, oneSide } from './model.mjs';

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';
const hash = (...p) => createHash('sha1').update(p.join('|')).digest('hex').slice(0, 8);
const EXPORT = /\.(json|dash|smodel)$/i;

// widget type / subtype -> neutral visual kind
const CHART = {
  'indicator/numeric': 'kpi', 'indicator/ticker': 'kpi', 'indicator/gauge': 'gauge', 'chart/column': 'column', 'chart/bar': 'bar', 'chart/line': 'line', 'chart/area': 'area',
  'chart/pie': 'pie', 'chart/funnel': 'funnel', 'chart/scatter': 'scatter', 'chart/waterfall': 'waterfall', 'chart/boxplot': 'box', pivot: 'pivot', pivot2: 'pivot',
  tablewidget: 'table', tablewidgetagg: 'table', treemap: 'treemap', sunburst: 'treemap', 'map/area': 'map_filled', 'map/scatter': 'map_point', 'chart/polar': 'column',
  histogramwidget: 'histogram', richtexteditor: 'text',
};
const KIND_EN = { kpi: 'KPI', gauge: 'Gauge', column: 'Column chart', bar: 'Bar chart', stacked_column: 'Stacked column chart', stacked_bar: 'Stacked bar chart', line: 'Line chart', area: 'Area chart', pie: 'Pie chart', donut: 'Donut chart', table: 'Table', pivot: 'Pivot table', scatter: 'Scatter plot', bubble: 'Bubble chart', map_point: 'Map', map_filled: 'Filled map', waterfall: 'Waterfall', funnel: 'Funnel', treemap: 'Treemap', box: 'Box plot', histogram: 'Histogram' };
// widget panels -> what they hold
const DIM_PANELS = ['categories', 'x-axis', 'rows', 'geo', 'branches', 'items', 'group by', 'Category', 'point'];
const SERIES_PANELS = ['break by', 'color', 'break by / color', 'columns'];
const VALUE_PANELS = ['values', 'value', 'y-axis', 'size', 'secondary', 'min', 'max', 'measures'];
const LEVEL = {
  years: ['Years', 'integer', (x) => N.call('YEAR', [x])],
  quarters: ['Quarters', 'date', (x) => N.call('DATE_TRUNC', [N.str('quarter'), x])],
  months: ['Months', 'date', (x) => N.call('DATE_TRUNC', [N.str('month'), x])],
  weeks: ['Weeks', 'date', (x) => N.call('DATE_TRUNC', [N.str('week'), x])],
  days: ['Days', 'date', (x) => N.call('DATE_TRUNC', [N.str('day'), x])],
  hours: ['Hours', 'timestamp', (x) => N.call('DATE_TRUNC', [N.str('hour'), x])],
};
const AGG_LABEL = { SUM: 'sum', AVG: 'avg', MIN: 'min', MAX: 'max', COUNT_DISTINCT: 'count', COUNT: 'dupcount', MEDIAN: 'median', STDDEV: 'stdev', STDDEV_POP: 'stdevp', VARIANCE: 'var', VAR_POP: 'varp' };

// ------------------------------------------------------------------ entry point

export async function sisenseDirectToSummary(input, { sources = {}, dialect, name: forcedName, extract } = {}) {
  const at = path.resolve(input);
  const data = loadSisense(exportInputs(at));
  const r = new Reader(data, { sources: sources || {}, dialect });
  r.build();
  const name = forcedName || data.dashboards[0]?.title || data.models[0]?.title || 'Sisense Migration';
  return r.summary(name, at, extract);
}

// the export paths under `input`: itself when it is a file or holds export files, else every folder below it that does
export function exportInputs(input) {
  if (!fs.statSync(input).isDirectory()) return [input];
  const has = (d) => fs.readdirSync(d).some((f) => EXPORT.test(f) && fs.statSync(path.join(d, f)).isFile());
  if (has(input)) return [input];
  const dirs = new Set();
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (EXPORT.test(e.name)) dirs.add(d); } };
  walk(input);
  if (!dirs.size) throw new Error(`sisense: no export files (${EXPORT}) under ${input}`);
  return [...dirs];
}

// ------------------------------------------------------------------ the reader

export class Reader {
  constructor(data, { sources, dialect }) {
    this.data = data; this.sources = sources; this.dialect = dialect;
    this.gaps = []; this.notes = []; this.residue = []; this.openQuestions = [];
    this.tables = []; this.calcFields = []; this.metrics = []; this.relationships = []; this.filters = []; this.pages = [];
    this.parity = []; this.dataSources = []; this.dsKey = new Map();
    this.recs = [];               // table records
    this.byOid = new Map();       // model column oid -> { rec, col }
    this.metricNames = new Set(); this.metricKey = new Map(); this.buckets = new Map(); this.tableNames = new Set();
    this.guessed = new WeakSet(); // inferred columns whose type is a guess
  }

  gap(item, text, severity = 'degraded', suggestion) { if (!this.gaps.some((g) => g.item === item && g.english === text)) this.gaps.push({ item, english: text, severity, ...(suggestion ? { suggestion } : {}) }); }
  note(t) { if (t && !this.notes.includes(t)) this.notes.push(t); }

  build() {
    for (const m of this.data.models) this.model(m);
    if (!this.data.models.length) this.gap('model', 'No ElastiCube / live data model in the input: tables and columns are inferred from the dashboards, with their types guessed. Export the data model (.smodel or /api/v2/datamodel-exports/schema) for the exact sources and types.', 'degraded', 'Re-export with the data model.');
    for (const m of this.data.models) this.relations(m);
    for (const rec of this.recs) this.customColumns(rec);
    for (const d of this.data.dashboards) this.dashboard(d);
    if (!this.data.dashboards.length) this.gap('report', 'No dashboards in the input: only the data model is migrated.', 'cosmetic');
    for (const rec of this.recs) this.finalizeTable(rec);
  }

  // ---------------------------------------------------------------- data model
  uniqueTable(label) { let n = label; let k = 2; while (this.tableNames.has(n.toLowerCase())) n = `${label} (${k++})`; this.tableNames.add(n.toLowerCase()); return n; }

  model(m) {
    for (const ds of m.datasets || []) {
      const conn = ds.connection || {};
      const provider = String(conn.provider || '').toLowerCase();
      const p = conn.parameters || {};
      const real = (v) => (v && v !== 'null' ? String(v) : undefined);
      for (const t of ds.schema?.tables || []) {
        const sname = t.name || t.id;
        const rec = {
          sname, name: this.uniqueTable(sname), model: m.title || m.oid || 'model', modelType: String(ds.type || m.type || '').toLowerCase(), provider, conn, table: t,
          columns: [], cols: new Map(), custom: [], schema: real(t.schemaName) || real(ds.schemaName) || real(p.Schema) || real(p.schema), database: real(p.Database) || real(p.database) || real(ds.database),
          physTable: String(t.id || sname).replace(/\.(csv|xlsx?)$/i, ''), file: FILE_PROVIDERS.has(provider) ? (p.files || [])[0] || real(p.Server) || `${sname}.csv` : null,
          sqlTable: t.type === 'custom' || !!t.expression,
        };
        for (const c of t.columns || []) {
          if (c.isCustom || c.expression) { rec.custom.push(c); continue; }
          const col = this.addColumn(rec, { name: c.name || c.id, physical: c.id && c.id !== c.name ? c.id : undefined, type: TYPE[c.type] || (/date|time/i.test(c.name) ? 'timestamp' : 'text'), hidden: !!c.hidden, english: c.description || undefined });
          if (c.oid) this.byOid.set(c.oid, { rec, col });
        }
        this.recs.push(rec);
        this.place(rec);
      }
    }
  }

  addColumn(rec, { name, physical, type, hidden, english: en }) {
    const keyish = /(^|\s|_)id$|key$/i.test(name);
    const c = { name, ...(physical ? { physical_name: physical } : {}), type, role: keyish ? 'key' : type === 'date' || type === 'timestamp' ? 'date' : type === 'number' ? 'measure_base' : 'dimension', ...(hidden ? { hidden: true } : {}), ...(en ? { english: String(en) } : {}) };
    rec.columns.push(c); rec.cols.set(name.toLowerCase(), c);
    return c;
  }

  // the warehouse (or file folder) a table is read from
  place(rec) {
    const pick = this.sources[rec.sname] || this.sources[rec.provider] || this.sources['*'];
    const where = `${rec.sname} (${rec.conn.provider || 'unknown provider'})`;
    if (rec.sqlTable) {
      const sql = String(rec.table.expression?.expression || rec.table.expression || '');
      if (rec.modelType === 'live' && sql) {
        rec.physical = { sql };
        this.note(`Custom table ${rec.name} of a live model: its SQL is read as the warehouse's own SQL; check it runs there.`);
      } else {
        rec.physical = { table: rec.physTable };
        this.gap(`table:${rec.name}`, `Table ${rec.name} is a custom ElastiCube table (${sql.replace(/\s+/g, ' ').slice(0, 160)}): its SQL runs inside the ElastiCube over the model's tables, not on the warehouse. Rebuild it as a warehouse view named ${rec.physTable}.`, 'degraded', 'Create the view in the warehouse, then point the table at it.');
      }
    }
    if (rec.file) {
      if (pick?.folder) {
        rec.dataSource = this.dataSource({ class: 'textscan', filename: pick.folder }, `folder:${pick.folder}`, `files in ${pick.folder}`);
        rec.physical ||= { table: path.basename(rec.file), load: [{ kind: 'file', data_source: rec.dataSource, relation: { kind: 'table', table: path.basename(rec.file) } }] };
        rec.how = `the ${rec.provider.toUpperCase()} file ${path.basename(rec.file)} in ${pick.folder}`;
        return;
      }
      if (pick && pick.class !== 'textscan') {
        rec.dataSource = this.dataSource(pick, pick === this.sources['*'] ? '*' : rec.sname);
        const database = pick.dbname; const schema = pick.schema;
        rec.physical ||= { ...(database ? { database } : {}), ...(schema ? { schema } : {}), table: rec.physTable };
        rec.how = `the ${rec.provider.toUpperCase()} extract ${path.basename(rec.file)}, read as the warehouse table ${[database, schema, rec.physTable].filter(Boolean).join('.')}`;
        this.gap(`table:${rec.name}`, `${rec.name} is a ${rec.provider.toUpperCase()} file imported into the ElastiCube (${rec.file}); the summary reads it as the warehouse table ${[database, schema, rec.physTable].filter(Boolean).join('.')}. Land the file there first (or pass a folder in sources to read the file itself).`, 'degraded', 'Load the file into the warehouse under that name.');
        return;
      }
      rec.physical ||= { table: rec.physTable };
      rec.how = `the ${rec.provider.toUpperCase()} file ${rec.file}`;
      this.gap(`table:${rec.name}`, `${rec.name} is a ${rec.provider.toUpperCase()} file imported into the ElastiCube (${rec.file}) and no warehouse or folder is given for it: land it in the warehouse, or pass sources { "*": { "folder": "<dir>" } } to read the files.`, 'degraded', 'Pick the connection at Pre-check.');
      return;
    }
    const cls = pick?.class || PROVIDER[rec.provider.replace(/[^a-z]/g, '')] || PROVIDER[rec.provider];
    if (!cls) {
      rec.physical ||= { ...(rec.database ? { database: rec.database } : {}), ...(rec.schema ? { schema: rec.schema } : {}), table: rec.physTable };
      rec.how = `${where}`;
      this.gap(`connection:${rec.provider || 'unknown'}`, `Sisense connection provider ${rec.conn.provider || '(none)'} has no known warehouse type: pass sources for it.`, 'degraded', 'Pick the connection at Pre-check.');
      return;
    }
    const p = rec.conn.parameters || {};
    const c = { ...pick, class: cls, server: pick?.server || p.Server || p.server || p.host, ...(pick?.warehouse || p.Warehouse ? { warehouse: pick?.warehouse || p.Warehouse } : {}), dbname: pick?.dbname || rec.database };
    rec.dataSource = this.dataSource(c, pick ? (pick === this.sources['*'] ? '*' : rec.sname) : `${rec.provider}:${c.server || ''}:${c.dbname || ''}`);
    const database = rec.database || c.dbname; const schema = rec.schema || pick?.schema;
    rec.physical ||= { ...(database ? { database } : {}), ...(schema ? { schema } : {}), table: rec.physTable };
    rec.how = rec.physical.sql ? `a custom SQL query on ${cls}` : `${[database, schema, rec.physTable].filter(Boolean).join('.')} on ${cls}`;
    if (!c.server) this.openQuestions.push({ question: `Which server should the Sisense connection for ${rec.sname} (${cls}) use? It isn't in the export.`, blocking: false, answer: null });
  }

  dataSource(conn, key, label) {
    if (!this.dsKey.has(key)) {
      const c = { class: conn.class, ...(conn.server ? { server: conn.server } : {}), ...(conn.warehouse ? { warehouse: conn.warehouse } : {}), ...(conn.dbname ? { dbname: conn.dbname } : {}), ...(conn.filename ? { filename: conn.filename } : {}), ...(conn.httpPath ? { httpPath: conn.httpPath } : {}), ...(conn.port ? { port: conn.port } : {}) };
      const id = `ds-${this.dataSources.length + 1}`;
      this.dsKey.set(key, id);
      this.dataSources.push({ id, type: conn.class, ...(conn.server ? { host: conn.server } : {}), ...(conn.dbname ? { database: conn.dbname } : {}), ...(conn.schema ? { schema: conn.schema } : {}), ...(conn.warehouse ? { warehouse: conn.warehouse } : {}), english: label || `${conn.class} connection${conn.server ? ` to ${conn.server}` : ''}${conn.dbname ? `, database ${conn.dbname}` : ''}`, connection: c });
    }
    return this.dsKey.get(key);
  }

  // relations: a group of equal columns; the side that looks like a key is the "one"
  relations(m) {
    for (const r of m.relations || []) {
      const cols = (r.columns || []).map((c) => this.byOid.get(c.column)).filter(Boolean);
      if (cols.length < 2 || new Set(cols.map((c) => c.rec)).size < 2) { this.gap(`relation:${r.oid || hash(JSON.stringify(r))}`, `A relation of the model ${m.title || ''} links columns that aren't in the export (or one table to itself); it isn't built.`, 'degraded', 'Relate the tables by hand.'); continue; }
      const one = oneSide(cols);
      for (const many of cols.filter((c) => c.rec !== one.rec)) {
        const from = `${many.rec.name}.${many.col.name}`; const to = `${one.rec.name}.${one.col.name}`;
        const active = !this.relationships.some((x) => x.from.split('.')[0] === many.rec.name && x.to.split('.')[0] === one.rec.name);
        this.relationships.push({ from, to, cardinality: 'many_to_one', join: 'left', active, english: `Each ${many.rec.name} row belongs to one ${one.rec.name} (by ${many.col.name})${active ? '' : '; inactive (a second path between the same tables)'}.`, source_ref: String(r.oid || `${from}=${to}`) });
        many.col.role = 'key'; one.col.role = 'key';
      }
    }
    if ((m.relations || []).length) this.note('Sisense relations say which columns are equal, not which side is unique: the many-to-one direction is inferred from the column names and table sizes. Check it in the target model.');
  }

  tableOf(ref) { return String([ref].flat()[0]).split('.')[0]; }

  // the table every other one is reached from through many-to-one relationships (the fact), else null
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

  // custom (ElastiCube SQL) columns -> calculated fields
  customColumns(rec) {
    for (const c of rec.custom) {
      const src = String(c.expression?.expression ?? c.expression ?? '');
      const type = TYPE[c.type] || 'text';
      const ctx = { ref: (name) => this.modelRef(rec, name) };
      try {
        const { ast, notes } = lowerCustomColumn(src, ctx);
        this.calcField(rec.name, { name: c.name, type, ast, source: src, language: 'elasticube sql', hidden: !!c.hidden, confidence: notes.length ? 'interpreted' : 'exact', notes: notes.join('; '), sourceRef: `${rec.model}.${rec.sname}.${c.name}` });
      } catch (e) {
        if (!(e instanceof Residue)) throw e;
        this.unresolvedField(rec.name, { name: c.name, type, source: src, language: 'elasticube sql', sourceRef: `${rec.model}.${rec.sname}.${c.name}` }, e.message);
      }
    }
  }

  // [Column] / [Table.Column] inside a custom column of `rec`
  modelRef(rec, name) {
    const own = rec.cols.get(String(name).toLowerCase()) || this.calcFields.find((f) => f.table === rec.name && f.name.toLowerCase() === String(name).toLowerCase() && f.formula);
    if (own) return { ref: `${rec.name}.${own.name}`, type: own.type };
    const dot = String(name).indexOf('.');
    if (dot > 0) {
      const other = this.recs.find((r) => r.model === rec.model && r.sname.toLowerCase() === name.slice(0, dot).toLowerCase());
      const c = other?.cols.get(name.slice(dot + 1).toLowerCase());
      if (other === rec && c) return { ref: `${rec.name}.${c.name}`, type: c.type };
      if (c) throw new Residue(`it reads ${name} from another table (ElastiCube custom columns can look up other tables; the summary's row-level fields can't)`);
    }
    throw new Residue(`[${name}] isn't a column of ${rec.sname}`);
  }

  // ---------------------------------------------------------------- dimensions
  // [Table.Column] (+ level) of a widget item -> { ref, type, raw, rawType, level }
  dim(j, dsTitle) {
    let tname = j.table; let cname = j.column;
    const m = /^\[([^.\]]+)\.([^\]]+)\]$/.exec(String(j.dim ?? ''));
    if (m) { tname = m[1]; cname = m[2]; }
    if (!tname || !cname) throw new Residue(`dimension ${j.dim ?? j.title ?? '?'} isn't a [Table.Column] reference`);
    cname = String(cname).replace(/ \((Calendar|Fiscal)\)$/, '');
    const lc = String(tname).toLowerCase();
    let rec = this.recs.find((r) => r.sname.toLowerCase() === lc && (!dsTitle || r.model === dsTitle)) || this.recs.find((r) => r.sname.toLowerCase() === lc);
    if (!rec) {
      rec = { sname: tname, name: this.uniqueTable(tname), model: dsTitle || 'dashboard', columns: [], cols: new Map(), custom: [], inferred: true, physTable: tname, conn: {}, provider: '' };
      this.recs.push(rec);
      const pick = this.sources[tname] || this.sources['*'];
      if (pick && pick.class && !pick.folder) {
        rec.dataSource = this.dataSource(pick, pick === this.sources['*'] ? '*' : tname);
        rec.physical = { ...(pick.dbname ? { database: pick.dbname } : {}), ...(pick.schema ? { schema: pick.schema } : {}), table: tname };
        rec.how = `${[pick.dbname, pick.schema, tname].filter(Boolean).join('.')} on ${pick.class} (assumed: the table isn't in the exported model)`;
      } else { rec.physical = { table: tname }; rec.how = 'a table the export does not describe'; }
      this.gap(`table:${rec.name}`, `Table ${tname} is used by the dashboards but isn't in an exported data model: it is read as a warehouse table of the same name, with column types taken from the widgets. Export the data model for its real source.`, 'degraded', 'Re-export with the data model.');
    }
    let col = rec.cols.get(String(cname).toLowerCase());
    if (!col) {
      const cf = this.calcFields.find((f) => f.table === rec.name && f.name.toLowerCase() === String(cname).toLowerCase());
      if (cf) col = { name: cf.name, type: cf.type };
      else if (rec.inferred) { col = this.addColumn(rec, { name: cname, type: JAQL_TYPE[j.datatype] || 'text' }); if (!JAQL_TYPE[j.datatype]) this.guessed.add(col); }
      else throw new Residue(`column ${tname}.${cname} isn't in the data model`);
    }
    // a column only seen in dashboards, with no datatype: a numeric aggregation says it is a number
    if (this.guessed.has(col) && ['sum', 'avg', 'average', 'median', 'stdev', 'stdevp', 'var', 'varp'].includes(String(j.agg || '').toLowerCase())) { col.type = 'number'; col.role = 'measure_base'; this.guessed.delete(col); }
    const raw = `${rec.name}.${col.name}`;
    const level = j.level ? String(j.level).toLowerCase() : null;
    const isDate = col.type === 'date' || col.type === 'timestamp';
    if (!level || !isDate) return { ref: raw, type: col.type, raw, rawType: col.type, table: rec.name, name: col.name };
    if (!LEVEL[level]) throw new Residue(`date level "${j.level}" of ${tname}.${cname} has no neutral form`);
    return { ref: this.bucketField(rec.name, col, level), type: LEVEL[level][1], raw, rawType: col.type, level, table: rec.name, name: col.name };
  }

  bucketField(table, col, level) {
    const key = `${table}.${col.name}|${level}`;
    if (this.buckets.has(key)) return this.buckets.get(key);
    const [label, type, fx] = LEVEL[level];
    const notes = level === 'weeks' ? "weeks start on Monday in the summary; Sisense starts them on the server's week start (Sunday by default)" : '';
    const e = this.calcField(table, { name: `${col.name} (${label})`, type, ast: fx(N.ref(`${table}.${col.name}`)), source: `[${table}.${col.name}] level ${level}`, language: 'jaql', confidence: notes ? 'interpreted' : 'exact', notes, format: { months: 'mmm yyyy', quarters: 'yyyy "Q"q', days: 'yyyy-mm-dd' }[level], sourceRef: `${table}.${col.name}.${level}` });
    this.buckets.set(key, e.ref);
    return e.ref;
  }

  // ---------------------------------------------------------------- calculated fields / metrics
  calcField(table, { name, type, ast, formula, source, language, hidden, format, english: en, notes, confidence = 'exact', sourceRef }) {
    const n = this.uniqueField(table, name);
    const id = `cf-${slug(table)}-${slug(n)}-${hash(table, n)}`;
    const item = {
      id, name: n, table, type, english: en || (ast ? `${pretty(n)}: ${english(ast)}, per ${table} row.` : `${pretty(n)}.`),
      formula: formula !== undefined ? formula : ast ? tidy(render(ast)) : null, confidence, source_expression: String(source ?? ''), source_language: language || 'jaql',
      source_ref: sourceRef || `${table}.${name}`, ...(hidden ? { hidden: true } : {}), ...(format ? { format } : {}), ...(notes ? { notes } : {}),
    };
    this.calcFields.push(item);
    return { ref: `${table}.${n}`, item };
  }

  uniqueField(table, base) {
    const rec = this.recs.find((r) => r.name === table);
    const taken = (n) => (rec?.columns || []).some((c) => c.name.toLowerCase() === n.toLowerCase()) || this.calcFields.some((f) => f.table === table && f.name.toLowerCase() === n.toLowerCase());
    let n = base; let k = 2; while (taken(n)) n = `${base} (${k++})`;
    return n;
  }

  unresolvedField(table, { name, type, source, language, sourceRef }, reason) {
    const { item, ref } = this.calcField(table, { name, type, formula: null, source, language, confidence: 'unresolved', english: `Not converted automatically: ${reason}.`, sourceRef });
    this.residue.push({ id: item.id, kind: 'calculated_field', name: item.name, table, source_expression: item.source_expression, reason });
    this.gap(item.id, `Field ${table}.${item.name} (${item.source_expression.replace(/\s+/g, ' ').slice(0, 160)}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one.');
    return ref;
  }

  uniqueMetric(base) {
    let n = String(base || 'Value').trim() || 'Value'; const b = n; let k = 2;
    while (this.metricNames.has(n.toLowerCase())) n = `${b} (${k++})`;
    this.metricNames.add(n.toLowerCase());
    return n;
  }

  metricHome(spec) {
    const refs = [spec.ast, ...(spec.filters || [])].flatMap((x) => refsIn(x));
    const tables = refs.filter((x) => !x.includes(':')).map((x) => x.split('.')[0]);
    tables.push(...[...(spec.grain?.dimensions || []), ...(spec.window?.order_by || [])].map((d) => d.split('.')[0]));
    if (!tables.length) for (const m of refs.filter((x) => x.startsWith('metric:'))) { const h = this.metrics.find((y) => y.name === m.slice(7))?.home_table; if (h) tables.push(h); }
    return this.pickHome(tables) || tables[0] || this.recs[0]?.name;
  }

  // a lowered spec -> a metric (one per name + logic); returns its name
  metric(title, spec, { source, sourceRef, hidden, format } = {}) {
    const filters = (spec.filters || []).map((x) => tidy(render(x)));
    const formula = tidy(render(spec.ast));
    const logic = JSON.stringify([formula, filters, spec.grain || null, spec.window || null, spec.time_intelligence || null]);
    const base = String(title || '').trim() || english(spec.ast).replace(/^./, (c) => c.toUpperCase());
    const key = `${base.toLowerCase()}|${logic}`;
    if (this.metricKey.has(key)) return this.metricKey.get(key);
    const name = this.uniqueMetric(base);
    const st = structureEnglish({ filters, grain: spec.grain, window: spec.window }, spec.filters || []);
    const ti = spec.time_intelligence;
    const tiEn = ti ? { prior_year: `for the same period a year earlier (by ${pretty(ti.date.split('.').slice(1).join('.'))})`, prior_period: `for the ${ti.n > 1 ? `${ti.n}th ` : ''}previous ${ti.unit} (by ${pretty(ti.date?.split('.').slice(1).join('.') || '')})`, ytd: 'year to date', qtd: 'quarter to date', mtd: 'month to date' }[ti.type] : '';
    const winEn = spec.window?.type === 'percent_of_total' ? 'as a share of the total of everything the visual shows' : spec.window?.type === 'dense_rank' ? `as a dense rank across ${(spec.window.order_by || []).map((d) => pretty(d.split('.').slice(1).join('.'))).join(', ')}` : '';
    const e = english(spec.ast);
    const notes = [...new Set(spec.notes || [])];
    const item = {
      id: `m-${slug(name)}-${hash(name, logic)}`, name, english: `${e[0].toUpperCase()}${e.slice(1)}${[winEn || st, tiEn].filter(Boolean).map((x) => `, ${x}`).join('')}.`,
      formula, home_table: this.metricHome(spec), ...(format ? { format } : {}), ...(filters.length ? { filters } : {}),
      ...(spec.grain ? { grain: spec.grain } : {}), ...(spec.window ? { window: spec.window } : {}), ...(ti ? { time_intelligence: ti } : {}),
      confidence: notes.length ? 'interpreted' : 'exact', source_expression: String(source ?? ''), source_language: 'jaql', source_ref: sourceRef || name,
      ...(hidden ? { hidden: true } : {}), ...(notes.length ? { notes: notes.join('; ') } : {}),
    };
    this.metrics.push(item);
    this.metricKey.set(key, name);
    return name;
  }

  unresolvedMetric(title, source, reason, sourceRef) {
    const key = `unresolved|${String(title).toLowerCase()}|${source}`;
    if (this.metricKey.has(key)) return this.metricKey.get(key);
    const name = this.uniqueMetric(title || 'Formula');
    const item = { id: `m-${slug(name)}-${hash(name, source)}`, name, english: `Not converted automatically: ${reason}.`, formula: null, home_table: this.recs[0]?.name, confidence: 'unresolved', source_expression: String(source), source_language: 'jaql', source_ref: sourceRef || name };
    this.metrics.push(item);
    this.residue.push({ id: item.id, kind: 'metric', name, source_expression: item.source_expression, reason });
    this.gap(item.id, `Metric "${name}" (${String(source).replace(/\s+/g, ' ').slice(0, 160)}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one; the target gets a named placeholder until then.');
    this.metricKey.set(key, name);
    return name;
  }

  // a widget value item -> 'metric:Name' (an unresolved metric when it has no neutral form)
  measure(j, { dsTitle, axis, where, sourceRef }) {
    const title = j.title || '';
    const mark = this.metrics.length; const k = { n: 0 };
    const ctx = {
      dim: (x) => this.dim(x, dsTitle),
      axis,
      helper: (spec, text) => this.metric(`${title || 'Formula'} (part ${++k.n})`, spec, { source: text, sourceRef: `${sourceRef}:${title} part ${k.n}`, hidden: true }),
    };
    const source = j.formula ? String(j.formula) : `${String(j.agg || '').toUpperCase()}(${j.dim})`;
    try {
      const spec = lowerMeasure(j, ctx);
      return `metric:${this.metric(title, spec, { source, sourceRef: `${sourceRef}:${title}`, format: j.format?.mask ? fmt(j.format.mask) : undefined })}`;
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      // helpers made for a formula that then fails are dropped with it
      for (const m of this.metrics.splice(mark)) { this.metricNames.delete(m.name.toLowerCase()); for (const [kk, v] of this.metricKey) if (v === m.name) this.metricKey.delete(kk); }
      return `metric:${this.unresolvedMetric(title || 'Formula', source, `${e.message}${where ? ` (in ${where})` : ''}`, `${sourceRef}:${title}`)}`;
    }
  }

  // ---------------------------------------------------------------- dashboards
  layout(d) {
    const pos = new Map();
    let x = 0;
    for (const col of d.layout?.columns || []) {
      const w = Number(col.width) || 100;
      let y = 0;
      for (const cell of col.cells || []) {
        let sx = x; let h = 0;
        for (const sub of cell.subcells || []) {
          const sw = (Number(sub.width) || 100) * w / 100;
          for (const el of sub.elements || []) {
            const c0 = Math.min(11, Math.round(sx * 12 / 100));
            const width = Math.max(1, Math.min(12 - c0, Math.round(sw * 12 / 100)));
            pos.set(el.widgetid, { col: c0, row: Math.round(y / 40), width, height: Math.max(2, Math.round((Number(el.height) || 300) / 40)) });
          }
          h = Math.max(h, ...(sub.elements || []).map((e) => Number(e.height) || 300));
          sx += sw;
        }
        y += h;
      }
      x += w;
    }
    return pos;
  }

  dashboard(d) {
    const title = d.title || 'Dashboard';
    const page = { id: `p-${slug(title)}-${hash(d.oid || d._id || title)}`, name: title, english: '', visuals: [], source_ref: String(d.oid || d._id || title) };
    const pos = this.layout(d);
    const dsTitle = d.datasource?.title || d.datasource?.fullname;
    const pageFilters = this.dashboardFilters(d, page, dsTitle);
    let bottom = Math.max(0, ...[...pos.values()].map((p) => p.row + p.height));
    for (const w of d.widgets || []) {
      let position = pos.get(w.oid);
      if (!position) { position = { col: 0, row: bottom, width: 12, height: 8 }; bottom += 8; }
      this.widget(w, page, { position, dsTitle: w.datasource?.title || w.datasource?.fullname || dsTitle, pageFilters, dashboard: title });
    }
    // filter controls: a band on top
    const controls = pageFilters.filter((f) => f.control);
    if (controls.length) {
      const per = Math.min(4, controls.length); const wd = Math.floor(12 / per); const band = Math.ceil(controls.length / per) * 2;
      for (const v of page.visuals) if (v.position) v.position.row += band;
      page.visuals.unshift(...controls.map((c, k) => ({ id: `v-${slug(page.id)}-control-${k + 1}-${hash(page.id, c.entry.id)}`, title: c.title, kind: 'filter_control', english: `Filter control on ${pretty(c.entry.field.split('.').slice(1).join('.'))}.`, fields: { values: [c.entry.field] }, filters: [c.entry.id], position: { col: (k % per) * wd, row: Math.floor(k / per) * 2, width: wd, height: 2 }, source_ref: `filter:${c.title}` })));
    }
    // a dashboard filter applies to every widget that doesn't opt out
    const shown = page.visuals.filter((v) => !['text', 'filter_control'].includes(v.kind));
    for (const f of pageFilters) {
      const applies = shown.filter((v) => !v.ignoresDashboardFilters).map((v) => v.id);
      if (applies.length !== shown.length && f.entry) { f.entry.applies_to = applies; }
      if (f.entry?.condition) for (const pc of this.parity.filter((p) => applies.includes(p.source_ref))) (pc.filters ||= []).push(f.entry.condition);
    }
    for (const v of page.visuals) delete v.ignoresDashboardFilters;
    const titled = page.visuals.filter((x) => x.title && x.kind !== 'filter_control').map((x) => x.title);
    page.english = `${d.desc ? `${String(d.desc).trim()} ` : ''}${page.visuals.length} visual(s)${titled.length ? `: ${titled.slice(0, 6).join(', ')}${titled.length > 6 ? ', …' : ''}` : ''}.`;
    this.pages.push(page);
  }

  // dashboard filters -> page filters (+ a control each); a cascading filter gives one per level
  dashboardFilters(d, page, dsTitle) {
    const out = [];
    for (const f of d.filters || []) {
      const levels = f.jaql ? [f.jaql] : (f.levels || []);
      if (f.disabled) { this.note(`${page.name}: the dashboard filter ${levels.map((j) => j.title || j.dim).join(' / ')} is switched off in Sisense; it isn't migrated.`); continue; }
      for (const j of levels) {
        const label = j.title || j.dim;
        const fid = `f-${slug(page.id)}-${slug(label)}-${hash(page.id, JSON.stringify(j))}`;
        let b;
        try { b = this.dim(j, dsTitle); } catch (e) { if (!(e instanceof Residue)) throw e; this.gap(`filter:${fid}`, `${page.name}: the dashboard filter ${label} isn't migrated (${e.message}).`, 'degraded', 'Add the filter by hand.'); continue; }
        if (j.agg || j.formula) { this.gap(`filter:${fid}`, `${page.name}: the dashboard filter ${label} filters an aggregated value; it isn't migrated.`, 'degraded', 'Add a visual-level filter on the metric in the target.'); continue; }
        const notes = [];
        let lf;
        try { lf = lowerFilter(b, j.filter, j.level, notes); } catch (e) { if (!(e instanceof Residue)) throw e; lf = { residue: e.message }; }
        const isDate = b.type === 'date' || b.type === 'timestamp' || !!b.level;
        const control = { kind: lf.relative ? 'relative_date' : isDate ? 'date_range' : b.type === 'number' || b.type === 'integer' ? 'range' : 'multi_select' };
        const entry = { id: fid, scope: 'page', applies_to: [page.id], field: b.ref, english: '', condition: null, control, source_ref: `${page.source_ref}:filter:${label}` };
        if (lf.residue) {
          this.gap(`filter:${fid}`, `${page.name}: the dashboard filter ${label} (${JSON.stringify(j.filter).slice(0, 100)}) has no neutral condition (${lf.residue}); the control is migrated without its selection.`, 'degraded', 'Set the selection by hand.');
          entry.english = `People can filter ${pretty(b.name)} on the page.`;
        } else if (lf.rank) {
          this.gap(`filter:${fid}`, `${page.name}: the dashboard filter ${label} keeps the ${lf.rank.end} ${lf.rank.n} by ${lf.rank.by.title || lf.rank.by.dim}; a ranking filter over the whole page has no neutral form, so only the control is migrated.`, 'degraded', 'Add a Top N filter on the page in the target.');
          entry.english = `People can filter ${pretty(b.name)} on the page (Sisense kept the ${lf.rank.end} ${lf.rank.n}).`;
        } else if (lf.all) {
          entry.english = `People can filter ${pretty(b.name)} on the page (nothing selected).`;
        } else {
          entry.condition = tidy(render(lf.cond));
          entry.english = `The page shows only rows where ${english(lf.cond)}.`;
          if (lf.values) { entry.values = lf.values; if (control.kind === 'multi_select') control.default = lf.values; }
          if (lf.cond.t === 'in' && lf.cond.not && lf.cond.e.t === 'ref') { entry.values = lf.cond.list.map((x) => String(x.v)); entry.exclude = true; }
          if (lf.cond.t === 'bin' && lf.cond.op === '<>' && lf.cond.l.t === 'ref' && lf.cond.r.t === 'str') { entry.values = [lf.cond.r.v]; entry.exclude = true; }
          if (lf.range) control.default = lf.range;
          if (lf.relative) control.default = lf.relative;
          for (const n of notes) this.note(`${page.name}, filter ${label}: ${n}`);
        }
        this.filters.push(entry);
        out.push({ entry, title: label, control: true });
      }
    }
    return out;
  }

  widget(w, page, { position, dsTitle, pageFilters, dashboard }) {
    const title = w.title || '';
    const where = `${dashboard}${title ? ` / ${title}` : ''}`;
    const vid = `v-${slug(page.id)}-${slug(w.oid || title)}-${hash(page.id, w.oid || title)}`;
    const sourceRef = String(w.oid || title);
    if (w.type === 'richtexteditor') {
      const text = String(w.style?.content?.html || w.style?.content?.text || '').replace(/<\/(p|h\d|div|li)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\n{2,}/g, '\n').trim();
      page.visuals.push({ id: vid, title: '', kind: 'text', english: 'Text block.', fields: {}, text: text || title, position, source_ref: sourceRef });
      return;
    }
    const sub = String(w.subtype || '');
    let kind = CHART[w.type === 'indicator' ? sub : w.type] || CHART[w.type];
    const format = {};
    const fallback = !kind;
    if (!kind) {
      kind = 'table';
      this.gap(`visual:${vid}`, `${where}: the Sisense widget type ${w.type}${w.type === 'BloX' ? ' (a custom HTML card)' : ''} has no neutral visual; its data is shown as a table.`, 'degraded', 'Rebuild the visual by hand in the target.');
    }
    if (w.type === 'sunburst') this.gap(`visual:${vid}`, `${where}: a sunburst is shown as a treemap of the same levels.`, 'cosmetic');
    if (w.type === 'chart/polar') this.gap(`visual:${vid}`, `${where}: a polar chart is shown as a column chart.`, 'cosmetic');
    if (kind === 'column' && /stacked/.test(sub)) kind = 'stacked_column';
    if (kind === 'bar' && /stacked/.test(sub)) kind = 'stacked_bar';
    if (kind === 'pie' && /donut|ring/.test(sub)) kind = 'donut';
    if (kind === 'area' && /stacked/.test(sub)) format.stacked = true;
    if (/100/.test(sub)) format.percent = true;
    const panels = new Map();
    for (const p of w.metadata?.panels || []) panels.set(p.name, (p.items || []).filter((i) => !i.disabled && i.jaql));
    const items = (names) => names.flatMap((n) => panels.get(n) || []);
    const isMeasure = (j) => !!(j.agg || j.formula);
    const known = new Set([...DIM_PANELS, ...SERIES_PANELS, ...VALUE_PANELS, 'filters']);
    for (const [n, list] of panels) if (!fallback && !known.has(n) && list.length) this.gap(`visual:${vid}`, `${where}: the widget panel "${n}" (${list.map((i) => i.jaql.title || i.jaql.dim).join(', ')}) isn't migrated.`, 'cosmetic');
    const own = []; const sort = []; let topN = null;
    const bindDim = (i) => {
      const j = i.jaql;
      let b;
      try { b = this.dim(j, dsTitle); } catch (e) { if (!(e instanceof Residue)) throw e; this.gap(`visual:${vid}`, `${where}: ${j.title || j.dim} isn't shown (${e.message}).`, 'degraded', 'Add it in the target.'); return null; }
      if (j.filter) this.widgetFilter(j, b, { vid, where, own, setTop: (t) => { topN = t; }, dsTitle, axis: null, sourceRef });
      if (j.sort && /^(asc|desc)$/i.test(j.sort)) sort.push({ by: b.ref, direction: j.sort.toLowerCase() });
      return b;
    };
    // what the widget is split by (for running totals, ranks and period comparisons)
    const dimItems = (fallback ? [...panels.entries()].filter(([n]) => n !== 'filters').flatMap(([, l]) => l) : kind === 'pivot' ? items(['rows', 'columns']) : kind === 'table' ? items(['columns', 'rows']) : items([...DIM_PANELS, 'break by', 'break by / color', 'color'])).filter((i) => !isMeasure(i.jaql));
    const bound = new Map(dimItems.map((i) => [i, bindDim(i)]));
    const axisB = [...bound.values()].filter(Boolean);
    const dateB = axisB.find((b) => b.rawType === 'date' || b.rawType === 'timestamp');
    const axis = { dims: axisB.map((b) => b.ref), date: dateB ? { raw: dateB.raw, level: dateB.level || 'days' } : null };
    const meas = (i) => {
      const r = this.measure(i.jaql, { dsTitle, axis, where, sourceRef });
      if (i.jaql.sort && /^(asc|desc)$/i.test(i.jaql.sort)) sort.push({ by: r, direction: i.jaql.sort.toLowerCase() });
      if (i.jaql.filter && !i.jaql.filter.all && !i.jaql.formula) this.gap(`visual:${vid}`, `${where}: the filter on the value ${i.jaql.title || i.jaql.dim} (${JSON.stringify(i.jaql.filter).slice(0, 80)}) is read as a filter of that metric's rows.`, 'cosmetic');
      return r;
    };
    const ref = (i) => (isMeasure(i.jaql) ? meas(i) : bound.get(i)?.ref || null);
    const list = (names) => items(names).map(ref).filter(Boolean);
    const fields = {};
    switch (kind) {
      case 'kpi': case 'gauge': {
        const vals = list(['value', 'values', 'measures']);
        fields.values = vals.slice(0, 1);
        const sec = [...vals.slice(1), ...list(['secondary'])];
        if (sec.length) { fields.tooltip = sec; this.note(`${where}: the indicator's secondary value is kept as a tooltip.`); }
        const lim = {};
        for (const k of ['min', 'max']) for (const i of panels.get(k) || []) {
          const c = String(i.jaql.formula ?? '').trim();
          if (/^-?\d+(\.\d+)?$/.test(c) && !i.jaql.context) lim[k] = Number(c);
          else (fields.tooltip ||= []).push(meas(i));
        }
        if (Object.keys(lim).length) format.axis = lim;
        break;
      }
      case 'table': fields.values = fallback ? [...panels.keys()].filter((n) => n !== 'filters').flatMap((n) => list([n])) : list(['columns', 'rows', 'values']); break;
      case 'pivot': fields.rows = list(['rows']); fields.columns = list(['columns']); fields.values = list(['values']); break;
      case 'scatter': {
        fields.x = list(['x-axis']).slice(0, 1); fields.y = list(['y-axis']).slice(0, 1);
        const size = list(['size']); if (size.length) { fields.size = size.slice(0, 1); kind = 'bubble'; }
        fields.detail = list(['point', 'categories']); fields.color = list(['break by / color', 'break by', 'color']);
        break;
      }
      case 'map_filled': fields.x = list(['geo', 'categories']); fields.y = list(['value', 'values', 'color']).slice(0, 1); break;
      case 'map_point': fields.x = list(['geo', 'categories']); fields.size = list(['size', 'value', 'values']).slice(0, 1); break;
      default: {
        const xs = list(['categories', 'x-axis', 'rows', 'branches', 'items', 'group by', 'Category']);
        fields.x = xs.filter((r) => !r.startsWith('metric:'));
        fields.y = [...xs.filter((r) => r.startsWith('metric:')), ...list(['values', 'value', 'y-axis', 'size'])];
        fields.color = list(['break by', 'color', 'break by / color']);
      }
    }
    // the widget's own filters panel
    for (const i of panels.get('filters') || []) {
      const j = i.jaql;
      if (isMeasure(j)) { this.gap(`visual:${vid}`, `${where}: the filter on the aggregated value ${j.title || j.dim} (${JSON.stringify(j.filter || {}).slice(0, 80)}) isn't applied.`, 'degraded', 'Add a visual-level filter on the metric in the target.'); continue; }
      let b;
      try { b = this.dim(j, dsTitle); } catch (e) { if (!(e instanceof Residue)) throw e; this.gap(`visual:${vid}`, `${where}: the filter on ${j.title || j.dim} isn't applied (${e.message}).`, 'degraded'); continue; }
      this.widgetFilter(j, b, { vid, where, own, setTop: (t) => { topN = t; }, dsTitle, axis, sourceRef });
    }
    for (const k of Object.keys(fields)) if (!fields[k]?.length) delete fields[k];
    if (!Object.keys(fields).length) { this.gap(`visual:${vid}`, `${where}: nothing on the widget could be shown; the visual isn't migrated.`, 'degraded', 'Rebuild it by hand.'); return; }
    if (kind === 'map_filled' || kind === 'map_point') this.note(`${where}: set the location column's geographic role (country, state, city) in the target.`);
    const v = { id: vid, title, kind, english: visualEnglish(kind, fields), fields, ...(Object.keys(format).length ? { format } : {}), position, source_ref: sourceRef };
    if (topN) {
      v.top_n = topN.top;
      if (!sort.some((s) => s.by === topN.top.by)) sort.unshift({ by: topN.top.by, direction: topN.end === 'bottom' ? 'asc' : 'desc' });
      if (topN.end === 'bottom') this.note(`${where}: bottom ${topN.top.n} is kept as top_n over ${topN.top.by.slice(7)} sorted ascending.`);
    }
    if (sort.length && kind !== 'kpi' && kind !== 'gauge') v.sort = sort;
    if (own.length) v.filters = own.map((f) => f.id);
    const ignore = w.options?.dashboardFiltersMode === 'none';
    if (ignore && pageFilters.some((f) => f.entry?.condition)) {
      v.ignoresDashboardFilters = true;
      this.gap(`visual:${vid}`, `${where}: the widget ignores the dashboard filters in Sisense; the page filters list the visuals they apply to, check that the target leaves this one out.`, 'cosmetic');
    }
    const ignored = (w.metadata?.ignore?.dimensions || []).length && !w.metadata?.ignore?.all;
    if (ignored) this.gap(`visual:${vid}`, `${where}: the widget ignores the dashboard filters on ${(w.metadata.ignore.dimensions || []).join(', ')}; the target applies them.`, 'degraded', 'Exclude those page filters from this visual in the target.');
    page.visuals.push(v);
    const ms = [...new Set(Object.values(fields).flat().filter((r) => r.startsWith('metric:')))];
    const dims = [...new Set(Object.entries(fields).filter(([k]) => k !== 'tooltip').flatMap(([, x]) => x).filter((r) => !r.startsWith('metric:')))];
    const first = ms.map((m) => this.metrics.find((x) => x.name === m.slice(7))).find((m) => m?.formula);
    if (first) this.parity.push({ id: `pc-${slug(vid)}-${hash(page.id, vid)}`, english: `${title || kind}: ${first.name}${dims.length ? ` by ${dims.map((x) => pretty(x.split('.').slice(1).join('.'))).join(', ')}` : ''}.`, metric: first.name, by: dims, ...(own.length ? { filters: own.map((f) => f.condition) } : {}), source_ref: vid });
  }

  // a dimension's / filters-panel item's filter -> a visual filter or the visual's top N
  widgetFilter(j, b, { vid, where, own, setTop, dsTitle, axis, sourceRef }) {
    const notes = [];
    let lf;
    try { lf = lowerFilter(b, j.filter, j.level, notes); } catch (e) {
      if (!(e instanceof Residue)) throw e;
      this.gap(`visual:${vid}`, `${where}: the filter on ${j.title || b.name} (${JSON.stringify(j.filter).slice(0, 100)}) has no neutral form (${e.message}); it isn't applied.`, 'degraded', 'Set the filter by hand in the target.');
      return;
    }
    if (lf.all) return;
    if (lf.rank) {
      const r = lf.rank;
      const by = this.measure({ ...r.by, title: r.by.title }, { dsTitle, axis: axis || { dims: [b.ref], date: null }, where, sourceRef });
      if (this.metrics.find((m) => m.name === by.slice(7))?.formula === null) { this.gap(`visual:${vid}`, `${where}: the ${r.end} ${r.n} filter on ${j.title || b.name} ranks by a value that isn't converted; it isn't applied.`, 'degraded'); return; }
      setTop({ top: { n: r.n, by, field: b.ref }, end: r.end });
      return;
    }
    for (const n of notes) this.note(`${where}: ${n}`);
    const fid = `f-${slug(vid)}-${hash(vid, JSON.stringify(j))}`;
    const condition = tidy(render(lf.cond));
    const entry = { id: fid, scope: 'visual', applies_to: [vid], field: b.ref, english: `Only rows where ${english(lf.cond)}.`, condition, control: { kind: lf.relative ? 'relative_date' : 'none' }, source_ref: `${sourceRef}:filter:${j.title || b.name}` };
    if (lf.values) entry.values = lf.values;
    if (lf.cond.t === 'in' && lf.cond.not && lf.cond.e.t === 'ref') { entry.values = lf.cond.list.map((x) => String(x.v)); entry.exclude = true; }
    if (lf.cond.t === 'bin' && lf.cond.op === '<>' && lf.cond.l.t === 'ref' && lf.cond.r.t === 'str') { entry.values = [lf.cond.r.v]; entry.exclude = true; }
    this.filters.push(entry);
    own.push(entry);
  }

  // ---------------------------------------------------------------- tables, summary
  finalizeTable(rec) {
    const t = { id: `t-${slug(rec.name)}-${hash(rec.model, rec.name)}`, name: rec.name, english: '', columns: rec.columns, physical: rec.physical || { table: rec.physTable }, source_ref: `${rec.model}.${rec.sname}` };
    if (rec.dataSource) {
      t.data_source = rec.dataSource;
      if (!t.physical.load) t.physical = { ...t.physical, load: [{ kind: 'warehouse', data_source: rec.dataSource, relation: t.physical.sql ? { kind: 'sql', sql: t.physical.sql } : { kind: 'table', ...(t.physical.database ? { database: t.physical.database } : {}), ...(t.physical.schema ? { schema: t.physical.schema } : {}), table: t.physical.table } }] };
    }
    t.english = `${rec.name}: the Sisense table ${rec.sname}${rec.inferred ? '' : ` of the model ${rec.model}`}, from ${rec.how || 'an unknown source'}.`;
    if (!t.columns.length) { t.columns.push({ name: 'Row', type: 'integer', hidden: true, role: 'dimension', physical_name: '1' }); this.gap(`table:${rec.name}`, `${rec.name} has no columns in the export.`, 'cosmetic'); }
    this.tables.push(t);
  }

  summary(name, input, extract) {
    const visible = this.metrics.filter((m) => !m.hidden).length;
    const models = [...new Set(this.data.models.map((m) => m.title).filter(Boolean))];
    const s = {
      summary_version: '1.0',
      source: { tool: 'sisense', object_type: 'dashboard', object_name: name, extract: input },
      purpose: { english: `Sisense dashboard "${name}": ${this.pages.length} page(s)${this.pages.length ? ` (${this.pages.map((p) => p.name).slice(0, 8).join(', ')})` : ''} over ${this.tables.length} table(s)${models.length ? ` of the data model ${models.join(', ')}` : ''}, with ${visible} metric(s).`, audience: '' },
      data_sources: this.dataSources,
      tables: this.tables, relationships: this.relationships,
      calculated_fields: this.calcFields,
      metrics: this.metrics, parameters: [], filters: this.filters, pages: this.pages,
      interactions: this.pages.length ? [{ kind: 'cross_filter', from: '*', english: 'Selecting a data point in a widget filters the other widgets of the dashboard (Sisense widget selection).' }] : [],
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

// a Sisense number mask -> a format string
function fmt(mask) {
  if (!mask || typeof mask !== 'object') return undefined;
  if (mask.percent) return `0${mask.decimals ? `.${'0'.repeat(Number(mask.decimals) || 0)}` : ''}%`;
  if (mask.currency?.symbol) return `${mask.currency.position === 'post' ? '' : mask.currency.symbol}#,##0${mask.decimals ? `.${'0'.repeat(Number(mask.decimals) || 0)}` : ''}${mask.currency.position === 'post' ? mask.currency.symbol : ''}`;
  if (mask.decimals !== undefined && mask.decimals !== 'auto') return `#,##0${Number(mask.decimals) ? `.${'0'.repeat(Number(mask.decimals))}` : ''}`;
  return undefined;
}

function visualEnglish(kind, fields) {
  const all = Object.values(fields).flat();
  const ms = [...new Set(all.filter((r) => r.startsWith('metric:')))].map((m) => `"${m.slice(7)}"`);
  const ds = [...new Set(all.filter((r) => !r.startsWith('metric:')))].map((d) => pretty(d.split('.').slice(1).join('.')));
  return `${KIND_EN[kind] || kind}${ms.length ? ` of ${ms.join(', ')}` : ''}${ds.length ? ` by ${ds.join(' and ')}` : ''}.`;
}

export { AGG, AGG_LABEL };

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
