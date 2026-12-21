// Metabase (API JSON: database metadata, dashboards, cards; legacy MBQL and pMBQL; native SQL questions)
// -> bi-summary.json, directly: no Power BI model, no DAX in between.
//
//   const { summary, residue } = await metabaseDirectToSummary(input, { sources, name, dialect, extract });
//
//   *.json --loadMetabase + pmbql-normalize (ATA's, unchanged)--> metadata / cards / dashboards
//          --this file + mbql.mjs + native.mjs--> neutral summary
//
// - database metadata: every table a question reads -> a table (fields -> typed columns; sensitive / retired fields
//   left out), FK metadata -> relationships (only between migrated tables);
// - structured questions: source-table, joins (field = field conditions, several -> one multi-column relationship;
//   inner joins -> metric filter_tables), custom expressions -> calculated fields, breakouts (temporal-unit -> a date
//   field per unit), aggregations -> metrics (count / sum / avg / distinct / min / max / median / stddev / var /
//   percentile; cum-sum / cum-count -> running_total window; count-where / sum-where / distinct-where -> metric
//   filters; share -> a ratio over a filtered helper; metric references -> ${metric:...}), filters -> visual filters,
//   order-by + limit -> sort / top N; segments and metric definitions (legacy /api/segment, /api/legacy-metric and
//   v50 metric cards) when the export holds them;
// - nested questions: a question on a plain question / model (source-card) reads that question's tables, joins,
//   custom columns and filters; a question on a summarised question (or a second pMBQL stage) re-aggregates its
//   metrics with an `include` grain, or filters them;
// - native questions -> SQL tables (result_metadata columns); template tags: variables -> parameters (the SQL keeps
//   the default, `physical.sql_template` has ${param:X}), optional [[...]] clauses, field filters -> 1 = 1, question
//   references -> sub-queries, snippets;
// - dashboards -> pages (one per tab), dashcards -> visuals on the 12-column grid, text cards -> text, parameters +
//   parameter_mappings -> page filters with controls; questions on no dashboard -> a "Questions" page.
// Whatever has no exact neutral form is an unresolved item with a gap (residue[] for the fallback lane); an
// assumption is `interpreted` with a note. source_expression keeps the MBQL clause (JSON), as read/metabase/via-powerbi does.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadMetabase } from '../via-powerbi/vendor/metabase.mjs';
import { normalizeClause, normalizeDatasetQuery } from '../../../../skills/read/read-metabase/scripts/lib/pmbql-normalize.mjs';
import { N, Residue, render, tidy, english, pretty, refsIn, structureEnglish } from '../../../summary/neutral.mjs';
import { Lower, lowerAggregation, bucket, UNIT_LABEL, isClause } from './mbql.mjs';
import { expandNative } from './native.mjs';

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';
const hash = (...p) => createHash('sha1').update(p.join('|')).digest('hex').slice(0, 8);
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const J = (x) => JSON.stringify(x);
const colName = (ref) => pretty(String(ref).split('.').slice(1).join('.'));
const ENGINE = { snowflake: 'snowflake', postgres: 'postgres', redshift: 'redshift', bigquery: 'bigquery', 'bigquery-cloud-sdk': 'bigquery', mysql: 'mysql', sqlserver: 'sqlserver', databricks: 'databricks', oracle: 'oracle', sparksql: 'databricks', athena: 'athena', presto: 'presto', 'presto-jdbc': 'presto', starburst: 'trino', vertica: 'vertica', clickhouse: 'clickhouse' };
const DISPLAY = { line: 'line', area: 'area', bar: 'column', row: 'bar', combo: 'combo', pie: 'pie', scalar: 'kpi', smartscalar: 'kpi', progress: 'gauge', gauge: 'gauge', table: 'table', object: 'table', pivot: 'pivot', scatter: 'scatter', funnel: 'funnel', waterfall: 'waterfall', map: 'map_filled', boxplot: 'box' };
const KIND_EN = { kpi: 'KPI', column: 'Column chart', bar: 'Bar chart', stacked_column: 'Stacked column chart', stacked_bar: 'Stacked bar chart', line: 'Line chart', area: 'Area chart', pie: 'Pie chart', combo: 'Combo chart', table: 'Table', pivot: 'Pivot table', scatter: 'Scatter plot', bubble: 'Bubble chart', map_point: 'Map', map_filled: 'Filled map', waterfall: 'Waterfall', funnel: 'Funnel', gauge: 'Gauge', box: 'Box plot' };
const AGG_EN = { count: 'Count', sum: 'Sum of', avg: 'Average of', min: 'Min of', max: 'Max of', median: 'Median of', stddev: 'Standard deviation of', var: 'Variance of', distinct: 'Distinct values of', 'cum-sum': 'Cumulative sum of', 'cum-count': 'Cumulative count', percentile: 'Percentile of', 'count-where': 'Count where', 'sum-where': 'Sum of', 'distinct-where': 'Distinct values of', share: 'Share' };
const RAW_NAME = { count: 'count', 'cum-count': 'count', sum: 'sum', 'cum-sum': 'sum', avg: 'avg', min: 'min', max: 'max', median: 'median', stddev: 'stddev', var: 'var', distinct: 'count', percentile: 'percentile', 'count-where': 'count-where', 'sum-where': 'sum-where', share: 'share' };
const GRAIN_AGG = { sum: 'sum', avg: 'avg', min: 'min', max: 'max', median: 'median' };

export function typeOf(c) {
  const t = String(c?.effective_type || c?.base_type || '').replace('type/', '');
  if (/^(Integer|BigInteger)$/.test(t)) return 'integer';
  if (/^(Float|Decimal|Number|Currency)$/.test(t)) return 'number';
  if (t === 'Date') return 'date';
  if (/^(DateTime|Instant)/.test(t)) return 'timestamp';
  if (t === 'Boolean') return 'boolean';
  return 'text';
}
const isKey = (f) => /^type\/(PK|FK)$/.test(String(f?.semantic_type || ''));
const roleOf = (f, type) => (isKey(f) ? 'key' : type === 'date' || type === 'timestamp' ? 'date' : type === 'number' || type === 'integer' ? 'measure_base' : 'dimension');
const isAggregated = (q) => !!(q?.aggregation?.length || q?.breakout?.length);
const splitAnd = (f) => (!f ? [] : isClause(f) && f[0] === 'and' ? f.slice(1).flatMap(splitAnd) : [f]);
const sameClause = (a, b) => J(stripOpts(a)) === J(stripOpts(b));
function stripOpts(x) { return Array.isArray(x) ? x.map(stripOpts) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).filter(([k]) => !/^(base-type|effective-type|lib\/|ident)/.test(k)).map(([k, v]) => [k, stripOpts(v)])) : x; }

// ------------------------------------------------------------------ loading

export function jsonFiles(p, depth = 5, out = []) {
  const st = fs.statSync(p);
  if (st.isFile()) { if (/\.json$/i.test(p)) out.push(p); return out; }
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    const f = path.join(p, e.name);
    if (e.isDirectory()) { if (depth > 0 && !/^(node_modules|\.git|__pycache__)$/.test(e.name)) jsonFiles(f, depth - 1, out); } else if (/\.json$/i.test(e.name)) out.push(f);
  }
  return out;
}

// what loadMetabase doesn't read: segments / legacy metrics (/api/segment, /api/legacy-metric) and SQL snippets
function loadExtras(files) {
  const ex = { segments: new Map(), metrics: new Map(), snippets: new Map() };
  for (const f of files) {
    let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    for (const x of Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : [j]) {
      if (!x || typeof x !== 'object' || x.dataset_query || x.dashcards || x.ordered_cards || x.tables) continue;
      if (x.definition && typeof x.definition === 'object' && x.table_id !== undefined) {
        const d = x.definition['lib/type'] ? normalizeDatasetQuery(x.definition).query : x.definition;
        (d?.aggregation?.length ? ex.metrics : ex.segments).set(x.id, { ...x, definition: d });
      } else if (typeof x.content === 'string' && typeof x.name === 'string') ex.snippets.set(x.name, x.content);
    }
  }
  return ex;
}

export async function metabaseDirectToSummary(input, opts = {}) {
  const files = jsonFiles(path.resolve(input));
  const data = loadMetabase(files);
  const r = new Reader(data, loadExtras(files), opts);
  r.build();
  const name = opts.name || data.dashboards[0]?.name || 'Metabase Migration';
  return r.summary(name, path.resolve(input), opts.extract);
}

// ------------------------------------------------------------------ the reader

class Reader {
  constructor(data, extras, { sources = {}, dialect } = {}) {
    this.dbs = data.dbs; this.cards = data.cards; this.dashboards = data.dashboards; this.extras = extras;
    this.sources = sources || {}; this.dialect = dialect;
    this.gaps = []; this.notes = []; this.residue = []; this.openQuestions = [];
    this.tables = []; this.calcFields = []; this.metrics = []; this.relationships = []; this.joinRels = []; this.parameters = []; this.filters = []; this.pages = [];
    this.parity = []; this.interactions = []; this.dataSources = [];
    this.dsByDb = new Map(); this.tableRecs = new Map(); this.sqlRecs = new Map(); this.tableNames = new Set();
    this.calcByKey = new Map(); this.metricByKey = new Map(); this.metricNames = new Set(); this.metricDefs = new Map();
    this.paramByKey = new Map(); this.paramByTag = new Map(); this.cardScopes = new Map(); this.usedSegments = new Set();
    this.fields = new Map();
    for (const db of this.dbs.values()) for (const t of db.tables || []) for (const f of t.fields || []) this.fields.set(f.id, { field: f, table: t, db });
  }

  gap(item, text, severity = 'degraded', suggestion) { if (!this.gaps.some((g) => g.item === item && g.english === text)) this.gaps.push({ item, english: text, severity, ...(suggestion ? { suggestion } : {}) }); }
  note(t) { if (!this.notes.includes(t)) this.notes.push(t); }

  build() {
    const onDash = new Set();
    for (const d of this.dashboards) this.dashboard(d, onDash);
    const loose = [...this.cards.values()].filter((c) => !onDash.has(c.id) && !['model', 'metric'].includes(c.type));
    if (loose.length) {
      const page = { id: `p-questions-${hash('questions')}`, name: 'Questions', english: '', visuals: [], source_ref: 'questions' };
      loose.forEach((c, k) => this.cardVisual(c, page, { col: (k % 2) * 6, row: Math.floor(k / 2) * 6, width: 6, height: 6 }));
      this.finishPage(page);
    }
    // definitions nobody shows still migrate: models' custom columns / joins / metrics, metric cards, legacy metrics
    for (const c of this.cards.values()) if (c.type === 'model' && c.dataset_query?.type === 'query') this.model(c);
    for (const c of this.cards.values()) if (c.type === 'metric') this.metricDef(c.id);
    for (const id of this.extras.metrics.keys()) this.metricDef(id);
    for (const [id, s] of this.extras.segments) if (!this.usedSegments.has(id)) this.note(`Segment "${s.name}" isn't used by a migrated question; a segment has no summary counterpart (its questions carry its condition).`);
    if (!this.cards.size) for (const db of this.dbs.values()) for (const t of db.tables || []) this.table(t.id);
    if (!this.dashboards.length) this.gap('report', 'No dashboards in the input: the questions are migrated onto one "Questions" page.', 'cosmetic');
    this.finishRelationships();
  }

  // ---------------------------------------------------------------- warehouse
  dataSource(db) {
    const key = String(db?.id ?? '?');
    if (this.dsByDb.has(key)) return this.dsByDb.get(key);
    const pick = this.sources[db?.id] || this.sources[key] || this.sources[db?.name] || this.sources['*'];
    const cls = pick?.class || ENGINE[db?.engine];
    let id;
    if (!cls) this.gap(`connection:${key}`, `Metabase database ${db?.name || key} (${db?.engine || 'unknown engine'}): no warehouse type the targets know. Pick its connection in BI Migrator (Connect tab), or pass sources.`, 'degraded', 'Add the warehouse details so the tables can be read.');
    else {
      const det = db?.details || {};
      const database = pick?.dbname || det.db || det.dbname || det['project-id'] || det.project_id;
      const host = pick?.server || det.host || det.account;
      if (!pick) this.gap(`connection:${key}`, `Metabase database ${db?.name || key}: the export says it is ${db?.engine} but carries no connection details; the summary uses what the metadata shows. Confirm the connection in BI Migrator (Connect tab), or pass sources.`, 'degraded');
      if (!host) this.openQuestions.push({ question: `Which server should the Metabase database ${db?.name || key} (${cls}) use? It isn't in the export.`, blocking: false, answer: null });
      id = `ds-${this.dataSources.length + 1}`;
      const conn = { class: cls, ...(host ? { server: host } : {}), ...(pick?.warehouse ? { warehouse: pick.warehouse } : {}), ...(database ? { dbname: database } : {}), ...(pick?.httpPath ? { httpPath: pick.httpPath } : {}), ...(pick?.port ? { port: pick.port } : {}) };
      this.dataSources.push({ id, type: cls, ...(host ? { host } : {}), ...(database ? { database } : {}), ...(pick?.warehouse ? { warehouse: pick.warehouse } : {}), english: `${cls} connection (Metabase database ${db?.name || key})${host ? ` to ${host}` : ''}${database ? `, database ${database}` : ''}`, connection: conn });
    }
    this.dsByDb.set(key, id);
    return id;
  }

  uniqueTable(label) { let n = label; let k = 2; while (this.tableNames.has(n.toLowerCase())) n = `${label} (${k++})`; this.tableNames.add(n.toLowerCase()); return n; }

  table(tid) {
    if (this.tableRecs.has(tid)) return this.tableRecs.get(tid);
    let meta; let db;
    for (const d of this.dbs.values()) { const t = (d.tables || []).find((x) => x.id === tid); if (t) { meta = t; db = d; break; } }
    if (!meta) throw new Residue(`table ${tid} isn't in the database metadata (export /api/database/:id/metadata)`);
    const name = this.uniqueTable(meta.display_name || pretty(meta.name));
    const rec = { kind: 'table', tid, name, meta, db, cols: new Map(), list: [] };
    for (const f of meta.fields || []) {
      if (['sensitive', 'retired'].includes(f.visibility_type) || (Array.isArray(f.nfc_path) && f.nfc_path.length > 1)) continue;
      const type = typeOf(f);
      let n = f.display_name || pretty(f.name); let k = 2; const b = n;
      while (rec.list.some((c) => c.name.toLowerCase() === n.toLowerCase())) n = `${b} (${k++})`;
      const col = { name: n, physical_name: f.name, type, role: roleOf(f, type), ...(f.visibility_type === 'hidden' ? { hidden: true } : {}), ...(f.description ? { english: f.description } : {}), pk: f.semantic_type === 'type/PK', fid: f.id };
      rec.cols.set(f.id, col); rec.list.push(col);
    }
    const ds = this.dataSource(db);
    const database = this.dataSources.find((d) => d.id === ds)?.database;
    const relation = { kind: 'table', ...(database ? { database } : {}), ...(meta.schema ? { schema: meta.schema } : {}), table: meta.name };
    const t = {
      id: `t-${slug(name)}-${hash(name)}`, name, english: `${name}: the Metabase table ${[meta.schema, meta.name].filter(Boolean).join('.')} (database ${db.name || db.id}).${meta.description ? ` ${meta.description}` : ''}`,
      ...(ds ? { data_source: ds } : {}),
      physical: { ...(database ? { database } : {}), ...(meta.schema ? { schema: meta.schema } : {}), table: meta.name, ...(ds ? { load: [{ kind: 'warehouse', data_source: ds, relation }] } : {}) },
      columns: rec.list, source_ref: `table:${tid}`,
    };
    rec.item = t;
    this.tables.push(t);
    this.tableRecs.set(tid, rec);
    if (!rec.list.length) { rec.list.push({ name: 'Row', type: 'integer', hidden: true, role: 'dimension', physical_name: '1' }); this.gap(`table:${name}`, `${name} has no readable fields in the metadata.`, 'cosmetic'); }
    return rec;
  }

  // a native question -> its SQL table
  sqlTable(card) {
    if (this.sqlRecs.has(card.id)) { const r = this.sqlRecs.get(card.id); if (r.error) throw new Residue(r.error); return r; }
    const fail = (why) => { this.sqlRecs.set(card.id, { error: why }); throw new Residue(why); };
    const rm = card.result_metadata || [];
    if (!rm.length) fail('a native question without result_metadata (run it once in Metabase, then export it)');
    const x = expandNative(card, { cards: this.cards, snippets: this.extras.snippets, param: (tag, c) => this.templateParam(tag, c) });
    if (x.unreadable) fail(`its SQL can't be run as exported: ${x.unreadable}`);
    const db = this.dbs.get(card.dataset_query.database) || { id: card.dataset_query.database, engine: card.dataset_query.engine, name: `database ${card.dataset_query.database}` };
    const ds = this.dataSource(db);
    const name = this.uniqueTable(card.name || `Question ${card.id}`);
    const rec = { kind: 'sql', name, cols: new Map(), list: [], card };
    for (const c of rm) {
      const type = typeOf(c);
      let n = c.display_name || c.name; let k = 2; const b = n;
      while (rec.list.some((y) => y.name.toLowerCase() === n.toLowerCase())) n = `${b} (${k++})`;
      const col = { name: n, physical_name: c.name, type, role: roleOf(c, type) };
      rec.cols.set(c.name, col); rec.list.push(col);
    }
    const templated = x.template !== x.sql;
    const t = {
      id: `t-${slug(name)}-${hash(name)}`, name, english: `${name}: the rows of the native SQL question "${card.name}".`, ...(ds ? { data_source: ds } : {}),
      physical: { sql: x.sql, ...(templated ? { sql_template: x.template, sql_parameters: x.params } : {}), ...(ds ? { load: [{ kind: 'warehouse', data_source: ds, relation: { kind: 'sql', sql: x.sql } }] } : {}) },
      columns: rec.list, source_ref: `card:${card.id}`,
    };
    rec.item = t;
    this.tables.push(t);
    for (const p of x.params) this.parameters.find((q) => q.name === p)?.used_by.push(name);
    if (templated && x.params.length) this.gap(`table:${name}`, `${name}: its SQL reads ${x.params.map((p) => `parameter ${p}`).join(', ')}; the table's SQL holds the default value(s) (physical.sql_template keeps \${param:...}), so a target that can't parameterise a SQL table shows the defaults only.`, 'degraded', 'Bind the parameter to the target\'s query parameter where it has one.');
    for (const n of x.notes) this.note(`${name}: ${n}.`);
    this.sqlRecs.set(card.id, rec);
    return rec;
  }

  templateParam(tag, card) {
    const name0 = tag['display-name'] || String(tag.name).replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    const type = tag.type === 'number' ? 'number' : tag.type === 'date' ? 'date' : 'text';
    const dflt = tag.default ?? null;
    const key = J([name0, type, dflt]);
    if (!this.paramByKey.has(key)) {
      let name = name0; let k = 2; while (this.parameters.some((p) => p.name === name)) name = `${name0} (${k++})`;
      const p = { id: `param-${slug(name)}-${hash(name)}`, name, english: `Parameter ${name}: a ${type} value the SQL of "${card.name}" reads${dflt !== null ? ` (default ${J(dflt)})` : ' (no default: the optional clause that reads it is left out)'}.`, type, ...(dflt !== null ? { default: Array.isArray(dflt) && dflt.length === 1 ? dflt[0] : dflt } : {}), allowed: { kind: 'any' }, used_by: [], source_ref: `card:${card.id}:{{${tag.name}}}` };
      this.parameters.push(p);
      this.paramByKey.set(key, p);
    }
    const p = this.paramByKey.get(key);
    this.paramByTag.set(`${card.id}|${tag.name}`, p);
    return p;
  }

  // ---------------------------------------------------------------- scopes (what a question reads)
  scopeFor(card, q, depth = 0) {
    if (depth > 6) throw new Residue('questions nest more than 6 levels');
    const scope = { card, q, joins: new Map(), inherited: [], filterTables: [], byName: new Map(), parent: null, exprCache: new Map(), exprBusy: new Set(), helperK: 0 };
    const src = q['source-table'];
    if (q['source-query']) {
      const sq = q['source-query'];
      if (sq.native !== undefined) throw new Residue('a question stage over native SQL');
      this.inherit(scope, this.scopeFor(card, sq, depth + 1), card);
    } else if (typeof src === 'number') scope.home = this.table(src);
    else if (typeof src === 'string' && /^card__\d+$/.test(src)) {
      const id = Number(src.slice(6)); const base = this.cards.get(id);
      if (!base) throw new Residue(`it is based on question ${id}, which isn't in the export`);
      if (base.dataset_query?.type === 'native') this.inheritSql(scope, this.sqlTable(base));
      else this.inherit(scope, this.scopeFor(base, base.dataset_query?.query || {}, depth + 1), base);
    } else throw new Residue('a question without a source table');
    for (const j of q.joins || []) this.join(scope, j, depth);
    return scope;
  }

  inheritSql(scope, rec) {
    scope.home = rec;
    for (const [n, col] of rec.cols) scope.byName.set(n.toLowerCase(), { ast: N.ref(`${rec.name}.${col.name}`), type: col.type, rec, col });
  }

  // a question on a plain (unsummarised) question / stage: its tables, joins, custom columns and filters carry over
  inherit(scope, base, baseCard) {
    if (isAggregated(base.q)) throw new Residue('internal: a summarised base reached inherit()');
    if (base.q.limit) throw new Residue(`it is based on "${baseCard.name}", which keeps only its first ${base.q.limit} rows`);
    scope.home = base.home; scope.parent = base;
    for (const [k, v] of base.joins) scope.joins.set(k, v);
    scope.filterTables.push(...base.filterTables);
    scope.inherited.push(...base.inherited, ...splitAnd(base.q.filter).map((clause) => ({ clause, scope: base })));
    for (const [k, v] of base.byName) scope.byName.set(k, v);
    const put = (k, v) => { if (!scope.byName.has(k.toLowerCase())) scope.byName.set(k.toLowerCase(), v); };
    if (base.home.kind === 'table') for (const col of base.home.list) { const v = { ast: N.ref(`${base.home.name}.${col.name}`), type: col.type, rec: base.home, col }; put(col.physical_name, v); put(col.name, v); }
    for (const [alias, j] of base.joins) for (const col of j.rec.list) { const v = { ast: N.ref(`${j.rec.name}.${col.name}`), type: col.type, rec: j.rec, col }; put(`${alias}__${col.physical_name}`, v); put(`${alias} → ${col.name}`, v); put(col.physical_name, v); }
    for (const e of Object.keys(base.q.expressions || {})) put(e, { expr: e, scope: base });
  }

  join(scope, j, depth) {
    const t = j['source-table'];
    const alias = j.alias ?? String(t);
    let rec;
    if (typeof t === 'number') rec = this.table(t);
    else if (typeof t === 'string' && /^card__\d+$/.test(t)) {
      const base = this.cards.get(Number(t.slice(6)));
      if (!base) throw new Residue(`it joins question ${t.slice(6)}, which isn't in the export`);
      if (base.dataset_query?.type === 'native') rec = this.sqlTable(base);
      else {
        const bq = base.dataset_query?.query || {};
        if (isAggregated(bq)) throw new Residue(`it joins the summarised question "${base.name}"`);
        if (bq.filter || bq.joins?.length || Object.keys(bq.expressions || {}).length || bq['source-query'] || typeof bq['source-table'] !== 'number') throw new Residue(`it joins the question "${base.name}", which has its own filters, joins or custom columns`);
        rec = this.table(bq['source-table']);
      }
    } else throw new Residue('a join to an inline query');
    if (rec === scope.home || [...scope.joins.values()].some((x) => x.rec === rec && x.alias !== alias)) throw new Residue(`it joins ${rec.name} a second time (as "${alias}"); the summary keeps one copy of each table`);
    scope.joins.set(alias, { rec, alias });
    const strategy = j.strategy || 'left-join';
    if (strategy === 'right-join' || strategy === 'full-join') throw new Residue(`a ${strategy} to ${rec.name} (it keeps ${rec.name} rows with no match)`);
    const pairs = [];
    for (const c of splitAnd(j.condition)) {
      if (!(isClause(c) && c[0] === '=' && c.length === 3 && isClause(c[1]) && c[1][0] === 'field' && isClause(c[2]) && c[2][0] === 'field')) throw new Residue(`join condition ${J(c).slice(0, 100)} isn't a field = field equality`);
      if ([c[1], c[2]].some((f) => f[2]?.['temporal-unit'] || f[2]?.binning)) throw new Residue('a join on a bucketed field');
      const sides = [c[1], c[2]].map((f) => ({ f, r: this.fieldOf(f, scope, [], 'row') }));
      const theirs = sides.find((s) => s.f[2]?.['join-alias'] === alias) || sides.find((s) => s.r.rec === rec);
      const mine = sides.find((s) => s !== theirs);
      if (!theirs || !mine || mine.r.rec === rec || !mine.r.col || !theirs.r.col) throw new Residue(`join condition ${J(c).slice(0, 100)} doesn't link ${rec.name} to the question's other tables`);
      pairs.push({ mine: mine.r, theirs: theirs.r });
    }
    if (!pairs.length) throw new Residue(`a join to ${rec.name} without a condition`);
    if (new Set(pairs.map((p) => p.mine.rec)).size > 1) throw new Residue(`the join to ${rec.name} links it to several tables at once`);
    const ref = (r) => `${r.rec.name}.${r.col.name}`;
    const theirsPk = pairs.every((p) => p.theirs.col.pk); const minePk = pairs.every((p) => p.mine.col.pk);
    const flip = !theirsPk && minePk;
    const [from, to] = flip ? [pairs.map((p) => ref(p.theirs)), pairs.map((p) => ref(p.mine))] : [pairs.map((p) => ref(p.mine)), pairs.map((p) => ref(p.theirs))];
    const fromT = flip ? rec.name : pairs[0].mine.rec.name; const toT = flip ? pairs[0].mine.rec.name : rec.name;
    if (!theirsPk && !minePk) this.note(`Question "${scope.card.name}": neither side of its join to ${rec.name} is marked a primary key in Metabase; the summary relates each ${fromT} row to at most one ${toT} row.`);
    const join = strategy === 'inner-join' ? 'inner' : 'left';
    if (join === 'inner') scope.filterTables.push(rec.name);
    this.joinRels.push({ from: from.length === 1 ? from[0] : from, to: to.length === 1 ? to[0] : to, cardinality: 'many_to_one', join, active: true, english: `Each ${fromT} row belongs to one ${toT} (by ${from.map(colName).join(' and ')})${join === 'inner' ? '; inner join' : ''}.`, source_ref: `card:${scope.card.id}:join:${alias}` });
  }

  // ---------------------------------------------------------------- fields
  colOf(rec, id) {
    const col = typeof id === 'number' && rec.kind === 'table' ? rec.cols.get(id) : rec.list.find((c) => c.physical_name === String(id)) || rec.list.find((c) => c.physical_name.toLowerCase() === String(id).toLowerCase() || c.name.toLowerCase() === String(id).toLowerCase());
    if (!col) throw new Residue(`field ${id} isn't a migrated column of ${rec.name} (unknown, sensitive or retired)`);
    return { ast: N.ref(`${rec.name}.${col.name}`), type: col.type, rec, col };
  }

  lookupName(scope, name) {
    for (let s = scope; s; s = s.parent) { const v = s.byName.get(String(name).toLowerCase()); if (v) return v; }
    return null;
  }

  // ["field", id | name, opts] -> { ast, type, raw, rawType, unit, rec, col }
  fieldOf(clause, scope, notes, mode = 'row') {
    const [, id, o] = clause; const opts = o || {};
    let base;
    if (opts['join-alias'] !== undefined) {
      const j = scope.joins.get(opts['join-alias']);
      if (!j) throw new Residue(`join "${opts['join-alias']}" isn't in the question`);
      base = this.colOf(j.rec, id);
    } else if (typeof id === 'number') {
      const info = this.fields.get(id);
      if (!info) throw new Residue(`field ${id} isn't in the database metadata`);
      const rec = this.table(info.table.id);
      if (opts['source-field'] !== undefined) this.fkPath(opts['source-field'], rec);
      base = this.colOf(rec, id);
    } else {
      const hit = this.lookupName(scope, id) || (scope.home.kind === 'sql' ? this.colOf(scope.home, id) : null);
      if (!hit) throw new Residue(`column "${id}" of the question it is based on isn't known`);
      if (hit.metric) {
        if (mode !== 'measure') throw new Residue(`"${id}" is an aggregate of the question it is based on`);
        return { ast: N.ref(`metric:${hit.metric}`), type: 'number', metric: hit.metric };
      }
      base = hit.expr ? this.exprEntry(hit.scope, hit.expr) : hit;
      if (base.unresolved) throw new Residue(`custom column ${hit.expr} isn't converted`);
    }
    if (mode === 'measure') throw new Residue(`it reads ${colName(base.ast.name || '?')} outside an aggregate`);
    const unit = opts['temporal-unit'];
    if (opts.binning) {
      const b = opts.binning;
      if (b.strategy !== 'bin-width' || !Number(b['bin-width'])) throw new Residue(`binning by ${b.strategy || 'default'} (the bins depend on the data's range)`);
      const w = Number(b['bin-width']);
      const d = this.derived(base, `bin ${w}`, `${base.col?.name || 'Value'}: bin ${w}`, N.bin('*', N.call('FLOOR', [N.bin('/', base.ast, N.num(w))]), N.num(w)), 'number', ['Metabase starts the bins at a rounded minimum of the data; the formula starts them at 0, which gives the same bins when that minimum is a multiple of the width'], clause);
      return { ...base, ast: d.ast, type: 'number', raw: base.ast, rawType: base.type, unit: null };
    }
    if (unit && unit !== 'default' && !(unit === 'day' && base.type === 'date')) {
      if (!['date', 'timestamp'].includes(base.type)) throw new Residue(`temporal unit ${unit} on the non-date ${colName(base.ast.name)}`);
      const local = [];
      const bk = bucket(unit, base.ast, local);
      const d = this.derived(base, unit, `${base.col?.name || colName(base.ast.name)}: ${UNIT_LABEL[unit] || unit}`, bk.ast, bk.type, local, clause);
      return { ...base, ast: d.ast, type: bk.type, raw: base.ast, rawType: base.type, unit };
    }
    return { ...base, raw: base.ast, rawType: base.type, unit: unit && unit !== 'default' ? unit : null };
  }

  // ["field", x, {source-field: fk}]: the FK has to be the table's first key to that table (one active relationship)
  fkPath(fkId, target) {
    const fk = this.fields.get(fkId);
    if (!fk) throw new Residue(`foreign key field ${fkId} isn't in the database metadata`);
    const tgt = this.fields.get(fk.field.fk_target_field_id);
    if (!tgt || tgt.table.id !== target.tid) throw new Residue(`field ${fkId} isn't a foreign key to ${target.name}`);
    const rec = this.table(fk.table.id);
    const keys = (fk.table.fields || []).filter((f) => f.fk_target_field_id && this.fields.get(f.fk_target_field_id)?.table.id === target.tid && rec.cols.has(f.id));
    if (keys[0]?.id !== fkId) throw new Residue(`it reads ${target.name} through ${rec.cols.get(fkId)?.name || fkId}, a second key to that table (the summary's relationship uses ${rec.cols.get(keys[0]?.id)?.name})`);
  }

  // a calculated field derived from a column (temporal unit, bin), made once
  derived(base, key, name, ast, type, notes, clause) {
    const table = base.rec?.name || String(base.ast.name).split('.')[0];
    const k = `${table}|${base.ast.name}|${key}`;
    if (!this.calcByKey.has(k)) this.calcByKey.set(k, this.addCalc(table, { name, type, ast, notes, source: J(clause), sourceRef: `${base.ast.name}:${key}`, english: `${name}: ${english(ast)}.` }));
    return this.calcByKey.get(k);
  }

  addCalc(table, { name, type, ast, notes = [], source, sourceRef, english: en, hidden, reason }) {
    const taken = (n) => this.calcFields.some((f) => f.table === table && f.name.toLowerCase() === n.toLowerCase()) || this.tables.find((t) => t.name === table)?.columns.some((c) => c.name.toLowerCase() === n.toLowerCase());
    let n = name; let k = 2; while (taken(n)) n = `${name} (${k++})`;
    const id = `cf-${slug(table)}-${slug(n)}-${hash(table, n)}`;
    const item = reason
      ? { id, name: n, table, type: type || 'text', english: `Not converted automatically: ${reason}.`, formula: null, confidence: 'unresolved', source_expression: source, source_language: 'mbql', source_ref: sourceRef, ...(hidden ? { hidden: true } : {}) }
      : { id, name: n, table, type: type || 'text', english: en || `${n}: ${english(ast)}.`, formula: tidy(render(ast)), confidence: notes.length ? 'interpreted' : 'exact', ...(notes.length ? { notes: [...new Set(notes)].join('; ') } : {}), source_expression: source, source_language: 'mbql', source_ref: sourceRef, ...(hidden ? { hidden: true } : {}) };
    this.calcFields.push(item);
    if (reason) {
      this.residue.push({ id, kind: 'calculated_field', name: n, table, source_expression: source, reason });
      this.gap(id, `Field ${table}.${n} (${String(source).slice(0, 160)}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one.');
    }
    return { ast: N.ref(`${table}.${n}`), type: item.type, item, unresolved: !!reason, rec: null, col: null };
  }

  // ["expression", name] -> the custom column as a calculated field on the question's own table
  exprEntry(scope, name) {
    let s = scope;
    while (s && !Object.prototype.hasOwnProperty.call(s.q.expressions || {}, name)) s = s.parent;
    if (!s) throw new Residue(`unknown custom column ${name}`);
    if (s.exprCache.has(name)) return s.exprCache.get(name);
    if (s.exprBusy.has(name)) throw new Residue(`custom column ${name} refers to itself`);
    s.exprBusy.add(name);
    const clause = s.q.expressions[name];
    const notes = [];
    const table = s.home.name;
    let entry;
    try {
      const r = new Lower(this.cx(s, notes), 'row').e(clause);
      const formula = tidy(render(r.a));
      const k = `${table}|expr|${name}|${formula}`;
      if (!this.calcByKey.has(k)) {
        const clash = this.calcFields.some((f) => f.table === table && f.name.toLowerCase() === name.toLowerCase());
        this.calcByKey.set(k, this.addCalc(table, { name: clash ? `${name} (${s.card.name})` : name, type: r.ty, ast: r.a, notes, source: J(clause), sourceRef: `card:${s.card.id}:expression:${name}` }));
      }
      entry = this.calcByKey.get(k);
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      entry = this.addCalc(table, { name, type: 'text', source: J(clause), sourceRef: `card:${s.card.id}:expression:${name}`, reason: e.message });
    } finally { s.exprBusy.delete(name); }
    s.exprCache.set(name, entry);
    return entry;
  }

  // the lowering context for a scope (mbql.mjs)
  cx(scope, notes) {
    return {
      notes,
      field: (clause, mode) => this.fieldOf(clause, scope, notes, mode),
      expression: (name) => {
        const e = this.exprEntry(scope, name);
        if (e.unresolved) throw new Residue(`custom column ${name} isn't converted`);
        return e;
      },
      segment: (id) => this.segment(id, scope, notes),
      metric: (id) => { const m = this.metricDef(id); if (!m) throw new Residue(`metric ${id} isn't converted`); return N.ref(`metric:${m}`); },
      value: (ast, label) => this.rowValue(scope, ast, label),
      helper: (spec, k) => {
        const name = `${scope.label || 'Metric'} (part ${k ?? ++scope.helperK})`;
        const m = this.registerMetric({ ...spec, name, home: scope.home.name, filterTables: scope.filterTables, hidden: true, source: scope.source, sourceRef: scope.sourceRef });
        return N.ref(`metric:${m}`);
      },
      cumulative: () => {
        const dims = scope.breakouts || [];
        if (!dims.length) return null;
        return { window: { type: 'running_total', order_by: [dims[0]], partition_by: dims.slice(1) }, ...(dims.length > 1 ? { note: `Metabase runs the total along ${colName(dims[0])} and restarts it for each ${dims.slice(1).map(colName).join(', ')} (as Metabase 50+ does; older versions ran one total across every breakout)` } : {}) };
      },
    };
  }

  segment(id, scope, notes) {
    const s = this.extras.segments.get(id);
    if (!s?.definition?.filter) throw new Residue(`segment ${id} isn't in the export (add /api/segment)`);
    this.usedSegments.add(id);
    return new Lower(this.cx(scope, notes), 'row').e(s.definition.filter).a;
  }

  // an aggregate's operand: read on the question's own table, or a hidden per-row field there (Metabase aggregates the
  // joined rows of the question's table, so a value from another table counts once per row of it)
  rowValue(scope, ast, label) {
    const tables = new Set(refsIn(ast).filter((r) => !r.startsWith('param:') && !r.startsWith('metric:')).map((r) => r.split('.')[0]));
    if ([...tables].every((t) => t === scope.home.name)) return ast;
    const home = scope.home.name;
    const name = ast.t === 'ref' ? `${String(ast.name).split('.').slice(1).join('.')} (${String(ast.name).split('.')[0]})` : `${label === 'value' ? 'Row value' : label} (${home} row)`;
    const k = `${home}|value|${render(ast)}`;
    if (!this.calcByKey.has(k)) this.calcByKey.set(k, this.addCalc(home, { name, type: 'number', ast, hidden: true, source: render(ast), sourceRef: `${home}:value`, english: `${english(ast)} for each ${home} row (read through the relationships), so an aggregate counts it once per ${home} row as Metabase does.` }));
    return this.calcByKey.get(k).ast;
  }

  // ---------------------------------------------------------------- metrics
  uniqueMetric(base, suffix) {
    const taken = (n) => this.metricNames.has(n.toLowerCase());
    let n = base;
    if (taken(n) && suffix) n = `${base} (${suffix})`;
    let k = 2; const b = n; while (taken(n)) n = `${b} (${k++})`;
    this.metricNames.add(n.toLowerCase());
    return n;
  }

  registerMetric({ name, ast, filters = [], window, grain, home, filterTables = [], notes = [], source, sourceRef, hidden, suffix, fixedName }) {
    const formula = tidy(render(ast));
    const fs2 = filters.map((f) => tidy(render(f)));
    const ft = [...new Set(filterTables)].sort();
    const key = J([formula, fs2, window || null, grain || null, home, ft]);
    if (this.metricByKey.has(key) && !fixedName) {
      const ex = this.metricByKey.get(key);
      if (!hidden && ex.hidden) delete ex.hidden;
      return ex.name;
    }
    const n = this.uniqueMetric(name, suffix);
    const s = structureEnglish({ filters: fs2, grain, window }, filters);
    const e = english(ast);
    const item = {
      id: `m-${slug(n)}-${hash(home, n)}`, name: n, home_table: home, english: `${cap(e)}${s ? `, ${s}` : ''}.`, formula,
      ...(fs2.length ? { filters: fs2 } : {}), ...(ft.length ? { filter_tables: ft } : {}), ...(grain ? { grain } : {}), ...(window ? { window } : {}),
      confidence: notes.length ? 'interpreted' : 'exact', ...(notes.length ? { notes: [...new Set(notes)].join('; ') } : {}),
      source_expression: source, source_language: 'mbql', source_ref: sourceRef, ...(hidden ? { hidden: true } : {}),
    };
    this.metrics.push(item);
    if (!this.metricByKey.has(key)) this.metricByKey.set(key, item);
    return n;
  }

  unresolvedMetric({ name, home, source, sourceRef, reason, suffix }) {
    const n = this.uniqueMetric(name, suffix);
    const id = `m-${slug(n)}-${hash(home, n)}`;
    this.metrics.push({ id, name: n, home_table: home, english: `Not converted automatically: ${reason}.`, formula: null, confidence: 'unresolved', source_expression: source, source_language: 'mbql', source_ref: sourceRef });
    this.residue.push({ id, kind: 'metric', name: n, source_expression: source, reason });
    this.gap(id, `Metric "${n}" (${String(source).slice(0, 160)}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one; the target gets a named placeholder until then.');
    return n;
  }

  labelOf(clause, scope) {
    if (!isClause(clause)) return 'Value';
    if (clause[0] === 'expression') return clause[1];
    if (clause[0] === 'field') {
      if (typeof clause[1] === 'number') {
        const info = this.fields.get(clause[1]);
        const d = info ? info.field.display_name || pretty(info.field.name) : String(clause[1]);
        const fk = clause[2]?.['source-field'] !== undefined ? this.fields.get(clause[2]['source-field']) : null;
        return fk ? `${(fk.field.display_name || pretty(fk.field.name)).replace(/\s*ID$/i, '')} → ${d}` : d;
      }
      return this.lookupName(scope, clause[1])?.col?.name || String(clause[1]);
    }
    return 'Expression';
  }

  defaultName(ag, scope) {
    let x = ag;
    if (isClause(x) && x[0] === 'aggregation-options') x = x[1];
    if (!isClause(x)) return 'Expression';
    const [op, a0, a1] = x;
    if (op === 'metric') { const m = this.metricDef(a0); return m || `Metric ${a0}`; }
    const en = AGG_EN[op];
    if (!en) return 'Expression';
    if (op === 'count' || op === 'cum-count') return a0 !== undefined ? `${en} of ${this.labelOf(a0, scope)}` : en;
    if (op === 'count-where' || op === 'share') return en;
    if (op === 'sum-where' || op === 'distinct-where') return `${en} ${this.labelOf(a0, scope)} where`;
    return `${en} ${this.labelOf(a0, scope)}`;
  }

  // one aggregation of a question -> a metric name; scope.breakouts must be set (running totals)
  aggMetric(card, scope, ag, i, { extraFilters = [], fixedName } = {}) {
    const rm = (card.result_metadata || []).find((r) => J(r.field_ref) === J(['aggregation', i]));
    const named = isClause(ag) && ag[0] === 'aggregation-options' ? ag[2]?.['display-name'] || ag[2]?.name : null;
    const name = fixedName || named || rm?.display_name || this.defaultName(ag, scope);
    const source = J(ag);
    Object.assign(scope, { label: name, source, sourceRef: `card:${card.id}:aggregation:${i}`, helperK: 0 });
    const notes = [];
    try {
      const spec = lowerAggregation(ag, this.cx(scope, notes));
      const extra = extraFilters.map((f) => new Lower(this.cx(f.scope || scope, notes), 'row').e(f.clause).a);
      // ["metric", id] on its own: the question shows that metric
      if (!fixedName && spec.ast.t === 'ref' && spec.ast.name.startsWith('metric:') && !extra.length && !spec.filters?.length && !spec.window && !scope.filterTables.length) return spec.ast.name.slice(7);
      return this.registerMetric({ name, ast: spec.ast, filters: [...(spec.filters || []), ...extra], window: spec.window, home: scope.home.name, filterTables: scope.filterTables, notes: [...notes, ...(spec.notes || [])], source, sourceRef: scope.sourceRef, suffix: scope.home.name, fixedName });
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      return this.unresolvedMetric({ name, home: scope.home.name, source, sourceRef: scope.sourceRef, reason: e.message, suffix: scope.home.name });
    }
  }

  // a metric definition (legacy /api/legacy-metric or a v50 metric card) -> its metric name (null when it can't be read)
  metricDef(id) {
    if (this.metricDefs.has(id)) return this.metricDefs.get(id);
    this.metricDefs.set(id, null);
    const legacy = this.extras.metrics.get(id);
    const card = legacy ? null : this.cards.get(id);
    if (!legacy && card?.type !== 'metric') return null;
    const q = legacy ? legacy.definition : card.dataset_query?.query;
    const name = legacy ? legacy.name : card.name;
    const pseudo = legacy ? { id: `metric:${id}`, name, result_metadata: [] } : card;
    let out = null;
    try {
      if (!q?.aggregation?.length) throw new Residue('a metric without an aggregation');
      const scope = this.scopeFor(pseudo, q, 0);
      scope.breakouts = [];
      for (const e of Object.keys(q.expressions || {})) this.exprEntry(scope, e);
      out = this.aggMetric(pseudo, scope, q.aggregation[0], 0, { fixedName: name, extraFilters: [...scope.inherited, ...splitAnd(q.filter).map((clause) => ({ clause, scope }))] });
      if (card && q.breakout?.length) this.note(`Metric "${name}": its default time breakout isn't part of the metric; visuals split it as they need.`);
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      out = this.unresolvedMetric({ name, home: 'unknown', source: J(q), sourceRef: `metric:${id}`, reason: e.message });
    }
    this.metricDefs.set(id, out);
    return this.metrics.find((m) => m.name === out)?.formula ? out : null;
  }

  // a model's custom columns, joins and aggregations migrate even when no question on the dashboards uses them
  model(card) {
    try {
      const q = card.dataset_query.query || {};
      const scope = this.scopeFor(card, q, 0);
      for (const e of Object.keys(q.expressions || {})) this.exprEntry(scope, e);
      scope.breakouts = [];
      if (!q.breakout?.length) (q.aggregation || []).forEach((ag, i) => this.aggMetric(card, scope, ag, i));
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      this.gap(`model:${card.id}`, `Model "${card.name}": ${e.message}; its definitions aren't migrated.`, 'degraded');
    }
  }

  // ---------------------------------------------------------------- questions -> visual specs
  // { dims: [ref], meas: [metric name], filters: [spec], sort, limit, raw: [ref] | null, scope }
  structured(card) {
    const q = card.dataset_query?.query || {};
    const inner = this.innerStage(q);
    if (inner) return this.twoStage(card, inner, q);
    const scope = this.scopeFor(card, q, 0);
    this.cardScopes.set(card.id, scope);
    for (const e of Object.keys(q.expressions || {})) this.exprEntry(scope, e);
    const dims = (q.breakout || []).map((b) => this.dimRef(b, scope));
    scope.breakouts = dims;
    const isMetricCard = card.type === 'metric';
    const meas = isMetricCard ? [this.metricDef(card.id) || this.metricDefs.get(card.id)].filter(Boolean) : (q.aggregation || []).map((ag, i) => this.aggMetric(card, scope, ag, i));
    const filters = isMetricCard ? [] : [...scope.inherited.map((x) => this.filterSpec(x.clause, x.scope)), ...splitAnd(q.filter).map((f) => this.filterSpec(f, scope))];
    const sort = []; let sortProblem = false;
    for (const o of q['order-by'] || []) {
      const [dir, ref] = o;
      try {
        if (isClause(ref) && ref[0] === 'aggregation') { if (meas[ref[1]]) sort.push({ by: `metric:${meas[ref[1]]}`, direction: dir === 'desc' ? 'desc' : 'asc' }); } else sort.push({ by: this.dimRef(ref, scope), direction: dir === 'desc' ? 'desc' : 'asc' });
      } catch (e) { if (!(e instanceof Residue)) throw e; sortProblem = true; }
    }
    const raw = !dims.length && !meas.length ? this.rawColumns(scope, q) : null;
    return { dims, meas, filters, sort, sortProblem, limit: q.limit, raw, scope };
  }

  dimRef(b, scope) {
    if (isClause(b) && b[0] === 'expression') return this.exprEntry(scope, b[1]).ast.name;
    if (isClause(b) && b[0] === 'field') {
      const f = this.fieldOf(b, scope, [], 'row');
      if (f.metric) throw new Residue(`breakout on the aggregate ${b[1]}`);
      return f.ast.name;
    }
    throw new Residue(`breakout ${J(b).slice(0, 80)}`);
  }

  rawColumns(scope, q) {
    if (Array.isArray(q.fields) && q.fields.length) return q.fields.map((f) => { try { return this.dimRef(f, scope); } catch (e) { if (!(e instanceof Residue)) throw e; return null; } }).filter(Boolean);
    const out = scope.home.list.filter((c) => !c.hidden && c.physical_name !== '1').map((c) => `${scope.home.name}.${c.name}`);
    for (const [, j] of scope.joins) out.push(...j.rec.list.filter((c) => !c.hidden).map((c) => `${j.rec.name}.${c.name}`));
    for (let s = scope; s; s = s.parent) for (const e of Object.keys(s.q.expressions || {})) out.push(this.exprEntry(s, e).ast.name);
    return [...new Set(out)];
  }

  // a filter clause -> { ast, field, values?, exclude?, notes, source } (Residue when it has no neutral form)
  filterSpec(clause, scope) {
    const notes = [];
    try {
      const ast = new Lower(this.cx(scope, notes), 'row').e(clause).a;
      const field = refsIn(ast).find((r) => !r.startsWith('param:') && !r.startsWith('metric:'));
      if (!field) throw new Residue('a filter that reads no field');
      const [op, , ...vals] = clause;
      const plain = (op === '=' || op === '!=') && isClause(clause[1]) && clause[1][0] === 'field' && !clause[1][2]?.['temporal-unit'] && vals.length && vals.every((v) => (typeof v === 'string' && !/^\d{4}-\d{2}-\d{2}/.test(v)) || typeof v === 'number' || typeof v === 'boolean');
      return { ast, field, notes, source: J(clause), ...(plain ? { values: vals.map(String), ...(op === '!=' ? { exclude: true } : {}) } : {}) };
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      return { error: e.message, source: J(clause) };
    }
  }

  // a question over a summarised question / an earlier summarising stage -> { card, q } of that inner stage
  innerStage(q) {
    const sq = q['source-query'];
    if (sq && sq.native !== undefined) throw new Residue('a question stage over native SQL');
    if (sq && isAggregated(sq)) return { card: null, q: sq };
    if (sq) { const deeper = this.innerStage(sq); if (deeper) throw new Residue('three or more query stages'); }
    const src = q['source-table'];
    if (typeof src === 'string' && /^card__\d+$/.test(src)) {
      const base = this.cards.get(Number(src.slice(6)));
      if (base?.dataset_query?.type === 'query' && isAggregated(base.dataset_query.query)) return { card: base, q: base.dataset_query.query };
    }
    return null;
  }

  // stage 1 summarises (breakouts B, aggregations A); stage 2 filters it, computes on it, or re-aggregates it
  twoStage(card, inner, q2) {
    const c1 = inner.card || card;
    const q1 = inner.q;
    if (this.innerStage(q1)) throw new Residue('three or more query stages');
    const s1 = this.scopeFor(c1, q1, 1);
    this.cardScopes.set(card.id, s1);
    for (const e of Object.keys(q1.expressions || {})) this.exprEntry(s1, e);
    const dims1 = (q1.breakout || []).map((b) => this.dimRef(b, s1));
    s1.breakouts = dims1;
    // stage-1 output column names (the result_metadata Metabase saved, else the names Metabase gives them)
    const rm = inner.card ? inner.card.result_metadata || [] : [];
    const used = new Map();
    const uniq = (n) => { const k = used.get(n) || 0; used.set(n, k + 1); return k ? `${n}_${k + 1}` : n; };
    const outNames = [
      ...(q1.breakout || []).map((b, k) => rm[k]?.name || uniq(isClause(b) && b[0] === 'expression' ? b[1] : typeof b[1] === 'number' ? `${b[2]?.['join-alias'] ? `${b[2]['join-alias']}__` : ''}${this.fields.get(b[1])?.field.name || b[1]}` : String(b[1]))),
      ...(q1.aggregation || []).map((ag, k) => rm[(q1.breakout || []).length + k]?.name || uniq(isClause(ag) && ag[0] === 'aggregation-options' ? ag[2]?.name || RAW_NAME[ag[1]?.[0]] || 'expression' : RAW_NAME[ag?.[0]] || 'expression')),
    ];
    const s2 = { card, q: q2, home: s1.home, joins: new Map(), inherited: [], filterTables: s1.filterTables, byName: new Map(), parent: null, exprCache: new Map(), exprBusy: new Set(), helperK: 0, stage2: true };
    dims1.forEach((d, k) => s2.byName.set(outNames[k].toLowerCase(), { ast: N.ref(d), type: this.typeOfRef(d) }));
    const aggs1 = q1.aggregation || [];
    const reAgg = !!(q2.aggregation?.length);
    const stageFilters = (scope) => [...s1.inherited.map((x) => this.filterSpec(x.clause, x.scope)), ...splitAnd(q1.filter).map((f) => this.filterSpec(f, scope))];
    if (!reAgg) {
      if (q2.breakout?.length) throw new Residue('a second stage that groups without aggregating');
      const meas = aggs1.map((ag, i) => this.aggMetric(c1, s1, ag, i));
      meas.forEach((m, i) => s2.byName.set(outNames[dims1.length + i].toLowerCase(), { metric: m }));
      // post-aggregation custom columns -> metrics over the stage-1 metrics
      for (const [name, clause] of Object.entries(q2.expressions || {})) {
        const notes = [];
        try {
          const ast = new Lower(this.cx(s2, notes), 'measure').e(clause).a;
          const m = this.registerMetric({ name, ast, home: s1.home.name, filterTables: s1.filterTables, notes, source: J(clause), sourceRef: `card:${card.id}:expression:${name}`, suffix: card.name });
          meas.push(m); s2.byName.set(name.toLowerCase(), { metric: m });
        } catch (e) {
          if (!(e instanceof Residue)) throw e;
          meas.push(this.unresolvedMetric({ name, home: s1.home.name, source: J(clause), sourceRef: `card:${card.id}:expression:${name}`, reason: e.message, suffix: card.name }));
        }
      }
      const filters = stageFilters(s1);
      for (const f of splitAnd(q2.filter)) {
        const row = this.filterSpec(f, s2);
        if (!row.error) { filters.push(row); continue; }
        const notes = [];
        try {
          const ast = new Lower(this.cx(s2, notes), 'measure').e(f).a;
          const m = refsIn(ast).find((r) => r.startsWith('metric:'));
          filters.push({ ast, field: m, notes, source: J(f) });
        } catch (e) { if (!(e instanceof Residue)) throw e; filters.push(row); }
      }
      return { dims: dims1, meas, filters, sort: [], limit: q2.limit ?? q1.limit, raw: null, scope: s1 };
    }
    // re-aggregation: stage-2 breakouts must be stage-1 breakouts; each aggregate reads a stage-1 metric
    const dims2 = (q2.breakout || []).map((b) => {
      if (!(isClause(b) && b[0] === 'field' && typeof b[1] === 'string') || b[2]?.['temporal-unit'] || b[2]?.binning) throw new Residue('a second stage that groups by something other than the first stage\'s groups');
      const hit = s2.byName.get(b[1].toLowerCase());
      if (!hit || hit.metric) throw new Residue(`a second stage that groups by ${b[1]}`);
      return hit.ast.name;
    });
    const rest = dims1.filter((d) => !dims2.includes(d));
    const meas = (q2.aggregation || []).map((ag2, i) => {
      const named = isClause(ag2) && ag2[0] === 'aggregation-options' ? ag2[2]?.['display-name'] || ag2[2]?.name : null;
      const a2 = isClause(ag2) && ag2[0] === 'aggregation-options' ? ag2[1] : ag2;
      const rmName = (card.result_metadata || []).find((r) => J(r.field_ref) === J(['aggregation', i]))?.display_name;
      const target = isClause(a2) && isClause(a2[1]) && a2[1][0] === 'field' && typeof a2[1][1] === 'string' ? a2[1][1] : null;
      const k1 = target ? outNames.findIndex((n, k) => k >= dims1.length && n.toLowerCase() === target.toLowerCase()) - dims1.length : -1;
      const innerName = k1 >= 0 ? this.defaultName(aggs1[k1], s1) : target;
      const name = named || rmName || `${AGG_EN[a2?.[0]] || 'Aggregate of'} ${innerName}`;
      const source = J(ag2); const sourceRef = `card:${card.id}:stage2:aggregation:${i}`;
      try {
        if (!GRAIN_AGG[a2?.[0]]) throw new Residue(`${a2?.[0]} over the rows of a summarised stage`);
        if (k1 < 0) throw new Residue(`${a2[0]} over ${target ?? 'an expression'}, which isn't an aggregate of the first stage`);
        const notes = [];
        Object.assign(s1, { label: name, source, sourceRef, helperK: 0 });
        const spec = lowerAggregation(aggs1[k1], this.cx(s1, notes));
        if (spec.window) throw new Residue('re-aggregating a running total');
        const grain = rest.length ? { type: 'include', dimensions: rest, aggregate: GRAIN_AGG[a2[0]] } : undefined;
        if (!rest.length && a2[0] !== 'sum' && !['min', 'max', 'avg', 'median'].includes(a2[0])) throw new Residue('unexpected');
        return this.registerMetric({ name, ast: spec.ast, filters: spec.filters, grain, home: s1.home.name, filterTables: s1.filterTables, notes: [...notes, ...(spec.notes || [])], source, sourceRef, suffix: card.name });
      } catch (e) {
        if (!(e instanceof Residue)) throw e;
        return this.unresolvedMetric({ name, home: s1.home.name, source, sourceRef, reason: e.message, suffix: card.name });
      }
    });
    const filters = stageFilters(s1);
    for (const f of splitAnd(q2.filter)) {
      const row = this.filterSpec(f, s2);
      filters.push(row.error ? { error: `${row.error} (a filter on the first stage's aggregates before re-aggregating)`, source: row.source } : row);
    }
    return { dims: dims2, meas, filters, sort: [], limit: q2.limit, raw: null, scope: s1 };
  }

  typeOfRef(ref) {
    const [t, ...c] = String(ref).split('.'); const n = c.join('.');
    return this.tables.find((x) => x.name === t)?.columns.find((x) => x.name === n)?.type || this.calcFields.find((x) => x.table === t && x.name === n)?.type || 'text';
  }

  native(card) {
    const rec = this.sqlTable(card);
    const viz = card.visualization_settings || {};
    const isNum = (c) => c.type === 'number' || c.type === 'integer';
    const display = card.display || 'table';
    if (display === 'table' || display === 'object') return { dims: [], meas: [], filters: [], sort: [], raw: rec.list.map((c) => `${rec.name}.${c.name}`), scope: null };
    const byName = (n) => rec.cols.get(n);
    const dimNames = viz['graph.dimensions'] || (viz['pie.dimension'] ? [].concat(viz['pie.dimension']) : null) || rec.list.filter((c) => !isNum(c)).map((c) => c.physical_name);
    const metNames = viz['graph.metrics'] || (viz['pie.metric'] ? [viz['pie.metric']] : null) || (viz['scalar.field'] ? [viz['scalar.field']] : null) || rec.list.filter(isNum).map((c) => c.physical_name);
    const dims = dimNames.map(byName).filter(Boolean).map((c) => `${rec.name}.${c.name}`);
    const meas = metNames.map(byName).filter(Boolean).filter((c) => !dims.includes(`${rec.name}.${c.name}`)).map((c) => this.registerMetric({
      name: `Sum of ${c.name}`, ast: N.call('SUM', [N.ref(`${rec.name}.${c.name}`)]), home: rec.name, source: c.physical_name, sourceRef: `card:${card.id}:${c.physical_name}`, suffix: card.name,
      notes: [`the question's SQL already returns ${c.name}${dims.length ? ` per ${dims.map(colName).join(', ')}` : ''}; the metric sums those rows, which shows the same numbers when the visual is split by the same columns`],
    }));
    for (const m of this.metrics.filter((x) => meas.includes(x.name))) m.source_language = 'sql';
    return { dims, meas, filters: [], sort: [], raw: null, scope: null };
  }

  // ---------------------------------------------------------------- visuals
  cardVisual(card, page, position, dc) {
    const vz = { ...(card.visualization_settings || {}), ...(dc?.visualization_settings || {}) };
    const title = dc?.visualization_settings?.['card.title'] || card.name || `Question ${card.id}`;
    const vid = `v-${slug(page.id)}-${slug(title)}-${hash(page.id, String(dc?.id ?? card.id), title)}`;
    const where = `${page.name} / ${title}`;
    let spec;
    try { spec = card.dataset_query?.type === 'native' ? this.native(card) : this.structured(card); } catch (e) {
      if (!(e instanceof Residue)) throw e;
      this.gap(`visual:${vid}`, `${where}: ${e.message}; the question isn't migrated.`, 'degraded', 'Rebuild the question in the target (or as one question / a native query in Metabase first).');
      return null;
    }
    let kind = DISPLAY[card.display] || 'table';
    if (!DISPLAY[card.display]) this.gap(`visual:${vid}`, `${where}: visualization ${card.display} is shown as a table.`, 'cosmetic');
    const { dims, meas } = spec;
    const fields = {}; const format = {};
    const stack = vz['stackable.stack_type'];
    if (spec.raw) { kind = 'table'; fields.values = spec.raw; } else {
      if (kind === 'column' && stack) kind = 'stacked_column';
      if (kind === 'bar' && stack) kind = 'stacked_bar';
      if (kind === 'area' && stack) format.stacked = true;
      if (stack === 'normalized') format.percent = true;
      if (kind === 'map_filled' && vz['map.type'] === 'pin') kind = 'map_point';
      if (kind === 'scatter' && vz['scatter.bubble']) kind = 'bubble';
      if ((kind === 'kpi' || kind === 'gauge') && !meas.length) kind = 'table';
      switch (kind) {
        case 'kpi': case 'gauge':
          fields.values = meas.slice(0, 1).map((m) => `metric:${m}`);
          if (meas.length > 1) this.note(`${where}: a single value with ${meas.length} aggregations shows the first.`);
          if (card.display === 'smartscalar') this.gap(`visual:${vid}`, `${where}: the trend number's comparison with the previous period isn't carried over.`, 'cosmetic', 'Add the comparison in the target.');
          break;
        case 'table': fields.values = [...dims, ...meas.map((m) => `metric:${m}`)]; break;
        case 'pivot': {
          const split = vz['pivot_table.column_split'];
          const q = card.dataset_query?.query || {};
          const at = (list) => (list || []).map((r) => (q.breakout || []).findIndex((b) => sameClause(normalizeClause(r), b))).filter((k) => k >= 0).map((k) => dims[k]);
          fields.rows = split ? at(split.rows) : dims.slice(0, 1);
          fields.columns = split ? at(split.columns) : dims.slice(1);
          if (split && fields.rows.length + fields.columns.length < dims.length) fields.rows.push(...dims.filter((d) => !fields.rows.includes(d) && !fields.columns.includes(d)));
          fields.values = meas.map((m) => `metric:${m}`);
          break;
        }
        case 'scatter': case 'bubble':
          if (meas.length >= 2) { fields.x = [`metric:${meas[0]}`]; fields.y = [`metric:${meas[1]}`]; fields.detail = dims; if (meas[2]) fields.size = [`metric:${meas[2]}`]; } else { fields.x = dims.slice(0, 1); fields.y = meas.map((m) => `metric:${m}`); fields.detail = dims.slice(1); }
          if (kind === 'bubble' && !fields.size) kind = 'scatter';
          break;
        case 'pie': case 'funnel': case 'waterfall': case 'box': case 'map_filled': case 'map_point':
          fields.x = dims; fields.y = meas.map((m) => `metric:${m}`).slice(0, kind === 'pie' ? 1 : undefined); break;
        default:
          fields.x = dims.slice(0, 1); fields.color = dims.slice(1, 2); fields.y = meas.map((m) => `metric:${m}`);
          if (dims.length > 2) this.note(`${where}: more than two breakouts; the chart shows the first two (the rest are in the parity check).`);
      }
    }
    for (const k of Object.keys(fields)) if (!fields[k]?.length) delete fields[k];
    if (!Object.keys(fields).length) { this.gap(`visual:${vid}`, `${where}: no field could be shown; the visual isn't migrated.`, 'degraded'); return null; }
    const v = { id: vid, title, kind, english: visualEnglish(kind, fields), fields, ...(Object.keys(format).length ? { format } : {}), ...(position ? { position } : {}), source_ref: `card:${card.id}` };
    if (spec.sort?.length && kind !== 'kpi') v.sort = spec.sort;
    if (spec.sortProblem) this.gap(`visual:${vid}`, `${where}: part of its sort order isn't converted.`, 'cosmetic');
    if (spec.limit) {
      if (spec.sort?.[0]?.by.startsWith('metric:') && dims.length && kind !== 'kpi') v.top_n = { n: spec.limit, by: spec.sort[0].by, field: dims[0] };
      else this.gap(`visual:${vid}`, `${where}: its row limit (${spec.limit}) isn't applied.`, 'cosmetic', 'Add a Top N filter in the target.');
    }
    // the question's own filters -> visual filters
    const conds = [];
    for (const f of spec.filters || []) {
      if (f.error) { this.gap(`visual:${vid}`, `${where}: filter ${f.source.slice(0, 120)} isn't applied (${f.error}).`, 'degraded', 'Set the filter by hand in the target.'); continue; }
      const condition = tidy(render(f.ast));
      const fid = `f-${slug(vid)}-${hash(vid, condition)}`;
      if (this.filters.some((x) => x.id === fid)) continue;
      this.filters.push({ id: fid, scope: 'visual', applies_to: [vid], field: f.field, english: `${cap(english(f.ast))}.`, condition, control: { kind: 'none' }, ...(f.values ? { values: f.values } : {}), ...(f.exclude ? { exclude: true } : {}), source_ref: `card:${card.id}:filter` });
      (v.filters ||= []).push(fid);
      conds.push(condition);
      for (const n of f.notes || []) this.note(`${where}: filter ${condition}: ${n}.`);
    }
    page.visuals.push(v);
    if (meas.length) this.parity.push({ id: `pc-${slug(vid)}-${hash(page.id, vid)}`, english: `${title}: ${meas.join(', ')}${dims.length ? ` by ${dims.map(colName).join(', ')}` : ''}${conds.length ? `, where ${conds.join(' and ')}` : ''}.`, metric: meas[0], by: dims, ...(conds.length ? { filters: conds } : {}), source_ref: vid });
    // click behaviour
    const cb = vz.click_behavior;
    if (cb?.type === 'crossfilter') this.interactions.push({ kind: 'cross_filter', from: vid, english: `Clicking a value on "${title}" filters the dashboard.` });
    else if (cb?.type === 'link' && cb.linkType === 'url') this.interactions.push({ kind: 'url', from: vid, english: `Clicking "${title}" opens ${cb.linkTemplate || 'a link'}.` });
    else if (cb?.type === 'link') this.interactions.push({ kind: 'navigate', from: vid, english: `Clicking "${title}" opens another ${cb.linkType || 'page'}.` });
    return v;
  }

  // ---------------------------------------------------------------- dashboards
  dashboard(d, onDash) {
    const dcs = d.dashcards || d.ordered_cards || [];
    const cols = d.dashcards ? 24 : 18; // dashboards before Metabase 47 (ordered_cards) used an 18-column grid
    const tabs = d.tabs?.length ? d.tabs : [{ id: null, name: d.name }];
    const pages = new Map(tabs.map((t) => [t.id ?? null, { id: `p-${slug(d.name)}-${hash(String(d.id), String(t.id))}`, name: tabs.length > 1 ? `${d.name} - ${t.name}` : d.name, english: '', visuals: [], source_ref: `dashboard:${d.id}${t.id != null ? `:tab:${t.id}` : ''}` }]));
    const byDc = new Map();
    for (const dc of dcs) {
      const page = pages.get(dc.dashboard_tab_id ?? null) || [...pages.values()][0];
      const sx = dc.size_x ?? dc.sizeX ?? 4; const sy = dc.size_y ?? dc.sizeY ?? 4;
      const col = Math.min(11, Math.floor((dc.col || 0) * 12 / cols));
      const position = { col, row: dc.row || 0, width: Math.max(1, Math.min(12 - col, Math.round(sx * 12 / cols))), height: sy };
      const vz = dc.visualization_settings || {};
      if (!dc.card_id && !dc.card?.dataset_query) {
        const disp = vz.virtual_card?.display;
        if (disp === 'text' || disp === 'heading' || (!disp && vz.text)) {
          page.visuals.push({ id: `v-${slug(page.id)}-text-${hash(page.id, String(dc.id))}`, title: '', kind: 'text', english: disp === 'heading' ? 'Heading.' : 'Text block.', fields: {}, text: String(vz.text || '').trim(), position, source_ref: `dashcard:${dc.id}` });
        } else if (disp && disp !== 'placeholder') this.gap(`visual:dashcard-${dc.id}`, `${page.name}: a ${disp} card isn't migrated.`, 'cosmetic', `Add the ${disp} in the target.`);
        continue;
      }
      const card = this.cards.get(dc.card_id) || dc.card;
      if (!card?.dataset_query) { this.gap(`visual:dashcard-${dc.id}`, `${page.name}: question ${dc.card_id} isn't in the export.`, 'degraded'); continue; }
      onDash.add(card.id);
      const v = this.cardVisual(card, page, position, dc);
      if (v) byDc.set(dc.id, { v, page, card, dc });
      if (dc.series?.length) this.gap(`visual:${v?.id || `dashcard-${dc.id}`}`, `${page.name} / ${card.name}: ${dc.series.length} more question(s) drawn on the same chart aren't merged into it.`, 'cosmetic', 'Add their metrics to the visual in the target.');
    }
    this.dashParams(d, pages, byDc);
    for (const p of pages.values()) this.finishPage(p);
  }

  dashParams(d, pages, byDc) {
    const controls = new Map(); // page id -> [{ fid, title, field }]
    for (const p of d.parameters || []) {
      const targets = new Map(); // `${page.id}|${field}` -> { page, field, vids }
      let wired = false; let handled = false;
      for (const { v, page, card, dc } of byDc.values()) {
        for (const pm of (dc.parameter_mappings || []).filter((m) => m.parameter_id === p.id)) {
          const t = Array.isArray(pm.target) ? normalizeClause(pm.target) : pm.target;
          const inner = t?.[1];
          if (t?.[0] === 'variable' || (t?.[0] === 'dimension' && inner?.[0] === 'template-tag')) {
            const tagName = inner?.[1];
            const tag = card.dataset_query?.native?.['template-tags']?.[tagName];
            if (tag?.type === 'dimension') { handled = true; this.gap(`filter:${d.id}:${p.id}`, `${page.name}: dashboard filter '${p.name}' fills the field filter {{${tagName}}} inside the SQL of "${card.name}"; that table loads every row (1 = 1), so the filter doesn't reach it.`, 'degraded', 'Filter the SQL table on a column it returns, or rebuild the field filter as a parameter of the target query.'); continue; }
            const param = this.paramByTag.get(`${card.id}|${tagName}`);
            if (param) { wired = true; this.note(`${page.name}: dashboard filter '${p.name}' sets the parameter ${param.name} of "${card.name}"${p.default != null ? ` (the dashboard starts it at ${J(p.default)})` : ''}; the parameter's own control does that in the target.`); }
            continue;
          }
          if (t?.[0] !== 'dimension' || !isClause(inner)) continue;
          let field;
          try {
            const scope = this.cardScopes.get(card.id);
            if (!scope) throw new Residue('the question has no structured query');
            if (inner[0] === 'expression') field = this.exprEntry(scope, inner[1]).ast.name;
            else { const f = this.fieldOf(inner, scope, [], 'row'); if (f.metric) throw new Residue('it targets an aggregate'); field = (f.raw || f.ast).name; }
          } catch (e) {
            if (!(e instanceof Residue)) throw e;
            this.gap(`filter:${d.id}:${p.id}`, `${page.name}: dashboard filter '${p.name}' on "${card.name}" isn't converted (${e.message}).`, 'degraded');
            continue;
          }
          const k = `${page.id}|${field}`;
          if (!targets.has(k)) targets.set(k, { page, field, vids: [] });
          targets.get(k).vids.push(v.id);
          wired = true;
        }
      }
      if (!wired) { if (!handled) this.gap(`filter:${d.id}:${p.id}`, `${d.name}: dashboard filter '${p.name}' isn't wired to a question the summary migrates.`, 'cosmetic'); continue; }
      const type = String(p.type || '');
      if (type === 'temporal-unit') { this.gap(`filter:${d.id}:${p.id}`, `${d.name}: the time-grouping control '${p.name}' isn't migrated.`, 'cosmetic', 'Add a date-level switch in the target.'); continue; }
      for (const { page, field, vids } of targets.values()) {
        const date = /^date\//.test(type);
        const control = { kind: date ? (type === 'date/relative' ? 'relative_date' : 'date_range') : /^number\/(between|>=|<=)/.test(type) ? 'range' : /\/(contains|starts-with|ends-with|does-not-contain)$/.test(type) ? 'search' : p.isMultiSelect === false ? 'single_select' : 'multi_select' };
        if (p.default !== undefined && p.default !== null) {
          if (!date && control.kind !== 'range') control.default = [].concat(p.default).map(String);
          else this.gap(`filter:${d.id}:${p.id}`, `${page.name}: dashboard filter '${p.name}' starts at "${J(p.default)}" in Metabase; set that default by hand.`, 'cosmetic');
        }
        const fid = `f-${slug(page.id)}-${slug(p.slug || p.name)}-${hash(page.id, p.id, field)}`;
        const nVis = page.visuals.filter((x) => !['text', 'filter_control'].includes(x.kind)).length;
        this.filters.push({ id: fid, scope: 'page', applies_to: vids.length < nVis ? vids : [page.id], field, english: `People can filter ${colName(field)}${vids.length < nVis ? ` on ${vids.length} of the page's visuals` : ''}.`, condition: null, control, source_ref: `dashboard:${d.id}:parameter:${p.slug || p.id}` });
        if (!controls.has(page.id)) controls.set(page.id, []);
        controls.get(page.id).push({ fid, title: p.name, field });
      }
    }
    for (const page of pages.values()) {
      const list = controls.get(page.id) || [];
      if (!list.length) continue;
      const per = Math.min(4, list.length); const w = Math.floor(12 / per); const band = Math.ceil(list.length / per) * 2;
      for (const v of page.visuals) if (v.position) v.position.row += band;
      page.visuals.unshift(...list.map((c, k) => ({ id: `v-${slug(page.id)}-control-${slug(c.title)}-${hash(page.id, c.fid)}`, title: c.title, kind: 'filter_control', english: `Filter control on ${colName(c.field)}.`, fields: { values: [c.field] }, filters: [c.fid], position: { col: (k % per) * w, row: Math.floor(k / per) * 2, width: w, height: 2 }, source_ref: `filter:${c.fid}` })));
    }
  }

  finishPage(page) {
    const titled = page.visuals.filter((x) => x.title && x.kind !== 'filter_control').map((x) => x.title);
    page.english = `${page.visuals.length} visual(s)${titled.length ? `: ${titled.slice(0, 6).join(', ')}${titled.length > 6 ? ', …' : ''}` : ''}.`;
    this.pages.push(page);
  }

  // FK metadata between migrated tables first, then the questions' own joins; one active path per pair of tables
  finishRelationships() {
    const all = [];
    for (const rec of this.tableRecs.values()) for (const f of rec.meta.fields || []) {
      if (!f.fk_target_field_id || !rec.cols.has(f.id)) continue;
      const tgt = this.fields.get(f.fk_target_field_id); const trec = tgt && this.tableRecs.get(tgt.table.id);
      if (!trec || !trec.cols.has(tgt.field.id) || trec === rec) continue;
      const from = `${rec.name}.${rec.cols.get(f.id).name}`; const to = `${trec.name}.${trec.cols.get(tgt.field.id).name}`;
      all.push({ from, to, cardinality: 'many_to_one', join: 'left', active: true, english: `Each ${rec.name} row belongs to one ${trec.name} (by ${colName(from)}).`, source_ref: `fk:${f.id}` });
    }
    all.push(...this.joinRels);
    const tableOf = (r) => String([r].flat()[0]).split('.')[0];
    for (const r of all) {
      const same = this.relationships.find((x) => J([x.from, x.to]) === J([r.from, r.to]) || J([x.from, x.to]) === J([r.to, r.from]));
      if (same) { if (r.join === 'inner' && same.join !== 'inner') this.note(`${r.source_ref}: an inner join on the relationship ${[same.from].flat().join(', ')} -> ${[same.to].flat().join(', ')}; the summary keeps it as a left relationship and limits that question's metrics to related rows.`); continue; }
      const pair = (x) => [tableOf(x.from), tableOf(x.to)].sort().join('|');
      if (this.relationships.some((x) => x.active !== false && pair(x) === pair(r))) { r.active = false; r.english = r.english.replace(/\.$/, '; inactive (a second path between the same tables).'); }
      this.relationships.push(r);
    }
  }

  // ---------------------------------------------------------------- the summary
  summary(name, input, extract) {
    const visible = this.metrics.filter((m) => !m.hidden).length;
    for (const t of this.tables) t.columns = t.columns.map(({ pk, fid, ...c }) => c);
    const s = {
      summary_version: '1.0',
      source: { tool: 'metabase', object_type: 'dashboard', object_name: name, extract: input },
      purpose: { english: `Metabase dashboard "${name}": ${this.pages.length} page(s)${this.pages.length ? ` (${this.pages.map((p) => p.name).slice(0, 8).join(', ')})` : ''} over ${this.tables.length} table(s), with ${visible} metric(s).`, audience: '' },
      data_sources: this.dataSources, tables: this.tables, relationships: this.relationships,
      calculated_fields: this.calcFields, metrics: this.metrics, parameters: this.parameters, filters: this.filters, pages: this.pages,
      interactions: this.interactions, security: [], parity_checks: this.parity, gaps: this.gaps,
      open_questions: this.openQuestions.filter((q, i, l) => l.findIndex((x) => x.question === q.question) === i),
      review_notes: this.notes,
    };
    if (extract) reconcile(s, extract);
    return { summary: s, residue: this.residue };
  }
}

// ------------------------------------------------------------------ helpers

function visualEnglish(kind, fields) {
  const all = Object.entries(fields).flatMap(([, l]) => l);
  const ms = all.filter((r) => r.startsWith('metric:')).map((m) => `"${m.slice(7)}"`);
  const ds = [...new Set(all.filter((r) => !r.startsWith('metric:')))].map(colName);
  return `${KIND_EN[kind] || kind}${ms.length ? ` of ${ms.join(', ')}` : ''}${ds.length ? ` by ${ds.join(' and ')}` : ''}.`;
}

// every item of 01-read/source-extract.json is tied to a summary item or listed as a gap (as summary/pbimodel.mjs does)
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
