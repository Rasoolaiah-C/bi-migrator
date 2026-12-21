// Metabase (database metadata + questions / models + dashboards) -> Power BI model + report.
//
// Warehouse tables used by questions become import tables (navigation + select / rename to
// the Metabase display names), FK fields become relationships, structured (MBQL) questions
// become visuals whose aggregations are DAX measures (fields reached through an FK are summed
// row by row over the question's source table, as Metabase's SQL join does), custom columns
// become calculated columns, native SQL questions become native-query tables; dashboards
// (tabs, grid, parameters) become pages with slicers.

import fs from 'node:fs';
import path from 'node:path';
import { PbiKit, daxCol, daxTable, daxStr, hid } from '../../../../lib/powerbi/kit.mjs';
import { toDax, TranslationGap } from '../../../../lib/powerbi/sqlexpr.mjs';
import { addQueryTable } from '../../../../lib/powerbi/sqlreport.mjs';
import { normalizeCard, normalizeClause } from '../../../../../skills/read/read-metabase/scripts/lib/pmbql-normalize.mjs';

const TYPE = (bt) => {
  const t = String(bt || '').replace('type/', '');
  if (/^(Integer|BigInteger)$/.test(t)) return 'int64';
  if (/^(Float|Decimal|Number)$/.test(t)) return 'double';
  if (/(Date|Time)/.test(t)) return 'dateTime';
  if (t === 'Boolean') return 'boolean';
  return 'string';
};
const ENGINE = { snowflake: 'snowflake', postgres: 'postgres', redshift: 'redshift', bigquery: 'bigquery', 'bigquery-cloud-sdk': 'bigquery', mysql: 'mysql', sqlserver: 'sqlserver', databricks: 'databricks', oracle: 'oracle', sparksql: 'databricks' };
const DISPLAY = { line: 'line', area: 'area', bar: 'column', row: 'bar', combo: 'combo', pie: 'pie', scalar: 'card', smartscalar: 'card', progress: 'gauge', gauge: 'gauge', table: 'table', object: 'table', pivot: 'matrix', scatter: 'scatter', funnel: 'funnel', waterfall: 'waterfall', map: 'map' };
const UNIT = {
  day: ['Day', 'dateTime', (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c}))`],
  week: ['Week', 'dateTime', (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c})) - WEEKDAY(${c}, 1) + 1`],
  month: ['Month', 'dateTime', (c) => `DATE(YEAR(${c}), MONTH(${c}), 1)`],
  quarter: ['Quarter', 'dateTime', (c) => `DATE(YEAR(${c}), (QUARTER(${c}) - 1) * 3 + 1, 1)`],
  year: ['Year', 'dateTime', (c) => `DATE(YEAR(${c}), 1, 1)`],
  'month-of-year': ['Month of Year', 'int64', (c) => `MONTH(${c})`],
  'quarter-of-year': ['Quarter of Year', 'int64', (c) => `QUARTER(${c})`],
  'day-of-week': ['Day of Week', 'int64', (c) => `WEEKDAY(${c}, 1)`],
  'hour-of-day': ['Hour of Day', 'int64', (c) => `HOUR(${c})`],
  'day-of-month': ['Day of Month', 'int64', (c) => `DAY(${c})`],
};
const AGGN = { sum: 'Sum of', avg: 'Average of', min: 'Min of', max: 'Max of', distinct: 'Distinct values of', median: 'Median of', stddev: 'Standard deviation of', count: 'Count of' };

// ------------------------------------------------------------------ loading
export function loadMetabase(inputs) {
  const files = inputs.flatMap((p) => { const st = fs.statSync(p); return st.isDirectory() ? fs.readdirSync(p).map((f) => path.join(p, f)) : [p]; });
  const out = { dbs: new Map(), cards: new Map(), dashboards: [] };
  for (const f of files.filter((x) => /\.json$/i.test(x))) {
    let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    for (const x of Array.isArray(j) ? j : [j]) {
      if (x?.tables && x.engine !== undefined) out.dbs.set(x.id, x);
      else if (x?.dashcards || x?.ordered_cards) out.dashboards.push(x);
      else if (x?.dataset_query) out.cards.set(x.id, normalizeCard(x));
    }
  }
  for (const d of out.dashboards) for (const dc of d.dashcards || d.ordered_cards || []) if (dc.card?.dataset_query) { const c = normalizeCard(dc.card); dc.card = c; if (!out.cards.has(c.id)) out.cards.set(c.id, c); }
  return out;
}

// ------------------------------------------------------------------ converter
export class MetabaseConverter {
  constructor(input, { sources = {}, dialect } = {}) {
    this.input = input;
    this.kit = new PbiKit('metabase-to-powerbi');
    this.sources = sources;
    this.dialectOpt = dialect;
    this.fields = new Map(); // field id -> { field, table }
    this.tables = new Map(); // table id -> { table (pbi), cols: Map(fieldId -> col name), meta }
    this.native = new Map(); // card id -> query table
    this.exprCols = new Map();
    this.measureByDax = new Map();
    this.checks = new Map();
    for (const db of input.dbs.values()) for (const t of db.tables || []) for (const f of t.fields || []) this.fields.set(f.id, { field: f, table: t, db });
  }
  warn(m) { this.kit.warn(m); }

  connFor(db) {
    const pick = this.sources[db?.id] || this.sources[db?.name] || this.sources['*'];
    const cls = pick?.class || ENGINE[db?.engine];
    if (!pick) { this.kit.gapOnce(`conn:${db?.id}`, 'connection', `Metabase database ${db?.name || db?.id} (${db?.engine || '?'}): pass --sources with { "${db?.id ?? '*'}": { "class": "${cls || 'snowflake'}", "server": "...", "dbname": "..." } }`); return null; }
    if (!cls) { this.kit.gapOnce(`cls:${db?.id}`, 'connection', `engine ${db?.engine} has no Power Query template`); return null; }
    const conn = { ...pick, class: cls };
    if (!conn.server) { this.kit.gapOnce(`srv:${db?.id}`, 'connection', `database ${db?.name}: no server in --sources`); conn.server = '<server>'; }
    if (!conn.dbname && ['snowflake', 'postgres', 'redshift', 'sqlserver', 'mysql'].includes(cls)) { this.kit.gapOnce(`db:${db?.id}`, 'connection', `database ${db?.name}: add "dbname" to --sources`); conn.dbname = '<DATABASE>'; }
    return conn;
  }

  table(tid) {
    if (this.tables.has(tid)) return this.tables.get(tid);
    let meta; let db;
    for (const d of this.input.dbs.values()) { const t = (d.tables || []).find((x) => x.id === tid); if (t) { meta = t; db = d; break; } }
    if (!meta) throw new TranslationGap(`table ${tid} is not in metadata.json (export /api/database/:id/metadata)`);
    const conn = this.connFor(db);
    const rel = { kind: 'table', database: conn?.dbname, schema: meta.schema, table: meta.name };
    const t = this.kit.addTable({ name: meta.display_name || meta.name, conn, rel, description: meta.description });
    const rec = { tid, table: t.name, cols: new Map(), meta, db };
    this.tables.set(tid, rec);
    const sel = [];
    for (const f of meta.fields || []) {
      if (f.visibility_type === 'sensitive' || f.visibility_type === 'retired') continue;
      const n = this.kit.addColumn(t.name, { name: f.display_name || f.name, dataType: TYPE(f.effective_type || f.base_type), sourceColumn: f.name, hidden: f.visibility_type === 'hidden' || f.semantic_type === 'type/FK' || f.semantic_type === 'type/PK' ? undefined : undefined });
      rec.cols.set(f.id, n);
      sel.push([f.name, f.name]);
    }
    if (conn) t.m = selectM(this.pm, conn, rel, sel.map(([p]) => p));
    // relationships to / from already-converted tables
    for (const f of meta.fields || []) if (f.fk_target_field_id && this.fields.has(f.fk_target_field_id)) this.fkLater(f);
    for (const other of this.tables.values()) for (const f of other.meta.fields || []) if (f.fk_target_field_id && this.fields.get(f.fk_target_field_id)?.table.id === tid) this.fkLater(f);
    return rec;
  }

  fkLater(f) {
    const tgt = this.fields.get(f.fk_target_field_id);
    const a = this.tables.get(f.table_id); const b = this.tables.get(tgt.table.id);
    if (!a || !b) return;
    this.kit.addRelationship({ from: [a.table, a.cols.get(f.id)], to: [b.table, b.cols.get(tgt.field.id)] });
  }

  // ["field", id, opts] -> column binding (FK-joined fields included)
  fieldCol(ref, srcTid) {
    const [, id, opts] = ref;
    if (typeof id !== 'number') throw new TranslationGap(`field by name ${id} (from a nested / native source)`);
    const info = this.fields.get(id);
    if (!info) throw new TranslationGap(`field ${id} not in metadata`);
    const t = this.table(info.table.id);
    if (opts?.['source-field']) this.table(this.fields.get(opts['source-field'])?.table.id ?? srcTid);
    if (opts?.binning) throw new TranslationGap('numeric binning (add a bin column in Power BI)');
    let col = t.cols.get(id);
    let type = TYPE(info.field.effective_type || info.field.base_type);
    let derivation;
    const unit = opts?.['temporal-unit'];
    if (unit && unit !== 'default' && unit !== 'minute') {
      const u = UNIT[unit];
      if (!u) throw new TranslationGap(`temporal unit ${unit}`);
      const key = `${t.table}|${col}|${unit}`;
      if (!this.exprCols.has(key)) { const c = daxCol(t.table, col); this.exprCols.set(key, this.kit.addCalcColumn(t.table, { name: `${col}: ${u[0]}`, dax: `IF(ISBLANK(${c}), BLANK(), ${u[2](c)})`, dataType: u[1], format: u[1] === 'dateTime' ? (unit === 'month' ? 'mmmm yyyy' : 'yyyy-mm-dd') : '0' })); }
      col = this.exprCols.get(key); type = u[1]; derivation = unit;
    }
    return { kind: 'column', table: t.table, column: col, type, derivation, fieldName: info.field.name, display: info.field.display_name || info.field.name };
  }

  // MBQL expression -> sqlexpr AST
  mbqlAst(x, q) {
    if (x === null) return { t: 'null' };
    if (typeof x === 'number') return { t: 'num', v: x };
    if (typeof x === 'string') return { t: 'str', v: x };
    if (typeof x === 'boolean') return { t: 'bool', v: x };
    if (!Array.isArray(x)) throw new TranslationGap('unsupported expression');
    const [op, ...a] = x;
    const A = (k) => this.mbqlAst(a[k], q);
    if (op === 'field') return { t: 'ref', name: JSON.stringify(x), mb: x };
    if (op === 'expression') { const e = q.expressions?.[a[0]]; if (!e) throw new TranslationGap(`unknown custom column ${a[0]}`); return { t: 'paren', a: this.mbqlAst(e, q) }; }
    if (['+', '-', '*', '/'].includes(op)) return a.slice(1).reduce((acc, _, k) => ({ t: 'bin', op, a: acc, b: this.mbqlAst(a[k + 1], q) }), A(0));
    if (['=', '!=', '<', '<=', '>', '>='].includes(op)) {
      if (op === '=' && a.length > 2) return { t: 'in', a: A(0), list: a.slice(1).map((y) => this.mbqlAst(y, q)) };
      if (op === '!=' && a.length > 2) return { t: 'in', a: A(0), list: a.slice(1).map((y) => this.mbqlAst(y, q)), not: true };
      return { t: 'bin', op: op === '!=' ? '<>' : op, a: A(0), b: A(1) };
    }
    if (op === 'and' || op === 'or') return a.slice(1).reduce((acc, _, k) => ({ t: 'bin', op: op.toUpperCase(), a: acc, b: this.mbqlAst(a[k + 1], q) }), A(0));
    if (op === 'not') return { t: 'un', op: 'NOT', a: A(0) };
    if (op === 'is-null') return { t: 'isnull', a: A(0) };
    if (op === 'not-null') return { t: 'isnull', a: A(0), not: true };
    if (op === 'between') return { t: 'between', a: A(0), lo: A(1), hi: A(2) };
    if (op === 'case') {
      const [pairs, opts] = a;
      return { t: 'case', whens: pairs.map(([c, v]) => [this.mbqlAst(c, q), this.mbqlAst(v, q)]), else: opts?.default !== undefined ? this.mbqlAst(opts.default, q) : null };
    }
    const FN = { coalesce: 'COALESCE', concat: 'CONCAT', upper: 'UPPER', lower: 'LOWER', trim: 'TRIM', length: 'LENGTH', substring: 'SUBSTRING', replace: 'REPLACE', abs: 'ABS', round: 'ROUND', ceil: 'CEIL', floor: 'FLOOR', sqrt: 'SQRT', power: 'POWER', exp: 'EXP', log: 'LN', 'get-year': 'YEAR', 'get-month': 'MONTH', 'get-day': 'DAY', 'get-quarter': 'QUARTER', 'get-hour': 'HOUR', now: 'NOW', date: 'DATE' };
    if (FN[op]) return { t: 'call', fn: FN[op], args: a.map((y, k) => this.mbqlAst(y, q)) };
    if (op === 'datetime-diff') return { t: 'call', fn: 'DATEDIFF', args: [{ t: 'str', v: a[2] }, A(0), A(1)] };
    if (op === 'datetime-add') return { t: 'call', fn: 'DATEADD', args: [{ t: 'str', v: a[2] }, A(1), A(0)] };
    if (op === 'contains' || op === 'starts-with' || op === 'ends-with') {
      if (a[2]?.['case-sensitive'] === false) this.warn(`${op}: case-insensitive option — DAX CONTAINSSTRING is case-insensitive`);
      return { t: 'call', fn: { contains: 'CONTAINS', 'starts-with': 'STARTSWITH', 'ends-with': 'ENDSWITH' }[op], args: [A(0), A(1)] };
    }
    throw new TranslationGap(`expression ${op}`);
  }

  ctx(q, srcTable, mode) {
    return {
      mode, home: srcTable, dialect: this.dialectOpt || 'snowflake',
      warn: (w) => this.warn(w),
      reaches: (x, y) => this.kit.reaches(x, y),
      pickHome: () => srcTable,
      resolve: (n) => { if (!n.mb) return null; const b = this.fieldCol(n.mb, q['source-table']); return { kind: 'column', table: b.table, column: b.column, type: b.type === 'string' ? 'str' : b.type === 'dateTime' ? 'date' : 'num' }; },
    };
  }

  // ["expression", name] -> calculated column in the source table
  exprColumn(q, name, src) {
    const key = `${src.table}|expr|${name}`;
    if (!this.exprCols.has(key)) {
      const r = toDax(this.mbqlAst(q.expressions[name], q), this.ctx(q, src.table, 'row'));
      this.exprCols.set(key, this.kit.addCalcColumn(src.table, { name, dax: r.dax, dataType: r.type === 'str' ? 'string' : r.type === 'date' ? 'dateTime' : r.type === 'bool' ? 'boolean' : 'double' }));
    }
    return { kind: 'column', table: src.table, column: this.exprCols.get(key), type: 'double' };
  }

  dimOf(ref, q, src) {
    if (ref[0] === 'expression') return this.exprColumn(q, ref[1], src);
    if (ref[0] === 'field') return this.fieldCol(ref, q['source-table']);
    throw new TranslationGap(`breakout ${ref[0]}`);
  }

  measureName(base, dax, table) {
    if (this.measureByDax.has(dax)) return this.measureByDax.get(dax);
    const name = this.kit.measureNames.has(base.toLowerCase()) ? `${base} (${table})` : base;
    const m = this.kit.addMeasure(table, { name, dax });
    this.measureByDax.set(dax, m);
    return m;
  }

  aggregation(ag, q, src, display) {
    let [op, ...a] = ag;
    let named = null;
    if (op === 'aggregation-options') { named = a[1]?.['display-name'] || a[1]?.name; [op, ...a] = a[0]; }
    const T = daxTable(src.table);
    const valueOf = (ref) => {
      if (ref[0] === 'expression') { const c = this.exprColumn(q, ref[1], src); return { col: daxCol(c.table, c.column), table: c.table, label: ref[1] }; }
      const b = this.fieldCol(ref, q['source-table']);
      return { col: daxCol(b.table, b.column), table: b.table, label: b.display };
    };
    const agg = (fn, fnx, ref) => {
      const v = valueOf(ref);
      return v.table === src.table ? `${fn}(${v.col})` : `${fnx}(${T}, RELATED(${v.col}))`;
    };
    const pred = (p) => toDax(this.mbqlAst(p, q), this.ctx(q, src.table, 'row')).dax;
    let dax; let base;
    switch (op) {
      case 'count': dax = a[0] ? agg('COUNT', 'COUNTX', a[0]) : `COUNTROWS(${T})`; base = a[0] ? `Count of ${valueOf(a[0]).label}` : 'Count'; break;
      case 'sum': case 'avg': case 'min': case 'max': case 'median': case 'stddev': {
        const F = { sum: ['SUM', 'SUMX'], avg: ['AVERAGE', 'AVERAGEX'], min: ['MIN', 'MINX'], max: ['MAX', 'MAXX'], median: ['MEDIAN', 'MEDIANX'], stddev: ['STDEV.P', 'STDEVX.P'] }[op];
        dax = agg(F[0], F[1], a[0]); base = `${AGGN[op]} ${valueOf(a[0]).label}`; break;
      }
      case 'distinct': { const v = valueOf(a[0]); dax = v.table === src.table ? `DISTINCTCOUNTNOBLANK(${v.col})` : `COUNTROWS(FILTER(DISTINCT(SELECTCOLUMNS(${T}, "v", RELATED(${v.col}))), NOT ISBLANK([v])))`; base = `Distinct values of ${v.label}`; break; }
      case 'count-where': dax = `CALCULATE(COUNTROWS(${T}), FILTER(${T}, ${pred(a[0])}))`; base = 'Count where'; break;
      case 'sum-where': { const v = valueOf(a[0]); dax = `SUMX(FILTER(${T}, ${pred(a[1])}), ${v.table === src.table ? v.col : `RELATED(${v.col})`})`; base = `Sum of ${v.label} where`; break; }
      case 'share': dax = `DIVIDE(COUNTROWS(FILTER(${T}, ${pred(a[0])})), COUNTROWS(${T}))`; base = 'Share'; break;
      case 'cum-sum': case 'cum-count': throw new TranslationGap(`${op} (running total) — add a visual calculation in Power BI`);
      case 'metric': case 'measure': throw new TranslationGap('saved metric reference');
      default: throw new TranslationGap(`aggregation ${op}`);
    }
    const name = named || display || base;
    return { kind: 'measure', table: src.table, measure: this.measureName(name, dax, src.table), label: display || named || base };
  }

  // card -> visual spec (structured) or native table visual
  card(card, page, pos, title) {
    const dq = card.dataset_query || {};
    if (dq.type === 'native') return this.nativeCard(card, page, pos, title);
    let q = dq.query || {};
    if (typeof q['source-table'] === 'string') q = this.viaModel(q);
    if (q['source-query']) throw new TranslationGap('multi-stage question (source-query) — rebuild as one question or a native query');
    if (typeof q['source-table'] === 'string') throw new TranslationGap(`question based on another question / model (${q['source-table']}) — convert the base question first`);
    const src = this.table(q['source-table']);
    for (const j of q.joins || []) this.join(j, q);
    const rm = card.result_metadata || [];
    const dims = (q.breakout || []).map((b, k) => { const d = this.dimOf(b, q, src); const md = rm[k]; return { ...d, label: md?.display_name || d.display || d.column, sourceField: md?.name }; });
    const meas = (q.aggregation || []).map((ag, k) => { const md = rm.find((r) => JSON.stringify(r.field_ref) === JSON.stringify(['aggregation', k])); const m = this.aggregation(ag, q, src, md?.display_name); return { ...m, sourceField: md?.name }; });
    const filters = [];
    if (q.filter) for (const f of flatAnd(q.filter)) {
      const vf = this.filterOf(f, q);
      if (vf === undefined) this.kit.gap('visual', `filter ${JSON.stringify(f).slice(0, 120)} not converted (relative dates / text matching / OR)`, { page: page.name, title });
      else if (vf) filters.push(vf);
    }
    if (q.limit) this.warn(`${title}: row limit ${q.limit} not applied (add a Top N filter)`);
    if (!q.aggregation?.length && !q.breakout?.length) {
      // raw rows: every field of the table (+ custom columns)
      const cols = [...src.cols.values()].map((c) => ({ kind: 'column', table: src.table, column: c, label: c }));
      for (const e of Object.keys(q.expressions || {})) cols.push({ ...this.exprColumn(q, e, src), label: e });
      return { kind: 'table', category: cols, filters };
    }
    return { dims, meas, filters, display: card.display, viz: card.visualization_settings || {} };
  }

  // question on a model (source-table "card__N"): merge the model's query in, map name refs
  viaModel(q) {
    const id = Number(String(q['source-table']).replace('card__', ''));
    const model = this.input.cards.get(id);
    const mq = model?.dataset_query?.type === 'query' ? model.dataset_query.query : null;
    if (!mq || mq.aggregation?.length || mq.breakout?.length || mq['source-query'] || typeof mq['source-table'] !== 'number') throw new TranslationGap(`question based on ${model ? `'${model.name}'` : q['source-table']}, which is not a plain table model — convert the base question first`);
    const exprs = { ...(mq.expressions || {}), ...(q.expressions || {}) };
    const tables = [mq['source-table'], ...(mq.joins || []).map((j) => j['source-table'])];
    const byName = (name) => {
      if (exprs[name]) return ['expression', name];
      for (const tid of tables) for (const [fid, info] of this.fields) if (info.table.id === tid && (info.field.name === name || info.field.display_name === name)) return ['field', fid, null];
      throw new TranslationGap(`model column ${name} not found`);
    };
    const remap = (x) => {
      if (!Array.isArray(x)) return x;
      if (x[0] === 'field' && typeof x[1] === 'string') return byName(x[1]);
      return x.map(remap);
    };
    const filter = [mq.filter, remap(q.filter)].filter(Boolean);
    this.warn(`question on model '${model.name}': the model's source, joins and custom columns are merged into it`);
    return { ...remap(q), 'source-table': mq['source-table'], joins: [...(mq.joins || []), ...remap(q.joins || [])], expressions: { ...(mq.expressions || {}), ...remap(q.expressions || {}) }, filter: filter.length > 1 ? ['and', ...filter] : filter[0] };
  }

  join(j, q) {
    if (typeof j['source-table'] !== 'number') throw new TranslationGap('join to a question / model');
    this.table(j['source-table']);
    const c = j.condition;
    if (!c || c[0] !== '=' || c[1]?.[0] !== 'field' || c[2]?.[0] !== 'field') throw new TranslationGap('join condition other than field = field');
    const a = this.fieldCol(c[1], q['source-table']); const b = this.fieldCol(c[2], q['source-table']);
    const fa = this.fields.get(c[1][1]).field; const fb = this.fields.get(c[2][1]).field;
    const oneSide = fb.semantic_type === 'type/PK' || fa.semantic_type !== 'type/PK';
    const [from, to] = oneSide ? [a, b] : [b, a];
    this.kit.addRelationship({ from: [from.table, from.column], to: [to.table, to.column] });
    if (j.strategy && j.strategy !== 'left-join') this.warn(`join ${j.alias}: ${j.strategy} -> Power BI relationship (left-join behaviour)`);
  }

  filterOf(f, q) {
    const [op, ref, ...vals] = f;
    if (!Array.isArray(ref) || ref[0] !== 'field') return undefined;
    let b; try { b = this.fieldCol(ref, q['source-table']); } catch { return undefined; }
    const dataType = b.type;
    if (op === '=') return { binding: b, include: vals.map(String), dataType };
    if (op === '!=') return { binding: b, exclude: vals.map(String), dataType };
    if (op === 'not-null') return { binding: b, notBlank: true };
    if (op === 'between') return { binding: b, range: { min: vals[0], max: vals[1] }, dataType };
    if (op === '>=') return { binding: b, range: { min: vals[0] }, dataType };
    if (op === '<=') return { binding: b, range: { max: vals[0] }, dataType };
    if (op === '<') return { binding: b, range: { max: vals[0], maxExclusive: true }, dataType };
    if (op === 'time-interval') {
      // ["time-interval", field, n, unit, {include-current}]: n < 0 = the previous |n| units
      // (today's unit excluded unless include-current), "current" / 0 = this unit, n > 0 = the next n
      const [n, unitRaw, opts] = vals; const unit = { day: 'day', week: 'week', month: 'month', year: 'year' }[String(unitRaw || 'day')];
      if (!unit) return undefined;
      const inc = !!(opts && opts['include-current']);
      let win;
      if (n === 'current' || n === 0) win = [0, 0];
      else if (typeof n === 'number' && n < 0) win = [n, inc ? 0 : -1];
      else if (typeof n === 'number') win = [inc ? 0 : 1, n];
      else return undefined;
      return { binding: b, relativeDate: { unit, first: win[0], last: win[1] }, dataType: 'dateTime' };
    }
    return undefined;
  }

  nativeCard(card, page, pos, title) {
    if (!this.native.has(card.id)) {
      const nq = card.dataset_query.native || {};
      let sql = String(nq.query || '');
      const tags = nq['template-tags'] || {};
      for (const [n, t] of Object.entries(tags)) {
        if (n.startsWith('#') || t.type === 'card') throw new TranslationGap(`native query references question ${n} — inline its SQL`);
        if (t.type === 'snippet') throw new TranslationGap(`SQL snippet ${n} — inline it`);
        if (t.type === 'dimension') { sql = sql.replace(new RegExp(`\\{\\{\\s*${escRe(n)}\\s*\\}\\}`, 'g'), '1 = 1'); this.warn(`${title}: field filter {{${n}}} has no value in the import (= no filter); filter the visual instead`); continue; }
        const v = t.default;
        const opt = new RegExp(`\\[\\[([^\\]]*\\{\\{\\s*${escRe(n)}\\s*\\}\\}[^\\]]*)\\]\\]`, 'g');
        if (v === undefined || v === null) {
          if (opt.test(sql)) { sql = sql.replace(opt, ''); continue; }
          throw new TranslationGap(`variable {{${n}}} has no default`);
        }
        sql = sql.replace(opt, '$1');
        sql = sql.replace(new RegExp(`\\{\\{\\s*${escRe(n)}\\s*\\}\\}`, 'g'), t.type === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
        this.warn(`${title}: variable {{${n}}} replaced with its default ${JSON.stringify(v)}`);
      }
      sql = sql.replace(/\[\[|\]\]/g, '');
      const db = this.input.dbs.get(card.dataset_query.database) || { id: card.dataset_query.database, engine: card.dataset_query.engine };
      const rm = card.result_metadata || [];
      if (!rm.length) throw new TranslationGap('native question without result_metadata (run it once in Metabase, then export)');
      const t = addQueryTable(this.kit, { name: card.name || `Question ${card.id}`, conn: this.connFor(db), sql: sql.replace(/;\s*$/, ''), columns: rm.map((c) => ({ name: c.name, label: c.display_name || c.name, dataType: TYPE(c.effective_type || c.base_type) })) });
      this.native.set(card.id, { ...t, rm });
    }
    const t = this.native.get(card.id);
    const viz = card.visualization_settings || {};
    const isNum = (c) => ['int64', 'double'].includes(TYPE(c.effective_type || c.base_type));
    const dimNames = viz['graph.dimensions'] || t.rm.filter((c) => !isNum(c)).map((c) => c.name);
    const metNames = viz['graph.metrics'] || (viz['scalar.field'] ? [viz['scalar.field']] : t.rm.filter(isNum).map((c) => c.name));
    const col = (n) => t.rm.find((c) => c.name === n);
    const dims = dimNames.map(col).filter(Boolean).map((c) => ({ kind: 'column', table: t.table, column: t.cols.get(c.name), label: c.display_name || c.name, sourceField: c.name }));
    const meas = metNames.map(col).filter(Boolean).map((c) => {
      const m = this.measureName(`Sum of ${c.display_name || c.name}`, `SUM(${daxCol(t.table, t.cols.get(c.name))})`, t.table);
      return { kind: 'measure', table: t.table, measure: m, label: c.display_name || c.name, sourceField: c.name };
    });
    return { dims, meas, filters: [], display: card.display, viz, native: true };
  }

  visualSpec(spec, title, pos, sourceId) {
    if (spec.kind === 'table') return { ...spec, title, position: pos, sourceId };
    let kind = DISPLAY[spec.display] || 'table';
    if (!DISPLAY[spec.display]) this.warn(`${title}: display ${spec.display} -> table`);
    const { dims, meas } = spec;
    const out = { title, filters: spec.filters, position: pos, sourceId, kind };
    if (kind === 'card' || kind === 'gauge') out.values = meas.slice(0, 1);
    else if (kind === 'table') { out.category = dims; out.values = meas; }
    else if (kind === 'matrix') { out.rows = dims.slice(0, 1); out.columns = dims.slice(1); out.values = meas; }
    else if (kind === 'scatter') { out.details = dims.slice(1); out.category = dims.slice(0, 1); out.x = meas.slice(0, 1); out.y = meas.slice(1, 2); }
    else if (kind === 'combo') { out.category = dims.slice(0, 1); out.y = meas.slice(0, 1); out.y2 = meas.slice(1); out.values = meas; }
    else { out.category = dims.slice(0, 1); out.series = dims.slice(1, 2); out.values = meas; out.stacked = !!spec.viz?.['stackable.stack_type']; out.percent = spec.viz?.['stackable.stack_type'] === 'normalized'; }
    if (['column', 'bar', 'line', 'area'].includes(kind) && dims.length > 2) this.warn(`${title}: more than two breakouts — extra ones dropped from the chart (kept in parity)`);
    return out;
  }

  addCard(page, card, pos) {
    const title = card.name || '';
    try {
      const spec = this.card(card, page, pos, title);
      const v = this.kit.visual(page, this.visualSpec(spec, title, pos, String(card.id)));
      if (v) this.checks.set(v.id, { card: card.id, name: card.name });
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      this.kit.gap('visual', e.message, { page: page.name, title });
    }
  }

  build() {
    const onDash = new Set();
    for (const d of this.input.dashboards) {
      const tabs = d.tabs?.length ? d.tabs : [{ id: null, name: d.name }];
      const pages = new Map(tabs.map((t) => [t.id, this.kit.page(tabs.length > 1 ? `${d.name} - ${t.name}` : d.name, { id: hid('page', d.id, t.id) })]));
      const slicerFor = new Map();
      for (const dc of d.dashcards || d.ordered_cards || []) {
        const page = pages.get(dc.dashboard_tab_id ?? null) || [...pages.values()][0];
        const pos = PbiKit.grid({ row: dc.row || 0, col: dc.col || 0, width: dc.size_x || 6, height: dc.size_y || 4 }, { cols: 24, rowH: 50 });
        pos.y += 70;
        const vz = dc.visualization_settings || {};
        if (!dc.card_id && (vz.virtual_card || vz.text)) { this.kit.visual(page, { kind: 'text', title: '', text: String(vz.text || '').replace(/[#*_`>]/g, '').trim(), position: pos }); continue; }
        const card = this.input.cards.get(dc.card_id) || dc.card;
        if (!card) { this.kit.gap('visual', `card ${dc.card_id} not in the export`, { page: page.name }); continue; }
        onDash.add(card.id);
        this.addCard(page, card, pos);
        for (const pm of dc.parameter_mappings || []) {
          const t = Array.isArray(pm.target) ? normalizeClause(pm.target) : pm.target;
          if (t?.[0] !== 'dimension') continue;
          let fieldRef = t[1]?.[0] === 'field' ? t[1] : null;
          if (t[1]?.[0] === 'template-tag') {
            // a native question's FIELD FILTER tag slices the field it is bound to
            const tag = card.dataset_query?.native?.['template-tags']?.[t[1][1]];
            if (tag?.dimension?.[0] === 'field') fieldRef = normalizeClause(tag.dimension);
            else { this.kit.gap('visual', `dashboard filter ${pm.parameter_id} drives the native variable {{${t[1][1]}}} of '${card.name}' — not a field filter, so no slicer can replace it`, { page: page.name }); continue; }
          }
          if (!fieldRef) continue;
          const key = `${page.id}|${pm.parameter_id}`;
          if (slicerFor.has(key)) continue;
          try { slicerFor.set(key, { page, b: this.fieldCol(fieldRef, null), param: (d.parameters || []).find((p) => p.id === pm.parameter_id) }); } catch (e) { this.kit.gap('visual', `dashboard filter ${pm.parameter_id}: ${e.message}`, { page: page.name }); }
        }
      }
      for (const p of d.parameters || []) {
        const used = [...slicerFor.values()].some((s) => s.param?.id === p.id);
        if (!used) this.kit.gap('visual', `dashboard filter '${p.name}' is not wired to a field Power BI can slice (native field filters / unmapped)`, { page: d.name });
        if (p.default !== undefined && p.default !== null) this.warn(`${d.name}: filter '${p.name}' default ${JSON.stringify(p.default)} — set the slicer after the first refresh (parity runs the questions without dashboard filters)`);
      }
      const perPage = new Map();
      for (const s of slicerFor.values()) {
        const k = perPage.get(s.page.id) || 0; perPage.set(s.page.id, k + 1);
        this.kit.visual(s.page, { kind: 'slicer', title: s.param?.name || s.b.display, category: [{ ...s.b, label: s.param?.name }], dropdown: s.b.type !== 'dateTime', position: { x: 4 + k * 318, y: 4, width: 310, height: 62 } });
      }
    }
    const loose = [...this.input.cards.values()].filter((c) => !onDash.has(c.id) && c.type !== 'model');
    if (loose.length) {
      const page = this.kit.page('Questions', { id: hid('page', 'questions') });
      for (const c of loose) this.addCard(page, c, null);
    }
    for (const c of this.input.cards.values()) if (c.type === 'model') this.warn(`model '${c.name}' -> its tables, joins and custom columns are converted where questions use them; the model itself is not a table`);
    return this;
  }

  result(name) {
    const res = this.kit.result(name, { cards: this.input.cards.size, dashboards: this.input.dashboards.length });
    for (const v of res.parityPlan) v.metabase = this.checks.get(v.visualId);
    return res;
  }
}

function flatAnd(f) { return f[0] === 'and' ? f.slice(1).flatMap(flatAnd) : [f]; }
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function selectM(pm, conn, rel, cols) {
  const base = pm.partitionM(conn, rel);
  if (!base.ok) return undefined;
  const lines = [...base.expression];
  const body = lines.slice(1, lines.lastIndexOf('in'));
  body[body.length - 1] = body[body.length - 1].replace(/,?$/, ',');
  const q = (s) => `"${String(s).replace(/"/g, '""')}"`;
  return ['let', ...body, `    Selected = Table.SelectColumns(Data, {${cols.map(q).join(', ')}})`, 'in', '    Selected'];
}

export async function convertMetabase(inputs, opts = {}) {
  const input = loadMetabase(inputs.map((p) => path.resolve(p)));
  const conv = new MetabaseConverter(input, opts);
  conv.pm = await import('../../../../lib/powerbi/mquery.mjs');
  conv.build();
  const name = opts.name || input.dashboards[0]?.name || 'Metabase Migration';
  return { ...conv.result(name), input, conv };
}

export { daxStr };
