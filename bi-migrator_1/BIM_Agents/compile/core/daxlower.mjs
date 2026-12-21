// DAX -> neutral formula (contracts/neutral-formula.md), with grain / filters / window /
// time intelligence as the summary's structured fields. Shared by every frontend that ends in a
// Power BI model: the Power BI source itself, and every ATA `<source>-to-powerbi` converter whose
// output BI Migrator reads back (frontends/ata/). Parsing is ATA's (vendor/ata-powerbi/daxparse.mjs).
//
//   const L = new DaxLowering(model, { params });
//   L.measure(dax, { name })  -> { ast, filterAsts, filters, grain, window, time_intelligence, home_table, filter_tables, helpers, notes }
//   L.row(dax, { table })     -> { ast, notes }          (calculated column / row-level security rule)
//
// DAX filter context maps onto the summary like this:
//   CALCULATE(x, <boolean on T[c]>)        filters: [cond] + grain.ignore_filters_on: [T.c]   (a boolean filter replaces the column's filter)
//   CALCULATE(x, KEEPFILTERS(<boolean>))   filters: [cond]                                     (intersects)
//   FILTER(ALL(T[c]) | VALUES(T[c]) | T, cond)   the same, by what the table argument keeps
//   ALL() / REMOVEFILTERS() / ALL(fact)    grain.ignore_filters_on: ['*']
//   ALL(T[c]) / ALL(dimension table)       grain.ignore_filters_on: [its columns]
//   ALLEXCEPT(T, cols)                     grain: fixed on cols
//   ALLSELECTED()                          grain: fixed, keep_selections
//   SUMX(VALUES(T[c]), [m])                grain: include [T.c], aggregate sum (avg/min/max/median likewise)
//   SAMEPERIODLASTYEAR / DATEADD / DATESYTD / TOTALYTD / DATESINPERIOD   time_intelligence
//   RANKX(ALL(T[c]), [m])                  window: rank along T.c
//   CALCULATE(x, 'T')                      filter_tables: ['T'] (contract extension: rows related to T only)
// A sub-expression that carries its own structure (a CALCULATE inside a DIVIDE, ...) becomes a hidden
// helper metric `<name> (part n)` the parent references, as the Qlik frontend does.
// Anything without a faithful equivalent throws Residue (the caller lists it as unresolved + a gap).
//
// Patterns ATA's sqlexpr.mjs emits to keep SQL NULL semantics in DAX are recognised and dropped,
// because the neutral language already has those semantics:
//   IF(ISBLANK(a) || ISBLANK(b), BLANK(), a + b)  -> a + b
//   NOT ISBLANK(x) && x = 'v'                     -> x = 'v'

import { parseDax } from '../vendor/ata-powerbi/daxparse.mjs';
import { N, Residue, render, tidy } from './neutral.mjs';

const AGG = { SUM: 'SUM', AVERAGE: 'AVG', AVERAGEA: 'AVG', MIN: 'MIN', MAX: 'MAX', MINA: 'MIN', MAXA: 'MAX', COUNT: 'COUNT', COUNTA: 'COUNT', MEDIAN: 'MEDIAN', 'STDEV.S': 'STDDEV', 'STDEV.P': 'STDDEV_POP', 'VAR.S': 'VARIANCE', 'VAR.P': 'VAR_POP', DISTINCTCOUNTNOBLANK: 'COUNT_DISTINCT', DISTINCTCOUNT: 'COUNT_DISTINCT' };
const ITER = { SUMX: 'SUM', AVERAGEX: 'AVG', MINX: 'MIN', MAXX: 'MAX', COUNTX: 'COUNT', COUNTAX: 'COUNT', MEDIANX: 'MEDIAN', 'STDEVX.S': 'STDDEV', 'STDEVX.P': 'STDDEV_POP', 'VARX.S': 'VARIANCE', 'VARX.P': 'VAR_POP' };
const GRAIN_AGG = { SUM: 'sum', AVG: 'avg', MIN: 'min', MAX: 'max', MEDIAN: 'median' };
const UNIT = { DAY: 'day', WEEK: 'week', MONTH: 'month', QUARTER: 'quarter', YEAR: 'year', HOUR: 'hour', MINUTE: 'minute', SECOND: 'second' };
const CMP = { '=': '=', '==': '=', '<>': '<>', '<': '<', '<=': '<=', '>': '>', '>=': '>=' };
const NO_EQUIV = {
  USERELATIONSHIP: 'USERELATIONSHIP (an inactive relationship): the summary has no per-metric relationship choice',
  CROSSFILTER: 'CROSSFILTER (changes relationship direction)', TREATAS: 'TREATAS (virtual relationship)',
  HASONEVALUE: 'HASONEVALUE (filter-state introspection)', HASONEFILTER: 'HASONEFILTER (filter-state introspection)', ISFILTERED: 'ISFILTERED (filter-state introspection)',
  ISCROSSFILTERED: 'ISCROSSFILTERED (filter-state introspection)', ISINSCOPE: 'ISINSCOPE (filter-state introspection)',
  EARLIER: 'EARLIER (nested row context)', EARLIEST: 'EARLIEST (nested row context)', CONCATENATEX: 'CONCATENATEX (string aggregation)',
  TOPN: 'TOPN (table function)', SUMMARIZECOLUMNS: 'SUMMARIZECOLUMNS (table function)', ADDCOLUMNS: 'ADDCOLUMNS (table function)', GENERATE: 'GENERATE (table function)',
  PATH: 'PATH (parent-child hierarchy)', PATHITEM: 'PATHITEM (parent-child hierarchy)', PATHCONTAINS: 'PATHCONTAINS (parent-child hierarchy)', PATHLENGTH: 'PATHLENGTH (parent-child hierarchy)',
  'PERCENTILEX.EXC': 'PERCENTILEX.EXC (exclusive percentile)', 'PERCENTILE.EXC': 'PERCENTILE.EXC (exclusive percentile)',
  PRODUCTX: 'PRODUCTX (no product aggregate)', GEOMEANX: 'GEOMEANX', INDEX: 'INDEX (DAX window function)', OFFSET: 'OFFSET (DAX window function)', WINDOW: 'WINDOW (DAX window function)',
  ROWNUMBER: 'ROWNUMBER (DAX window function)', NAMEOF: 'NAMEOF (field parameter)', PARALLELPERIOD: 'PARALLELPERIOD (whole-period shift)',
  PREVIOUSYEAR: 'PREVIOUSYEAR (whole previous year)', PREVIOUSQUARTER: 'PREVIOUSQUARTER', PREVIOUSMONTH: 'PREVIOUSMONTH', PREVIOUSDAY: 'PREVIOUSDAY', NEXTYEAR: 'NEXTYEAR', NEXTQUARTER: 'NEXTQUARTER', NEXTMONTH: 'NEXTMONTH', NEXTDAY: 'NEXTDAY',
  OPENINGBALANCEYEAR: 'OPENINGBALANCEYEAR', CLOSINGBALANCEYEAR: 'CLOSINGBALANCEYEAR', OPENINGBALANCEMONTH: 'OPENINGBALANCEMONTH', CLOSINGBALANCEMONTH: 'CLOSINGBALANCEMONTH',
  FIRSTNONBLANK: 'FIRSTNONBLANK', LASTNONBLANK: 'LASTNONBLANK', ISERROR: 'ISERROR (no error values)', IFERROR: 'IFERROR (no error values)', REPT: 'REPT', UNICHAR: 'UNICHAR',
};

export class DaxLowering {
  // model: { tables: [{ name, columns: [{ name, type?, expression? }], measures: [{ name }] }], relationships: [{ fromTable, toTable, ... }] }
  // params: Map lower-case measure name ("Discount Value") -> parameter name, and Map 'table|column' -> parameter name
  constructor(model, { params = {} } = {}) {
    this.tables = new Map((model.tables || []).map((t) => [t.name.toLowerCase(), t]));
    this.measures = new Map();
    for (const t of model.tables || []) for (const m of t.measures || []) this.measures.set(m.name.toLowerCase(), { table: t.name, name: m.name });
    this.oneSide = new Set((model.relationships || []).map((r) => r.toTable?.toLowerCase()).filter(Boolean));
    this.paramMeasures = params.measures || new Map();
    this.paramColumns = params.columns || new Map();
  }

  // ---------------------------------------------------------------- entry points

  measure(dax, { name } = {}) {
    const ast = parseOrResidue(dax);
    this.cur = { name: name || 'Metric', helpers: [], fields: [], notes: [] };
    const r = this.structured(ast);
    return { ...r, helpers: this.cur.helpers, fields: this.cur.fields, notes: [...new Set([...this.cur.notes, ...r.notes])] };
  }

  row(dax, { table, column } = {}) { return this.rowAst(parseOrResidue(dax), { table, column }); }

  rowAst(ast, { table, column } = {}) {
    this.cur = { name: table, column, helpers: [], fields: [], notes: [] };
    const out = this.lower(ast, { mode: 'row', table, calcColumn: true, vars: new Map() });
    return { ast: out, helpers: this.cur.helpers, fields: this.cur.fields, notes: [...new Set(this.cur.notes)] };
  }

  // ---------------------------------------------------------------- one metric with its structure

  // -> { ast, filterAsts, filters, grain, window, time_intelligence, home_table, filter_tables, notes }
  structured(ast, vars = new Map()) {
    const s = { filters: [], ignore: new Set(), grain: null, window: null, ti: null, home: null, tables: [], notes: [] };
    const core = this.top(ast, s, vars);
    const grain = s.grain || (s.ignore.size ? { type: 'view' } : null);
    if (grain && s.ignore.size) grain.ignore_filters_on = s.ignore.has('*') ? ['*'] : [...s.ignore];
    return {
      ast: core,
      filterAsts: s.filters,
      filters: s.filters.map((f) => tidy(render(f))),
      ...(grain ? { grain } : {}),
      ...(s.window ? { window: s.window } : {}),
      ...(s.ti ? { time_intelligence: s.ti } : {}),
      ...(s.home ? { home_table: s.home } : {}),
      ...(s.tables.length ? { filter_tables: s.tables } : {}),
      formula: tidy(render(core)),
      notes: s.notes,
    };
  }

  // the outermost expression of a metric: CALCULATE / TOTALxTD / RANKX / an iterator put their
  // structure on the metric itself; anything else is an aggregate-context expression
  top(n, s, vars) {
    n = this.unvar(n, vars);
    if (n.t === 'call') {
      const fn = n.fn;
      if (fn === 'CALCULATE') {
        if (!n.args.length) throw new Residue('CALCULATE without an expression');
        for (const f of n.args.slice(1)) this.filterArg(f, s, false, vars);
        if (s.keepCols?.length) this.keepToFixed(s);
        return this.top(n.args[0], s, vars);
      }
      if (fn === 'TOTALYTD' || fn === 'TOTALQTD' || fn === 'TOTALMTD') {
        this.setTi(s, { type: fn.slice(5, 8).toLowerCase(), date: this.dateCol(n.args[1]) });
        if (n.args[2] && n.args[2].t !== 'empty') this.filterArg(n.args[2], s, false, vars);
        return this.top(n.args[0], s, vars);
      }
      if (fn === 'RANKX') return this.rankx(n, s, vars);
      if (ITER[fn] && this.isGrainTable(n.args[0])) {
        const agg = ITER[fn];
        if (!GRAIN_AGG[agg]) throw new Residue(`${fn} over the values of a column (only SUMX / AVERAGEX / MINX / MAXX / MEDIANX map to an include grain)`);
        if (s.grain) throw new Residue(`${fn}: the metric already has a grain`);
        const dims = this.grainDims(n.args[0]);
        const inner = this.structured(n.args[1], vars);
        if (inner.grain || inner.window || inner.time_intelligence) throw new Residue(`${fn}: the per-${dims.join(', ')} expression has its own grain`);
        s.filters.push(...inner.filterAsts); s.notes.push(...inner.notes);
        if (inner.home_table) s.home ||= inner.home_table;
        s.grain = { type: 'include', dimensions: dims, aggregate: GRAIN_AGG[agg] };
        return inner.ast;
      }
      // SUMX(WINDOW(1, ABS, 0, REL, ...), m) = running total; AVERAGEX(WINDOW(-k, REL, j, REL, ...), m) = moving average
      if (ITER[fn] && n.args[0]?.t === 'call' && n.args[0].fn === 'WINDOW') {
        const w = this.windowArgs(n.args[0]);
        const inner = this.structured(n.args[1], vars);
        if (inner.grain || inner.window || inner.time_intelligence || inner.filterAsts.length) throw new Residue(`${fn} over WINDOW of an expression with its own structure`);
        if (s.window) throw new Residue('two windows on one metric');
        if (fn === 'SUMX' && w.from === 1 && w.fromType === 'ABS' && w.to === 0 && w.toType === 'REL') s.window = { type: 'running_total', order_by: w.cols, partition_by: [] };
        else if (fn === 'AVERAGEX' && w.fromType === 'REL' && w.toType === 'REL' && w.from <= 0 && w.to >= 0) s.window = { type: 'moving_average', order_by: w.cols, partition_by: [], frame: { preceding: -w.from, following: w.to } };
        else throw new Residue(`${fn} over WINDOW(${w.from}, ${w.fromType}, ${w.to}, ${w.toType}) (only running totals and moving averages have a neutral window)`);
        if (inner.home_table) s.home ||= inner.home_table;
        return inner.ast;
      }
      const dc = fn === 'COUNTROWS' && distinctCountOf(n);
      if (dc) { const t = this.tableName(dc.table); s.home ||= t; return N.call('COUNT_DISTINCT', [this.onTable(this.lower(dc.expr, { mode: 'row', table: t, vars }), t)]); }
      if (ITER[fn] || fn === 'COUNTROWS') {
        const it = this.iterTable(fn === 'COUNTROWS' ? n.args[0] : n.args[0], s, vars);
        if (fn === 'COUNTROWS') return this.countRows(it, s);
        const row = this.lower(n.args[1], { mode: 'row', table: it.table, vars });
        s.home ||= it.table;
        return N.call(ITER[fn], [this.onTable(row, it.table)]);
      }
    }
    return this.lower(n, { mode: 'agg', s, vars });
  }

  // WINDOW(from, ABS|REL, to, ABS|REL, ALLSELECTED(cols), ORDERBY(cols)) / OFFSET(k, ALLSELECTED(cols), ORDERBY(cols))
  windowArgs(n) {
    const [from, ft, to, tt, rel, ord] = n.args;
    const f = this.int(from); const t = this.int(to);
    if (f === null || t === null) throw new Residue('WINDOW with non-literal bounds');
    return { from: f, fromType: String(ft?.name || '').toUpperCase(), to: t, toType: String(tt?.name || '').toUpperCase(), cols: this.orderCols(rel, ord) };
  }

  orderCols(rel, ord) {
    if (ord && !(ord.t === 'call' && ord.fn === 'ORDERBY')) throw new Residue('window without ORDERBY');
    const byOrder = (ord?.args || []).filter((x) => x.t === 'col');
    if ((ord?.args || []).some((x) => x.t === 'ident' && /^DESC$/i.test(x.name))) throw new Residue('window ordered descending');
    const cols = byOrder.length ? byOrder.map((c) => this.colRef(c)) : this.allCols(rel);
    if (!cols?.length) throw new Residue('window over a table expression');
    return cols;
  }

  // SUMX('Sales', RELATED('Products'[Price])) aggregates over Sales rows: a bare ${Products.Price} would aggregate over
  // Products rows instead, so a row expression that reads another table becomes a hidden calculated field on the iterated table
  onTable(row, table) {
    const refs = [];
    const w = (x) => { if (!x || typeof x !== 'object') return; if (x.t === 'ref') refs.push(x.name); for (const v of Object.values(x)) if (Array.isArray(v)) v.forEach((y) => (Array.isArray(y) ? y.forEach(w) : w(y))); else if (v && typeof v === 'object') w(v); };
    w(row);
    const t = this.tables.get(String(table).toLowerCase())?.name || table;
    if (!refs.some((r) => !r.includes(':') && !r.startsWith(`${t}.`))) return row;
    const base = refs.length === 1 && row.t === 'ref' ? `${refs[0].split('.').slice(1).join('.')} (${refs[0].split('.')[0]})` : `${this.cur.name} (row value)`;
    let name = base; let k = 2;
    const taken = (n) => this.cur.fields.some((f) => f.table === t && f.name === n) || (this.tables.get(t.toLowerCase())?.columns || []).some((c) => c.name.toLowerCase() === n.toLowerCase());
    while (taken(name)) name = `${base} ${k++}`;
    this.cur.fields.push({ table: t, name, ast: row });
    return N.ref(`${t}.${name}`);
  }

  countRows(it, s) {
    if (it.distinctOf) return N.call('COUNT_DISTINCT', [N.ref(it.distinctOf)]);
    if (s.home && s.home !== it.table) throw new Residue(`COUNTROWS(${it.table}) in a metric already based on ${s.home}`);
    s.home = it.table;
    return N.call('COUNT', [N.num(1)]);
  }

  // the table argument of an iterator / COUNTROWS: a table, FILTER(table, cond), VALUES(col)
  iterTable(n, s, vars) {
    n = this.unvar(n, vars);
    const t = this.tableName(n);
    if (t) return { table: t };
    if (n.t === 'call' && n.fn === 'FILTER') {
      const inner = this.iterTable(n.args[0], s, vars);
      const all = this.allArg(n.args[0]);
      if (all) this.applyAll(all, s);
      s.filters.push(this.condition(n.args[1], inner.table, vars));
      return inner;
    }
    if (n.t === 'call' && (n.fn === 'VALUES' || n.fn === 'DISTINCT') && n.args[0]?.t === 'col') {
      const ref = this.colRef(n.args[0]);
      if (n.fn === 'VALUES') this.note('VALUES(column) counts the blank row Power BI adds for unmatched keys; the neutral COUNT_DISTINCT does not');
      return { table: n.args[0].table, distinctOf: ref };
    }
    if (n.t === 'call' && (n.fn === 'ALL' || n.fn === 'REMOVEFILTERS') && n.args.length === 1) {
      const t2 = this.tableName(n.args[0]);
      if (t2) { this.applyAll({ tables: [t2], cols: [] }, s); return { table: t2 }; }
    }
    throw new Residue(`iterating over ${describe(n)}`);
  }

  isGrainTable(n) {
    return n?.t === 'call' && ((['VALUES', 'DISTINCT'].includes(n.fn) && n.args.length === 1 && n.args[0].t === 'col')
      || (n.fn === 'SUMMARIZE' && n.args.length > 1 && n.args.slice(1).every((a) => a.t === 'col')));
  }

  grainDims(n) { return (n.fn === 'SUMMARIZE' ? n.args.slice(1) : n.args).map((c) => this.colRef(c)); }

  rankx(n, s, vars) {
    const [tbl, expr, , order, ties] = n.args;
    const cols = this.allCols(tbl);
    if (!cols?.length) throw new Residue('RANKX over a table expression that is not ALL / ALLSELECTED of columns');
    const inner = this.structured(expr, vars);
    if (inner.grain || inner.window || inner.time_intelligence || inner.filterAsts.length) throw new Residue('RANKX of an expression with its own structure');
    const desc = !order || order.t === 'empty' || /^(DESC|0|FALSE)$/i.test(String(order.name ?? order.v ?? ''));
    const dense = ties && /^DENSE$/i.test(String(ties.name ?? ''));
    s.window = { type: dense ? 'dense_rank' : 'rank', order_by: cols, partition_by: [], direction: desc ? 'desc' : 'asc' };
    
    return inner.ast;
  }

  // ---------------------------------------------------------------- CALCULATE filter arguments

  filterArg(f, s, keep, vars) {
    f = this.unvar(f, vars);
    if (f.t === 'empty') return;
    if (f.t === 'call') {
      const fn = f.fn;
      if (fn === 'KEEPFILTERS') return this.filterArg(f.args[0], s, true, vars);
      if (['ALL', 'REMOVEFILTERS', 'ALLNOBLANKROW', 'ALLCROSSFILTERED'].includes(fn)) return this.applyAll(this.allArg(f), s);
      if (fn === 'ALLEXCEPT') {
        const t = this.tableName(f.args[0]);
        if (!t) throw new Residue('ALLEXCEPT of a table expression');
        if (s.grain) throw new Residue('ALLEXCEPT on a metric that already has a grain');
        s.grain = { type: 'fixed', dimensions: f.args.slice(1).map((c) => this.colRef(c)) };
        if (this.oneSide.has(t.toLowerCase())) this.note(`ALLEXCEPT(${t}, ...) on a dimension table: written as a fixed grain over the whole model`);
        return;
      }
      if (fn === 'ALLSELECTED') {
        if (!f.args.length) { this.fixedKeep(s); return; }
        const cols = this.allCols(f);
        if (!cols) throw new Residue('ALLSELECTED of a table expression');
        if (cols.length && this.tableName(f.args[0])) { this.fixedKeep(s); this.note(`ALLSELECTED(${describe(f.args[0])}) written as ALLSELECTED() (keep the user's selections, drop the chart's split)`); return; }
        if (s.grain) throw new Residue('ALLSELECTED on a metric that already has a grain');
        s.grain = { type: 'exclude', dimensions: cols };
        this.note(`ALLSELECTED(${cols.join(', ')}) written as an exclude grain (the chart's split on it is dropped; a writer must keep the slicer selection)`);
        return;
      }
      if (fn === 'FILTER') {
        const t = this.tableName(f.args[0]);
        const all = this.allArg(f.args[0]);
        const vals = f.args[0]?.t === 'call' && ['VALUES', 'DISTINCT'].includes(f.args[0].fn) && f.args[0].args[0]?.t === 'col' ? f.args[0].args[0] : null;
        if (!t && !all && !vals) throw new Residue(`FILTER over ${describe(f.args[0])}`);
        const home = t || all?.tables?.[0] || (all?.cols?.[0] && splitRef(all.cols[0]).table) || vals?.table;
        const cond = this.condition(f.args[1], home, vars);
        if (all) {
          if (keep) { s.filters.push(cond); return; }
          this.applyAll(all, s);
        }
        s.filters.push(cond);
        return;
      }
      if ((fn === 'VALUES' || fn === 'DISTINCT') && f.args.length === 1 && f.args[0].t === 'col') { (s.keepCols ||= []).push(this.colRef(f.args[0])); return; }
      if (fn === 'OFFSET') {
        const k = this.int(f.args[0]);
        if (k === null || !k) throw new Residue('OFFSET with a non-literal shift');
        if (s.window) throw new Residue('two windows on one metric');
        s.window = { type: 'lookup', offset: k, order_by: this.orderCols(f.args[1], f.args[2]), partition_by: [] };
        return;
      }
      if (fn === 'SAMEPERIODLASTYEAR') { this.setTi(s, { type: 'prior_year', date: this.dateCol(f.args[0]) }); return; }
      if (fn === 'DATEADD') {
        const n = this.int(f.args[1]); const unit = UNIT[String(f.args[2]?.name || '').toUpperCase()];
        if (!unit || n === null) throw new Residue('DATEADD with a non-literal shift');
        if (n >= 0) throw new Residue('DATEADD into the future (only prior periods map to time_intelligence)');
        if (unit === 'year' && n === -1) this.setTi(s, { type: 'prior_year', date: this.dateCol(f.args[0]) });
        else this.setTi(s, { type: 'prior_period', date: this.dateCol(f.args[0]), n: -n, unit });
        return;
      }
      if (fn === 'DATESYTD' || fn === 'DATESQTD' || fn === 'DATESMTD') { this.setTi(s, { type: fn.slice(5, 8).toLowerCase(), date: this.dateCol(f.args[0]) }); return; }
      if (fn === 'DATESINPERIOD') {
        const [d, end, k, u] = f.args;
        const n = this.int(k); const unit = UNIT[String(u?.name || '').toUpperCase()];
        const endOk = end?.t === 'call' && ['MAX', 'LASTDATE'].includes(end.fn) && end.args[0]?.t === 'col' && this.colRef(end.args[0]) === this.dateCol(d);
        if (!endOk || n === null || n >= 0 || !unit) throw new Residue('DATESINPERIOD that does not end at the latest date in context');
        this.setTi(s, { type: 'rolling', date: this.dateCol(d), n: -n, unit });
        return;
      }
      if (NO_EQUIV[fn]) throw new Residue(NO_EQUIV[fn]);
    }
    // a table as a filter: only rows related to it (Looker's "measure over the explore's rows")
    const tn = this.tableName(f);
    if (tn) { if (!s.tables.includes(tn)) s.tables.push(tn); return; }
    // a boolean condition on columns
    const cond = this.condition(f, null, vars);
    s.filters.push(cond);
    if (!keep) for (const r of refsIn(cond)) if (!r.includes(':')) s.ignore.add(r);
  }

  // ALL(T) / ALLSELECTED(T) + VALUES(T[c]) ...: every filter cleared except the current c -> fixed grain on c (Domo FIXED BY)
  keepToFixed(s) {
    const cols = s.keepCols; s.keepCols = [];
    if (s.grain?.type === 'fixed' && !s.grain.dimensions.length) { s.grain.dimensions = cols; return; }
    if (!s.grain && s.ignore.has('*')) { s.ignore.delete('*'); s.grain = { type: 'fixed', dimensions: cols }; return; }
    throw new Residue('VALUES(column) as a filter without ALL / ALLSELECTED of its table');
  }

  fixedKeep(s) {
    if (s.grain) throw new Residue('ALLSELECTED on a metric that already has a grain');
    s.grain = { type: 'fixed', dimensions: [], keep_selections: true };
  }

  // ALL / REMOVEFILTERS argument -> { tables, cols } (null when it isn't one)
  allArg(n) {
    if (n?.t !== 'call' || !['ALL', 'REMOVEFILTERS', 'ALLNOBLANKROW', 'ALLCROSSFILTERED'].includes(n.fn)) return null;
    if (!n.args.length) return { star: true, tables: [], cols: [] };
    const tables = []; const cols = [];
    for (const a of n.args) {
      const t = this.tableName(a);
      if (t) tables.push(t);
      else if (a.t === 'col') cols.push(this.colRef(a));
      else throw new Residue(`${n.fn} of ${describe(a)}`);
    }
    return { tables, cols };
  }

  allCols(n) {
    if (n?.t !== 'call' || !['ALL', 'ALLSELECTED', 'REMOVEFILTERS', 'VALUES'].includes(n.fn)) return null;
    const out = [];
    for (const a of n.args) {
      if (a.t === 'col') out.push(this.colRef(a));
      else { const t = this.tableName(a); if (!t) return null; out.push(...this.tableCols(t)); }
    }
    return out;
  }

  applyAll(all, s) {
    if (!all) return;
    if (all.star) { s.ignore.add('*'); return; }
    for (const c of all.cols) s.ignore.add(c);
    for (const t of all.tables) {
      // ALL(fact) clears every filter that reaches it through relationships; ALL(dimension) only its own columns
      if (!this.oneSide.has(t.toLowerCase())) s.ignore.add('*');
      else for (const c of this.tableCols(t)) s.ignore.add(c);
    }
  }

  setTi(s, ti) {
    if (s.ti) throw new Residue('two time-intelligence filters on one metric');
    s.ti = ti;
  }

  // ---------------------------------------------------------------- expressions

  // cx: { mode: 'agg' | 'row', table (row context), s (metric structure, agg mode), vars, calcColumn, filter }
  lower(n, cx) {
    n = this.unvar(n, cx.vars);
    switch (n.t) {
      case 'num': return N.num(n.v);
      case 'str': return N.str(n.v);
      case 'empty': return N.null();
      case 'col': return this.column(n, cx);
      case 'mref': return this.mref(n, cx);
      case 'tab': case 'ident': {
        if (/^(TRUE|FALSE)$/i.test(n.name || '')) return N.bool(/^TRUE$/i.test(n.name));
        throw new Residue(`table ${n.name} used as a value`);
      }
      case 'un':
        if (n.op === 'NOT') return this.notOf(n.e, cx);
        return n.e.t === 'num' ? N.num(-n.e.v) : N.neg(this.lower(n.e, cx));
      case 'bin': return this.bin(n, cx);
      case 'in': {
        if (n.list.t !== 'list') throw new Residue('IN a table expression');
        return N.in(this.lower(n.e, cx), n.list.items.map((x) => this.lower(x, cx)), !!n.not);
      }
      case 'var': return this.lower(n.ret, { ...cx, vars: this.bindVars(n, cx.vars) });
      case 'call': return this.call(n, cx);
      default: throw new Residue(`DAX ${n.t} expression`);
    }
  }

  column(n, cx) {
    const ref = this.colRef(n);
    if (cx.mode === 'agg') throw new Residue(`column ${n.table}[${n.name}] used outside an aggregate`);
    const pc = this.paramColumns.get(ref.toLowerCase());
    return pc ? N.ref(`param:${pc}`) : N.ref(ref);
  }

  mref(n, cx) {
    const key = String(n.name).toLowerCase();
    if (cx.mode === 'row' && cx.table) {
      const t = this.tables.get(cx.table.toLowerCase());
      const c = t?.columns?.find((x) => x.name.toLowerCase() === key);
      if (c) return N.ref(`${t.name}.${c.name}`);
    }
    const p = this.paramMeasures.get(key);
    if (p) return N.ref(`param:${p}`);
    const m = this.measures.get(key);
    if (!m) throw new Residue(`unknown field [${n.name}]`);
    if (cx.calcColumn) throw new Residue(`measure [${m.name}] in a row-level expression (calculated column or security rule)`);
    if (cx.mode === 'row' && !cx.filter) throw new Residue(`measure [${m.name}] evaluated per row of an iterator (context transition)`);
    if (cx.mode === 'row') return this.helperRef(n, cx, `measure [${m.name}] in a filter condition`);
    return N.ref(`metric:${m.name}`);
  }

  notOf(e, cx) {
    const parts = flatten(e, '&&');
    const guards = parts.filter((p) => isNotBlank(p) && parts.some((q) => q !== p && !isNotBlank(q) && mentions(q, p.e.args[0])));
    if (!guards.length) return N.not(this.lower(e, cx));
    const rest = parts.filter((p) => !guards.includes(p)).map((p) => this.lower(p, cx)).reduce((x, y) => N.bin('AND', x, y));
    return [...guards.map((g) => N.isnull(this.lower(g.e.args[0], cx))), N.not(rest)].reduce((x, y) => N.bin('OR', x, y));
  }

  bin(n, cx) {
    const op = n.op;
    if (op === '&&' || op === '||') {
      // NOT ISBLANK(x) && x = v  ->  x = v   (SQL comparisons with NULL are never TRUE)
      if (op === '&&') {
        const parts = flatten(n, '&&');
        const keep = parts.filter((p) => !(isNotBlank(p) && parts.some((q) => q !== p && !isNotBlank(q) && mentions(q, p.e.args[0]))));
        if (keep.length < parts.length) return keep.map((p) => this.lower(p, cx)).reduce((a, b) => N.bin('AND', a, b));
      }
      return N.bin(op === '&&' ? 'AND' : 'OR', this.lower(n.l, cx), this.lower(n.r, cx));
    }
    // DATE(YEAR(x), MONTH(x), DAY(x)) + TIME(HOUR(x), 0 | MINUTE(x), 0): the hour / minute x falls in
    if (op === '+' && n.r?.t === 'call' && n.r.fn === 'TIME' && n.l?.t === 'call' && n.l.fn === 'DATE') {
      const t = this.truncOf(n.l.args); const [h, mi, sec] = n.r.args;
      const part = (x, fn) => x?.t === 'call' && x.fn === fn && t && same0(x.args[0], t.of);
      if (t?.unit === 'day' && part(h, 'HOUR') && this.int(sec) === 0) {
        if (this.int(mi) === 0) return N.call('DATE_TRUNC', [N.str('hour'), this.lower(t.of, cx)]);
        if (part(mi, 'MINUTE')) return N.call('DATE_TRUNC', [N.str('minute'), this.lower(t.of, cx)]);
      }
    }
    // DATE(YEAR(x), MONTH(x), DAY(x)) - WEEKDAY(x, 1) + 1: the Sunday a date's week starts on
    if (op === '+' && n.r?.t === 'num' && n.r.v === 1 && n.l?.t === 'bin' && n.l.op === '-' && n.l.r?.t === 'call' && n.l.r.fn === 'WEEKDAY' && (this.int(n.l.r.args[1]) ?? 1) === 1 && n.l.l?.t === 'call' && n.l.l.fn === 'DATE') {
      const t = this.truncOf(n.l.l.args);
      if (t?.unit === 'day' && same0(t.of, n.l.r.args[0])) { const x = this.lower(t.of, cx); return N.call('DATEADD', [N.str('day'), N.neg(N.call('DAYOFWEEK', [x])), N.call('DATE_TRUNC', [N.str('day'), x])]); }
    }
    // DATE(YEAR(x), MONTH(x), DAY(x)) - WEEKDAY(x, 3): the Monday a date's week starts on
    if (op === '-' && n.r?.t === 'call' && n.r.fn === 'WEEKDAY' && this.int(n.r.args[1]) === 3 && n.l?.t === 'call' && n.l.fn === 'DATE') {
      const t = this.truncOf(n.l.args);
      if (t?.unit === 'day' && same0(t.of, n.r.args[0])) { this.note('week starts on Monday'); return N.call('DATE_TRUNC', [N.str('week'), this.lower(t.of, cx)]); }
    }
    const l = this.lower(n.l, cx); const r = this.lower(n.r, cx);
    if (CMP[op]) return N.bin(CMP[op], l, r);
    if (op === '&' && cx.guarded) return N.bin('||', l, r);
    if (op === '&') { this.note('& concatenation: DAX treats a blank part as empty text, the neutral || gives NULL'); return N.bin('||', l, r); }
    if (op === '/') { this.note('/ in DAX errors on zero (DIVIDE does not); the neutral / is divide-by-zero safe'); return N.bin('/', l, r); }
    if (op === '+' || op === '-' || op === '*') {
      if ((op === '+' || op === '-') && !isLit(n.l) && !isLit(n.r) && !cx.guarded) this.note(`${op} in DAX treats a blank operand as 0; the neutral ${op} gives NULL when either side is NULL`);
      return N.bin(op, l, r);
    }
    throw new Residue(`operator ${op}`);
  }

  call(n, cx) {
    const fn = n.fn; const a = n.args;
    const L = (x) => this.lower(x, cx);
    const need = (k) => { if (a.length < k) throw new Residue(`${fn} needs ${k} argument(s)`); };
    if (NO_EQUIV[fn]) throw new Residue(NO_EQUIV[fn]);
    // aggregates
    if (AGG[fn] && !(fn === 'MIN' || fn === 'MAX') || ((fn === 'MIN' || fn === 'MAX') && a.length === 1)) {
      if (cx.mode === 'row' && !cx.filter) throw new Residue(`${fn} in a row-level expression (context transition)`);
      if (cx.mode === 'row') return this.helperRef(n, cx, `${fn} in a filter condition`);
      if (fn === 'DISTINCTCOUNT') this.note('DISTINCTCOUNT counts a blank as one value; COUNT_DISTINCT does not');
      if (a[0]?.t !== 'col') throw new Residue(`${fn} of ${describe(a[0])}`);
      return N.call(AGG[fn], [N.ref(this.colRef(a[0]))]);
    }
    if (fn === 'PATHITEM' && a[0]?.t === 'call' && a[0].fn === 'SUBSTITUTE' && a[0].args[2]?.t === 'str' && a[0].args[2].v === '|' && a.length === 2) {
      // PATHITEM(SUBSTITUTE(x, sep, "|"), n): how ATA writes SPLIT_PART (exact unless the text holds "|")
      return N.call('SPLIT_PART', [L(a[0].args[0]), L(a[0].args[1]), L(a[1])]);
    }
    if (ITER[fn] || fn === 'COUNTROWS' || fn === 'CALCULATE' || fn === 'RANKX' || fn.startsWith('TOTAL')) {
      // a calculated column's CALCULATE(agg, ALLEXCEPT(T, cols)): a fixed level of detail evaluated per row (Tableau FIXED)
      if (cx.calcColumn && fn === 'CALCULATE') return this.fixedPerRow(n, cx);
      if (cx.mode === 'row' && !cx.filter) throw new Residue(`${fn} in a row-level expression (context transition)`);
      return this.helperRef(n, cx, null);
    }
    switch (fn) {
      case 'BLANK': return N.null();
      case 'TRUE': return N.bool(true);
      case 'FALSE': return N.bool(false);
      case 'ISBLANK': need(1); return N.isnull(L(a[0]));
      case 'NOT': need(1); return this.notOf(a[0], cx);
      case 'AND': need(2); return N.bin('AND', L(a[0]), L(a[1]));
      case 'OR': need(2); return N.bin('OR', L(a[0]), L(a[1]));
      case 'IF': {
        need(2);
        // IF(ISBLANK(a) || ISBLANK(b), BLANK(), core) -> core: ATA's guard for SQL NULL propagation
        const guarded = this.nullGuard(n);
        if (guarded) return this.lower(guarded, { ...cx, guarded: true });
        return N.case([[L(a[0]), L(a[1])]], a[2] && a[2].t !== 'empty' ? L(a[2]) : null);
      }
      case 'IF.EAGER': need(2); return N.case([[L(a[0]), L(a[1])]], a[2] ? L(a[2]) : null);
      case 'SWITCH': {
        need(3);
        const isTrue = a[0].t === 'call' && a[0].fn === 'TRUE';
        const pairs = []; let i = 1;
        for (; i + 1 < a.length; i += 2) pairs.push([L(a[i]), L(a[i + 1])]);
        const otherwise = i < a.length ? L(a[i]) : null;
        return isTrue ? N.case(pairs, otherwise) : N.case(pairs, otherwise, L(a[0]));
      }
      case 'COALESCE': need(2); return N.call('COALESCE', a.map(L));
      case 'DIVIDE': {
        need(2);
        const x = L(a[0]); const y = L(a[1]);
        if (!a[2] || a[2].t === 'empty') return N.bin('/', x, y);
        return N.case([[N.bin('OR', N.isnull(y), N.bin('=', y, N.num(0))), L(a[2])]], N.bin('/', x, y));
      }
      case 'ABS': case 'SQRT': case 'EXP': case 'LN': case 'LOG10': case 'SIGN': need(1); return N.call(fn, [L(a[0])]);
      case 'POWER': need(2); return N.call('POWER', [L(a[0]), L(a[1])]);
      case 'LOG': need(1); return a[1] ? N.call('LOG', [L(a[1]), L(a[0])]) : N.call('LOG10', [L(a[0])]);
      case 'ROUND': need(1); return N.call('ROUND', [L(a[0]), a[1] ? L(a[1]) : N.num(0)]);
      case 'ROUNDDOWN': case 'TRUNC': need(1); if (a[1] && this.int(a[1]) !== 0) throw new Residue(`${fn} to ${describe(a[1])} digits`); return N.call('TRUNC', [L(a[0])]);
      case 'ROUNDUP': need(1); if (a[1] && this.int(a[1]) !== 0) throw new Residue('ROUNDUP to digits'); this.note('ROUNDUP rounds away from zero; CEIL rounds up (differs for negative values)'); return N.call('CEIL', [L(a[0])]);
      case 'INT': need(1); return N.call('FLOOR', [L(a[0])]);
      case 'FLOOR': case 'CEILING': {
        // FLOOR(x, step): x rounded down to a multiple of step (a bin)
        need(2); const fx = fn === 'FLOOR' ? 'FLOOR' : 'CEIL'; const step = L(a[1]);
        if (fn === 'FLOOR') this.note('FLOOR(x, step): DAX rounds negative values toward zero for a positive step only when x is negative and step positive; values below zero may differ');
        return N.bin('*', N.call(fx, [N.bin('/', L(a[0]), step)]), step);
      }
      case 'MOD': need(2); this.note('MOD: DAX takes the sign of the divisor, SQL the sign of the dividend'); return N.call('MOD', [L(a[0]), L(a[1])]);
      case 'QUOTIENT': need(2); return N.call('TRUNC', [N.bin('/', L(a[0]), L(a[1]))]);
      case 'MIN': case 'MAX': need(2); return N.call(fn === 'MAX' ? 'GREATEST' : 'LEAST', [L(a[0]), L(a[1])]);
      case 'UPPER': case 'LOWER': case 'TRIM': need(1); return N.call(fn, [L(a[0])]);
      case 'LEN': need(1); return N.call('LENGTH', [L(a[0])]);
      case 'LEFT': case 'RIGHT': need(1); return N.call(fn, [L(a[0]), a[1] ? L(a[1]) : N.num(1)]);
      case 'MID': need(3); return N.call('SUBSTR', [L(a[0]), L(a[1]), L(a[2])]);
      case 'SUBSTITUTE': need(3); if (a[3]) throw new Residue('SUBSTITUTE of one occurrence'); return N.call('REPLACE', [L(a[0]), L(a[1]), L(a[2])]);
      case 'CONCATENATE': need(2); this.note('CONCATENATE: DAX treats a blank part as empty text, the neutral || gives NULL'); return N.bin('||', L(a[0]), L(a[1]));
      case 'CONTAINSSTRINGEXACT': need(2); return N.call('CONTAINS', [L(a[0]), L(a[1])]);
      case 'CONTAINSSTRING': need(2); return N.call('CONTAINS', [N.call('LOWER', [L(a[0])]), N.call('LOWER', [L(a[1])])]);
      case 'EXACT': need(2); return N.bin('=', L(a[0]), L(a[1]));
      case 'FIND': case 'SEARCH': need(2); if (fn === 'SEARCH') this.note('SEARCH is case-insensitive; POSITION is case-sensitive'); return N.call('POSITION', [L(a[0]), L(a[1])]);
      case 'VALUE': need(1); return N.cast(L(a[0]), 'NUMBER');
      case 'DATEVALUE': need(1); this.note('DATEVALUE reads the text in the model locale; CAST(... AS DATE) uses the warehouse date format'); return N.cast(L(a[0]), 'DATE');
      case 'EOMONTH': {
        need(2); const k = this.int(a[1]); if (k === null) throw new Residue('EOMONTH with a non-literal month shift');
        return N.call('DATEADD', [N.str('day'), N.num(-1), N.call('DATEADD', [N.str('month'), N.num(k + 1), N.call('DATE_TRUNC', [N.str('month'), L(a[0])])])]);
      }
      case 'MROUND': need(2); return N.bin('*', N.call('ROUND', [N.bin('/', L(a[0]), L(a[1])), N.num(0)]), L(a[1]));
      case 'CONVERT': {
        need(2); const ty = String(a[1].name || '').toUpperCase();
        const to = { STRING: 'TEXT', INTEGER: 'INTEGER', INT64: 'INTEGER', DOUBLE: 'NUMBER', CURRENCY: 'NUMBER', DECIMAL: 'NUMBER', BOOLEAN: 'BOOLEAN', DATETIME: 'TIMESTAMP', DATE: 'DATE' }[ty];
        if (!to) throw new Residue(`CONVERT to ${ty}`);
        return N.cast(L(a[0]), to);
      }
      case 'FORMAT': {
        need(2);
        const f = a[1].t === 'str' ? a[1].v : null;
        if (f === 'MMM') return N.call('MONTHNAME', [L(a[0])]);
        // year / year-month / year-month-day as text (a dimension, not a display format)
        if (f !== null && /^yyyy(-MM(-dd)?)?$/.test(f)) {
          const x = L(a[0]); const txt = (v) => N.cast(v, 'TEXT'); const two = (v) => N.call('RIGHT', [N.bin('||', N.str('0'), txt(v)), N.num(2)]);
          let out = txt(N.call('YEAR', [x]));
          if (f.includes('MM')) out = N.bin('||', N.bin('||', out, N.str('-')), two(N.call('MONTH', [x])));
          if (f.includes('dd')) out = N.bin('||', N.bin('||', out, N.str('-')), two(N.call('DAY', [x])));
          return out;
        }
        if (f === 'ddd') return N.call('DAYNAME', [L(a[0])]);
        if (f === 'MMMM') return N.call('MONTHNAME_FULL', [L(a[0])]);
        if (f === 'dddd') return N.call('DAYNAME_FULL', [L(a[0])]);
        throw new Residue(`FORMAT(..., ${f === null ? 'an expression' : `"${f}"`}): set the format on the field instead`);
      }
      case 'TODAY': return N.call('CURRENT_DATE');
      case 'NOW': case 'UTCNOW': return N.call('CURRENT_TIMESTAMP');
      case 'YEAR': case 'MONTH': case 'DAY': case 'QUARTER': case 'HOUR': case 'MINUTE': case 'SECOND': need(1); return N.call(fn, [L(a[0])]);
      case 'WEEKNUM': need(1); this.note('WEEKNUM: week numbering differs between tools (Sunday vs ISO weeks)'); return N.call('WEEK', [L(a[0])]);
      case 'WEEKDAY': {
        // neutral DAYOFWEEK: 0 = Sunday (as ATA's sqlexpr reads it)
        need(1); const k = a[1] ? this.int(a[1]) : 1;
        const dow = N.call('DAYOFWEEK', [L(a[0])]);
        if (k === 1) return N.bin('+', dow, N.num(1));                                          // 1 = Sunday .. 7
        if (k === 2) return N.bin('+', N.call('MOD', [N.bin('+', dow, N.num(6)), N.num(7)]), N.num(1)); // 1 = Monday .. 7
        if (k === 3) return N.call('MOD', [N.bin('+', dow, N.num(6)), N.num(7)]);                // 0 = Monday .. 6
        throw new Residue(`WEEKDAY(..., ${k})`);
      }
      case 'PERCENTILE.INC': case 'PERCENTILEX.INC': {
        // contract extension PERCENTILE(x, p): the inclusive percentile, an aggregate
        if (cx.mode === 'row') throw new Residue(`${fn} in a row-level expression`);
        const [col, p] = fn === 'PERCENTILE.INC' ? a : [a[1], a[2]];
        if (fn === 'PERCENTILEX.INC') { const t = this.tableName(a[0]); if (!t) throw new Residue('PERCENTILEX.INC over a table expression'); if (cx.s) cx.s.home ||= t; }
        if (col?.t !== 'col' || this.int(p) === null && p?.t !== 'num') throw new Residue(`${fn} of an expression`);
        return N.call('PERCENTILE', [N.ref(this.colRef(col)), N.num(p.v)]);
      }
      case 'DATE': {
        need(3);
        const t = this.truncOf(a);
        if (t) return N.call('DATE_TRUNC', [N.str(t.unit), L(t.of)]);
        return N.call('DATE', a.map(L));
      }
      case 'EDATE': need(2); return N.call('DATEADD', [N.str('month'), L(a[1]), L(a[0])]);
      case 'DATEDIFF': {
        need(3); const unit = UNIT[String(a[2].name || '').toUpperCase()];
        if (!unit) throw new Residue('DATEDIFF unit');
        return N.call('DATEDIFF', [N.str(unit), L(a[0]), L(a[1])]);
      }
      case 'RELATED': {
        need(1); if (a[0].t !== 'col') throw new Residue('RELATED of an expression');
        if (cx.mode !== 'row') throw new Residue('RELATED outside a row context');
        return N.ref(this.colRef(a[0]));
      }
      case 'LOOKUPVALUE': {
        if (a.length !== 3 && a.length !== 4) throw new Residue('LOOKUPVALUE with several search columns');
        if (a[0].t !== 'col' || a[1].t !== 'col') throw new Residue('LOOKUPVALUE of an expression');
        return N.call('LOOKUP', [N.ref(this.colRef(a[0])), N.ref(this.colRef(a[1])), L(a[2]), ...(a[3] ? [L(a[3])] : [])]);
      }
      case 'SELECTEDVALUE': {
        need(1);
        const p = a[0].t === 'col' ? this.paramColumns.get(this.colRef(a[0]).toLowerCase()) : null;
        if (p) return N.ref(`param:${p}`);
        throw new Residue('SELECTEDVALUE of a column that is not a parameter (filter-state introspection)');
      }
      case 'USERPRINCIPALNAME': case 'USERNAME': case 'USEROBJECTID': return N.ref('user:email');
      default: throw new Residue(`DAX function ${fn}()`);
    }
  }

  // a structure-carrying sub-expression -> a hidden helper metric the parent references
  helperRef(n, cx, why) {
    if (cx.calcColumn) throw new Residue(why || `${describe(n)} in a calculated column`);
    const r = this.structured(n, cx.vars);
    const name = `${this.cur.name} (part ${this.cur.helpers.length + 1})`;
    this.cur.helpers.push({ name, ...r });
    if (cx.mode === 'row') this.note(`${describe(n)} inside a row-level condition is evaluated once for the metric (as DAX evaluates a CALCULATE filter argument)`);
    return N.ref(`metric:${name}`);
  }

  fixedPerRow(n, cx) {
    const r = this.structured(n, cx.vars);
    const g = r.grain;
    if (!(g?.type === 'fixed' && !g.keep_selections) || r.filterAsts.length || r.window || r.time_intelligence || r.filter_tables || (g.ignore_filters_on || []).length)
      throw new Residue('CALCULATE in a calculated column other than a fixed level of detail (ALLEXCEPT on the row\'s table)');
    const name = `${this.cur.column || this.cur.name} (per ${g.dimensions.map((d) => d.split('.').slice(1).join('.')).join(', ') || 'all rows'})`;
    const unique = this.cur.helpers.some((h) => h.name === name) ? `${name} (${this.cur.helpers.length + 1})` : name;
    this.cur.helpers.push({ name: unique, ...r });
    return N.ref(`metric:${unique}`);
  }

  // a boolean filter condition: row-level over columns; aggregates/measures inside become helper metrics
  condition(n, table, vars) {
    return this.lower(n, { mode: 'row', table, vars, filter: true });
  }

  // ---------------------------------------------------------------- helpers

  nullGuard(n) {
    const [c, t, e] = n.args;
    if (!(t?.t === 'call' && t.fn === 'BLANK') || !e || e.t === 'empty') return null;
    const parts = flatten(c, '||');
    if (!parts.every((p) => p.t === 'call' && p.fn === 'ISBLANK')) return null;
    return parts.every((p) => mentions(e, p.args[0])) ? e : null;
  }

  // DATE(YEAR(x), MONTH(x), 1) and friends -> DATE_TRUNC
  truncOf([y, m, d]) {
    const of = y?.t === 'call' && y.fn === 'YEAR' ? y.args[0] : null;
    if (!of) return null;
    const same = (x, fn) => x?.t === 'call' && x.fn === fn && same0(x.args[0], of);
    const one = (x) => x?.t === 'num' && x.v === 1;
    if (one(m) && one(d)) return { unit: 'year', of };
    if (same(m, 'MONTH') && one(d)) return { unit: 'month', of };
    if (same(m, 'MONTH') && same(d, 'DAY')) return { unit: 'day', of };
    // (QUARTER(x) - 1) * 3 + 1
    if (one(d) && m?.t === 'bin' && m.op === '+' && one(m.r) && m.l.t === 'bin' && m.l.op === '*' && m.l.r?.v === 3 && m.l.l.t === 'bin' && m.l.l.op === '-' && same(m.l.l.l, 'QUARTER')) return { unit: 'quarter', of };
    return null;
  }

  dateCol(n) {
    if (n?.t === 'col') return this.colRef(n);
    throw new Residue(`time intelligence over ${describe(n)} (needs a date column)`);
  }

  colRef(n) {
    if (n?.t !== 'col') throw new Residue(`expected a column, found ${describe(n)}`);
    const t = this.tables.get(String(n.table).toLowerCase());
    if (!t) throw new Residue(`unknown table ${n.table}`);
    const c = (t.columns || []).find((x) => x.name.toLowerCase() === String(n.name).toLowerCase());
    if (!c) {
      if (this.measures.has(String(n.name).toLowerCase())) throw new Residue(`${n.table}[${n.name}] is a measure used as a column`);
      throw new Residue(`unknown column ${n.table}[${n.name}]`);
    }
    return `${t.name}.${c.name}`;
  }

  tableName(n) {
    if (!n) return null;
    if (n.t === 'tab' || n.t === 'ident') {
      const t = this.tables.get(String(n.name).toLowerCase());
      return t ? t.name : null;
    }
    return null;
  }

  tableCols(t) { return (this.tables.get(t.toLowerCase())?.columns || []).map((c) => `${this.tables.get(t.toLowerCase()).name}.${c.name}`); }

  int(n) {
    if (n?.t === 'num') return Math.trunc(n.v);
    if (n?.t === 'un' && n.op === '-' && n.e?.t === 'num') return -Math.trunc(n.e.v);
    return null;
  }

  note(m) { this.cur.notes.push(m); }

  bindVars(n, outer) {
    const vars = new Map(outer || []);
    for (const [name, v] of n.vars) vars.set(String(name).toLowerCase(), { ast: v, scalar: isConstant(v) });
    return vars;
  }

  // VAR x = ... RETURN ... : inline; a non-constant VAR used under a context change is not the same thing
  unvar(n, vars) {
    if (n?.t === 'var') {
      const inner = this.bindVars(n, vars);
      for (const [k, v] of inner) if (!v.scalar && usedUnderContextChange(n.ret, k)) throw new Residue(`VAR ${k} is evaluated before a CALCULATE / iterator that uses it`);
      vars = inner;
      return this.unvar(substitute(n.ret, inner), vars);
    }
    if (n?.t === 'ident' && vars?.has(String(n.name).toLowerCase())) return this.unvar(vars.get(String(n.name).toLowerCase()).ast, vars);
    return n;
  }
}

// ------------------------------------------------------------------ AST utilities

// COUNTROWS(FILTER(DISTINCT(SELECTCOLUMNS(T, "v", expr)), NOT ISBLANK([v]))): how ATA writes COUNT(DISTINCT expr)
function distinctCountOf(n) {
  const f = n.args[0];
  if (!(f?.t === 'call' && f.fn === 'FILTER')) return null;
  const d = f.args[0]; const c = f.args[1];
  if (!(d?.t === 'call' && d.fn === 'DISTINCT' && d.args[0]?.t === 'call' && d.args[0].fn === 'SELECTCOLUMNS')) return null;
  const [table, name, expr] = d.args[0].args;
  if (d.args[0].args.length !== 3 || name?.t !== 'str') return null;
  const ok = isNotBlank(c) && c.e.args[0]?.t === 'mref' && c.e.args[0].name === name.v;
  return ok && (table?.t === 'tab' || table?.t === 'ident') ? { table, expr } : null;
}

function parseOrResidue(dax) {
  try { return parseDax(dax); } catch (e) { throw new Residue(`DAX does not parse: ${e.message}`); }
}

const isLit = (n) => n?.t === 'num' || n?.t === 'str' || (n?.t === 'call' && n.fn === 'BLANK');
const isNotBlank = (p) => p?.t === 'un' && p.op === 'NOT' && p.e?.t === 'call' && p.e.fn === 'ISBLANK';
const same0 = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function mentions(n, x) {
  if (same0(n, x)) return true;
  if (!n || typeof n !== 'object') return false;
  return Object.values(n).some((v) => (Array.isArray(v) ? v.some((y) => (Array.isArray(y) ? y.some((z) => mentions(z, x)) : mentions(y, x))) : v && typeof v === 'object' && mentions(v, x)));
}
function flatten(n, op) { return n?.t === 'bin' && n.op === op ? [...flatten(n.l, op), ...flatten(n.r, op)] : [n]; }
function isConstant(n) {
  if (!n || typeof n !== 'object') return true;
  if (n.t === 'col' || n.t === 'mref' || n.t === 'tab') return false;
  if (n.t === 'call' && !['BLANK', 'TRUE', 'FALSE', 'DATE', 'TODAY', 'NOW'].includes(n.fn)) return false;
  return Object.values(n).every((v) => (Array.isArray(v) ? v.every((y) => (Array.isArray(y) ? y.every(isConstant) : isConstant(y))) : !(v && typeof v === 'object') || isConstant(v)));
}
function usedUnderContextChange(n, name, under = false) {
  if (!n || typeof n !== 'object') return false;
  if (n.t === 'ident' && String(n.name).toLowerCase() === name) return under;
  const changes = n.t === 'call' && (n.fn === 'CALCULATE' || n.fn === 'CALCULATETABLE' || ITER[n.fn] || n.fn === 'FILTER' || n.fn === 'RANKX');
  return Object.values(n).some((v) => (Array.isArray(v) ? v.some((y) => (Array.isArray(y) ? y.some((z) => usedUnderContextChange(z, name, under || changes)) : usedUnderContextChange(y, name, under || changes))) : v && typeof v === 'object' && usedUnderContextChange(v, name, under || changes)));
}
function substitute(n, vars) {
  if (!n || typeof n !== 'object') return n;
  if (n.t === 'ident' && vars.has(String(n.name).toLowerCase())) return substitute(vars.get(String(n.name).toLowerCase()).ast, vars);
  if (Array.isArray(n)) return n.map((x) => substitute(x, vars));
  const out = {};
  for (const [k, v] of Object.entries(n)) out[k] = Array.isArray(v) ? v.map((x) => substitute(x, vars)) : v && typeof v === 'object' ? substitute(v, vars) : v;
  return out;
}
function refsIn(n) { const out = []; const w = (x) => { if (!x || typeof x !== 'object') return; if (x.t === 'ref') out.push(x.name); for (const v of Object.values(x)) if (Array.isArray(v)) v.forEach((y) => (Array.isArray(y) ? y.forEach(w) : w(y))); else if (v && typeof v === 'object') w(v); }; w(n); return [...new Set(out)]; }
function splitRef(r) { const i = r.indexOf('.'); return { table: r.slice(0, i), column: r.slice(i + 1) }; }

export function describe(n) {
  if (!n) return 'nothing';
  switch (n.t) {
    case 'col': return `${n.table}[${n.name}]`;
    case 'mref': return `[${n.name}]`;
    case 'tab': case 'ident': return n.name;
    case 'call': return `${n.fn}(...)`;
    case 'num': return String(n.v);
    case 'str': return `"${n.v}"`;
    default: return `a ${n.t} expression`;
  }
}
