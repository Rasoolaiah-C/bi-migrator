// bi-summary.json -> Streamlit app (write-streamlit's appgen), deterministically.
//
// Streamlit has no semantic layer: every visual becomes one warehouse query. The neutral formulas are
// already SQL (backends/streamlit/sql.mjs re-binds them to the warehouse's dialect); what this file adds
// is the evaluation context a BI tool gives a metric, spelled out in SQL:
//
//   * every aggregate runs in a "group": one GROUP BY over the visual's fields, rooted at the metric's
//     home table, LEFT JOINed many-to-one to the tables it reads (ATA powerbi-to-streamlit's approach);
//     a field the home table doesn't reach doesn't split the metric (it repeats, as in Power BI);
//   * metric filters go to the group's WHERE; ignore_filters_on / grain fixed / exclude drop the
//     visual's fields and sidebar filters the metric ignores; grain include runs an inner GROUP BY at the
//     finer grain; filter_tables counts the home rows related to the filter table (SELECT DISTINCT);
//   * prior_year / prior_period shift the date (the visual's date fields and fixed date conditions read
//     DATEADD(+n, date)); ytd / qtd / mtd and every window type are SQL window functions over the result;
//   * groups are joined back on the visual's fields (a spine of every group's rows, LEFT JOINed),
//     so a row shows when any metric has a value, as in a BI tool.
//
// Sidebar filters (appgen's {where:<group>} slots) reach a group only when its root reaches the field.
// Anything without an exact SQL form is a gap: the metric is left off the visual, never approximated.
//
//   const { res, items } = summaryToStreamlit(summary, { name, connections, dialect });

import { DIALECTS, dialectFor, valuesSql, rangeSql } from '../../../write/write-streamlit/scripts/lib/streamlit/sqlgen.mjs';
import { generateApp, slug, layoutRows } from '../../../write/write-streamlit/scripts/lib/streamlit/appgen.mjs';
import { parseSql, refsOf } from '../../../write/write-powerbi/scripts/lib/powerbi/sqlexpr.mjs';
import { parseM } from '../../vendor/ata-powerbi/mparse.mjs';
import { REF } from '../../core/validate.mjs';
import { render, aggSql, countsRows, isAgg, TranslationGap } from './sql.mjs';
import { d3Format } from './vendor/ata-convert.mjs';
import { withSqlParams } from '../../core/sqlparams.mjs';

const TY = { text: 'str', number: 'num', integer: 'int', date: 'date', timestamp: 'ts', boolean: 'bool' };
const PARAM_TYPE = { text: 'string', number: 'real', integer: 'integer', date: 'date', boolean: 'boolean' };
const parse = (t) => parseSql(t, { refs: [REF] });
const gap = (m) => { throw new TranslationGap(m); };
const isGap = (e) => e instanceof TranslationGap;
const KIND_TO_CLASS = { sqlserver: 'sqlserver', snowflake: 'snowflake', postgres: 'postgres', oracle: 'oracle', databricks: 'databricks', mysql: 'mysql', redshift: 'redshift', bigquery: 'bigquery', teradata: 'teradata' };
const T = (s) => `\u0001${s}\u0001`; // a placeholder for a group column / visual field in an outer expression

function summaryToStreamlitUnbound(summary, { name, connections, dialect } = {}) {
  return new Build(summary, { name, connections, dialect }).run();
}

class Build {
  constructor(s, opts) {
    this.s = s; this.opts = opts;
    this.items = []; this.gaps = []; this.warnings = [];
    this.spec = { params: {}, filters: {}, elements: {}, pages: [] };
    this.usedIds = new Set();
    this.tables = new Map(); this.calcs = new Map(); this.calcByName = new Map(); this.metrics = new Map();
    this.rels = []; this.params = new Map(); this.sidebar = new Map(); this.parity = [];
    this.lk = 0;
  }

  item(id, kind, status, target_name, target_expression, note) { this.items.push({ id, kind, status, target_name, ...(target_expression ? { target_expression } : {}), ...(note ? { note } : {}) }); }
  gap(kind, detail, extra = {}) { this.gaps.push({ kind, detail, ...extra }); }
  warn(w) { if (!this.warnings.includes(w)) this.warnings.push(w); }
  id(prefix, base) { let n = `${prefix}_${slug(base, 32)}`; let i = 2; while (this.usedIds.has(n)) n = `${prefix}_${slug(base, 32)}_${i++}`; this.usedIds.add(n); return n; }

  run() {
    const s = this.s;
    this.dataSources = new Map((s.data_sources || []).map((d) => [d.id, withConnection(d, this.opts.connections?.[d.id])]));
    this.pickDialect();
    this.buildTables();
    this.buildRelationships();
    for (const c of s.calculated_fields || []) { this.calcs.set(`${c.table}.${c.name}`, c); if (!this.calcByName.has(c.name)) this.calcByName.set(c.name, c); }
    for (const m of s.metrics || []) this.metrics.set(m.name, m);
    this.buildParams();
    this.checkCalcs();
    this.checkMetrics();
    this.buildFilters();
    for (const p of s.pages || []) this.buildPage(p);
    for (const f of s.filters || []) this.item(f.id, 'filter', f.status || 'built', f.target || 'query WHERE', f.sql, f.note);
    for (const i of s.interactions || []) this.item(i.id || `int:${i.kind}`, 'interaction', 'skipped', '', null, i.kind === 'cross_filter' ? 'Streamlit has no cross-filtering between charts: the sidebar filters every chart of the page' : `${i.kind}: not built in Streamlit`);
    for (const x of s.security || []) {
      this.item(x.id || 'security', 'security', 'skipped', '', null, x.english);
      this.gap('security', `${x.english} Streamlit has no row-level security: enforce it in the warehouse (a row access policy) or filter on st.user in common.py by hand.`);
    }
    for (const t of s.tables) for (const w of t._warn || []) this.warn(w);
    return this.result();
  }

  // ------------------------------------------------------------------ where the data is

  pickDialect() {
    if (this.opts.dialect) { this.D = DIALECTS[this.opts.dialect]; if (!this.D) throw new Error(`unknown dialect ${this.opts.dialect}`); return; }
    const classes = [];
    for (const d of this.dataSources.values()) classes.push(d.connection?.class || d.type);
    for (const t of this.s.tables) for (const st of t.physical?.load || []) if (st.kind === 'power_query') { const p = parseM(mText(st.m)); if (p.class) classes.push(p.class); } else if (st.connection?.class) classes.push(st.connection.class);
    const known = classes.filter((c) => dialectFor(c));
    this.D = dialectFor(known[0]) || DIALECTS.snowflake;
    if (!known.length) this.warn(`no warehouse connection the app can query was recognized${classes.length ? ` (${[...new Set(classes)].join(', ')})` : ''}: SQL is written for Snowflake; check every query on your warehouse`);
    if (new Set(known.map((c) => dialectFor(c).name)).size > 1) this.warn(`tables read several warehouses (${[...new Set(known)].join(', ')}): the app uses one connection (${this.D.name}); give the others their own st.connection`);
  }

  buildTables() {
    const D = this.D; const used = new Set();
    for (const t of this.s.tables) {
      let alias = `t_${slug(t.name, 24)}`; let i = 2;
      while (used.has(alias)) alias = `t_${slug(t.name, 24)}_${i++}`;
      used.add(alias);
      const warns = []; let ref = null; let why = null; let renames = {};
      try { ({ ref, renames } = this.sourceOf(t, warns)); } catch (e) { if (!isGap(e)) throw e; why = e.message; }
      const cols = new Map(t.columns.map((c) => { const remote = c.physical_name || c.name; return [c.name, { remote: renames[remote] || remote, ty: TY[c.type] || 'str' }]; }));
      // no warehouse source: the queries read a placeholder table named after it, so only the FROM needs repointing
      const stand = why ? D.table(null, null, t.physical?.table || t.name) : null;
      this.tables.set(t.name, { name: t.name, alias, ref: ref || stand, why, cols });
      if (why) {
        this.gap('table', `${t.name}: ${why}. Until then the queries read a placeholder table ${stand}: repoint it in queries.py.`, { table: t.name });
        this.item(t.id, 'table', 'placeholder', `${stand} AS ${alias}`, null, `${why}; the queries read a placeholder table ${stand}`);
        continue;
      }
      for (const w of warns) this.warn(`${t.name}: ${w}`);
      this.item(t.id, 'table', warns.length ? 'adapted' : 'built', `${ref.length > 80 ? 'SQL query' : ref} AS ${alias}`, null, warns.join('; ') || undefined);
    }
    this.sortedTables = [...this.tables.keys()].sort((a, b) => b.length - a.length);
  }

  sourceOf(t, warns) {
    const D = this.D;
    const p = t.physical || {};
    const load = p.load?.length ? p.load : [{ kind: 'warehouse', data_source: t.data_source, relation: p.sql ? { kind: 'sql', sql: p.sql } : { kind: 'table', database: p.database, schema: p.schema, table: p.table } }];
    let renames = {};
    const parts = load.map((st) => {
      if (st.kind === 'inline') return inlineSql(D, st.data);
      if (st.kind === 'power_query') {
        const m = parseM(mText(st.m));
        if (m.kind !== 'table' && m.kind !== 'sql') gap(`Power Query source (${m.detail || m.kind}): land it in the warehouse first, then re-run`);
        if (m.steps.length) warns.push(`Power Query steps not replayed (${m.steps.join(', ')}): add them to the queries' WHERE or a warehouse view if they change the rows`);
        renames = { ...renames, ...m.renames };
        return m.kind === 'table' ? D.table(m.database, m.schema, m.table) : `(\n${m.sql}\n)`;
      }
      if (st.kind === 'warehouse') {
        const r = st.relation || {};
        if (st.filter) warns.push(`load filter on ${st.filter.column || 'a column'} not replayed: add it to the queries' WHERE`);
        if (st.unpivot) gap('the load unpivots columns (CROSSTABLE): build it as a warehouse view first');
        if (r.kind === 'sql' && r.sql) return `(\n${r.sql}\n)`;
        if (!r.table) gap('no warehouse table or SQL for it');
        return D.table(r.database, r.schema, r.table);
      }
      if (st.kind === 'dax_table') gap('a table generated by a DAX expression: build it as a warehouse table or view first');
      if (st.kind === 'file') gap(`a ${st.relation?.format || 'file'} source (${st.relation?.path || st.relation?.filename || ''}): land it in the warehouse first`);
      if (st.kind === 'unreadable') gap(`${st.path} (${st.format}) can only be read by the source tool: land it in the warehouse first`);
      return gap(`load step ${st.kind}`);
    });
    if (parts.length === 1) return { ref: parts[0], renames };
    return { ref: `(\n${parts.map((x, k) => `SELECT * FROM ${x} u${k + 1}`).join('\nUNION ALL\n')}\n)`, renames };
  }

  buildRelationships() {
    for (const r of this.s.relationships || []) {
      const id = `rel:${r.from}->${r.to}`;
      const from = [r.from].flat().map((x) => this.split(x)); const to = [r.to].flat().map((x) => this.split(x));
      if (from.some((x) => !x) || to.some((x) => !x) || from.length !== to.length) { this.item(id, 'relationship', 'skipped', '', null, 'unknown table'); continue; }
      const ft = from[0].table; const tt = to[0].table;
      const missing = [...from, ...to].filter((x) => !this.tables.get(x.table).cols.has(x.column)).map((x) => `${x.table}.${x.column}`);
      if (missing.length) { this.item(id, 'relationship', 'skipped', '', null, `${missing.join(', ')} is not a column of the table`); this.gap('relationship', `relationship ${r.from} -> ${r.to}: ${missing.join(', ')} is not a column of the table`); continue; }
      if (r.active === false) { this.item(id, 'relationship', 'skipped', '', null, 'inactive relationship: not used to join'); this.gap('relationship', `inactive relationship ${r.from} -> ${r.to}: metrics that activate it need their own query`); continue; }
      if (r.cardinality === 'many_to_many') this.warn(`many-to-many relationship ${r.from} -> ${r.to}: joined as many-to-one here; verify totals with parity`);
      this.rels.push({ from: ft, fromCols: from.map((x) => x.column), to: tt, toCols: to.map((x) => x.column) });
      this.item(id, 'relationship', r.cardinality === 'many_to_many' ? 'adapted' : 'built', `${ft} LEFT JOIN ${tt}`);
    }
  }

  split(ref) {
    const t = this.sortedTables.find((n) => ref.startsWith(`${n}.`));
    return t ? { table: t, column: ref.slice(t.length + 1) } : null;
  }

  expanded(t) { const seen = new Set([t]); const q = [t]; while (q.length) { const x = q.shift(); for (const r of this.rels) if (r.from === x && !seen.has(r.to)) { seen.add(r.to); q.push(r.to); } } return seen; }
  reaches(root, t) { return this.expanded(root).has(t); }

  // FROM root LEFT JOIN the tables it reaches many -> one that the query uses
  from(root, used, sfx = '') {
    const prev = new Map([[root, null]]); const q = [root];
    while (q.length) { const x = q.shift(); for (const r of this.rels) if (r.from === x && !prev.has(r.to)) { prev.set(r.to, r); q.push(r.to); } }
    const need = new Set([root]);
    for (const t of used) { if (!prev.has(t)) gap(`${t} is not related many-to-one to ${root}`); for (let x = t; x !== root; x = prev.get(x).from) need.add(x); }
    const tab = (t) => { const x = this.tables.get(t); if (x.why) this.touched?.add(t); return `${x.ref} ${x.alias}${sfx}`; };
    const key = (t, c) => { const col = this.tables.get(t).cols.get(c); if (!col) gap(`relationship key ${t}.${c} is not a column`); return `${this.tables.get(t).alias}${sfx}.${this.D.q(col.remote)}`; };
    const out = [tab(root)];
    for (const t of [...prev.keys()].filter((x) => need.has(x) && x !== root)) {
      const r = prev.get(t);
      out.push(`LEFT JOIN ${tab(t)} ON ${r.fromCols.map((c, k) => `${key(r.from, c)} = ${key(r.to, r.toCols[k])}`).join(' AND ')}`);
    }
    return out.join('\n');
  }

  // ------------------------------------------------------------------ row-level SQL

  resolveRef(name) {
    if (name.startsWith('field:')) { const c = this.calcByName.get(name.slice(6)); if (!c) gap(`unknown calculated field ${name.slice(6)}`); return { calc: c, ref: `${c.table}.${c.name}` }; }
    const c = this.calcs.get(name);
    if (c) return { calc: c, ref: name };
    const sp = this.split(name);
    if (!sp || !this.tables.get(sp.table).cols.has(sp.column)) gap(`unknown field ${name}`);
    return { table: sp.table, column: sp.column, ref: name };
  }

  // base columns a field reads (through calculated fields)
  deps(name, seen = new Set()) {
    const out = new Set();
    let r; try { r = this.resolveRef(name); } catch { return out; }
    if (!r.calc) { out.add(r.ref); return out; }
    if (seen.has(r.ref) || !r.calc.formula) return out;
    seen.add(r.ref);
    for (const x of refsOf(parse(r.calc.formula))) if (x.t === 'ref' && !/^(param|metric|user):/.test(x.name)) for (const d of this.deps(x.name, seen)) out.add(d);
    return out;
  }

  tableOf(name) { const r = this.resolveRef(name); return r.calc ? r.calc.table : r.table; }

  // q = { used: Set, params: Set } collects what a query needs; o = { root, sfx, shift }
  rowCx(q, o) {
    const self = this;
    return {
      D: this.D,
      col: (name) => self.colSql(name, q, o),
      param: (n) => self.paramRef(n, q),
      metric: (n) => self.fixedPerRow(n, q, o),
      lookup: (v, k, keySql) => self.lookup(v, k, keySql),
    };
  }

  colSql(name, q, o) {
    const r = this.resolveRef(name);
    const table = r.calc ? r.calc.table : r.table;
    if (o.root && !this.reaches(o.root, table)) gap(`${name} is not related many-to-one to ${o.root}`);
    let out;
    if (r.calc) {
      const c = r.calc;
      if (!c.formula) gap(`calculated field ${c.name} is unresolved`);
      (q.calcStack ||= []);
      if (q.calcStack.includes(r.ref)) gap(`calculated field ${c.name} refers to itself`);
      q.calcStack.push(r.ref);
      try { const x = render(parse(c.formula), this.rowCx(q, o)); out = { sql: `(${x.pred && !this.D.hasBool ? this.D.boolValue(x.sql) : x.sql})`, ty: TY[c.type] || x.ty }; } finally { q.calcStack.pop(); }
    } else {
      q.used.add(table);
      const col = this.tables.get(table).cols.get(r.column);
      out = { sql: `${this.tables.get(table).alias}${o.sfx || ''}.${this.D.q(col.remote)}`, ty: col.ty };
    }
    if (o.shift && r.ref === o.shift.date) out = { sql: this.D.dateAdd(o.shift.unit, o.shift.n, out.sql), ty: out.ty };
    return out;
  }

  paramRef(name, q) {
    const pid = this.params.get(name);
    if (!pid) gap(`parameter ${name} is not built`);
    q.params?.add(pid);
    return { sql: `{{p:${pid}}}`, ty: 'num' };
  }

  lookup(valueRef, keyRef, keySql) {
    const v = this.split(valueRef); const k = this.split(keyRef);
    if (!v || !k || v.table !== k.table) gap('LOOKUP across tables');
    const t = this.tables.get(v.table); if (t.why) this.touched?.add(v.table);
    const a = `lk${++this.lk}`; const vc = t.cols.get(v.column); const kc = t.cols.get(k.column);
    if (!vc || !kc) gap('LOOKUP of a calculated field');
    return { sql: `(SELECT MAX(${a}.${this.D.q(vc.remote)}) FROM ${t.ref} ${a} WHERE ${a}.${this.D.q(kc.remote)} = ${keySql})`, ty: vc.ty };
  }

  // a calculated field that reads a metric (a fixed level of detail per row): a correlated subquery
  fixedPerRow(name, q, o) {
    const m = this.metrics.get(name);
    if (!m) gap(`unknown metric ${name}`);
    if (!m.formula) gap(`metric ${name} is unresolved`);
    if (m.grain?.type !== 'fixed' || m.window || m.time_intelligence || m.filter_tables?.length) gap(`metric ${name} read per row needs a fixed grain and nothing else`);
    const sfx = `_s${++this.lk}`;
    const root = m.home_table || this.homeOf([m.formula, ...(m.filters || [])]);
    const q2 = { used: new Set([root]), params: q.params };
    const inner = { root, sfx };
    const cx = { ...this.rowCx(q2, inner), metric: (n) => this.inlineMetric(n, q2, inner), agg: (n) => this.aggInline(n, q2, inner) };
    const val = render(parse(m.formula), cx);
    const conds = [...(m.filters || []).map((f) => cond(this.D, render(parse(f), this.rowCx(q2, inner)))),
      ...(m.grain.dimensions || []).map((d) => this.D.nullSafeEq(this.colSql(d, q2, inner).sql, this.colSql(d, q, o).sql))];
    return { sql: `(SELECT ${val.sql} FROM ${this.from(root, q2.used, sfx)}${conds.length ? ` WHERE ${conds.join(' AND ')}` : ''})`, ty: 'num' };
  }

  // a metric with no structure, inlined into an aggregate query
  inlineMetric(name, q, o) {
    const m = this.metrics.get(name);
    if (!m?.formula) gap(`metric ${name} is ${m ? 'unresolved' : 'unknown'}`);
    if ((m.grain && m.grain.type !== 'view') || m.grain?.ignore_filters_on?.length || m.filters?.length || m.window || m.time_intelligence || m.filter_tables?.length) gap(`metric ${name} has its own grain, filters or window here`);
    const r = render(parse(m.formula), { ...this.rowCx(q, o), metric: (n) => this.inlineMetric(n, q, o), agg: (n) => this.aggInline(n, q, o) });
    return { sql: `(${r.sql})`, ty: r.ty };
  }

  aggInline(n, q, o) {
    const p = n.fn === 'PERCENTILE' ? render(n.args[1], this.rowCx(q, o)).sql : undefined;
    if (countsRows(n)) return { sql: 'COUNT(*)', ty: 'int' };
    if (n.args.some(isAggDeep)) gap(`nested aggregate in ${n.fn}()`);
    const a = render(n.args[0], this.rowCx(q, o));
    return { sql: aggSql(this.D, n, vval(this.D, a), p), ty: n.fn.startsWith('COUNT') ? 'int' : 'num' };
  }

  // the table every column of these formulas is reachable from
  homeOf(texts) {
    const tables = [...new Set(texts.filter(Boolean).flatMap((t) => refsOf(parse(t)).filter((r) => r.t === 'ref' && !/^(param|metric|user):/.test(r.name)).map((r) => { try { return this.tableOf(r.name); } catch { return null; } }).filter(Boolean)))];
    return tables.find((t) => tables.every((x) => this.reaches(t, x))) || tables[0] || null;
  }

  // ------------------------------------------------------------------ parameters, fields, metrics (checked once)

  buildParams() {
    for (const p of this.s.parameters || []) {
      const a = p.allowed || {};
      const pid = this.id('p', p.name);
      const datatype = PARAM_TYPE[p.type] || 'real';
      const spec = { label: p.name, kind: a.kind === 'list' ? 'list' : a.kind === 'range' ? 'range' : 'any', datatype, default: p.default ?? (a.kind === 'list' ? a.values?.[0] : a.min) ?? null };
      if (a.kind === 'list') spec.options = a.values || [];
      if (a.kind === 'range') Object.assign(spec, { min: a.min, max: a.max, step: a.step });
      this.spec.params[pid] = spec;
      this.params.set(p.name, pid);
      this.item(p.id, 'parameter', 'built', `sidebar parameter ${pid}`);
    }
  }

  checkCalcs() {
    for (const c of this.s.calculated_fields || []) {
      const ref = `${c.table}.${c.name}`;
      if (!c.formula) { this.item(c.id, 'calculated_field', 'placeholder', ref, null, `unresolved: ${c.source_expression || ''}`); this.gap('calc', `calculated field ${ref} is unresolved in the summary`, { table: c.table, field: c.name, formula: c.source_expression }); continue; }
      try {
        const q = { used: new Set([c.table]), params: new Set() };
        const r = this.colSql(ref, q, { root: c.table });
        this.item(c.id, 'calculated_field', c.confidence === 'exact' ? 'built' : 'adapted', ref, r.sql, c.notes);
      } catch (e) {
        if (!isGap(e)) throw e;
        this.item(c.id, 'calculated_field', 'placeholder', ref, null, `SQL: ${e.message}`);
        this.gap('calc', `calculated field ${ref}: ${e.message}`, { table: c.table, field: c.name, formula: c.formula });
      }
    }
  }

  checkMetrics() {
    for (const m of this.s.metrics || []) {
      if (!m.formula) { this.item(m.id, 'metric', 'placeholder', m.name, null, `unresolved: ${m.source_expression || ''}`); this.gap('calc', `metric ${m.name} is unresolved in the summary`, { field: m.name, formula: m.source_expression }); continue; }
      // evaluated on its own: a card, or along the window / period dimensions it needs
      const dims = this.contextDims(m);
      try {
        const qy = new VisualQuery(this, { dims: [...new Set(dims)], measures: [m.name], page: null, visual: null });
        const sql = qy.sql();
        const notes = [m.notes, ...qy.notes].filter(Boolean);
        this.item(m.id, 'metric', m.confidence === 'exact' && !qy.notes.length ? 'built' : 'adapted', m.name, sql.length > 400 ? `${sql.slice(0, 397)}…` : sql, notes.join('; ') || undefined);
        m._sql = sql;
      } catch (e) {
        if (!isGap(e)) throw e;
        m._gap = e.message;
        this.item(m.id, 'metric', 'placeholder', m.name, null, `SQL: ${e.message}`);
        this.gap('calc', `metric ${m.name}: ${e.message}`, { field: m.name, formula: m.formula });
      }
    }
  }

  // the fields a metric needs on a visual to be evaluated at all (its windows' and periods' dimensions, also through the metrics it reads)
  contextDims(m, seen = new Set()) {
    if (!m || seen.has(m.name)) return [];
    seen.add(m.name);
    const own = [...(m.window?.order_by || []), ...(['ytd', 'qtd', 'mtd'].includes(m.time_intelligence?.type) ? [m.time_intelligence.date] : [])];
    let refs = [];
    try { refs = refsOf(parse(m.formula || 'NULL')).filter((r) => r.t === 'ref' && r.name.startsWith('metric:')).map((r) => r.name.slice(7)); } catch { /* checked elsewhere */ }
    return [...new Set([...own, ...refs.flatMap((n) => this.contextDims(this.metrics.get(n), seen))])];
  }

  // ------------------------------------------------------------------ filters: sidebar controls and fixed conditions

  buildFilters() {
    for (const f of this.s.filters || []) {
      const kind = f.control?.kind || 'none';
      if (f.condition) {
        try { parse(f.condition); f.target = 'query WHERE'; f.sql = f.condition; } catch (e) { f.status = 'skipped'; f.note = e.message; }
        if (kind !== 'none' && kind !== 'relative_date') f.note = `${f.note ? `${f.note}; ` : ''}kept as a fixed condition (the control is not rebuilt)`;
        continue;
      }
      if (kind === 'none') { f.status = 'skipped'; f.target = ''; f.note = 'no condition and no control'; continue; }
      if (String(f.field).startsWith('metric:')) { f.status = 'skipped'; f.note = 'a filter control on a metric: add it as a HAVING condition by hand'; this.gap('filter', `${f.english || f.id}: ${f.note}`); continue; }
      try {
        const table = this.tableOf(f.field);
        const q = { used: new Set([table]), params: new Set() };
        const col = this.colSql(f.field, q, { root: table });
        const from = this.from(table, q.used);
        const label = this.resolveRef(f.field).calc?.name || this.split(f.field)?.column || f.field;
        let k;
        if (col.ty === 'date' || col.ty === 'ts') k = 'date';
        else if ((col.ty === 'int' || col.ty === 'num') && kind === 'range') k = 'range';
        else k = kind === 'single_select' || kind === 'toggle' ? 'single' : 'multi';
        const fid = this.id('f', label);
        const dflt = f.control?.default;
        this.spec.filters[fid] = { label, kind: k, optionsSql: k === 'date' || k === 'range' ? rangeSql(this.D, col.sql, from) : valuesSql(this.D, col.sql, from), default: k === 'multi' && Array.isArray(dflt) ? dflt : k === 'single' && dflt != null ? dflt : null };
        this.sidebar.set(f.id, { fid, field: f.field, table, sql: col.sql, deps: this.deps(f.field) });
        f.target = `sidebar filter ${fid}`; f.sql = col.sql;
        if (f.scope === 'visual') { f.status = 'adapted'; f.note = 'a control for one visual becomes a sidebar filter for the whole page'; }
      } catch (e) {
        if (!isGap(e)) throw e;
        f.status = 'skipped'; f.target = ''; f.note = e.message;
        this.gap('filter', `${f.english || f.id}: ${e.message}`);
      }
    }
  }

  // filters that apply to a visual: [{ f, sidebar }] and fixed conditions
  filtersFor(page, v) {
    const side = []; const conds = [];
    for (const f of this.s.filters || []) {
      const on = f.scope === 'global' || (f.applies_to || []).includes(page.id) || (v && ((f.applies_to || []).includes(v.id) || (v.filters || []).includes(f.id)));
      if (!on) continue;
      if (f.condition && f.status !== 'skipped') conds.push(f);
      else if (this.sidebar.has(f.id)) side.push(this.sidebar.get(f.id));
    }
    return { side, conds };
  }

  // ------------------------------------------------------------------ pages and visuals

  buildPage(p) {
    const pageId = this.id('page', p.name);
    const out = { id: pageId, title: p.name, filters: [], params: [], rows: [] };
    const { side } = this.filtersFor(p, null);
    for (const s of side) if (!out.filters.includes(s.fid)) out.filters.push(s.fid);
    const cells = [];
    for (const v of p.visuals || []) {
      const eid = this.visual(p, v, out);
      if (eid) cells.push({ z: zone(v.position, cells.length), el: eid });
    }
    out.rows = layoutRows(cells, 1200);
    for (const c of cells) for (const x of this.spec.elements[c.el].params || []) if (!out.params.includes(x)) out.params.push(x);
    this.spec.pages.push(out);
  }

  visual(page, v, pageOut) {
    const f = v.fields || {};
    if (v.kind === 'filter_control') {
      const ids = (v.filters || []).filter((x) => this.sidebar.has(x));
      for (const x of ids) if (!pageOut.filters.includes(this.sidebar.get(x).fid)) pageOut.filters.push(this.sidebar.get(x).fid);
      this.item(v.id, 'visual', ids.length ? 'built' : 'skipped', ids.length ? `sidebar filter ${ids.map((x) => this.sidebar.get(x).fid).join(', ')}` : '', null, ids.length ? undefined : 'no filter control to rebuild');
      return null;
    }
    if (v.kind === 'text') {
      const eid = this.id('text', v.title || 'text');
      this.spec.elements[eid] = { kind: 'text', text: v.text || v.title || v.english || '' };
      this.item(v.id, 'visual', 'built', `${page.name} / st.markdown`);
      return eid;
    }
    if (v.kind === 'image' || v.kind === 'button') { this.item(v.id, 'visual', 'skipped', '', null, `${v.kind}: add it by hand (st.image / st.page_link)`); this.gap('visual', `${page.name} / ${v.title || v.kind}: ${v.kind} not rebuilt`, { page: page.name }); return null; }

    const isM = (r) => String(r).startsWith('metric:');
    const roles = (...ks) => ks.flatMap((k) => f[k] || []);
    const dimRefs = [...new Set(roles('x', 'color', 'rows', 'columns', 'detail', 'values', 'label', 'y', 'size').filter((r) => !isM(r)))];
    const mRefs = [...new Set(roles('y', 'values', 'x', 'size', 'color', 'tooltip', 'label').filter(isM).map((r) => r.slice(7)))];
    const notes = [];
    // measures that can't be built are left off the visual
    const okM = [];
    for (const m of mRefs) {
      const md = this.metrics.get(m);
      if (!md) { notes.push(`unknown metric ${m}`); continue; }
      if (md._gap || !md.formula) { notes.push(`${m} left out (${md._gap || 'unresolved'})`); continue; }
      okM.push(m);
    }
    let qy; let sql;
    const tryBuild = (ms) => { qy = new VisualQuery(this, { dims: dimRefs, measures: ms, page, visual: v }); sql = qy.sql(); };
    try { tryBuild(okM); } catch (e) {
      if (!isGap(e)) throw e;
      // drop the measures that fail one by one
      const keep = [];
      for (const m of okM) { try { new VisualQuery(this, { dims: dimRefs, measures: [...keep, m], page, visual: v }).sql(); keep.push(m); } catch (e2) { if (!isGap(e2)) throw e2; notes.push(`${m} left out (${e2.message})`); } }
      try { tryBuild(keep); } catch (e3) {
        if (!isGap(e3)) throw e3;
        this.item(v.id, 'visual', 'skipped', '', null, e3.message);
        this.gap('visual', `${page.name} / ${v.title || v.kind}: ${e3.message}`, { page: page.name });
        return null;
      }
    }
    if (!qy.dims.length && !qy.measures.length) { this.item(v.id, 'visual', 'skipped', '', null, 'nothing on the visual converted'); this.gap('visual', `${page.name} / ${v.title || v.kind}: nothing on the visual converted`, { page: page.name }); return null; }
    for (const n of notes) this.gap('visual', `${page.name} / ${v.title || v.kind}: ${n}`, { page: page.name });
    const chart = chartFor(v, qy, notes);
    const eid = this.id('e', v.title || v.kind);
    const params = [...new Set([...sql.matchAll(/\{\{p:([A-Za-z_][A-Za-z0-9_]*)\}\}/g)].map((x) => x[1]))];
    this.spec.elements[eid] = {
      kind: chart.kind, title: v.title || '', sql, columns: qy.columns(), filters: qy.filterCols, scopes: qy.scopes, params, chart: chart.chart,
      types: Object.fromEntries([...qy.dims.map((d) => [d.col, d.ty === 'date' || d.ty === 'ts' ? 'T' : d.ty === 'str' || d.ty === 'bool' ? 'N' : 'O']), ...qy.measures.map((m) => [m.col, 'Q'])]),
      formats: Object.fromEntries(qy.measures.map((m) => [m.col, d3Format(this.metrics.get(m.name)?.format)]).filter(([, x]) => x)),
    };
    const all = [...notes, ...qy.notes];
    this.item(v.id, 'visual', all.length ? 'adapted' : 'built', `${page.name} / ${chart.kind} ${eid}`, null, all.join('; ') || undefined);
    for (const pc of (this.s.parity_checks || []).filter((x) => x.source_ref === v.id)) {
      const m = qy.measures.find((x) => x.name === pc.metric);
      if (m) this.parity.push({ id: pc.id, visualId: eid, title: v.title, english: pc.english, metric: pc.metric, column: m.col, by: (pc.by || []).map((b) => qy.dims.find((d) => d.ref === b)?.col).filter(Boolean), ...(pc.expected ? { expected: pc.expected } : {}) });
    }
    return eid;
  }

  // ------------------------------------------------------------------ result

  result() {
    const s = this.s; const D = this.D;
    const ds = [...this.dataSources.values()][0];
    const c = ds?.connection || {};
    const spec = { name: this.opts.name || s.source.object_name, source: `${s.source.tool} (BI summary)`, dialect: D, ...this.spec,
      connectionNote: ds ? [c.class || ds.type, c.server || ds.host, (c.dbname || ds.database) && `database ${c.dbname || ds.database}`, (c.warehouse || ds.warehouse) && `warehouse ${c.warehouse || ds.warehouse}`, (c.schema || ds.schema) && `schema ${c.schema || ds.schema}`, c.httpPath && `http path ${c.httpPath}`].filter(Boolean).join(', ') : undefined };
    const app = generateApp(spec);
    const elements = Object.values(spec.elements);
    const res = {
      name: spec.name, label: 'Streamlit', entry: 'streamlit_app.py', spec,
      files: app.files, gaps: this.gaps, warnings: this.warnings, parityPlan: this.parity,
      summary: { tables: [...this.tables.values()].filter((t) => !t.why).length, placeholderTables: [...this.tables.values()].filter((t) => t.why).length, measures: (s.metrics || []).length, relationships: this.rels.length, pages: spec.pages.length, visuals: elements.length, dialect: D.name },
      nextSteps: [
        'pip install -r build/requirements.txt, copy build/.streamlit/secrets.toml.example to build/.streamlit/secrets.toml and fill in the warehouse login (credentials are never generated).',
        'streamlit run build/streamlit_app.py and read back every page: a failing query shows its SQL (edit it in build/queries.py).',
        'Resolve the gaps (metrics left off a visual are listed with the reason). Never approximate a gap silently.',
        'Parity: python build/parity_export.py --out parity-streamlit, then compare with the source numbers (parity-plan.json).',
      ],
    };
    res.reportMd = reportMd(res, spec, s);
    return { res, items: this.items };
  }
}

// ---------------------------------------------------------------------- one visual's query

class VisualQuery {
  constructor(b, { dims, measures, page, visual }) {
    this.b = b; this.D = b.D; this.page = page; this.visual = visual;
    this.notes = []; this.groups = new Map(); this.filterCols = {}; this.scopes = {};
    this.params = new Set();
    const names = new Set();
    const uniq = (n) => { let x = n; let i = 2; while (names.has(x)) x = `${n} (${i++})`; names.add(x); return x; };
    this.dims = dims.map((ref, i) => {
      const r = b.resolveRef(ref);
      const label = r.calc ? r.calc.name : r.column;
      return { ref: r.ref, i, col: uniq(label), table: r.calc ? r.calc.table : r.table, deps: b.deps(r.ref) };
    });
    const { side, conds } = page ? b.filtersFor(page, visual) : { side: [], conds: [] };
    this.side = side;
    this.conds = [];
    this.outerConds = [];
    for (const f of conds) {
      // ${param:X} / ${user:...} are bound values, not fields: only field refs decide which tables the filter reaches
      const all = refsOf(parse(f.condition)).filter((x) => x.t === 'ref').map((x) => x.name);
      const refs = all.filter((x) => !/^(param|user):/.test(x));
      if (all.some((x) => x.startsWith('metric:'))) this.outerConds.push(f); else this.conds.push({ f, refs, deps: new Set(refs.flatMap((x) => [...b.deps(x)])) });
    }
    this.measures = measures.map((name) => ({ name, col: uniq(name) }));
    b.touched = new Set();
    this.stack = [];
    for (const m of this.measures) m.expr = this.evalMetric(m.name, ENV0);
    this.having = this.outerConds.map((f) => render(parse(f.condition), { D: this.D, col: () => gap('a field next to a metric in a visual filter'), param: (n) => b.paramRef(n, this), metric: (n) => this.evalMetric(n, ENV0) }));
  }

  columns() { return [...this.dims.map((d) => d.col), ...this.measures.map((m) => m.col)]; }

  // ---------------------------------------------------------------- metrics -> outer expressions over group columns

  evalMetric(name, env) {
    const b = this.b; const m = b.metrics.get(name);
    if (!m) gap(`unknown metric ${name}`);
    if (!m.formula) gap(`metric ${name} is unresolved`);
    if (this.stack.includes(name)) gap(`metric ${name} refers to itself`);
    this.stack.push(name);
    try {
      const ign = m.grain?.ignore_filters_on || [];
      const e = { ...env, filters: [...env.filters, ...(m.filters || [])], ignore: [...env.ignore, ...ign.filter((x) => x !== '*')], ignoreAll: env.ignoreAll || ign.includes('*'), home: m.home_table || env.home };
      if (m.grain?.type && m.grain.type !== 'view') { if (env.grain) gap(`metric ${name} has a grain inside another metric's grain`); e.grain = m.grain; }
      if (m.filter_tables?.length) { if (m.filter_tables.length > 1) gap(`metric ${name} is limited by several tables`); e.filterTable = m.filter_tables[0]; }
      const ti = m.time_intelligence;
      if (ti?.type === 'prior_year' || ti?.type === 'prior_period') {
        if (env.shift) gap(`metric ${name}: a period comparison inside another one`);
        const unit = ti.type === 'prior_year' ? 'year' : ti.unit;
        if (!['year', 'quarter', 'month', 'week', 'day'].includes(unit)) gap(`prior period in ${unit}`);
        e.shift = { date: ti.date, unit, n: ti.type === 'prior_year' ? 1 : (ti.n || 1) };
        this.note(`${name}: the period before is read by shifting ${ti.date} ${e.shift.n} ${unit}(s) forward; date filter controls on it are not shifted`);
      } else if (ti && !['ytd', 'qtd', 'mtd'].includes(ti.type)) gap(`time intelligence ${ti.type}`);
      let out;
      if (e.grain?.type === 'include') out = this.includeCol(m, e);
      else {
        const cx = { D: this.D, col: (n) => gap(`field ${n} outside an aggregate in metric ${name}`), param: (n) => this.b.paramRef(n, this), metric: (n) => this.evalMetric(n, e), agg: (n) => this.aggCol(n, e), user: () => gap('the signed-in user in a metric') };
        out = render(parse(m.formula), cx);
      }
      if (ti && ['ytd', 'qtd', 'mtd'].includes(ti.type)) out = this.periodToDate(out, ti, name);
      if (m.window) out = this.windowed(out, m.window, name);
      return out;
    } finally { this.stack.pop(); }
  }

  note(n) { if (!this.notes.includes(n)) this.notes.push(n); }

  rootFor(texts, e) {
    if (e.filterTable) return e.filterTable;
    if (e.home && this.b.tables.has(e.home)) return e.home;
    const h = this.b.homeOf(texts);
    if (!h) gap('no table to count rows of');
    return h;
  }

  // which of the visual's fields, sidebar filters and fixed conditions a group keeps
  groupShape(root, e, kind) {
    const b = this.b;
    const reach = (t) => b.reaches(root, t);
    const ign = new Set(e.ignore);
    const g = e.grain;
    const onF = (deps, refs) => refs.every((r) => (g.dimensions || []).includes(r));
    let dims = e.ignoreAll ? [] : this.dims.filter((d) => reach(d.table) && !ign.has(d.ref));
    let side = e.ignoreAll ? [] : this.side.filter((s) => reach(s.table) && !ign.has(s.field));
    let conds = e.ignoreAll ? [] : this.conds.filter((c) => c.refs.every((r) => { try { return reach(b.tableOf(r)); } catch { return false; } }) && !c.refs.some((r) => ign.has(r)));
    if (g?.type === 'fixed') {
      dims = dims.filter((d) => (g.dimensions || []).includes(d.ref));
      if (!g.keep_selections) { side = side.filter((s) => (g.dimensions || []).includes(s.field)); conds = conds.filter((c) => onF(c.deps, c.refs)); }
    }
    if (g?.type === 'exclude') {
      const ex = new Set(g.dimensions || []);
      dims = dims.filter((d) => !ex.has(d.ref)); side = side.filter((s) => !ex.has(s.field)); conds = conds.filter((c) => !c.refs.some((r) => ex.has(r)));
    }
    if (e.shift) {
      const st = b.split(e.shift.date)?.table;
      for (const d of dims) if (d.table === st && !d.deps.has(e.shift.date)) gap(`${d.ref} is not derived from ${e.shift.date}, so it can't be shifted for the period comparison`);
      side = side.filter((s) => !s.deps.has(e.shift.date));
    }
    return { dims: dims.map((d) => d.i), side: side.map((s) => s.fid), sideObjs: side, conds: conds.map((c) => c.f), kind };
  }

  group(root, e, kind, extra = {}) {
    const shape = this.groupShape(root, e, kind);
    const key = JSON.stringify({ root, d: shape.dims, s: shape.side, c: shape.conds.map((x) => x.id), f: e.filters, kind, sh: e.shift || null, ...extra.key });
    let g = this.groups.get(key);
    if (!g) {
      g = { id: `g${this.groups.size + 1}`, root, e, ...shape, cols: [], ...extra };
      this.groups.set(key, g);
    }
    return g;
  }

  addCol(g, k, make) {
    let c = g.cols.find((x) => x.k === k);
    if (!c) { c = { k, alias: `c${g.cols.length}`, ...make() }; g.cols.push(c); }
    return c;
  }

  aggCol(n, e) {
    if (n.args.some(isAggDeep)) gap(`nested aggregate in ${n.fn}()`);
    const texts = [...n.args.map((a) => refsOf(a).filter((r) => r.t === 'ref').map((r) => `\${${r.name}}`).join(' ')), ...e.filters];
    const root = this.rootFor(texts, e);
    // filter tables: the rows of the table the aggregate reads that relate to the filter table's rows
    const home = e.filterTable ? (this.b.homeOf(texts.slice(0, n.args.length)) || e.home) : null;
    const kind = e.filterTable && home !== e.filterTable ? 'distinct' : 'plain';
    const g = this.group(root, e, kind, kind === 'distinct' ? { home, key: { home } } : {});
    const c = this.addCol(g, JSON.stringify(n), () => ({ node: n }));
    return { sql: T(`${g.id}.${c.alias}`), ty: n.fn.startsWith('COUNT') ? 'int' : 'num', col: { g, c } };
  }

  includeCol(m, e) {
    const root = this.rootFor([m.formula, ...e.filters], e);
    const inc = (e.grain.dimensions || []).filter((d) => { try { return this.b.reaches(root, this.b.tableOf(d)); } catch { return false; } });
    if (inc.length !== (e.grain.dimensions || []).length) gap(`metric ${m.name}: its finer grain is not related to ${root}`);
    const outer = (e.grain.aggregate || 'sum').toLowerCase();
    if (!['sum', 'avg', 'min', 'max', 'median', 'count'].includes(outer)) gap(`metric ${m.name}: the ${outer} of a finer grain`);
    const g = this.group(root, { ...e, grain: null }, 'include', { inc, outer, formula: m.formula, key: { inc, outer, formula: m.formula } });
    const c = this.addCol(g, 'v', () => ({}));
    return { sql: T(`${g.id}.${c.alias}`), ty: 'num' };
  }

  // ---------------------------------------------------------------- outer: windows and period-to-date

  dimPos(ref, why) {
    const d = this.dims.find((x) => x.ref === ref);
    if (!d) gap(`${why} needs ${ref} on the visual`);
    return d;
  }

  windowed(x, w, name) {
    if (x.win) gap(`metric ${name}: a window over another window`);
    const D = this.D;
    const order = (w.order_by || []).map((r) => this.dimPos(r, `${name} (${w.type})`));
    const part = w.type === 'percent_of_total' ? (w.partition_by || []).map((r) => this.dimPos(r, name)) : this.dims.filter((d) => !order.includes(d) || (w.partition_by || []).includes(d.ref));
    const P = part.length ? `PARTITION BY ${part.map((d) => T(`d${d.i}`)).join(', ')}` : '';
    const O = order.map((d) => T(`d${d.i}`)).join(', ');
    const over = (o, frame = '') => `OVER (${[P, o ? `ORDER BY ${o}` : '', frame].filter(Boolean).join(' ')})`;
    if (w.type !== 'percent_of_total' && !order.length) gap(`window ${w.type} without order_by`);
    const v = x.sql;
    let sql;
    switch (w.type) {
      case 'running_total': sql = `SUM(${v}) ${over(O, 'ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW')}`; break;
      case 'rank': case 'dense_rank': sql = `${w.type === 'rank' ? 'RANK' : 'DENSE_RANK'}() ${over(`${v} ${w.direction === 'asc' ? 'ASC' : 'DESC'}`)}`; break;
      case 'percent_of_total': sql = `(${D.castFloat(v)} / NULLIF(SUM(${v}) ${over('')}, 0))`; break;
      case 'moving_average': { const f = w.frame || {}; if (f.preceding == null && f.following == null) gap('moving average without a frame'); sql = `AVG(${D.castFloat(v)}) ${over(O, `ROWS BETWEEN ${f.preceding ?? 0} PRECEDING AND ${f.following ?? 0} FOLLOWING`)}`; break; }
      case 'lookup': { const k = Number(w.offset ?? -1); sql = k === 0 ? v : `${k < 0 ? 'LAG' : 'LEAD'}(${v}, ${Math.abs(k)}) ${over(O)}`; break; }
      case 'difference': sql = `(${v} - LAG(${v}, 1) ${over(O)})`; break;
      case 'percent_difference': sql = `((${v} - LAG(${v}, 1) ${over(O)}) / NULLIF(${D.castFloat(`LAG(${v}, 1) ${over(O)}`)}, 0))`; break;
      case 'first': sql = `FIRST_VALUE(${v}) ${over(O, 'ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING')}`; break;
      case 'last': sql = `LAST_VALUE(${v}) ${over(O, 'ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING')}`; break;
      default: gap(`window ${w.type}`);
    }
    if (!(w.partition_by || []).length && w.type !== 'percent_of_total') this.note(`${name}: ${w.type} along ${order.map((d) => d.col).join(', ')}${part.length ? `, restarting for each ${part.map((d) => d.col).join(', ')}` : ''}`);
    return { sql, ty: w.type.includes('rank') ? 'int' : 'num', win: true };
  }

  periodToDate(x, ti, name) {
    const c = x.col;
    if (!c || x.sql !== T(`${c.g.id}.${c.c.alias}`) || !['SUM', 'COUNT', 'COUNT_DISTINCT', 'COUNTD'].includes(c.c.node?.fn) || ['COUNT_DISTINCT', 'COUNTD'].includes(c.c.node?.fn) || c.c.node?.distinct) gap(`metric ${name}: ${ti.type} of a non-additive value`);
    const d = this.dims.find((y) => y.deps.has(ti.date) && (this.dimTy(y) === 'date' || this.dimTy(y) === 'ts'));
    if (!d) gap(`metric ${name}: ${ti.type} needs a date from ${ti.date} on the visual`);
    const unit = { ytd: 'year', qtd: 'quarter', mtd: 'month' }[ti.type];
    const part = [...this.dims.filter((y) => y !== d).map((y) => T(`d${y.i}`)), this.D.dateTrunc(unit, T(`d${d.i}`))];
    this.note(`${name}: ${ti.type} as a running sum along ${d.col}, restarting every ${unit}`);
    return { sql: `SUM(${x.sql}) OVER (PARTITION BY ${part.join(', ')} ORDER BY ${T(`d${d.i}`)} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)`, ty: 'num', win: true };
  }

  dimTy(d) {
    if (d.ty) return d.ty;
    const q = { used: new Set(), params: new Set() };
    d.ty = this.b.colSql(d.ref, q, { root: d.table }).ty;
    return d.ty;
  }

  // ---------------------------------------------------------------- SQL

  sql() {
    const out = this.sqlInner();
    if (this.b.touched?.size) this.note(`reads placeholder table(s) ${[...this.b.touched].join(', ')} (no warehouse source in the export)`);
    return out;
  }

  sqlInner() {
    const b = this.b; const D = this.D;
    if (!this.measures.length) return this.dimsOnly();
    const groups = [...this.groups.values()];
    const gsql = new Map();
    for (const g of groups) gsql.set(g.id, this.groupSql(g));
    for (const d of this.dims) this.dimTy(d);
    const full = groups.filter((g) => g.dims.length === this.dims.length);
    if (this.dims.length && !full.length) gap('no metric on this visual is related to all its fields');
    const simple = groups.length === 1 && full.length === 1 && groups[0].kind === 'plain';
    const order = this.order();
    let sql;
    if (simple) {
      const g = groups[0]; const s = gsql.get(g.id);
      const sub = (x) => x.replace(/\u0001(g\d+)\.(c\d+)\u0001/g, (_, gid, ca) => s.aggs[ca]).replace(/\u0001d(\d+)\u0001/g, (_, i) => s.dimSql[Number(i)]);
      const sel = [...this.dims.map((d) => `  ${s.dimSql[d.i]} AS ${D.q(d.col)}`), ...this.measures.map((m) => `  ${sub(m.expr.sql)} AS ${D.q(m.col)}`)];
      sql = [`SELECT`, sel.join(',\n'), `FROM ${s.from}`, `WHERE 1 = 1${s.where.map((w) => `\n  AND ${w}`).join('')}{where:${g.id}}`,
        ...(this.dims.length ? [`GROUP BY ${D.name === 'sqlserver' ? this.dims.map((d) => s.dimSql[d.i]).join(', ') : this.dims.map((_, k) => k + 1).join(', ')}`] : [])].join('\n');
      if (this.having.length) sql += `\nHAVING ${this.having.map((h) => cond(D, { ...h, sql: sub(h.sql) })).join(' AND ')}`;
    } else {
      const dimRef = (i) => `spine.${D.q(`d${i}`)}`;
      const sub = (x) => x.replace(/\u0001(g\d+)\.(c\d+)\u0001/g, (_, gid, ca) => `${gid}.${D.q(ca)}`).replace(/\u0001d(\d+)\u0001/g, (_, i) => dimRef(Number(i)));
      const ctes = groups.map((g) => `${g.id} AS (\n${gsql.get(g.id).sql.replace(/^/gm, '  ')}\n)`);
      const dcols = this.dims.map((d) => D.q(`d${d.i}`));
      const spine = this.dims.length ? full.map((g) => `SELECT ${dcols.join(', ')} FROM ${g.id}`).join('\nUNION\n') : 'SELECT 1 AS one';
      const joins = groups.map((g) => `LEFT JOIN ${g.id} ON ${g.dims.length ? g.dims.map((i) => D.nullSafeEq(dimRef(i), `${g.id}.${D.q(`d${i}`)}`)).join(' AND ') : '1 = 1'}`);
      const sel = [...this.dims.map((d) => `  ${dimRef(d.i)} AS ${D.q(d.col)}`), ...this.measures.map((m) => `  ${sub(m.expr.sql)} AS ${D.q(m.col)}`)];
      sql = [`WITH ${ctes.join(',\n')},\nspine AS (\n${spine.replace(/^/gm, '  ')}\n)`, 'SELECT', sel.join(',\n'), 'FROM spine', ...joins].join('\n');
      if (this.having.length) sql = `SELECT * FROM (\n${sql}\n) q\nWHERE ${this.having.map((h) => cond(D, { ...h, sql: sub(h.sql) })).join(' AND ')}`;
    }
    return this.finish(sql, order);
  }

  order() {
    const v = this.visual; const D = this.D;
    const cols = (v?.sort || []).map((s) => {
      const by = String(s.by || '');
      const m = by.startsWith('metric:') ? this.measures.find((x) => x.name === by.slice(7)) : this.dims.find((d) => d.ref === by || `field:${this.b.resolveRef(by).calc?.name}` === by);
      if (!m) { this.note(`sort by ${by} not applied (not on the visual)`); return null; }
      return `${D.q(m.col)} ${s.direction === 'asc' ? 'ASC' : 'DESC'}`;
    }).filter(Boolean);
    return cols.length ? cols : this.dims.map((d) => D.q(d.col));
  }

  finish(sql, order) {
    const D = this.D; const tn = this.visual?.top_n;
    if (tn?.n) {
      const by = this.measures.find((m) => `metric:${m.name}` === tn.by);
      const field = this.dims.find((d) => d.ref === tn.field);
      if (by && field && this.dims.length === 1) {
        return D.name === 'sqlserver'
          ? `SELECT TOP ${Number(tn.n)} * FROM (\n${sql}\n) q\nORDER BY ${D.q(by.col)} DESC`
          : `SELECT * FROM (\n${sql}\n) q\nORDER BY ${D.q(by.col)} DESC\nLIMIT ${Number(tn.n)}`;
      }
      this.note(`top ${tn.n} by ${tn.by} not applied (only for one field on the visual): add it in queries.py`);
    }
    if (!order.length) return sql;
    return D.name === 'sqlserver' ? `SELECT * FROM (\n${sql}\n) q\nORDER BY ${order.join(', ')}` : `${sql}\nORDER BY ${order.join(', ')}`;
  }

  // a group: one GROUP BY at its root
  groupSql(g) {
    const b = this.b; const D = this.D;
    const q = { used: new Set([g.root]), params: this.params };
    const o = { root: g.root, shift: g.e.shift };
    const cx = b.rowCx(q, o);
    const dimSql = {};
    for (const i of g.dims) { const r = b.colSql(this.dims[i].ref, q, o); dimSql[i] = vval(D, r); this.dims[i].ty ||= r.ty; }
    const where = [
      ...g.conds.map((f) => cond(D, render(parse(f.condition), cx))),
      ...g.e.filters.map((f) => cond(D, render(parse(f), { ...cx, metric: (n) => gap(`metric ${n} inside a metric filter`) }))),
    ];
    // sidebar filter columns: the same SQL in every group (one alias per table); their tables are joined
    for (const s of g.sideObjs) { b.colSql(s.field, q, { root: g.root }); this.filterCols[s.fid] = s.sql; }
    this.scopes[g.id] = g.side;
    const dl = g.dims.map((i) => `${dimSql[i]} AS ${D.q(`d${i}`)}`);
    const groupBy = (exprs) => (exprs.length ? [`GROUP BY ${D.name === 'sqlserver' ? exprs.join(', ') : exprs.map((_, k) => k + 1).join(', ')}`] : []);
    const W = `WHERE 1 = 1${where.map((w) => `\n  AND ${w}`).join('')}{where:${g.id}}`;
    const aggs = {};
    if (g.kind === 'plain') {
      for (const c of g.cols) aggs[c.alias] = b.aggInline(c.node, q, o).sql;
      const from = b.from(g.root, q.used);
      const sel = [...dl, ...g.cols.map((c) => `${aggs[c.alias]} AS ${D.q(c.alias)}`)];
      return { sql: ['SELECT', `  ${sel.join(',\n  ')}`, `FROM ${from}`, W, ...groupBy(g.dims.map((i) => dimSql[i]))].join('\n'), from, where, dimSql, aggs };
    }
    if (g.kind === 'include') {
      const incSql = g.inc.map((r) => vval(D, b.colSql(r, q, o)));
      const val = render(parse(g.formula), { ...cx, metric: (n) => b.inlineMetric(n, q, o), agg: (n) => b.aggInline(n, q, o) });
      const from = b.from(g.root, q.used);
      const inner = ['SELECT', `  ${[...dl, ...incSql.map((x, k) => `${x} AS ${D.q(`i${k}`)}`), `${vval(D, val)} AS ${D.q('v')}`].join(',\n  ')}`, `FROM ${from}`, W, ...groupBy([...g.dims.map((i) => dimSql[i]), ...incSql])].join('\n');
      const outerAgg = { sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX', count: 'COUNT' }[g.outer];
      const ov = g.outer === 'median' ? D.median(`q.${D.q('v')}`) : `${outerAgg}(${g.outer === 'avg' ? D.castFloat(`q.${D.q('v')}`) : `q.${D.q('v')}`})`;
      const dq = g.dims.map((i) => `q.${D.q(`d${i}`)}`);
      return { sql: ['SELECT', `  ${[...dq.map((x, k) => `${x} AS ${D.q(`d${g.dims[k]}`)}`), `${ov} AS ${D.q(g.cols[0].alias)}`].join(',\n  ')}`, `FROM (\n${inner.replace(/^/gm, '  ')}\n) q`, ...groupBy(dq)].join('\n'), dimSql, aggs };
    }
    // distinct: the home table's rows related to the filter table's rows
    const keys = b.rels.filter((r) => r.to === g.home).map((r) => r.toCols);
    if (!keys.length || !b.reaches(g.root, g.home)) gap(`${g.home} is not related many-to-one to ${g.root}`);
    const keySql = keys[0].map((c) => b.colSql(`${g.home}.${c}`, q, o).sql);
    const args = g.cols.map((c) => (countsRows(c.node) ? null : vval(D, render(c.node.args[0], cx))));
    const from = b.from(g.root, q.used);
    const inner = ['SELECT DISTINCT', `  ${[...dl, ...keySql.map((x, k) => `${x} AS ${D.q(`k${k}`)}`), ...args.map((a, k) => (a ? `${a} AS ${D.q(`a${k}`)}` : null)).filter(Boolean)].join(',\n  ')}`, `FROM ${from}`, W].join('\n');
    const dq = g.dims.map((i) => `q.${D.q(`d${i}`)}`);
    const outs = g.cols.map((c, k) => {
      const n = c.node; const p = n.fn === 'PERCENTILE' ? render(n.args[1], cx).sql : undefined;
      return `${countsRows(n) ? 'COUNT(*)' : aggSql(D, n, `q.${D.q(`a${k}`)}`, p)} AS ${D.q(c.alias)}`;
    });
    this.note(`${g.home} rows are counted once per row related to ${g.root}`);
    return { sql: ['SELECT', `  ${[...dq.map((x, k) => `${x} AS ${D.q(`d${g.dims[k]}`)}`), ...outs].join(',\n  ')}`, `FROM (\n${inner.replace(/^/gm, '  ')}\n) q`, ...groupBy(dq)].join('\n'), dimSql, aggs };
  }

  dimsOnly() {
    const b = this.b; const D = this.D;
    const root = [...b.tables.keys()].find((t) => this.dims.every((d) => b.reaches(t, d.table)));
    if (!root) gap('its fields come from tables no single table relates to');
    const q = { used: new Set([root]), params: this.params };
    const o = { root };
    const cx = b.rowCx(q, o);
    const ds = this.dims.map((d) => { const r = b.colSql(d.ref, q, o); d.ty = r.ty; return `${vval(D, r)} AS ${D.q(d.col)}`; });
    const where = this.conds.filter((c) => c.refs.every((r) => b.reaches(root, b.tableOf(r)))).map((c) => cond(D, render(parse(c.f.condition), cx)));
    const side = this.side.filter((s) => b.reaches(root, s.table));
    for (const s of side) { b.colSql(s.field, q, o); this.filterCols[s.fid] = s.sql; }
    this.scopes.g1 = side.map((s) => s.fid);
    const sql = ['SELECT DISTINCT', `  ${ds.join(',\n  ')}`, `FROM ${b.from(root, q.used)}`, `WHERE 1 = 1${where.map((w) => `\n  AND ${w}`).join('')}{where:g1}`].join('\n');
    return this.finish(sql, this.order());
  }
}

const ENV0 = { filters: [], ignore: [], ignoreAll: false, grain: null, filterTable: null, shift: null, home: null };

// ---------------------------------------------------------------------- helpers

function isAggDeep(n) {
  if (!n || typeof n !== 'object') return false;
  if (isAgg(n)) return true;
  return Object.values(n).some((v) => (Array.isArray(v) ? v.some((x) => (Array.isArray(x) ? x.some(isAggDeep) : isAggDeep(x))) : v && typeof v === 'object' && isAggDeep(v)));
}

const vval = (D, r) => (r.pred && !D.hasBool ? D.boolValue(r.sql) : r.sql);
const cond = (D, r) => (r.pred ? r.sql : r.ty === 'bool' && !D.hasBool ? D.boolCond(r.sql) : r.sql);
const mText = (m) => (Array.isArray(m) ? m.join('\n') : String(m || ''));

function inlineSql(D, data) {
  if (!data?.header?.length || !data.rows?.length) gap('empty inline table');
  const lit = (v) => (v === null || v === undefined || v === '' ? 'NULL' : /^-?\d+(\.\d+)?$/.test(String(v).trim()) ? String(v).trim() : D.str(v));
  return `(\n${data.rows.map((r) => `SELECT ${data.header.map((h, k) => `${lit(r[k])} AS ${D.q(h)}`).join(', ')}`).join('\nUNION ALL\n')}\n)`;
}

// a 12-column grid position -> appgen zone (pixels)
const zone = (p, k) => (p ? { x: p.col * 100, y: p.row * 40, w: Math.max(1, p.width) * 100, h: Math.max(1, p.height) * 40 } : { x: 0, y: 100000 + k * 400, w: 1200, h: 400 });

// the summary's data source + BI Migrator's resolved details (connections.json): same rule as backends/powerbi
function withConnection(d, r) {
  if (!r || !r.complete) return d;
  const base = d.connection || {};
  const conn = {
    ...base, class: base.class || KIND_TO_CLASS[r.type] || r.type,
    ...(r.host ? { server: r.host } : {}), ...(r.port ? { port: r.port } : {}), ...(r.database ? { dbname: r.database } : {}),
    ...(r.schema ? { schema: r.schema } : {}), ...(r.warehouse ? { warehouse: r.warehouse } : {}), ...(r.httpPath ? { httpPath: r.httpPath } : {}),
  };
  return { ...d, connection: conn, ...(r.host ? { host: r.host } : {}), ...(r.database ? { database: r.database } : {}), ...(r.schema && !d.schema ? { schema: r.schema } : {}) };
}

function chartFor(v, qy, notes) {
  const f = v.fields || {};
  const dimCol = (refs) => (refs || []).map((r) => qy.dims.find((d) => d.ref === r || (String(r).startsWith('field:') && d.col === String(r).slice(6)))?.col).filter(Boolean);
  const mCol = (refs) => (refs || []).filter((r) => String(r).startsWith('metric:')).map((r) => qy.measures.find((m) => m.name === String(r).slice(7))?.col).filter(Boolean);
  const ms = qy.measures.map((m) => m.col);
  const one = (a) => (a.length > 1 ? a : a[0]);
  const x = dimCol(f.x)[0] || qy.dims[0]?.col; const color = dimCol(f.color)[0];
  const y = mCol(f.y).length ? mCol(f.y) : ms;
  const adapt = (n) => notes.push(n);
  const table = () => ({ kind: qy.dims.length ? 'table' : 'kpi', chart: { measures: ms } });
  switch (v.kind) {
    case 'bar': case 'stacked_bar': case 'column': case 'stacked_column': case 'combo': case 'histogram': case 'waterfall': case 'funnel': case 'treemap':
      if (!x || !y.length) return table();
      if (['combo', 'histogram', 'waterfall', 'funnel', 'treemap'].includes(v.kind)) adapt(`${v.kind} shown as a bar chart`);
      return { kind: 'bar', chart: { x, y: one(y), color, horizontal: v.kind === 'bar' || v.kind === 'stacked_bar' || v.kind === 'treemap' || v.kind === 'funnel' || undefined, stacked: v.kind.startsWith('stacked') || v.format?.stacked ? undefined : false } };
    case 'line': case 'area':
      if (!x || !y.length) return table();
      return { kind: v.kind, chart: { x, y: one(y), color } };
    case 'pie': case 'donut': {
      const c = dimCol(f.x)[0] || color || qy.dims[0]?.col;
      if (!c || !ms.length) return table();
      return { kind: v.kind, chart: { theta: ms[0], color: c } };
    }
    case 'scatter': case 'bubble': {
      const xs = mCol(f.x); const ys = mCol(f.y);
      if (!xs.length || !ys.length) return table();
      return { kind: 'scatter', chart: { x: xs[0], y: ys[0], size: mCol(f.size)[0], color, detail: dimCol(f.detail) } };
    }
    case 'heatmap': {
      const xd = dimCol(f.x)[0]; const yd = dimCol(f.y)[0] || dimCol(f.rows)[0];
      const c = mCol(f.color)[0] || ms[0];
      if (!xd || !yd || !c) return table();
      return { kind: 'heatmap', chart: { x: xd, y: yd, color: c } };
    }
    case 'kpi': case 'gauge':
      if (qy.dims.length) return table();
      if (v.kind === 'gauge') adapt('gauge shown as a metric card');
      return { kind: 'kpi', chart: { measures: ms } };
    case 'pivot': {
      const rows = dimCol(f.rows); const cols = dimCol(f.columns);
      if (!cols.length) return { kind: 'table', chart: {} };
      return { kind: 'pivot', chart: { rows, cols, values: mCol(f.values).length ? mCol(f.values) : ms } };
    }
    case 'table': return table();
    default:
      adapt(`${v.kind} shown as a table`);
      return table();
  }
}

const esc = (x) => String(x ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

function reportMd(res, spec, s) {
  const L = [`# BI summary → Streamlit: ${res.name}`, '', `Dialect: ${spec.dialect.name}${spec.connectionNote ? ` · source connection: ${spec.connectionNote}` : ''}`, '',
    '| Item | Count |', '|---|---|', ...Object.entries(res.summary).map(([k, v]) => `| ${k} | ${v} |`), '', '## Gaps (not converted; fix by hand)', ''];
  if (!res.gaps.length) L.push('None.'); else { L.push('| Kind | Where | Detail |', '|---|---|---|'); for (const g of res.gaps) L.push(`| ${g.kind} | ${esc([g.table, g.page, g.field].filter(Boolean).join(' / '))} | ${esc(g.detail)} |`); }
  L.push('', '## Warnings (converted; verify with parity)', '', ...(res.warnings.length ? res.warnings.map((w) => `- ${w}`) : ['None.']));
  L.push('', '## Metrics', '', '| Metric | Neutral formula | SQL (on its own) |', '|---|---|---|');
  for (const m of s.metrics || []) L.push(`| ${esc(m.name)} | ${m.formula ? `\`${esc(m.formula)}\`` : '—'} | ${m._sql ? `\`${esc(m._sql.slice(0, 300))}\`` : esc(m._gap || 'unresolved')} |`);
  L.push('', '## Next steps', '', ...res.nextSteps.map((n, k) => `${k + 1}. ${n}`), '');
  return L.join('\n');
}

// ${param:X} in table SQL -> the parameter's default (core/sqlparams.mjs)
export const summaryToStreamlit = withSqlParams(summaryToStreamlitUnbound);
