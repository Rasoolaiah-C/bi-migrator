// DAX (AST from powerbi/daxparse.mjs) -> Tableau calculation formulas.
//
// Measures become aggregate calcs, calculated columns become row-level calcs. DAX filter
// context maps onto Tableau like this (details: refs/dax-to-tableau.md):
//   CALCULATE boolean / FILTER filters  -> conditions pushed into every aggregate: SUM(IIF(cond, x, NULL))
//   ALL / REMOVEFILTERS(table)          -> {FIXED : ...}
//   ALL / REMOVEFILTERS(column)         -> {EXCLUDE [c] : ...}
//   ALLEXCEPT(T, cols)                  -> {FIXED cols : ...}
//   ALLSELECTED()                       -> TOTAL(...)  (table calc)
//   iterators over VALUES(col)          -> AGG({INCLUDE [col] : ...})
//   RANKX                               -> RANK / RANK_DENSE (table calc, addressed on the column)
//   context transition in a column     -> {FIXED [row key] : ...}
// Anything without a faithful equivalent throws TranslationGap; the caller writes a NULL
// placeholder that keeps the DAX, and lists it in the migration report.

import { parseDax, TranslationGap, walk } from '../../../lib/powerbi/daxparse.mjs';

export { TranslationGap };

const TIME_INTEL = new Set(['TOTALYTD', 'TOTALQTD', 'TOTALMTD', 'DATESYTD', 'DATESQTD', 'DATESMTD', 'SAMEPERIODLASTYEAR', 'DATEADD', 'PARALLELPERIOD',
  'PREVIOUSDAY', 'PREVIOUSMONTH', 'PREVIOUSQUARTER', 'PREVIOUSYEAR', 'NEXTDAY', 'NEXTMONTH', 'NEXTQUARTER', 'NEXTYEAR', 'DATESINPERIOD',
  'OPENINGBALANCEMONTH', 'OPENINGBALANCEQUARTER', 'OPENINGBALANCEYEAR', 'CLOSINGBALANCEMONTH', 'CLOSINGBALANCEQUARTER', 'CLOSINGBALANCEYEAR',
  'STARTOFMONTH', 'STARTOFQUARTER', 'STARTOFYEAR', 'ENDOFMONTH', 'ENDOFQUARTER', 'ENDOFYEAR', 'FIRSTDATE', 'LASTDATE', 'FIRSTNONBLANK', 'LASTNONBLANK']);
const NO_EQUIV = {
  USERELATIONSHIP: 'Tableau has no inactive relationships', CROSSFILTER: 'Tableau relationships always filter both ways',
  TOPN: 'use a Top N filter on the sheet', CALCULATETABLE: 'table expression', SUMMARIZECOLUMNS: 'table expression', ADDCOLUMNS: 'table expression',
  CONCATENATEX: 'no string aggregation in Tableau calcs', EARLIER: 'nested row context', EARLIEST: 'nested row context',
  PATH: 'parent-child hierarchy', PATHITEM: 'parent-child hierarchy', PATHCONTAINS: 'parent-child hierarchy', PATHLENGTH: 'parent-child hierarchy',
  ISFILTERED: 'filter-state introspection', ISCROSSFILTERED: 'filter-state introspection', ISINSCOPE: 'filter-state introspection', HASONEFILTER: 'filter-state introspection',
  TREATAS: 'virtual relationship', GENERATE: 'table expression', CROSSJOIN: 'table expression', UNION: 'table expression', NATURALINNERJOIN: 'table expression',
  INDEX: 'DAX window function', ROWNUMBER: 'DAX window function', RANK: 'DAX window function',
  NAMEOF: 'field parameter', PRODUCTX: 'no product aggregate', GEOMEANX: 'no geometric mean', GEOMEAN: 'no geometric mean', 'PERCENTILE.EXC': 'exclusive percentile',
  ISERROR: 'no error values in Tableau', REPT: 'no string repeat', ISONORAFTER: 'table expression', CONTAINS: 'table lookup', SELECTCOLUMNS: 'table expression',
};
const ITER = { SUMX: 'SUM', AVERAGEX: 'AVG', MINX: 'MIN', MAXX: 'MAX', COUNTX: 'COUNT', COUNTAX: 'COUNT', MEDIANX: 'MEDIAN', 'STDEVX.S': 'STDEV', 'STDEVX.P': 'STDEVP', 'VARX.S': 'VAR', 'VARX.P': 'VARP' };
const AGG1 = { SUM: 'SUM', AVERAGE: 'AVG', AVERAGEA: 'AVG', MIN: 'MIN', MAX: 'MAX', MINA: 'MIN', MAXA: 'MAX', COUNT: 'COUNT', COUNTA: 'COUNT', MEDIAN: 'MEDIAN', 'STDEV.S': 'STDEV', 'STDEV.P': 'STDEVP', 'VAR.S': 'VAR', 'VAR.P': 'VARP', DISTINCTCOUNT: 'COUNTD', DISTINCTCOUNTNOBLANK: 'COUNTD' };
const UNITS = { SECOND: 'second', MINUTE: 'minute', HOUR: 'hour', DAY: 'day', WEEK: 'week', MONTH: 'month', QUARTER: 'quarter', YEAR: 'year' };

const tstr = (s) => `"${String(s).replace(/"/g, '""')}"`;
// index of the bracket closing the one at `start` (skips string literals and [field] names)
function closes(s, start) {
  const open = s[start]; const close = { '(': ')', '{': '}' }[open];
  let d = 0; let q = null;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) { if (s[i + 1] === q) { i++; continue; } q = null; }
      continue;
    }
    if (c === '"' || c === "'") q = c;
    else if (c === '[') q = ']';
    else if (c === open) d++;
    else if (c === close && --d === 0) return i;
  }
  return -1;
}
const unparen = (s) => { s = String(s); while (s.startsWith('(') && closes(s, 0) === s.length - 1) s = s.slice(1, -1); return s; };
function atomic(f) {
  if (/^(-?\d+(\.\d+)?|TRUE|FALSE|NULL)$/.test(f)) return true;
  if (/^"(?:[^"]|"")*"$/.test(f)) return true;
  if (/^\[(?:[^\]]|\]\])*\](\.\[(?:[^\]]|\]\])*\])?$/.test(f)) return true;
  const call = /^[A-Za-z_]\w*\(/.exec(f);
  if (call) return closes(f, call[0].length - 1) === f.length - 1;
  if (f.startsWith('(') || f.startsWith('{')) return closes(f, 0) === f.length - 1;
  return false;
}
const pdt = (p) => (p.datatype === 'string' ? 'string' : p.datatype === 'boolean' ? 'bool' : 'number');
const R = (f, o = {}) => ({ f, agg: false, dt: null, cst: false, ...o });
const isAggFn = (n) => n?.t === 'call' && (AGG1[n.fn] || ITER[n.fn] || ['CALCULATE', 'COUNTROWS', 'COUNTBLANK', 'RANKX', 'SELECTEDVALUE', 'HASONEVALUE', 'PERCENTILE.INC', 'DISTINCTCOUNT'].includes(n.fn));

export class CalcTranslator {
  constructor(tm) {
    this.tm = tm;
    this.measures = new Map(); // name -> state
    for (const t of tm.pbi.model.tables) for (const m of t.measures || []) this.measures.set(m.name, { table: t.name, name: m.name, expression: m.expression, src: m, state: 'pending' });
    this.columns = new Map(); // key -> state
    for (const t of tm.pbi.model.tables) for (const c of t.columns || []) if (c.type === 'calculated') this.columns.set(tm.key(t.name, c.name), { table: t.name, name: c.name, expression: c.expression, src: c, state: 'pending' });
  }

  // ------------------------------------------------------------ public entry points

  measure(name) {
    const m = this.measures.get(name);
    if (!m) throw new TranslationGap(`unknown measure [${name}]`);
    if (m.state === 'done') return m;
    if (m.state === 'gap') throw new TranslationGap(`depends on untranslated measure [${name}]`);
    if (m.state === 'busy') throw new TranslationGap(`circular measure reference through [${name}]`);
    const p = this.paramOfMeasure(name);
    if (p) { Object.assign(m, { state: 'done', param: p, f: `[Parameters].[${p.name}]`, dt: pdt(p) }); return m; }
    m.state = 'busy';
    try {
      const ast = parseDax(m.expression);
      const ctx = this.ctx('measure', null);
      const r = this.tr(ast, ctx);
      const ds = ctx.ds.v || this.homeDs(m.table);
      if (!ds) throw new TranslationGap('reads no table that was converted');
      Object.assign(m, { state: 'done', ds, local: this.tm.calcName(ds, `m|${name}`), f: unparen(r.f), dt: r.dt, agg: r.agg, tableCalc: ctx.tcs.v, warnings: [...new Set(ctx.w)], intDt: /^(COUNT|COUNTD|RANK|RANK_DENSE)\(/.test(unparen(r.f)) });
      return m;
    } catch (e) {
      m.state = 'gap'; m.error = e.message;
      throw e;
    }
  }

  column(table, name) {
    const c = this.columns.get(this.tm.key(table, name));
    if (!c) throw new TranslationGap(`unknown column ${table}[${name}]`);
    if (c.state === 'done') return c;
    if (c.state === 'gap') throw new TranslationGap(`depends on untranslated column ${table}[${name}]`);
    if (c.state === 'busy') throw new TranslationGap(`circular column reference through ${table}[${name}]`);
    c.state = 'busy';
    try {
      const ds = this.tm.tableDs.get(table);
      if (!ds) throw new TranslationGap(`table '${table}' was not converted`);
      const ctx = this.ctx('row', table);
      ctx.ds.v = ds;
      const r = this.tr(parseDax(c.expression), ctx);
      Object.assign(c, { state: 'done', ds, local: this.tm.calcName(ds, `c|${table}|${name}`), f: unparen(r.f), dt: r.dt, tableCalc: ctx.tcs.v, warnings: [...new Set(ctx.w)] });
      return c;
    } catch (e) {
      c.state = 'gap'; c.error = e.message;
      throw e;
    }
  }

  homeDs(table) { return this.tm.tableDs.get(table) || (this.tm.datasources.length === 1 ? this.tm.datasources[0] : null); }

  paramOfMeasure(name) { return this.tm.params.find((p) => (p.measures || []).includes(name)); }

  ctx(mode, table) { return { mode, table, conds: [], vars: new Map(), w: [], ds: { v: null }, tcs: { v: null } }; }

  useDs(ctx, ds) {
    if (!ds) return;
    if (ctx.ds.v && ctx.ds.v !== ds) throw new TranslationGap(`mixes tables from two unrelated Tableau datasources (${ctx.ds.v.caption} / ${ds.caption}) — needs data blending`);
    ctx.ds.v = ds;
  }

  // ------------------------------------------------------------ fields

  colRef(ctx, table, name) {
    const p = this.tm.paramByColumn.get(this.tm.key(table, name));
    if (p) return R(`[Parameters].[${p.name}]`, { dt: pdt(p), cst: true });
    const f = this.tm.field(table, name);
    if (f) { this.useDs(ctx, f.ds); return R(`[${f.local.replace(/\]/g, ']]')}]`, { dt: dtOf(f.datatype), col: this.tm.key(table, name), table }); }
    if (this.columns.has(this.tm.key(table, name))) {
      const c = this.column(table, name);
      this.useDs(ctx, c.ds);
      return R(`[${c.local}]`, { dt: c.dt, col: this.tm.key(table, name), table });
    }
    if (this.tm.skippedTables.has(table)) throw new TranslationGap(`reads table '${table}', which was not converted`);
    throw new TranslationGap(`unknown column ${table}[${name}]`);
  }

  measureRef(ctx, name) {
    const m = this.measure(name);
    if (m.param) return R(m.f, { dt: pdt(m.param), cst: true });
    this.useDs(ctx, m.ds);
    if (m.tableCalc) ctx.tcs.v = mergeTc(ctx.tcs.v, m.tableCalc);
    return R(`[${m.local}]`, { agg: true, dt: m.dt });
  }

  // ------------------------------------------------------------ core

  tr(n, ctx) {
    switch (n.t) {
      case 'num': return R(n.v, { dt: 'number', cst: true });
      case 'str': return R(tstr(n.v), { dt: 'string', cst: true });
      case 'col': {
        if (ctx.mode === 'measure') throw new TranslationGap(`bare column ${n.table}[${n.name}] outside a row context`);
        return this.colRef(ctx, n.table, n.name);
      }
      case 'mref': {
        if (ctx.vars.has(n.name)) return ctx.vars.get(n.name);
        if (ctx.mode === 'row' && ctx.table && this.hasColumn(ctx.table, n.name)) return this.colRef(ctx, ctx.table, n.name);
        return this.measureUse(ctx, n.name);
      }
      case 'ident': {
        if (ctx.vars.has(n.name)) return ctx.vars.get(n.name);
        const up = n.name.toUpperCase();
        if (up === 'TRUE' || up === 'FALSE') return R(up, { dt: 'bool', cst: true });
        throw new TranslationGap(`unexpected name '${n.name}'`);
      }
      case 'var': {
        const vars = new Map(ctx.vars);
        const inner = { ...ctx, vars };
        for (const [name, e] of n.vars) vars.set(name, this.paren(this.tr(e, inner)));
        return this.tr(n.ret, inner);
      }
      case 'un': {
        const e = this.tr(n.e, ctx);
        return n.op === 'NOT' ? { ...e, f: `NOT ${this.p(e)}`, dt: 'bool' } : { ...e, f: `-${this.p(e)}` };
      }
      case 'bin': return this.binary(n, ctx);
      case 'in': {
        if (n.list.t !== 'list') throw new TranslationGap('IN against a table expression');
        const e = this.tr(n.e, ctx);
        const items = n.list.items.map((i) => this.tr(i, ctx));
        const f = `${this.p(e)} IN (${items.map((i) => i.f).join(', ')})`;
        return { ...e, f: n.not ? `NOT (${f})` : `(${f})`, dt: 'bool' };
      }
      case 'call': return this.call(n, ctx);
      case 'tab': throw new TranslationGap(`table '${n.name}' used as a value`);
      case 'list': throw new TranslationGap('table constructor { } used as a value');
      default: throw new TranslationGap(`unsupported DAX node ${n.t}`);
    }
  }

  hasColumn(table, name) { return !!this.tm.pbi.model.tables.find((t) => t.name === table)?.columns?.some((c) => c.name === name); }

  // measure used inside an expression: reference its calc, or inline it when the caller's
  // filter context (pushed conditions) must reach its aggregates
  measureUse(ctx, name) {
    if (ctx.mode === 'row') return this.contextTransition(ctx, { t: 'mref', name }, []);
    if (!ctx.conds.length) return this.measureRef(ctx, name);
    const m = this.measures.get(name);
    if (!m) throw new TranslationGap(`unknown measure [${name}]`);
    const p = this.paramOfMeasure(name);
    if (p) return R(`[Parameters].[${p.name}]`, { dt: pdt(p), cst: true });
    this.measure(name); // surfaces gaps / cycles in the referenced measure first
    return this.paren(this.tr(parseDax(m.expression), { ...ctx, vars: new Map() }));
  }

  p(r) { return atomic(r.f) ? r.f : `(${r.f})`; }
  paren(r) { return { ...r, f: this.p(r) }; }

  binary(n, ctx) {
    const l = this.tr(n.l, ctx); const r = this.tr(n.r, ctx);
    const out = (f, dt) => R(f, { agg: l.agg || r.agg, dt, cst: l.cst && r.cst });
    // comparisons against BLANK()
    const blank = (x) => x.t === 'call' && x.fn === 'BLANK';
    if (n.op === '=' && (blank(n.l) || blank(n.r))) return out(`ISNULL(${(blank(n.l) ? r : l).f})`, 'bool');
    if (n.op === '<>' && (blank(n.l) || blank(n.r))) return out(`NOT ISNULL(${(blank(n.l) ? r : l).f})`, 'bool');
    switch (n.op) {
      case '&&': return out(`(${this.p(l)} AND ${this.p(r)})`, 'bool');
      case '||': return out(`(${this.p(l)} OR ${this.p(r)})`, 'bool');
      case '=': case '<>': case '<': case '>': case '<=': case '>=':
        return out(`(${this.p(l)} ${n.op === '<>' ? '!=' : n.op} ${this.p(r)})`, 'bool');
      case '&': return { ...out(`(${this.text(l)} + ${this.text(r)})`, 'string'), nn: true };
      case '+': case '-': {
        // DAX treats BLANK as 0 in + / -; Tableau propagates NULL
        const z = (x) => (x.cst || x.dt === 'date' ? this.p(x) : `ZN(${x.f})`);
        const dt = l.dt === 'date' || r.dt === 'date' ? 'date' : 'number';
        return out(`(${z(l)} ${n.op} ${z(r)})`, dt);
      }
      case '*': return out(`(${this.p(l)} * ${this.p(r)})`, 'number');
      case '/': return out(`(${this.p(l)} / ${this.p(r)})`, 'number');
      default: throw new TranslationGap(`operator ${n.op}`);
    }
  }

  // DAX & concatenation: BLANK is "", numbers are converted
  text(x) {
    if ((x.cst || x.nn) && x.dt === 'string') return x.f;
    if (x.cst) return `STR(${x.f})`;
    return `IFNULL(${x.dt === 'string' ? x.f : `STR(${x.f})`}, "")`;
  }

  // ------------------------------------------------------------ conditions & aggregates

  applyConds(ctx, inner) {
    if (!ctx.conds.length) return inner;
    return `IIF(${ctx.conds.map((c) => c.f).join(' AND ')}, ${unparen(inner)}, NULL)`;
  }

  aggregate(ctx, tfn, rowExpr, extra = []) {
    const f = `${tfn}(${[this.applyConds(ctx, rowExpr.f), ...extra].join(', ')})`;
    if (ctx.mode === 'row') return R(`{FIXED : ${f}}`, { dt: tfn === 'COUNT' || tfn === 'COUNTD' ? 'number' : rowExpr.dt }); // aggregate in a row context = grand total
    return R(f, { agg: true, dt: ['COUNT', 'COUNTD'].includes(tfn) ? 'number' : rowExpr.dt === 'date' ? 'date' : rowExpr.dt === 'string' ? 'string' : 'number' });
  }

  rowCtx(ctx, table) { return { ...ctx, mode: 'row', table, conds: [], vars: ctx.vars }; }

  countRows(ctx, table) {
    const k = this.tm.rowKey(table);
    if (!k) throw new TranslationGap(`COUNTROWS(${table}): table was not converted`);
    if (!k.exact) ctx.w.push(`COUNTROWS(${table}) counts non-NULL ${table}[${k.col}] values in Tableau; rows where it is NULL are not counted`);
    return this.aggregate(ctx, 'COUNT', this.colRef(ctx, table, k.col));
  }

  tableName(n) {
    if (n.t === 'ident' || n.t === 'tab') return n.name;
    return null;
  }

  // iterator table argument -> { table, conds: [...], include: [colRefs] | null, lod }
  iterTable(n, ctx) {
    const tn = this.tableName(n);
    if (tn) return { table: tn, conds: [] };
    if (n.t !== 'call') throw new TranslationGap('unsupported iterator table');
    if (n.fn === 'FILTER') {
      const base = this.iterTable(n.args[0], ctx);
      if (base.include) throw new TranslationGap('FILTER over VALUES() inside an iterator');
      const rc = this.rowCtx(ctx, base.table);
      const c = this.tr(n.args[1], rc);
      if (c.agg) throw new TranslationGap('FILTER condition compares to a measure');
      return { ...base, conds: [...base.conds, { f: this.p(c), cols: colsOf(n.args[1], base.table, this.tm) }] };
    }
    if (n.fn === 'ALL' && n.args.length === 1 && this.tableName(n.args[0])) return { table: this.tableName(n.args[0]), conds: [], lod: { kind: 'FIXED', dims: [] } };
    if (['VALUES', 'DISTINCT'].includes(n.fn) && n.args[0]?.t === 'col') return { include: [n.args[0]] };
    if (n.fn === 'SUMMARIZE' && n.args.slice(1).every((a) => a.t === 'col')) return { include: n.args.slice(1) };
    if (n.fn === 'RELATEDTABLE') throw new TranslationGap('RELATEDTABLE outside COUNTROWS / an iterator in a calculated column');
    if (n.fn === 'WINDOW') return { window: this.windowSpec(n) };
    throw new TranslationGap(`iterator over ${n.fn}(...)`);
  }

  // DAX window functions address the rows of a relation ordered by ORDERBY(...) -> Tableau table-calc addressing
  orderSpec(args) {
    const addressing = []; let rel = []; let desc = false;
    for (const x of args) {
      if (x?.t === 'call' && x.fn === 'ORDERBY') {
        for (const y of x.args) {
          if (y.t === 'col') addressing.push({ table: y.table, column: y.name });
          else if (y.t === 'ident' && /^DESC$/i.test(y.name)) desc = true;
          else if (y.t !== 'ident') throw new TranslationGap('ORDERBY over an expression');
        }
      } else if (x?.t === 'call' && ['ALLSELECTED', 'ALL', 'VALUES', 'DISTINCT'].includes(x.fn)) {
        if (!x.args.every((y) => y.t === 'col')) throw new TranslationGap(`window relation ${x.fn} over a table`);
        rel = x.args.map((y) => ({ table: y.table, column: y.name }));
      } else if (x?.t === 'call' && x.fn !== 'PARTITIONBY') throw new TranslationGap(`window argument ${x.fn}(...)`);
    }
    const addr = addressing.length ? addressing : rel;
    if (!addr.length) throw new TranslationGap('window function without ORDERBY / relation columns');
    return { addressing: addr, desc };
  }

  windowSpec(n) {
    const a = n.args; let i = 0;
    const num = (x) => (x?.t === 'num' ? Number(x.v) : x?.t === 'un' && x.e?.t === 'num' ? -Number(x.e.v) : NaN);
    const typ = (x) => (x?.t === 'ident' && /^(ABS|REL)$/i.test(x.name) ? x.name.toUpperCase() : null);
    const from = num(a[i++]); let fromType = 'REL'; if (typ(a[i])) fromType = typ(a[i++]);
    const to = num(a[i++]); let toType = 'REL'; if (typ(a[i])) toType = typ(a[i++]);
    if (!Number.isFinite(from) || !Number.isFinite(to)) throw new TranslationGap('WINDOW bounds must be numbers');
    return { from, fromType, to, toType, ...this.orderSpec(a.slice(i)) };
  }

  windowAgg(n, ctx, tfn, w) {
    const e = this.tr(n.args[1], ctx);
    if (!e.agg) throw new TranslationGap(`${n.fn} over WINDOW needs an aggregate body`);
    let f;
    if (w.fromType === 'ABS' && w.from === 1 && w.toType === 'REL' && w.to === 0 && ['SUM', 'AVG', 'MIN', 'MAX', 'COUNT'].includes(tfn)) f = `RUNNING_${tfn}(${unparen(e.f)})`;
    else if (w.fromType === 'ABS' && w.from === 1 && w.toType === 'ABS' && w.to === -1) f = `WINDOW_${tfn}(${unparen(e.f)})`;
    else if (w.fromType === 'REL' && w.toType === 'REL') f = `WINDOW_${tfn}(${unparen(e.f)}, ${w.from}, ${w.to})`;
    else throw new TranslationGap(`WINDOW(${w.from}, ${w.fromType}, ${w.to}, ${w.toType}) has no table-calc equivalent`);
    if (w.desc) ctx.w.push('window ORDERBY ... DESC: sort the table calc\'s addressing field descending on the sheet');
    ctx.tcs.v = mergeTc(ctx.tcs.v, { kind: 'window', addressing: w.addressing });
    return R(f, { agg: true, dt: 'number' });
  }

  iterator(n, ctx, tfn) {
    if (ctx.mode === 'row') {
      // SUMX(RELATEDTABLE(T), ...) in a calculated column = CALCULATE(SUMX(T, ...))
      if (n.args[0]?.t === 'call' && n.args[0].fn === 'RELATEDTABLE') return this.contextTransition(ctx, { ...n, args: [n.args[0].args[0], ...n.args.slice(1)] }, []);
      return this.wrapRowAggregate(ctx, () => this.iterator(n, { ...ctx, mode: 'measure', conds: [] }, tfn));
    }
    const it = this.iterTable(n.args[0], ctx);
    if (it.window) return this.windowAgg(n, ctx, tfn, it.window);
    const body = n.args[1];
    const hasAgg = (() => { let a = false; walk(body, (x) => { if (x.t === 'mref' && !ctx.vars.has(x.name) && !(it.table && this.hasColumn(it.table, x.name))) a = true; if (isAggFn(x)) a = true; }); return a; })();
    if (it.include || hasAgg) {
      // AGG over per-member values of a measure -> INCLUDE LOD
      let dims;
      if (it.include) dims = it.include.map((c) => this.colRef(ctx, c.table, c.name).f);
      else {
        const keys = this.tm.oneSideKeys(it.table).filter((k) => this.tm.field(it.table, k));
        if (!keys.length) throw new TranslationGap(`${n.fn} over table ${it.table} evaluates a measure per row, and ${it.table} has no unique key to iterate on`);
        dims = [this.colRef(ctx, it.table, keys[0]).f];
      }
      const inner = this.tr(body, { ...ctx, conds: [...ctx.conds, ...(it.conds || [])] });
      if (!inner.agg && !inner.cst) throw new TranslationGap(`${n.fn} body mixes row values and measures`);
      const lod = `{INCLUDE ${dims.join(', ')} : ${unparen(inner.f)}}`;
      return R(`${tfn}(${it.lod ? `{FIXED : ${lod}}` : lod})`, { agg: true, dt: 'number' });
    }
    const rc = this.rowCtx(ctx, it.table);
    const row = this.tr(body, rc);
    const r = this.aggregate({ ...ctx, conds: [...ctx.conds, ...(it.conds || [])] }, tfn, row);
    return it.lod ? this.lodWrap(ctx, it.lod, r) : r;
  }

  // a row context hits CALCULATE / a measure: evaluate it per row of the current table
  contextTransition(ctx, expr, filters) {
    const mods = this.filterMods(filters, { ...ctx, mode: 'measure', conds: [] });
    if (mods.total || mods.lookup || mods.lod?.kind === 'EXCLUDE') throw new TranslationGap('ALLSELECTED / OFFSET / REMOVEFILTERS(column) inside a calculated column');
    let dims = mods.lod?.dims;
    if (!dims) {
      if (!ctx.table) throw new TranslationGap('context transition without a row context');
      const keys = this.tm.oneSideKeys(ctx.table).filter((k) => this.tm.field(ctx.table, k));
      if (!keys.length) throw new TranslationGap(`context transition on ${ctx.table} needs a unique key column (no relationship uses one of its columns as the one side)`);
      dims = [this.colRef(ctx, ctx.table, keys[0]).f];
    }
    const inner = this.tr(expr, { ...ctx, mode: 'measure', conds: mods.conds });
    return R(`{FIXED ${dims.join(', ')} : ${unparen(inner.f)}}`, { dt: inner.dt });
  }

  wrapRowAggregate(ctx, fn) {
    const r = fn();
    return R(`{FIXED : ${unparen(r.f)}}`, { dt: r.dt });
  }

  lodWrap(ctx, lod, r) {
    if (lod.kind === 'TOTAL') { ctx.tcs.v = mergeTc(ctx.tcs.v, { kind: 'total', addressing: [] }); ctx.w.push('ALLSELECTED → TOTAL() table calc: make the sheet compute it across the whole table (the default)'); return R(`TOTAL(${unparen(r.f)})`, { agg: true, dt: r.dt }); }
    const dims = lod.dims.join(', ');
    const f = `{${lod.kind}${dims ? ' ' + dims : ''} : ${unparen(r.f)}}`;
    return R(ctx.mode === 'row' ? f : `MIN(${f})`, { agg: ctx.mode !== 'row', dt: r.dt });
  }

  // CALCULATE filter arguments -> { conds, lod, total }
  filterMods(filters, ctx) {
    let conds = [...ctx.conds];
    let lod = null; let total = false; let replaced = false; let lookup = null;
    const setLod = (l) => { if (lod && JSON.stringify(lod) !== JSON.stringify(l)) throw new TranslationGap('CALCULATE combines several ALL/ALLEXCEPT/REMOVEFILTERS modifiers'); lod = l; };
    const tableCols = (t) => new Set((this.tm.pbi.model.tables.find((x) => x.name === t)?.columns || []).map((c) => this.tm.key(t, c.name)));
    for (const f of filters) {
      // CALCULATE(expr, Table): the expanded table as a filter keeps the rows that exist in the
      // current context — what Tableau's join between the tables already does
      if (f.t === 'ident' || f.t === 'tab') {
        const tn = this.tableName(f);
        if (tn) { ctx.w.push(`CALCULATE(…, ${tn}) filters by the ${tn} table (rows with a match): Tableau's join gives the same rows; verify with parity`); continue; }
      }
      if (f.t === 'call' && TIME_INTEL.has(f.fn)) throw new TranslationGap(`time intelligence ${f.fn}() — rebuild with a Tableau quick table calc (YTD Total, Year over Year Growth) or a date-filtered LOD`);
      if (f.t === 'call' && NO_EQUIV[f.fn]) throw new TranslationGap(`${f.fn}(): ${NO_EQUIV[f.fn]}`);
      if (f.t === 'call' && ['ALL', 'REMOVEFILTERS', 'ALLNOBLANKROW'].includes(f.fn)) {
        if (!f.args.length) { setLod({ kind: 'FIXED', dims: [] }); conds = []; continue; }
        const tn = this.tableName(f.args[0]);
        if (tn) {
          setLod({ kind: 'FIXED', dims: [] });
          const cols = tableCols(tn);
          conds = conds.filter((c) => ![...c.cols].some((k) => cols.has(k)));
          if (this.tm.oneSideKeys(tn).length) ctx.w.push(`${f.fn}(${tn}) clears only ${tn}'s filters in DAX; the Tableau FIXED LOD ignores every view filter except context filters`);
          continue;
        }
        if (f.args.every((a) => a.t === 'col')) {
          setLod({ kind: 'EXCLUDE', dims: f.args.map((a) => this.colRef(ctx, a.table, a.name).f) });
          const ks = new Set(f.args.map((a) => this.tm.key(a.table, a.name)));
          conds = conds.filter((c) => ![...c.cols].some((k) => ks.has(k)));
          continue;
        }
        throw new TranslationGap(`${f.fn} over a table expression`);
      }
      if (f.t === 'call' && f.fn === 'ALLEXCEPT') {
        const tn = this.tableName(f.args[0]);
        const keep = f.args.slice(1);
        if (!tn || !keep.every((a) => a.t === 'col')) throw new TranslationGap('ALLEXCEPT over a table expression');
        setLod({ kind: 'FIXED', dims: keep.map((a) => this.colRef(ctx, a.table, a.name).f) });
        const ks = new Set(keep.map((a) => this.tm.key(a.table, a.name))); const cols = tableCols(tn);
        conds = conds.filter((c) => [...c.cols].every((k) => !cols.has(k) || ks.has(k)));
        ctx.w.push(`ALLEXCEPT → {FIXED ${keep.map((a) => a.name).join(', ')}}: Tableau also ignores view filters on other tables; the sheet should show ${keep.map((a) => a.name).join(', ')}`);
        continue;
      }
      if (f.t === 'call' && f.fn === 'ALLSELECTED') { total = true; continue; }
      if (f.t === 'call' && f.fn === 'OFFSET') {
        // CALCULATE(e, OFFSET(k, ALLSELECTED(col), ORDERBY(col))) -> LOOKUP(e, k)
        const k = f.args[0]?.t === 'num' ? Number(f.args[0].v) : f.args[0]?.t === 'un' && f.args[0].e?.t === 'num' ? -Number(f.args[0].e.v) : NaN;
        if (!Number.isInteger(k) || lookup) throw new TranslationGap('OFFSET with a computed or repeated offset');
        lookup = { k, ...this.orderSpec(f.args.slice(1)) };
        continue;
      }
      if (f.t === 'call' && (f.fn === 'VALUES' || f.fn === 'DISTINCT')) continue; // keeps the current filter: no-op
      if (f.t === 'call' && f.fn === 'FILTER') {
        const it = this.iterTable(f, ctx);
        if (it.include) throw new TranslationGap('FILTER over VALUES() as a CALCULATE filter');
        if (it.lod) { setLod(it.lod); conds = conds.filter((c) => ![...c.cols].some((k) => tableCols(it.table).has(k))); }
        conds.push(...it.conds);
        continue;
      }
      if (f.t === 'call' && f.fn === 'DATESBETWEEN' && f.args[0]?.t === 'col') {
        const d = this.colRef(ctx, f.args[0].table, f.args[0].name);
        const k = this.tm.key(f.args[0].table, f.args[0].name);
        const a = this.tr(f.args[1], { ...ctx, mode: 'row' }); const b = this.tr(f.args[2], { ...ctx, mode: 'row' });
        if (a.agg || b.agg) throw new TranslationGap('DATESBETWEEN bounds computed from measures');
        conds = conds.filter((c) => !c.cols.has(k));
        conds.push({ f: `(${d.f} >= ${this.p(a)} AND ${d.f} <= ${this.p(b)})`, cols: new Set([k]) });
        continue;
      }
      const keep = f.t === 'call' && f.fn === 'KEEPFILTERS';
      const pred = keep ? f.args[0] : f;
      if (pred.t === 'call' && pred.fn === 'FILTER') { conds.push(...this.iterTable(pred, ctx).conds); continue; }
      const c = this.tr(pred, { ...ctx, mode: 'row', table: null, conds: [] });
      if (c.agg) throw new TranslationGap('CALCULATE filter compares to a measure');
      const cols = colsOf(pred, null, this.tm);
      if (!cols.size) throw new TranslationGap('CALCULATE filter without a column');
      if (!keep) { conds = conds.filter((x) => ![...x.cols].some((k) => cols.has(k))); replaced = true; }
      conds.push({ f: this.p(c), cols });
    }
    if (replaced) ctx.w.push('CALCULATE filter on a column: Tableau intersects it with the view\'s filters on that column, while DAX replaces them (same result unless the sheet filters or groups by that column)');
    return { conds, lod, total, lookup };
  }

  // ------------------------------------------------------------ calls

  call(n, ctx) {
    const a = n.args;
    const fn = n.fn;
    const T = (x, c = ctx) => this.tr(x, c);
    const lift = (rs, f, dt) => R(f, { agg: rs.some((x) => x.agg), cst: rs.every((x) => x.cst), dt });
    const all = (c = ctx) => a.map((x) => (x.t === 'empty' ? null : T(x, c)));

    if (TIME_INTEL.has(fn)) throw new TranslationGap(`time intelligence ${fn}() — rebuild with a Tableau quick table calc (YTD Total, Year over Year Growth) or a date-filtered LOD`);
    if (NO_EQUIV[fn]) throw new TranslationGap(`${fn}(): ${NO_EQUIV[fn]}`);

    // ---- aggregates
    if (AGG1[fn] && a.length === 1) {
      if (a[0].t !== 'col') throw new TranslationGap(`${fn} over an expression`);
      const col = this.colRef(ctx, a[0].table, a[0].name);
      if (fn === 'DISTINCTCOUNT') ctx.w.push(`DISTINCTCOUNT(${a[0].table}[${a[0].name}]) counts BLANK as a value; Tableau COUNTD ignores NULL (off by one when the column has NULLs)`);
      return this.aggregate(ctx, AGG1[fn], col);
    }
    if ((fn === 'MIN' || fn === 'MAX') && a.length === 2) { const [x, y] = all(); return lift([x, y], `${fn}(${x.f}, ${y.f})`, x.dt); }
    if (fn === 'COUNTBLANK') {
      const col = this.colRef(ctx, a[0].table, a[0].name);
      return this.aggregate(ctx, 'SUM', R(`IIF(ISNULL(${col.f}), 1, 0)`, { dt: 'number' }));
    }
    if (fn === 'PERCENTILE.INC' && a[0]?.t === 'col') {
      const col = this.colRef(ctx, a[0].table, a[0].name); const k = T(a[1]);
      ctx.w.push('PERCENTILE.INC → PERCENTILE (verify interpolation on small groups)');
      return this.aggregate(ctx, 'PERCENTILE', col, [k.f]);
    }
    if (fn === 'COUNTROWS') {
      const x = a[0];
      if (ctx.mode === 'row' && x?.t === 'call' && x.fn === 'RELATEDTABLE') return this.contextTransition(ctx, { t: 'call', fn: 'COUNTROWS', args: [x.args[0]] }, []);
      if (ctx.mode === 'row') return this.wrapRowAggregate(ctx, () => this.call(n, { ...ctx, mode: 'measure', conds: [] }));
      const tn = x && this.tableName(x);
      if (tn) return this.countRows(ctx, tn);
      if (x?.t === 'call' && ['VALUES', 'DISTINCT'].includes(x.fn) && x.args[0]?.t === 'col') return this.call({ t: 'call', fn: 'DISTINCTCOUNT', args: [x.args[0]] }, ctx);
      if (x?.t === 'call' && x.fn === 'FILTER') {
        const it = this.iterTable(x, ctx);
        if (it.include) throw new TranslationGap('COUNTROWS(FILTER(VALUES(...)))');
        const r = this.countRows({ ...ctx, conds: [...ctx.conds, ...it.conds] }, it.table);
        return it.lod ? this.lodWrap(ctx, it.lod, r) : r;
      }
      if (x?.t === 'call' && x.fn === 'ALL' && x.args.length === 1 && this.tableName(x.args[0])) return this.lodWrap(ctx, { kind: 'FIXED', dims: [] }, this.countRows({ ...ctx, conds: [] }, this.tableName(x.args[0])));
      throw new TranslationGap('COUNTROWS over a table expression');
    }
    if (ITER[fn]) return this.iterator(n, ctx, ITER[fn]);

    // ---- filter context
    if (fn === 'CALCULATE') {
      if (ctx.mode === 'row') return this.contextTransition(ctx, a[0], a.slice(1));
      const mods = this.filterMods(a.slice(1), ctx);
      const inner = T(a[0], { ...ctx, conds: mods.conds, vars: ctx.vars });
      let r = inner;
      if (mods.lod) r = this.lodWrap(ctx, mods.lod, r);
      if (mods.total) r = this.lodWrap(ctx, { kind: 'TOTAL' }, r);
      if (mods.lookup) {
        if (mods.lookup.desc) ctx.w.push('OFFSET ORDERBY ... DESC: sort the table calc\'s addressing field descending on the sheet');
        ctx.tcs.v = mergeTc(ctx.tcs.v, { kind: 'lookup', addressing: mods.lookup.addressing });
        r = R(`LOOKUP(${unparen(r.f)}, ${mods.lookup.k})`, { agg: true, dt: r.dt });
      }
      return r;
    }
    if (fn === 'KEEPFILTERS') return T(a[0]);
    if (fn === 'SELECTEDVALUE' || fn === 'HASONEVALUE') {
      if (a[0]?.t !== 'col') throw new TranslationGap(`${fn} over an expression`);
      const p = this.tm.paramByColumn.get(this.tm.key(a[0].table, a[0].name));
      if (p) return fn === 'HASONEVALUE' ? R('TRUE', { cst: true, dt: 'bool' }) : R(`[Parameters].[${p.name}]`, { dt: pdt(p), cst: true });
      if (ctx.mode === 'row') return this.contextTransition(ctx, n, []);
      const col = this.colRef(ctx, a[0].table, a[0].name);
      const cnt = this.aggregate(ctx, 'COUNTD', col).f;
      if (fn === 'HASONEVALUE') return R(`(${cnt} = 1)`, { agg: true, dt: 'bool' });
      const alt = a[1] ? T(a[1]).f : 'NULL';
      return R(`IF ${cnt} = 1 THEN ${this.aggregate(ctx, 'MIN', col).f} ELSE ${alt} END`, { agg: true, dt: col.dt });
    }
    if (fn === 'VALUES' && a[0]?.t === 'col' && ctx.mode === 'measure') { ctx.w.push(`VALUES(${a[0].name}) used as a single value → MIN()`); return this.aggregate(ctx, 'MIN', this.colRef(ctx, a[0].table, a[0].name)); }
    if (fn === 'RANKX') return this.rankx(n, ctx);

    // ---- row-level helpers
    if (fn === 'RELATED') { if (a[0]?.t !== 'col') throw new TranslationGap('RELATED over an expression'); return this.colRef(ctx, a[0].table, a[0].name); }
    if (fn === 'LOOKUPVALUE') return this.lookupValue(n, ctx);

    // ---- logic
    if (fn === 'IF') {
      // IF(c1, a, IF(c2, b, d)) -> IF c1 THEN a ELSEIF c2 THEN b ELSE d END
      const parts = []; let node = n; let elseR = null;
      for (;;) {
        parts.push([T(node.args[0]), T(node.args[1])]);
        const e = node.args[2];
        if (e && e.t === 'call' && (e.fn === 'IF' || e.fn === 'IF.EAGER') && e.args.length >= 2) { node = e; continue; }
        if (e && e.t !== 'empty') elseR = T(e);
        break;
      }
      const rs = [...parts.flat(), elseR].filter(Boolean);
      const f = parts.map(([c, x], k) => `${k ? 'ELSEIF' : 'IF'} ${unparen(c.f)} THEN ${unparen(x.f)}`).join(' ') + (elseR ? ` ELSE ${unparen(elseR.f)}` : '') + ' END';
      const dt = [...parts.map(([, x]) => x), elseR].find((x) => x && x.f !== 'NULL')?.dt;
      return lift(rs, f, dt);
    }
    if (fn === 'IF.EAGER') return this.call({ ...n, fn: 'IF' }, ctx);
    if (fn === 'SWITCH') return this.switch(n, ctx);
    if (fn === 'AND' || fn === 'OR') { const [x, y] = all(); return lift([x, y], `(${this.p(x)} ${fn} ${this.p(y)})`, 'bool'); }
    if (fn === 'NOT') { const [x] = all(); return lift([x], `NOT ${this.p(x)}`, 'bool'); }
    if (fn === 'TRUE' || fn === 'FALSE') return R(fn, { cst: true, dt: 'bool' });
    if (fn === 'BLANK') return R('NULL', { cst: true });
    if (fn === 'ISBLANK') { const [x] = all(); return lift([x], `ISNULL(${unparen(x.f)})`, 'bool'); }
    if (fn === 'COALESCE') { const xs = all(); return lift(xs, xs.slice(0, -1).reduceRight((acc, x) => `IFNULL(${unparen(x.f)}, ${unparen(acc)})`, xs[xs.length - 1].f), xs[0].dt); }
    if (fn === 'IFERROR') { const [x, y] = all(); ctx.w.push('IFERROR → IFNULL (Tableau returns NULL where DAX raises an error)'); return lift([x, y], `IFNULL(${unparen(x.f)}, ${unparen(y.f)})`, x.dt); }
    if (fn === 'DIVIDE') {
      const [x, y, alt] = all();
      // Tableau's / already returns NULL on divide-by-zero, like DIVIDE without a third argument
      return lift([x, y, alt].filter(Boolean), alt ? `IIF(ZN(${unparen(y.f)}) = 0, ${unparen(alt.f)}, ${this.p(x)} / ${this.p(y)})` : `(${this.p(x)} / ${this.p(y)})`, 'number');
    }

    // ---- math
    const M1 = { ABS: 'ABS', SQRT: 'SQRT', EXP: 'EXP', LN: 'LN', SIGN: 'SIGN', LOG10: 'LOG', INT: 'FLOOR', UPPER: 'UPPER', LOWER: 'LOWER', TRIM: 'TRIM', LEN: 'LEN', VALUE: 'FLOAT', UNICHAR: 'CHAR', UNICODE: 'ASCII', DATEVALUE: 'DATE', EVEN: null };
    if (M1[fn] && a.length === 1) { const [x] = all(); return lift([x], `${M1[fn]}(${unparen(x.f)})`, ['UPPER', 'LOWER', 'TRIM', 'UNICHAR'].includes(fn) ? 'string' : fn === 'DATEVALUE' ? 'date' : 'number'); }
    if (fn === 'TRUNC') { if (a[1]) throw new TranslationGap('TRUNC with digits'); const [x] = all(); return lift([x], `INT(${unparen(x.f)})`, 'number'); }
    if (fn === 'PI') return R('PI()', { cst: true, dt: 'number' });
    if (fn === 'POWER') { const [x, y] = all(); return lift([x, y], `POWER(${unparen(x.f)}, ${unparen(y.f)})`, 'number'); }
    if (fn === 'LOG') { const [x, y] = all(); return lift([x, y].filter(Boolean), y ? `LOG(${unparen(x.f)}, ${unparen(y.f)})` : `LOG(${unparen(x.f)})`, 'number'); }
    if (fn === 'ROUND') { const [x, d] = all(); return lift([x], `ROUND(${unparen(x.f)}, ${d ? unparen(d.f) : 0})`, 'number'); }
    if (fn === 'ROUNDUP' || fn === 'ROUNDDOWN') {
      const [x, d] = all(); const k = d ? unparen(d.f) : '0'; const op = fn === 'ROUNDUP' ? 'CEILING' : 'FLOOR';
      return lift([x], k === '0' ? `SIGN(${unparen(x.f)}) * ${op}(ABS(${unparen(x.f)}))` : `SIGN(${unparen(x.f)}) * ${op}(ABS(${unparen(x.f)}) * POWER(10, ${k})) / POWER(10, ${k})`, 'number');
    }
    if (fn === 'MROUND') { const [x, m] = all(); return lift([x, m], `ROUND(${this.p(x)} / ${this.p(m)}, 0) * ${this.p(m)}`, 'number'); }
    if (fn === 'CEILING' || fn === 'FLOOR' || fn === 'ISO.CEILING') {
      const [x, s] = all(); const op = fn === 'FLOOR' ? 'FLOOR' : 'CEILING';
      return lift([x], !s || s.f === '1' ? `${op}(${unparen(x.f)})` : `${op}(${this.p(x)} / ${this.p(s)}) * ${this.p(s)}`, 'number');
    }
    if (fn === 'MOD') { const [x, y] = all(); return lift([x, y], `((${this.p(x)} % ${this.p(y)}) + ${this.p(y)}) % ${this.p(y)}`, 'number'); }
    if (fn === 'QUOTIENT') { const [x, y] = all(); return lift([x, y], `INT(${this.p(x)} / ${this.p(y)})`, 'number'); }
    if (fn === 'RAND') return R('RANDOM()', { dt: 'number' });
    if (fn === 'CONVERT' && a[1]?.t === 'ident') {
      const [x] = all(); const ty = a[1].name.toUpperCase();
      const fnm = { INTEGER: 'INT', INT64: 'INT', DOUBLE: 'FLOAT', DECIMAL: 'FLOAT', CURRENCY: 'FLOAT', STRING: 'STR', DATETIME: 'DATETIME', DATE: 'DATE' }[ty];
      if (!fnm) throw new TranslationGap(`CONVERT to ${ty}`);
      return lift([x], `${fnm}(${unparen(x.f)})`, fnm === 'STR' ? 'string' : /DATE/.test(fnm) ? 'date' : 'number');
    }

    // ---- text
    if (fn === 'LEFT' || fn === 'RIGHT') { const [s, k] = all(); return lift([s], `${fn}(${unparen(s.f)}, ${k ? unparen(k.f) : 1})`, 'string'); }
    if (fn === 'MID') { const [s, st, k] = all(); return lift([s], `MID(${unparen(s.f)}, ${unparen(st.f)}, ${unparen(k.f)})`, 'string'); }
    if (fn === 'CONCATENATE') { const [x, y] = all(); return { ...lift([x, y], `(${this.text(x)} + ${this.text(y)})`, 'string'), nn: true }; }
    if (fn === 'COMBINEVALUES') { const [d, ...xs] = all(); return lift(xs, xs.map((x) => this.text(x)).join(` + ${d.f} + `), 'string'); }
    if (fn === 'SUBSTITUTE') { if (a[3]) throw new TranslationGap('SUBSTITUTE with an instance number'); const [s, o, w] = all(); return lift([s, o, w], `REPLACE(${unparen(s.f)}, ${unparen(o.f)}, ${unparen(w.f)})`, 'string'); }
    if (fn === 'REPLACE') { const [s, st, k, w] = all(); return lift([s, st, k, w], `(LEFT(${unparen(s.f)}, ${this.p(st)} - 1) + ${this.p(w)} + MID(${unparen(s.f)}, ${this.p(st)} + ${this.p(k)}))`, 'string'); }
    if (fn === 'FIND' || fn === 'SEARCH') {
      const [sub, s, st, nf] = all();
      const ci = fn === 'SEARCH';
      const core = `FIND(${ci ? `LOWER(${unparen(s.f)})` : unparen(s.f)}, ${ci ? `LOWER(${unparen(sub.f)})` : unparen(sub.f)}${st ? `, ${unparen(st.f)}` : ''})`;
      if (!nf) ctx.w.push(`${fn} without a not-found value errors in DAX; Tableau returns 0`);
      return lift([sub, s], nf ? `IIF(${core} = 0, ${unparen(nf.f)}, ${core})` : core, 'number');
    }
    if (fn === 'CONTAINSSTRING') { const [s, sub] = all(); return lift([s, sub], `CONTAINS(LOWER(${unparen(s.f)}), LOWER(${unparen(sub.f)}))`, 'bool'); }
    if (fn === 'CONTAINSSTRINGEXACT') { const [s, sub] = all(); return lift([s, sub], `CONTAINS(${unparen(s.f)}, ${unparen(sub.f)})`, 'bool'); }
    if (fn === 'FORMAT') return this.format(n, ctx);
    if (fn === 'USERPRINCIPALNAME' || fn === 'USERNAME' || fn === 'USEROBJECTID') { ctx.w.push(`${fn}() → USERNAME(): Tableau returns the Tableau user name, not the Entra UPN`); return R('USERNAME()', { dt: 'string' }); }

    // ---- dates
    const DP = { YEAR: 'year', MONTH: 'month', DAY: 'day', HOUR: 'hour', MINUTE: 'minute', SECOND: 'second', QUARTER: 'quarter' };
    if (DP[fn]) { const [d] = all(); return lift([d], ['YEAR', 'MONTH', 'DAY'].includes(fn) ? `${fn}(${unparen(d.f)})` : `DATEPART('${DP[fn]}', ${unparen(d.f)})`, 'number'); }
    if (fn === 'WEEKDAY') {
      const [d, t] = all(); const ty = t ? t.f : '1'; const w = `DATEPART('weekday', ${unparen(d.f)})`;
      const f = ty === '1' ? w : ty === '2' ? `((${w} + 5) % 7) + 1` : ty === '3' ? `(${w} + 5) % 7` : null;
      if (!f) throw new TranslationGap(`WEEKDAY return type ${ty}`);
      return lift([d], f, 'number');
    }
    if (fn === 'WEEKNUM') {
      const [d, t] = all(); const ty = t ? t.f : '1';
      const f = ty === '1' ? `DATEPART('week', ${unparen(d.f)})` : ty === '2' ? `DATEPART('week', ${unparen(d.f)}, 'monday')` : ty === '21' ? `DATEPART('iso-week', ${unparen(d.f)})` : null;
      if (!f) throw new TranslationGap(`WEEKNUM return type ${ty}`);
      return lift([d], f, 'number');
    }
    if (fn === 'DATE') { const [y, m, d] = all(); return lift([y, m, d], `MAKEDATE(${unparen(y.f)}, ${unparen(m.f)}, ${unparen(d.f)})`, 'date'); }
    if (fn === 'TIME') { const [h, m, s] = all(); return lift([h, m, s], `MAKETIME(${unparen(h.f)}, ${unparen(m.f)}, ${unparen(s.f)})`, 'date'); }
    if (fn === 'TODAY') return R('TODAY()', { dt: 'date' });
    if (fn === 'NOW' || fn === 'UTCNOW') { if (fn === 'UTCNOW') ctx.w.push('UTCNOW() → NOW() (Tableau uses the data source time zone)'); return R('NOW()', { dt: 'date' }); }
    if (fn === 'EDATE') { const [d, k] = all(); return lift([d, k], `DATEADD('month', ${unparen(k.f)}, ${unparen(d.f)})`, 'date'); }
    if (fn === 'EOMONTH') { const [d, k] = all(); return lift([d, k], `DATE(DATEADD('day', -1, DATEADD('month', ${k.f === '0' ? '1' : `${this.p(k)} + 1`}, DATETRUNC('month', ${unparen(d.f)}))))`, 'date'); }
    if (fn === 'DATEDIFF') {
      const u = a[2]?.t === 'ident' ? UNITS[a[2].name.toUpperCase()] : null;
      if (!u) throw new TranslationGap('DATEDIFF unit');
      const x = T(a[0]); const y = T(a[1]);
      return lift([x, y], `DATEDIFF('${u}', ${unparen(x.f)}, ${unparen(y.f)})`, 'number');
    }

    throw new TranslationGap(`${fn}() has no Tableau translation in this converter`);
  }

  switch(n, ctx) {
    const a = n.args;
    const isTrue = a[0].t === 'call' && a[0].fn === 'TRUE';
    const pairs = []; let i = 1;
    for (; i + 1 < a.length; i += 2) pairs.push([a[i], a[i + 1]]);
    const elseN = i < a.length ? a[i] : null;
    const rs = [];
    const t = (x) => { const r = this.tr(x, ctx); rs.push(r); return r; };
    const subj = isTrue ? null : t(a[0]);
    const lits = !isTrue && pairs.every(([v]) => v.t === 'num' || v.t === 'str');
    let f; let firstDt = null;
    const res = (r) => { const x = t(r); if (!firstDt && x.f !== 'NULL') firstDt = x.dt; return unparen(x.f); };
    if (lits) f = `CASE ${unparen(subj.f)} ${pairs.map(([v, r]) => `WHEN ${t(v).f} THEN ${res(r)}`).join(' ')}`;
    else f = pairs.map(([v, r], k) => `${k ? 'ELSEIF' : 'IF'} ${isTrue ? unparen(t(v).f) : `${this.p(subj)} = ${this.p(t(v))}`} THEN ${res(r)}`).join(' ');
    if (elseN) f += ` ELSE ${res(elseN)}`;
    f += ' END';
    return R(f, { agg: rs.some((x) => x.agg), cst: rs.every((x) => x.cst), dt: firstDt });
  }

  rankx(n, ctx) {
    if (ctx.mode === 'row') throw new TranslationGap('RANKX in a calculated column — rank in the sheet with RANK() or use a FIXED LOD + RANK');
    const [tbl, expr, value, order, ties] = n.args;
    if (value && value.t !== 'empty') throw new TranslationGap('RANKX with a value argument');
    let addressing = [];
    if (tbl.t === 'call' && ['ALL', 'ALLSELECTED', 'VALUES', 'DISTINCT', 'ALLNOBLANKROW'].includes(tbl.fn) && tbl.args.length && tbl.args.every((x) => x.t === 'col')) addressing = tbl.args.map((x) => ({ table: x.table, column: x.name }));
    else if (this.tableName(tbl) || (tbl.t === 'call' && ['ALL', 'ALLSELECTED'].includes(tbl.fn))) ctx.w.push('RANKX over a whole table → RANK() along the sheet\'s dimensions');
    else throw new TranslationGap('RANKX over a table expression');
    if (tbl.t === 'call' && tbl.fn === 'ALL') ctx.w.push('RANKX(ALL(...)) ranks against every member in DAX; Tableau RANK() ranks the marks left after the sheet\'s filters');
    const e = this.tr(expr, ctx);
    if (!e.agg) throw new TranslationGap('RANKX expression is not an aggregate');
    const asc = order && order.t !== 'empty' && (/^(ASC|1|TRUE)$/i.test(order.name || order.v || '') || (order.t === 'call' && order.fn === 'TRUE'));
    const dense = ties && /^DENSE$/i.test(ties.name || '');
    ctx.tcs.v = mergeTc(ctx.tcs.v, { kind: 'rank', addressing });
    return R(`${dense ? 'RANK_DENSE' : 'RANK'}(${unparen(e.f)}${asc ? ", 'asc'" : ''})`, { agg: true, dt: 'number' });
  }

  lookupValue(n, ctx) {
    const [res, search, val, ...rest] = n.args;
    if (rest.length || res?.t !== 'col' || search?.t !== 'col' || val?.t !== 'col') throw new TranslationGap('LOOKUPVALUE beyond one search column');
    const rel = (this.tm.pbi.model.relationships || []).find((r) => r.isActive !== false && r.toTable === search.table && r.toColumn === search.name && r.fromTable === val.table && r.fromColumn === val.name);
    if (!rel || res.table !== search.table) throw new TranslationGap('LOOKUPVALUE that does not follow a model relationship — add a relationship in Tableau and reference the column directly');
    return this.colRef(ctx, res.table, res.name);
  }

  format(n, ctx) {
    const [v, fmtN] = n.args;
    if (fmtN?.t !== 'str') throw new TranslationGap('FORMAT with a computed format');
    const x = this.tr(v, ctx); const d = unparen(x.f); const fm = fmtN.v;
    const out = (f) => R(f, { agg: x.agg, dt: 'string' });
    if (/^y{4}$/i.test(fm)) return out(`STR(YEAR(${d}))`);
    if (/^m{4}$/i.test(fm)) return out(`DATENAME('month', ${d})`);
    if (/^m{3}$/i.test(fm)) return out(`LEFT(DATENAME('month', ${d}), 3)`);
    if (/^d{4}$/i.test(fm)) return out(`DATENAME('weekday', ${d})`);
    if (/^d{3}$/i.test(fm)) return out(`LEFT(DATENAME('weekday', ${d}), 3)`);
    if (fm === 'MM') return out(`RIGHT("0" + STR(MONTH(${d})), 2)`);
    if (/^yyyy-mm$/i.test(fm)) return out(`STR(YEAR(${d})) + "-" + RIGHT("0" + STR(MONTH(${d})), 2)`);
    if (/^mmm yyyy$/i.test(fm)) return out(`LEFT(DATENAME('month', ${d}), 3) + " " + STR(YEAR(${d}))`);
    if (/^\\?Q[q]?$/i.test(fm) || fm === '"Q"Q') return out(`"Q" + STR(DATEPART('quarter', ${d}))`);
    if (/^0(\.0+)?$/.test(fm)) { const k = (fm.split('.')[1] || '').length; ctx.w.push(`FORMAT(..., "${fm}") → STR(ROUND()): trailing zeros are not padded`); return out(`STR(ROUND(${d}, ${k}))`); }
    throw new TranslationGap(`FORMAT(..., "${fm}") — set the field's number/date format in Tableau instead`);
  }
}

function mergeTc(a, b) {
  if (!a) return b;
  return { kind: a.kind === b.kind ? a.kind : 'mixed', addressing: [...a.addressing, ...b.addressing.filter((x) => !a.addressing.some((y) => y.table === x.table && y.column === x.column))] };
}

function colsOf(ast, table, tm) {
  const s = new Set();
  walk(ast, (x) => {
    if (x.t === 'col') s.add(tm.key(x.table, x.name));
    if (x.t === 'mref' && table) s.add(tm.key(table, x.name));
  });
  return s;
}

function dtOf(t) {
  if (t === 'string') return 'string';
  if (t === 'boolean') return 'bool';
  if (t === 'date' || t === 'datetime') return 'date';
  return 'number';
}

// Tableau datatype for a translated calc
export function calcDatatype(dt, isInt) {
  if (dt === 'string') return 'string';
  if (dt === 'bool') return 'boolean';
  if (dt === 'date') return 'date';
  return isInt ? 'integer' : 'real';
}
