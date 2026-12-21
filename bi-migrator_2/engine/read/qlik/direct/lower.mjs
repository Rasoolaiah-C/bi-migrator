// Qlik expression -> neutral formula + structured fields (filters / grain / window).
//
// Parsing is ATA's (vendor/qexpr.mjs parseExpr: tokens, set analysis, TOTAL, DISTINCT). What
// changes is the output: instead of DAX, every node lowers to the neutral AST (summary/neutral.mjs)
// and every Qlik-only construct lowers to the summary's structured fields:
//
//   Sum({<F={'a'}>} X)        filters [F = 'a'] + ignore_filters_on [F]   (= replaces F's selection)
//   Sum({<F*={'a'}>} X)       filters [F = 'a']                           (intersects)
//   Sum({<F-={'a'}>} X)       filters [NOT F = 'a']
//   Sum({1<...>} X)           ignore_filters_on ['*'] + filters
//   Sum(TOTAL X)              grain { fixed, dimensions [], keep_selections }
//   Sum(TOTAL <D> X)          grain { fixed, dimensions [D], keep_selections }
//   Avg(Aggr(Sum(X), D))      formula SUM(X) + grain { include, dimensions [D], aggregate avg }
//   RangeSum(Above(M,0,RowNo())) window running_total over the chart's dimensions
//   Above(M[,n]) / Below      window lookup, offset -n / +n
//   Rank(M)                   window rank over the chart's dimensions
//
// A structured aggregate inside a bigger expression (Sum(X)/Sum(TOTAL X)) becomes a hidden
// helper metric that the parent references with ${metric:...}. Anything with no faithful
// neutral form throws Residue: the caller hands it to the fallback lane, never approximates.

import { parseExpr, splitSet, walk } from './vendor/qexpr.mjs';
import { N, Residue, render, tidy } from '../../../summary/neutral.mjs';

const AGG = { SUM: 'SUM', AVG: 'AVG', MIN: 'MIN', MAX: 'MAX', COUNT: 'COUNT', MEDIAN: 'MEDIAN', STDEV: 'STDDEV' };
const OUTER = { SUM: 'sum', AVG: 'avg', MIN: 'min', MAX: 'max', MEDIAN: 'median' };
const ALL_AGG = new Set(['SUM', 'AVG', 'MIN', 'MAX', 'COUNT', 'MEDIAN', 'STDEV', 'ONLY', 'FRACTILE', 'CONCAT', 'NULLCOUNT', 'MINSTRING', 'MAXSTRING', 'MODE', 'FIRSTSORTEDVALUE', 'SUMIF', 'AGGR']);
const CHART = new Set(['ABOVE', 'BELOW', 'BEFORE', 'AFTER', 'TOP', 'BOTTOM', 'FIRST', 'LAST', 'ROWNO', 'NOOFROWS', 'RANK', 'HRANK', 'COLUMN', 'COLUMNNO', 'NOOFCOLUMNS', 'DIMENSIONALITY', 'SECONDARYDIMENSIONALITY']);
const CMP = new Set(['=', '<>', '<', '>', '<=', '>=']);
const TRUNC_UNIT = { MONTHSTART: 'month', YEARSTART: 'year', QUARTERSTART: 'quarter', WEEKSTART: 'week', DAYSTART: 'day' };

export const refName = (table, column) => `${table}.${column}`;

export class QlikLowering {
  constructor(model) { this.model = model; }

  parse(expr) {
    try { return parseExpr(this.model.expand(String(expr ?? ''))); } catch (e) { throw new Residue(`can't parse: ${e.message}`); }
  }

  note(msg) { if (!this.notes.includes(msg)) this.notes.push(msg); }

  colRef(name, use = 'dim', home) {
    const r = this.model.resolve(name, use, home);
    if (r?.kind !== 'column') throw new Residue(`field ${name} is not a model column`);
    return refName(r.table, r.column);
  }

  // ================================================================== metrics

  // -> { formula, filters, grain, window, helpers, notes }   (formula/filters are neutral text)
  metric(expr, { name, chart } = {}) {
    this.notes = []; this.helpers = []; this.parent = name; this.chart = chart;
    const ast = this.parse(expr);
    const top = this.structured(ast);
    const s = top || { formula: this.mexpr(ast) };
    return { ...this.finish(s), helpers: this.helpers, notes: this.notes };
  }

  finish(s) {
    const out = { formula: tidy(render(s.formula)) };
    if (s.filters?.length) out.filters = s.filters.map((f) => tidy(render(f)));
    if (s.filterAsts?.length) out.filterAsts = s.filterAsts;
    let grain = s.grain ? { ...s.grain } : null;
    if (s.ignore?.length) grain = { ...(grain || { type: 'view' }), ignore_filters_on: [...new Set(s.ignore)] };
    if (grain) out.grain = grain;
    if (s.window) out.window = s.window;
    out.ast = s.formula;
    return out;
  }

  // a single aggregate or chart function at the top carries its structure itself
  structured(n) {
    if (n.t === 'call' && AGG[n.fn] !== undefined || (n.t === 'call' && OUTER[n.fn] && n.args[0]?.fn === 'AGGR')) {
      const a = this.agg(n);
      return a.plain ? null : a;
    }
    if (n.t === 'call' && (CHART.has(n.fn) || (n.fn === 'RANGESUM' && n.args.length === 1 && n.args[0].fn === 'ABOVE'))) return this.windowed(n);
    return null;
  }

  // aggregate call -> { formula, filters, ignore, grain, plain }
  agg(n) {
    const fn = n.fn;
    if (!AGG[fn]) throw new Residue(`${fn}() has no neutral aggregate`);
    const arg = n.args[0];
    if (!arg) throw new Residue(`${fn}() without an argument`);
    let formula; let grain = null;
    if (arg.t === 'call' && arg.fn === 'AGGR') {
      if (!OUTER[fn]) throw new Residue(`${fn}(Aggr(…))`);
      const dims = arg.args.slice(1).map((d) => (d.t === 'field' ? this.colRef(d.name, 'dim') : (() => { throw new Residue('Aggr() dimension is not a plain field'); })()));
      if (!dims.length) throw new Residue('Aggr() without dimensions');
      formula = this.pure(arg.args[0]);
      grain = { type: 'include', dimensions: dims, aggregate: OUTER[fn] };
    } else {
      if (n.distinct && fn !== 'COUNT') throw new Residue(`${fn}(DISTINCT …)`);
      if (arg.t === 'field' && this.model.masterByTitle.has(arg.name.toLowerCase()) && !this.model.registry.has(arg.name.toUpperCase())) throw new Residue(`${fn}() over a measure (nested aggregation)`);
      formula = N.call(n.distinct ? 'COUNT_DISTINCT' : AGG[fn], [this.rexpr(arg, (x) => this.rowField(x, 'agg'))]);
    }
    const filters = []; const ignore = [];
    if (n.set) this.setParts(n.set, filters, ignore);
    if (n.total) {
      if (grain) throw new Residue('TOTAL together with Aggr()');
      grain = { type: 'fixed', dimensions: n.total.map((f) => this.colRef(f, 'dim')), keep_selections: true };
    }
    return { formula, filters, filterAsts: filters, ignore, grain, plain: !grain && !filters.length && !ignore.length };
  }

  // an aggregate expression with no structure anywhere in it (inside Aggr, windows)
  pure(n) {
    const saved = this.helpers;
    this.helpers = null; // helper creation is not allowed here
    try { return this.mexpr(n); } finally { this.helpers = saved; }
  }

  helper(s, why) {
    if (!this.helpers) throw new Residue(`${why} nested inside Aggr() or a chart function`);
    const f = this.finish(s);
    const key = JSON.stringify([f.formula, f.filters, f.grain, f.window]);
    let h = this.helpers.find((x) => x.key === key);
    if (!h) { h = { key, name: `${this.parent} (part ${this.helpers.length + 1})`, hidden: true, ...f }; this.helpers.push(h); }
    return N.ref(`metric:${h.name}`);
  }

  // chart inter-record functions -> window over the chart's dimensions
  windowed(n) {
    const dims = this.chart?.dims || [];
    if (!dims.length) throw new Residue(`${n.fn}() outside a chart with dimensions`);
    if (n.fn === 'RANGESUM' && n.args[0]?.fn === 'ABOVE') {
      const a = n.args[0];
      const off = a.args[1]?.t === 'num' ? Number(a.args[1].v) : a.args[1] ? NaN : 1;
      if (off === 0 && a.args[2]?.t === 'call' && a.args[2].fn === 'ROWNO') {
        this.note(`running total follows the chart's first-dimension order (${dims.join(', ')}); verify with parity`);
        return { formula: this.pure(a.args[0]), window: { type: 'running_total', order_by: dims, partition_by: [] } };
      }
      throw new Residue('RangeSum(Above()) other than a running total');
    }
    if (n.fn === 'ABOVE' || n.fn === 'BELOW') {
      if (n.args[2]) throw new Residue(`${n.fn}() with a count`);
      const k = n.args[1] ? (n.args[1].t === 'num' ? Number(n.args[1].v) : NaN) : 1;
      if (!Number.isFinite(k)) throw new Residue(`${n.fn}() with a non-literal offset`);
      return { formula: this.pure(n.args[0]), window: { type: 'lookup', offset: n.fn === 'ABOVE' ? -k : k, order_by: dims, partition_by: [] } };
    }
    if (n.fn === 'RANK') {
      if (n.args.length > 1) throw new Residue('Rank() with mode/format arguments');
      this.note('rank: ties share the lower rank number (Qlik mode 0 differs for ties); verify with parity');
      return { formula: this.pure(n.args[0]), window: { type: 'rank', order_by: dims, partition_by: [], direction: 'desc' } };
    }
    if (n.fn === 'COLUMN') {
      const k = n.args[0]?.t === 'num' ? Number(n.args[0].v) : NaN;
      const m = this.chart?.metricNames?.[k - 1];
      if (!m) throw new Residue('Column(n) outside a chart or out of range');
      return { formula: N.ref(`metric:${m}`) };
    }
    throw new Residue(`chart function ${n.fn}()`);
  }

  // metric-context expression: aggregates inline, structure as helpers
  mexpr(n) {
    const L = (x) => this.mexpr(x);
    switch (n.t) {
      case 'num': return N.num(n.v);
      case 'str': return N.str(n.v);
      case 'dollar': return this.dollar(n.src);
      case 'field': {
        const r = this.model.resolve(n.name, 'dim');
        if (r?.kind === 'measure') return N.ref(`metric:${r.name}`);
        if (r?.kind === 'column') throw new Residue(`field ${n.name} outside an aggregation (Only() semantics)`);
        throw new Residue(`unresolved field or measure [${n.name}]`);
      }
      case 'call': {
        if (AGG[n.fn] !== undefined) {
          const a = this.agg(n);
          return a.plain ? a.formula : this.helper(a, 'a set expression / TOTAL / Aggr()');
        }
        if (ALL_AGG.has(n.fn)) throw new Residue(`${n.fn}() has no neutral equivalent`);
        if (CHART.has(n.fn) || (n.fn === 'RANGESUM' && n.args.length === 1 && n.args[0].fn === 'ABOVE')) {
          const w = this.windowed(n);
          return w.window ? this.helper(w, 'a chart function') : w.formula;
        }
        return this.scalar(n, L, 'metric');
      }
      default: return this.common(n, L);
    }
  }

  // $(=expr): Qlik evaluates it once over the current selections, ignoring the chart's
  // dimensions -> a helper metric with grain { fixed, [], keep_selections }
  dollar(src) {
    let inner;
    try { inner = parseExpr(this.model.expand(src)); } catch (e) { throw new Residue(`can't parse $(=${src}): ${e.message}`); }
    this.note('$(=…) is evaluated once over the current selections (whatever the chart is split by)');
    return this.helper({ formula: this.mexpr(inner), grain: { type: 'fixed', dimensions: [], keep_selections: true } }, '$(=…)');
  }

  // ================================================================== row level

  rowField(n, use = 'row', home) {
    const r = this.model.resolve(n.name, use, home);
    if (r?.kind === 'column') return N.ref(refName(r.table, r.column));
    if (r?.kind === 'measure') throw new Residue(`measure [${n.name}] inside a row-level expression`);
    throw new Residue(`unresolved field [${n.name}]`);
  }

  rexpr(n, res) {
    const L = (x) => this.rexpr(x, res);
    switch (n.t) {
      case 'num': return N.num(n.v);
      case 'str': return N.str(n.v);
      case 'field': return res(n);
      case 'dollar': throw new Residue('$(=…) dollar expansion in a row-level expression');
      case 'call':
        if (ALL_AGG.has(n.fn)) throw new Residue(`aggregation ${n.fn}() in a row-level expression`);
        if (CHART.has(n.fn)) throw new Residue(`chart function ${n.fn}() in a row-level expression`);
        return this.scalar(n, L, 'row');
      default: return this.common(n, L);
    }
  }

  // operators shared by both contexts
  common(n, L) {
    if (n.t === 'un') return n.op === 'NOT' ? N.not(this.cond(n.e, L)) : N.neg(L(n.e));
    if (n.t !== 'bin') throw new Residue(`unsupported node ${n.t}`);
    if (n.op === 'AND' || n.op === 'OR') return N.bin(n.op, this.cond(n.l, L), this.cond(n.r, L));
    if (n.op === 'XOR') throw new Residue('XOR');
    if (n.op === '&') return N.call('CONCAT', this.concatParts(n, L));
    if (n.op === 'LIKE') {
      if (n.r.t !== 'str') throw new Residue('LIKE with a non-literal pattern');
      this.note('LIKE: Qlik matches case-insensitively');
      return N.like(L(n.l), N.str(n.r.v.replace(/%/g, '\\%').replace(/\*/g, '%').replace(/\?/g, '_')));
    }
    if (CMP.has(n.op) || '+-*/'.includes(n.op)) return N.bin(n.op, L(n.l), L(n.r));
    throw new Residue(`operator ${n.op}`);
  }

  // a & b & c -> CONCAT(a, b, c); Month()/WeekDay() in text are their names (Qlik duals)
  concatParts(n, L) {
    if (n.t === 'bin' && n.op === '&') return [...this.concatParts(n.l, L), ...this.concatParts(n.r, L)];
    if (n.t === 'call' && n.args.length === 1 && n.fn === 'MONTH') return [N.call('MONTHNAME', [L(n.args[0])])];
    if (n.t === 'call' && n.args.length === 1 && n.fn === 'WEEKDAY') return [N.call('DAYNAME', [L(n.args[0])])];
    return [L(n)];
  }

  // boolean operand: Match()/MixMatch() as a test is membership
  cond(n, L) {
    if (n.t === 'call' && (n.fn === 'MATCH' || n.fn === 'MIXMATCH') && n.args.length > 1) {
      if (n.fn === 'MIXMATCH') this.note('MixMatch() is case-insensitive');
      return N.in(L(n.args[0]), n.args.slice(1).map(L));
    }
    return L(n);
  }

  // ================================================================== scalar functions

  scalar(n, L, ctx) {
    const a = n.args;
    const E = (k) => L(a[k]);
    const need = (k) => { if (a.length < k) throw new Residue(`${n.fn}() needs ${k} argument(s)`); };
    const C = (fn, args) => N.call(fn, args);
    switch (n.fn) {
      case 'IF': need(1); return N.case([[this.cond(a[0], L), a[1] ? E(1) : N.null()]], a[2] ? E(2) : N.null());
      case 'ALT': return C('COALESCE', a.map((_, k) => E(k)));
      case 'NULL': return N.null();
      case 'ISNULL': need(1); return N.isnull(E(0));
      case 'EMPTYISNULL': need(1); return C('NULLIF', [E(0), N.str('')]);
      case 'MATCH': case 'MIXMATCH': {
        need(2); const x = E(0);
        if (n.fn === 'MIXMATCH') this.note('MixMatch() is case-insensitive');
        return N.case(a.slice(1).map((v, k) => [N.bin('=', x, L(v)), N.num(k + 1)]), N.num(0));
      }
      case 'WILDMATCH': {
        need(2); const x = E(0);
        if (a.slice(1).some((v) => v.t !== 'str')) throw new Residue('WildMatch() with non-literal patterns');
        return N.case(a.slice(1).map((v, k) => [N.like(x, N.str(v.v.replace(/\*/g, '%').replace(/\?/g, '_'))), N.num(k + 1)]), N.num(0));
      }
      case 'PICK': need(2); return N.case(a.slice(1).map((v, k) => [N.num(k + 1), L(v)]), null, E(0));
      case 'DUAL': need(1); this.note('Dual(): the text part is kept'); return E(0);
      case 'APPLYMAP': {
        if (a[0]?.t !== 'str') throw new Residue('ApplyMap() with a non-literal map name');
        const mp = this.model.mappings.get(a[0].v.toUpperCase());
        if (!mp) throw new Residue(`mapping table '${a[0].v}' not found`);
        return C('LOOKUP', [N.ref(refName(mp.table, mp.value)), N.ref(refName(mp.table, mp.key)), E(1), ...(a[2] ? [E(2)] : [])]);
      }
      // text
      case 'LEN': need(1); return C('LENGTH', [E(0)]);
      case 'LEFT': case 'RIGHT': need(2); return C(n.fn, [E(0), E(1)]);
      case 'MID': need(2); return C('SUBSTR', a.map((_, k) => E(k)));
      case 'UPPER': case 'LOWER': case 'TRIM': need(1); return C(n.fn, [E(0)]);
      case 'LTRIM': case 'RTRIM': need(1); this.note(`${n.fn}() became TRIM() (trims both sides)`); return C('TRIM', [E(0)]);
      case 'REPLACE': need(3); return C('REPLACE', [E(0), E(1), E(2)]);
      case 'INDEX': need(2); if (a[2]) throw new Residue('Index() with an occurrence argument'); return C('POSITION', [E(1), E(0)]);
      case 'SUBFIELD': if (a[2]?.t !== 'num') throw new Residue('SubField() without a literal field number (it would generate rows)'); return C('SPLIT_PART', [E(0), E(1), E(2)]);
      case 'TEXT': need(1); return N.cast(E(0), 'TEXT');
      // formatting wrappers: the value is kept, the format goes on the column/metric
      case 'NUM': case 'DATE': case 'TIME': case 'TIMESTAMP': case 'MONEY': case 'INTERVAL':
        need(1); if (a[1]) this.note(`${n.fn}() format argument dropped (set the format on the field)`); return E(0);
      case 'NUM#': need(1); if (a[1]) throw new Residue('Num#() with a format'); return N.cast(E(0), 'NUMBER');
      // numbers
      case 'ABS': case 'FABS': need(1); return C('ABS', [E(0)]);
      case 'SQRT': case 'EXP': case 'SIGN': need(1); return C(n.fn, [E(0)]);
      case 'SQR': need(1); return C('POWER', [E(0), N.num(2)]);
      case 'LOG': need(1); return C('LN', [E(0)]);
      case 'LOG10': need(1); return C('LOG10', [E(0)]);
      case 'POW': need(2); return C('POWER', [E(0), E(1)]);
      case 'MOD': need(2); return C('MOD', [E(0), E(1)]);
      case 'DIV': need(2); return C('TRUNC', [N.bin('/', E(0), E(1))]);
      case 'FRAC': need(1); return N.bin('-', E(0), C('TRUNC', [E(0)]));
      case 'ROUND': {
        need(1);
        if (!a[1]) return C('ROUND', [E(0), N.num(0)]);
        const step = a[1].t === 'num' ? Number(a[1].v) : NaN;
        const k = -Math.log10(step);
        if (!Number.isInteger(Math.round(k * 1e9) / 1e9)) throw new Residue('Round() to a step that is not a power of ten');
        return C('ROUND', [E(0), N.num(Math.round(k))]);
      }
      case 'FLOOR': case 'CEIL': need(1); if (a[1]) throw new Residue(`${n.fn}() with a step`); return C(n.fn, [E(0)]);
      case 'RANGESUM': return a.map((_, k) => C('COALESCE', [E(k), N.num(0)])).reduce((x, y) => N.bin('+', x, y));
      case 'RANGEMAX': case 'RANGEMIN': this.note(`${n.fn}(): Qlik skips empty values, GREATEST/LEAST may not`); return C(n.fn === 'RANGEMAX' ? 'GREATEST' : 'LEAST', a.map((_, k) => E(k)));
      // dates
      case 'TODAY': return C('CURRENT_DATE', []);
      case 'NOW': return C('CURRENT_TIMESTAMP', []);
      case 'YEAR': case 'DAY': case 'HOUR': case 'MINUTE': case 'SECOND': case 'WEEK': need(1); return C(n.fn, [E(0)]);
      case 'MONTH': need(1); this.note('Month() is a dual in Qlik (name + number); the number is kept here'); return C('MONTH', [E(0)]);
      case 'MAKEDATE': need(1); return C('DATE', [E(0), a[1] ? E(1) : N.num(1), a[2] ? E(2) : N.num(1)]);
      case 'MONTHSTART': case 'YEARSTART': case 'QUARTERSTART': case 'WEEKSTART': case 'DAYSTART':
        need(1); if (a[1]) throw new Residue(`${n.fn}() with a period offset`);
        if (n.fn === 'WEEKSTART') this.note('WeekStart(): weeks start on Monday');
        return C('DATE_TRUNC', [N.str(TRUNC_UNIT[n.fn]), E(0)]);
      case 'MONTHEND': case 'YEAREND': {
        need(1); const u = n.fn === 'MONTHEND' ? 'month' : 'year';
        this.note(`${n.fn}() returns the last day (Qlik: its last millisecond)`);
        return C('DATEADD', [N.str('day'), N.num(-1), C('DATEADD', [N.str(u), N.num(1), C('DATE_TRUNC', [N.str(u), E(0)])])]);
      }
      case 'ADDMONTHS': need(2); return C('DATEADD', [N.str('month'), E(1), E(0)]);
      case 'ADDYEARS': need(2); return C('DATEADD', [N.str('year'), E(1), E(0)]);
      default:
        throw new Residue(`function ${n.fn}() has no neutral mapping${ctx === 'row' ? ' (row level)' : ''}`);
    }
  }

  // ================================================================== set analysis

  setParts(raw, filters, ignore) {
    const m = /^([^<]*)(?:<([\s\S]*)>)?\s*$/.exec(raw.trim());
    if (!m) throw new Residue(`set expression {${raw}}`);
    const ident = m[1].trim();
    if (ident === '1') ignore.push('*');
    else if (ident !== '' && ident !== '$') throw new Residue(`set identifier '${ident}' (bookmarks, alternate states, set operators)`);
    if (!m[2]) return;
    for (const mod of splitSet(m[2], ',')) {
      const mm = /^\s*(\[[^\]]+\]|"[^"]+"|[\w.$#]+)\s*([-+*/]?=)\s*([\s\S]*)$/.exec(mod);
      if (!mm) throw new Residue(`set modifier '${mod.trim()}'`);
      const field = mm[1].replace(/^[["]|[\]"]$/g, '');
      const op = mm[2]; const val = mm[3].trim();
      const col = this.colRef(field, 'dim');
      const ref = N.ref(col);
      if (!val) { ignore.push(col); continue; }
      if (!val.startsWith('{') || !val.endsWith('}')) throw new Residue(`set modifier value '${val}' (P()/E()/field-to-field)`);
      const numeric = ['double', 'int64'].includes(this.model.typeOf(field));
      const lits = []; const conds = [];
      for (const e of splitSet(val.slice(1, -1), ',').map((x) => x.trim()).filter(Boolean)) {
        if (/^'.*'$/s.test(e)) { const v = e.slice(1, -1).replace(/''/g, "'"); lits.push(numeric && /^-?\d+(\.\d+)?$/.test(v) ? N.num(v) : N.str(v)); }
        else if (/^-?\d+(\.\d+)?$/.test(e)) lits.push(numeric ? N.num(e) : N.str(e));
        else if (/^\$\(=[\s\S]*\)$/.test(e)) lits.push(this.dollar(e.slice(3, -1)));
        else if (/^".*"$/s.test(e)) conds.push(this.search(e.slice(1, -1), ref, numeric));
        else throw new Residue(`set element '${e}'`);
      }
      const parts = [...(lits.length === 1 ? [N.bin('=', ref, lits[0])] : lits.length ? [N.in(ref, lits)] : []), ...conds];
      if (!parts.length) { ignore.push(col); continue; }
      const cond = parts.reduce((x, y) => N.bin('OR', x, y));
      if (op === '=') { if (!ignore.includes('*')) ignore.push(col); filters.push(cond); }
      else if (op === '*=') filters.push(cond);
      else if (op === '-=') filters.push(N.not(cond));
      else throw new Residue(`set operator '${op}' (union with the current selection)`);
    }
  }

  // "search string" inside a set: numeric comparisons or wildcards
  search(s, ref, numeric) {
    const r = /^\s*([<>]=?)\s*(-?\d+(?:\.\d+)?)\s*(?:([<>]=?)\s*(-?\d+(?:\.\d+)?))?\s*$/.exec(s);
    if (r) {
      const c1 = N.bin(r[1], ref, N.num(r[2]));
      return r[3] ? N.bin('AND', c1, N.bin(r[3], ref, N.num(r[4]))) : c1;
    }
    if (s.startsWith('=')) throw new Residue(`advanced search "${s}" in set analysis`);
    if (/[*?]/.test(s)) { this.note('set search is case-insensitive in Qlik'); return N.like(ref, N.str(s.replace(/\*/g, '%').replace(/\?/g, '_'))); }
    return N.bin('=', ref, numeric && /^-?\d+(\.\d+)?$/.test(s) ? N.num(s) : N.str(s));
  }

  // ================================================================== calculated fields

  // LOAD expression of `table` -> { formula, type, sort? }
  loadField(table, f) {
    this.notes = [];
    const ast = this.parse(f.expr);
    let agg = false; walk(ast, (x) => { if (x.t === 'call' && (ALL_AGG.has(x.fn) || CHART.has(x.fn))) agg = true; });
    if (agg) throw new Residue('aggregation in a LOAD expression (GROUP BY load)');
    const res = (x) => {
      const inner = f.inner?.get(String(x.name).toUpperCase());
      if (inner?.expr) throw new Residue(`nested preceding-load expression ${x.name}`);
      const c = this.model.sourceColumnFor(table, inner?.column || x.name);
      return N.ref(refName(table.name, c.name));
    };
    return this.fieldResult(ast, (x) => this.rexpr(x, res));
  }

  // calculated chart dimension (=expr) -> { home, formula, type }
  calcDimension(expr) {
    this.notes = [];
    const ast = this.parse(expr);
    const tables = new Set();
    walk(ast, (x) => { if (x.t === 'field') { const r = this.model.resolve(x.name, 'agg'); if (r?.kind === 'column') tables.add(r.table); } if (x.t === 'call' && (ALL_AGG.has(x.fn) || CHART.has(x.fn))) throw new Residue('calculated dimension with Aggr()/aggregation'); });
    const home = this.model.pickHome([...tables]);
    if (!home) throw new Residue('calculated dimension references no field');
    return { home, ...this.fieldResult(ast, (x) => this.rexpr(x, (f) => this.rowField(f, 'row', home))) };
  }

  // derived calendar field (<date>.<calendar>.<part>) -> { formula, type, sort? }
  derivedField(req) {
    this.notes = [];
    const base = N.ref(refName(req.base.table, req.base.column));
    // an empty date gives an empty part (targets differ: DAX MONTH(BLANK()) is 12)
    const guard = (r) => {
      const g = (f) => N.case([[N.isnull(base), N.null()]], f);
      return { ...r, formula: g(r.formula), ...(r.sort ? { sort: { ...r.sort, formula: g(r.sort.formula) } } : {}) };
    };
    if (req.def) {
      try {
        const DATE = '__qlik_cal_date__';
        const ast = this.parse(req.def.replace(/\$1\b/g, `[${DATE}]`));
        const res = (x) => (String(x.name) === DATE ? base : this.rowField(x, 'row', req.table));
        return guard(this.fieldResult(ast, (x) => this.rexpr(x, res), base));
      } catch (e) { if (!(e instanceof Residue)) throw e; this.note(`calendar definition not lowered (${e.message}); standard ${req.part} used`); }
    }
    const std = STD_PARTS[req.part];
    if (!std) throw new Residue(`derived calendar part ${req.part}`);
    return guard(std(base));
  }

  // shared: Dual()/Month()/WeekDay() at the top become text + a hidden sort field
  fieldResult(ast, L, dateBase) {
    if (ast.t === 'call' && ['MONTH', 'WEEKDAY'].includes(ast.fn) && ast.args.length === 1) {
      const d = L(ast.args[0]);
      return ast.fn === 'MONTH'
        ? { formula: N.call('MONTHNAME', [d]), type: 'text', sort: { formula: N.call('MONTH', [d]), type: 'integer' } }
        : { formula: N.call('DAYNAME', [d]), type: 'text', sort: { formula: N.call('DAYOFWEEK', [d]), type: 'integer' } };
    }
    if (ast.t === 'call' && ast.fn === 'DUAL' && ast.args.length === 2) {
      const [t, num] = ast.args;
      const tt = qlikType(t);
      // Dual(Year(d), YearStart(d)): the shown part is already a number -> keep it a number
      if (tt === 'integer' || tt === 'number') return { formula: L(t), type: tt };
      const parts = this.concatParts(t, L);
      const text = parts.length === 1 && t.t === 'call' && t.fn === 'MONTH' ? parts[0] : N.call('CONCAT', parts);
      const nt = qlikType(num);
      // a cyclic label (no year in it) sorts by its position in the year, not by a date
      if (nt === 'date' && !hasYear(t) && dateBase) {
        const u = unitOf(num) || unitOf(t);
        const sort = u === 'MONTH' ? N.call('MONTH', [dateBase]) : u === 'QUARTER' ? N.call('QUARTER', [dateBase]) : u === 'WEEK' ? N.call('WEEK', [dateBase]) : null;
        return { formula: text, type: 'text', ...(sort ? { sort: { formula: sort, type: 'integer' } } : {}) };
      }
      return { formula: text, type: 'text', sort: { formula: L(num), type: nt === 'date' ? 'date' : 'number' } };
    }
    return { formula: L(ast), type: qlikType(ast) };
  }
}

const STD_PARTS = {
  YEAR: (d) => ({ formula: N.call('YEAR', [d]), type: 'integer' }),
  QUARTER: (d) => ({ formula: N.call('CONCAT', [N.str('Q'), N.cast(N.call('QUARTER', [d]), 'TEXT')]), type: 'text', sort: { formula: N.call('QUARTER', [d]), type: 'integer' } }),
  MONTH: (d) => ({ formula: N.call('MONTHNAME', [d]), type: 'text', sort: { formula: N.call('MONTH', [d]), type: 'integer' } }),
  YEARMONTH: (d) => ({ formula: N.call('CONCAT', [N.cast(N.call('YEAR', [d]), 'TEXT'), N.str('-'), N.call('MONTHNAME', [d])]), type: 'text', sort: { formula: N.bin('+', N.bin('*', N.call('YEAR', [d]), N.num(100)), N.call('MONTH', [d])), type: 'integer' } }),
  YEARQUARTER: (d) => ({ formula: N.call('CONCAT', [N.cast(N.call('YEAR', [d]), 'TEXT'), N.str('-Q'), N.cast(N.call('QUARTER', [d]), 'TEXT')]), type: 'text', sort: { formula: N.bin('+', N.bin('*', N.call('YEAR', [d]), N.num(10)), N.call('QUARTER', [d])), type: 'integer' } }),
  DATE: (d) => ({ formula: N.call('DATE_TRUNC', [N.str('day'), d]), type: 'date' }),
};

const hasYear = (x) => { let y = false; walk(x, (n) => { if (n.t === 'call' && ['YEAR', 'YEARSTART', 'YEAREND'].includes(n.fn)) y = true; }); return y; };
const unitOf = (x) => { let u = null; walk(x, (k) => { if (k.t === 'call' && ['MONTHSTART', 'MONTH'].includes(k.fn)) u ||= 'MONTH'; if (k.t === 'call' && k.fn === 'QUARTERSTART') u ||= 'QUARTER'; if (k.t === 'call' && ['WEEKSTART', 'WEEK'].includes(k.fn)) u ||= 'WEEK'; }); return u; };

// neutral column type of a Qlik row expression
export function qlikType(n) {
  if (n.t === 'num') return 'number';
  if (n.t === 'str') return 'text';
  if (n.t === 'bin') return '+-*/'.includes(n.op) ? 'number' : n.op === '&' ? 'text' : 'boolean';
  if (n.t === 'un') return n.op === 'NOT' ? 'boolean' : 'number';
  if (n.t !== 'call') return 'text';
  if (['YEAR', 'MONTH', 'DAY', 'WEEK', 'WEEKDAY', 'LEN', 'INDEX', 'HOUR', 'MINUTE', 'SECOND', 'MATCH', 'MIXMATCH', 'WILDMATCH'].includes(n.fn)) return 'integer';
  if (['MONTHSTART', 'MONTHEND', 'YEARSTART', 'YEAREND', 'QUARTERSTART', 'WEEKSTART', 'DAYSTART', 'ADDMONTHS', 'ADDYEARS', 'MAKEDATE', 'TODAY', 'DATE', 'DATE#'].includes(n.fn)) return 'date';
  if (['NOW', 'TIMESTAMP', 'TIMESTAMP#'].includes(n.fn)) return 'timestamp';
  if (['ROUND', 'FLOOR', 'CEIL', 'FABS', 'ABS', 'SQRT', 'NUM#', 'MOD', 'DIV', 'RANGESUM', 'RANGEMAX', 'RANGEMIN', 'POW', 'SQR', 'EXP', 'LOG', 'LOG10'].includes(n.fn)) return 'number';
  if (['IF', 'ALT', 'PICK'].includes(n.fn)) {
    const vals = (n.fn === 'ALT' ? n.args : n.args.slice(1)).filter(Boolean).map(qlikType);
    return vals.includes('text') ? 'text' : vals[0] || 'text';
  }
  if (['NUM', 'MONEY'].includes(n.fn)) return qlikType(n.args[0]);
  return 'text';
}
