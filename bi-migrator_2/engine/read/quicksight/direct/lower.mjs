// QuickSight calculated-field syntax tree (ATA's parser, read/quicksight/via-powerbi/vendor/qsexpr.mjs, unchanged)
// -> neutral formula + grain / window / time intelligence. No DAX anywhere.
//
//   {col} / {calc}                     ${Table.Column} / ${metric:Name}
//   ${Param}                           ${param:Param}   (handed to the parser as a reference, see parseExpr)
//   ifelse / switch / in / notIn       CASE WHEN ... / IN (...)
//   sum avg min max count distinct_count median stdev(p) var(p) percentileCont
//                                      SUM AVG MIN MAX COUNT COUNT_DISTINCT MEDIAN STDDEV(_POP) VARIANCE / VAR_POP PERCENTILE
//   sumIf(x, c) ... distinct_countIf   SUM(CASE WHEN c THEN x END) ...
//   sum({x}, [{d}])  (LAC-A)           SUM(x) + grain fixed [d], keeping selections; avg(sum({x}, [{d}])) -> grain include [d], avg
//   sumOver(sum(x), [d], level)        SUM(x) + grain fixed [d] (PRE_FILTER: ignoring filters; PRE_AGG / POST_AGG_FILTER: keeping them)
//   percentOfTotal(sum(x), [p])        SUM(x) / ${metric:helper}, helper = SUM(x) at grain fixed [p]
//   runningSum / rank / denseRank / lag / lead / difference / percentDifference / windowAvg
//                                      window running_total / rank / dense_rank / lookup / difference / percent_difference / moving_average
//   periodOverPeriodLastValue / Difference / PercentDifference
//                                      time_intelligence prior_period / prior_year (a helper metric when combined)
// Anything else throws Residue: the item becomes unresolved with a gap; nothing is approximated silently.

import { N, Residue } from '../../../summary/neutral.mjs';
import { parseQs } from '../via-powerbi/vendor/qsexpr.mjs';
import { TranslationGap } from '../../../lib/powerbi/sqlexpr.mjs';

export const PARAM = '\u0001';

// ${Param} -> {\u0001Param}: the vendored parser refuses parameters, so they reach it as marked references
export function parseExpr(src) {
  const s = String(src ?? ''); let out = ''; let i = 0;
  while (i < s.length) {
    const c = s[i];
    const skipTo = (end, from) => { const j = s.indexOf(end, from); const e = j < 0 ? s.length : j + end.length; out += s.slice(i, e); i = e; };
    if (c === "'" || c === '"') { skipTo(c, i + 1); continue; }
    if (c === '/' && s[i + 1] === '*') { skipTo('*/', i + 2); continue; }
    if (c === '$' && s[i + 1] === '{') { const j = s.indexOf('}', i); if (j < 0) throw new Residue('unclosed ${'); out += `{${PARAM}${s.slice(i + 2, j).trim()}}`; i = j + 1; continue; }
    if (c === '{') { skipTo('}', i + 1); continue; }
    out += c; i++;
  }
  if (!out.trim()) throw new Residue('empty expression');
  try { return parseQs(out); } catch (e) { if (e instanceof TranslationGap) throw new Residue(`the expression doesn't parse (${e.message})`); throw e; }
}

const AGG = { SUM: 'SUM', AVG: 'AVG', MIN: 'MIN', MAX: 'MAX', COUNT: 'COUNT', DISTINCT_COUNT: 'COUNT_DISTINCT', DISTINCTCOUNT: 'COUNT_DISTINCT', MEDIAN: 'MEDIAN', STDEV: 'STDDEV', STDEVP: 'STDDEV_POP', VAR: 'VARIANCE', VARP: 'VAR_POP' };
const AGG_IF = Object.fromEntries(Object.entries(AGG).map(([k, v]) => [`${k}IF`, v]));
const OVER = { SUMOVER: 'SUM', AVGOVER: 'AVG', MINOVER: 'MIN', MAXOVER: 'MAX', COUNTOVER: 'COUNT', DISTINCTCOUNTOVER: 'COUNT_DISTINCT', STDEVOVER: 'STDDEV', STDEVPOVER: 'STDDEV_POP', VAROVER: 'VARIANCE', VARPOVER: 'VAR_POP' };
const INCLUDE_AGG = { SUM: 'sum', AVG: 'avg', MIN: 'min', MAX: 'max', MEDIAN: 'median' };
const UNIT = { YYYY: 'year', Q: 'quarter', MM: 'month', WK: 'week', DD: 'day', HH: 'hour', MI: 'minute', SS: 'second' };
const PERIOD = { YEAR: 'year', QUARTER: 'quarter', MONTH: 'month', WEEK: 'week', DAY: 'day', HOUR: 'hour', MINUTE: 'minute' };
const NO_FORM = {
  RUNNINGAVG: 'runningAvg', RUNNINGMIN: 'runningMin', RUNNINGMAX: 'runningMax', RUNNINGCOUNT: 'runningCount', WINDOWSUM: 'windowSum', WINDOWMIN: 'windowMin', WINDOWMAX: 'windowMax', WINDOWCOUNT: 'windowCount',
  PERCENTILERANK: 'percentileRank', FIRSTVALUE: 'firstValue', LASTVALUE: 'lastValue', PERCENTILEOVER: 'percentileOver', PERCENTILEDISCOVER: 'percentileDiscOver', PERCENTILECONTOVER: 'percentileContOver', MEDIANOVER: 'medianOver',
  PERIODTODATESUM: 'periodToDateSum', PERIODTODATEAVG: 'periodToDateAvg', PERIODTODATEMIN: 'periodToDateMin', PERIODTODATEMAX: 'periodToDateMax', PERIODTODATECOUNT: 'periodToDateCount',
  PERIODTODATESUMOVERTIME: 'periodToDateSumOverTime', PERIODTODATEAVGOVERTIME: 'periodToDateAvgOverTime', PERIODTODATEMINOVERTIME: 'periodToDateMinOverTime', PERIODTODATEMAXOVERTIME: 'periodToDateMaxOverTime', PERIODTODATECOUNTOVERTIME: 'periodToDateCountOverTime',
  PERIODOVERPERIODPERCENTDIFFERENCEOVERTIME: 'periodOverPeriod...OverTime',
};
const NO_FORM_WHY = {
  FIRSTVALUE: 'the first value of a row-level field per partition (a level-aware row lookup) has no neutral form',
  LASTVALUE: 'the last value of a row-level field per partition (a level-aware row lookup) has no neutral form',
  PERCENTILEOVER: 'percentileOver is a nearest-rank percentile over a partition; the neutral PERCENTILE interpolates',
  PERCENTILEDISCOVER: 'percentileDiscOver is a nearest-rank percentile over a partition; the neutral PERCENTILE interpolates',
};

const isNum = (t) => t === 'integer' || t === 'number';
const strip = (n) => { while (n?.t === 'paren') n = n.a; return n; };
const fnOf = (n) => (n?.t === 'call' ? n.fn.slice(3) : null);
const lit = (n) => { n = strip(n); return n?.t === 'num' ? n.v : n?.t === 'un' && n.op === '-' && strip(n.a)?.t === 'num' ? -strip(n.a).v : null; };
const word = (n) => (n?.t === 'str' ? String(n.v).toUpperCase() : null);

export class QsLowering {
  // cx: { resolve(name) -> { kind: column|field, ref, type } | { kind: metric, name }, param(name) -> { name, type },
  //       helper({ ast, grain, window, time_intelligence, notes }, suffix) -> metric name, along: [refs], bucketBase: Map }
  constructor(cx) { this.cx = cx; this.notes = cx.notes || []; }
  note(s) { if (!this.notes.includes(s)) this.notes.push(s); }

  // a whole calculated field: { ast, agg, row, ty, grain?, window?, time_intelligence? }
  top(x) {
    const s = this.structured(strip(x));
    if (s) return { agg: true, row: false, ty: 'number', ...s };
    const v = this.L(x);
    return { ast: v.n, agg: v.agg, row: v.row, ty: v.ty };
  }

  // ---------------------------------------------------------------- scalar / aggregate expressions -> { n, agg, row, ty, lit }
  L(x, inAgg = false) {
    switch (x.t) {
      case 'num': return { n: N.num(x.v), ty: Number.isInteger(x.v) ? 'integer' : 'number', lit: true };
      case 'str': return { n: N.str(x.v), ty: 'text', lit: true };
      case 'bool': return { n: N.bool(x.v), ty: 'boolean', lit: true };
      case 'null': return { n: N.null(), ty: null, lit: true };
      case 'paren': return this.L(x.a, inAgg);
      case 'ref': return this.ref(x.name, inAgg);
      case 'un': { const a = this.L(x.a, inAgg); return x.op === 'NOT' ? { ...a, n: N.not(a.n), ty: 'boolean', lit: false } : { ...a, n: a.n.t === 'num' ? N.num(-a.n.v) : N.neg(a.n) }; }
      case 'bin': {
        const a = this.L(x.a, inAgg); const b = this.L(x.b, inAgg);
        const ty = ['AND', 'OR', '=', '<>', '<', '<=', '>', '>='].includes(x.op) ? 'boolean' : x.op === '/' ? 'number' : a.ty === 'integer' && b.ty === 'integer' ? 'integer' : 'number';
        return this.mix([a, b], N.bin(x.op === '!=' ? '<>' : x.op, a.n, b.n), ty);
      }
      case 'case': {
        const parts = []; const whens = [];
        for (const [c, v] of x.whens) { const cc = this.L(c, inAgg); const vv = this.L(v, inAgg); parts.push(cc, vv); whens.push([cc.n, vv.n]); }
        const e = x.else ? this.L(x.else, inAgg) : null;
        if (e) parts.push(e);
        const tys = [...whens.map((w, k) => parts[2 * k + 1].ty), e?.ty].filter(Boolean);
        const ty = tys.length && tys.every(isNum) ? (tys.every((t) => t === 'integer') ? 'integer' : 'number') : tys[0] || null;
        return this.mix(parts, N.case(whens, e && e.n.t !== 'null' ? e.n : null), ty);
      }
      case 'in': {
        const a = this.L(x.a, inAgg); const items = x.list.map((i) => this.L(i, inAgg));
        return this.mix([a, ...items], N.in(a.n, items.map((i) => i.n), x.not), 'boolean');
      }
      case 'qslist': throw new Residue('a field list outside a function that takes one');
      case 'call': return this.call(x, inAgg);
      default: throw new Residue(`${x.t} in a calculated field`);
    }
  }

  // QuickSight won't mix aggregated and row-level values in one expression; neither will the neutral form
  mix(parts, n, ty) {
    const agg = parts.some((p) => p.agg); const row = parts.some((p) => p.row);
    if (agg && row) throw new Residue('it mixes aggregated and row-level values');
    return { n, agg, row, ty, lit: parts.every((p) => p.lit) };
  }

  ref(name, inAgg) {
    if (name.startsWith(PARAM)) { const p = this.cx.param(name.slice(1)); return { n: N.ref(`param:${p.name}`), ty: p.type, param: true }; }
    const b = this.cx.resolve(name);
    if (b.kind === 'metric') { if (inAgg) throw new Residue(`{${name}} is aggregated, and it is aggregated again`); return { n: N.ref(`metric:${b.name}`), agg: true, ty: 'number' }; }
    return { n: N.ref(b.ref), row: !inAgg, ty: b.type, ref: b.ref };
  }

  // a plain row-level field reference (a partition / sort field)
  dimRef(x) {
    const v = this.L(strip(x), true);
    if (!v.ref) throw new Residue('a partition or sort entry that is not a field');
    return v.ref;
  }

  // a sort / partition list: [{a} ASC, {b}]
  list(x, what) {
    x = strip(x);
    if (!x) return [];
    if (x.t !== 'qslist') throw new Residue(`${what} that is not a [field, ...] list`);
    return x.items;
  }

  // ---------------------------------------------------------------- functions
  call(x, inAgg) {
    const fn = fnOf(x); const a = x.args;
    const s = this.structured(x);
    if (s) {
      if (inAgg) throw new Residue(`${fn.toLowerCase()}() inside an aggregate`);
      if (s.grain || s.window || s.time_intelligence) return { n: N.ref(`metric:${this.cx.helper(s)}`), agg: true, ty: 'number' };
      return { n: s.ast, agg: true, ty: 'number' };
    }
    if (AGG[fn]) return this.aggregate(AGG[fn], a, inAgg, fn);
    if (AGG_IF[fn]) {
      if (inAgg) throw new Residue(`${fn.toLowerCase()}() inside an aggregate`);
      if (a.length !== 2) throw new Residue(`${fn.toLowerCase()}() with ${a.length} arguments`);
      const v = this.L(a[0], true); const c = this.L(a[1], true);
      if (v.agg || c.agg) throw new Residue('an aggregate inside a conditional aggregate');
      return { n: N.call(AGG_IF[fn], [N.case([[c.n, v.n]], null)]), agg: true, ty: AGG_IF[fn].startsWith('COUNT') ? 'integer' : v.ty };
    }
    if (fn === 'PERCENTILECONT') {
      if (inAgg) throw new Residue('percentileCont() inside an aggregate');
      if (a[2]) throw new Residue('percentileCont() with a partition list');
      const v = this.L(a[0], true); const p = lit(a[1]);
      if (v.agg) throw new Residue('percentileCont() of an aggregate');
      if (p === null || p < 0 || p > 100) throw new Residue('percentileCont() with a percentile that is not a literal 0..100');
      return { n: N.call('PERCENTILE', [v.n, N.num(p / 100)]), agg: true, ty: 'number' };
    }
    if (fn === 'PERCENTILE' || fn === 'PERCENTILEDISC') throw new Residue(`${fn.toLowerCase()}() is a nearest-rank percentile; the neutral PERCENTILE interpolates (percentileCont)`);
    if (NO_FORM[fn]) throw new Residue(NO_FORM_WHY[fn] || `${NO_FORM[fn]}() has no neutral form`);
    return this.scalar(fn, x, inAgg);
  }

  aggregate(f, args, inAgg, fn) {
    if (inAgg) throw new Residue(`${fn.toLowerCase()}() inside another aggregate`);
    if (!args.length) throw new Residue(`${fn.toLowerCase()}() with no argument`);
    if (args[1]) throw new Residue(`${fn.toLowerCase()}() with a level-aware partition, nested in an expression`);
    const v = this.L(args[0], true);
    if (v.agg) throw new Residue(`${fn.toLowerCase()}() of an aggregate`);
    return { n: N.call(f, [v.n]), agg: true, ty: f.startsWith('COUNT') ? 'integer' : f === 'AVG' || f.startsWith('STD') || f.startsWith('VAR') ? 'number' : v.ty };
  }

  // ---------------------------------------------------------------- level-aware and table calculations
  // -> null, or { ast, grain?, window?, time_intelligence? } (ast plain: no structure of its own)
  structured(x) {
    const fn = fnOf(x);
    if (!fn) return null;
    const a = x.args;
    // LAC-A: agg(x, [dims])
    if (AGG[fn] && a[1] && strip(a[1]).t === 'qslist') {
      const dims = this.list(a[1], 'a level-aware partition').map((d) => this.dimRef(d));
      if (!dims.length) throw new Residue(`${fn.toLowerCase()}() with an empty level-aware partition`);
      const base = this.aggregate(AGG[fn], [a[0]], false, fn);
      this.note(`level-aware aggregation (LAC-A) per ${dims.join(', ')}: worked out per those fields, keeping the report's filters; the same as QuickSight's on visuals grouped by them`);
      return { ast: base.n, grain: { type: 'fixed', dimensions: dims, keep_selections: true } };
    }
    // the visual's aggregate over a LAC-A: avg(sum(x, [dims])) -> grain include
    if (AGG[fn] && a.length === 1 && AGG[fnOf(strip(a[0]))] && strip(a[0]).args[1] && strip(strip(a[0]).args[1]).t === 'qslist') {
      const inner = strip(a[0]);
      const outer = INCLUDE_AGG[AGG[fn]];
      if (!outer) throw new Residue(`${fn.toLowerCase()}() over a level-aware aggregation`);
      const dims = this.list(inner.args[1], 'a level-aware partition').map((d) => this.dimRef(d));
      const base = this.aggregate(AGG[fnOf(inner)], [inner.args[0]], false, fnOf(inner));
      this.note(`${fn.toLowerCase()} of a level-aware aggregation per ${dims.join(', ')}: worked out per the visual's fields plus ${dims.join(', ')}, then ${outer === 'avg' ? 'averaged' : outer === 'sum' ? 'added up' : `the ${outer} taken`}; QuickSight works it out per ${dims.join(', ')} alone, the same when the visual's fields are determined by them`);
      return { ast: base.n, grain: { type: 'include', dimensions: dims, aggregate: outer } };
    }
    if (OVER[fn]) return this.over(fn, a);
    switch (fn) {
      case 'PERCENTOFTOTAL': {
        if (a[2]) throw new Residue('percentOfTotal() with a calculation level');
        const m = this.composes(a[0], 'SUM', 'percentOfTotal');
        const dims = this.list(a[1], 'a partition').map((d) => this.dimRef(d));
        const total = this.cx.helper({ ast: m, grain: { type: 'fixed', dimensions: dims, keep_selections: true }, english: 'total' }, 'total');
        return { ast: N.bin('/', m, N.ref(`metric:${total}`)) };
      }
      case 'RUNNINGSUM': {
        const m = this.measure(a[0], fn);
        return { ast: m, window: { type: 'running_total', order_by: this.sortCols(a[1], fn), partition_by: this.list(a[2], 'a partition').map((d) => this.dimRef(d)) } };
      }
      case 'RANK': case 'DENSERANK': {
        const items = this.list(a[0], 'a rank sort');
        if (items.length !== 1) throw new Residue(`${fn.toLowerCase()}() over ${items.length} sort entries`);
        if (a[2] && word(a[2]) !== 'POST_AGG_FILTER') throw new Residue(`${fn.toLowerCase()}() at level ${word(a[2]) || '?'}`);
        const m = this.measure(items[0], fn);
        const part = this.list(a[1], 'a partition').map((d) => this.dimRef(d));
        const along = (this.cx.along || []).filter((d) => !part.includes(d));
        if (!along.length) throw new Residue(`${fn.toLowerCase()}() ranks across the rows of the visual that shows it, and no visual shows it`);
        return { ast: m, window: { type: fn === 'RANK' ? 'rank' : 'dense_rank', order_by: along, partition_by: part, direction: items[0].sortDir === 'DESC' ? 'desc' : 'asc' } };
      }
      case 'LAG': case 'LEAD': {
        const m = this.measure(a[0], fn);
        const k = lit(a[2] ?? { t: 'num', v: 1 });
        if (!Number.isInteger(k) || k <= 0) throw new Residue(`${fn.toLowerCase()}() with an offset that isn't a positive whole number`);
        return { ast: m, window: { type: 'lookup', offset: fn === 'LAG' ? -k : k, order_by: this.sortCols(a[1], fn), partition_by: this.list(a[3], 'a partition').map((d) => this.dimRef(d)) } };
      }
      case 'DIFFERENCE': case 'PERCENTDIFFERENCE': {
        const m = this.measure(a[0], fn);
        if (lit(a[2]) !== -1) throw new Residue(`${fn.toLowerCase()}() against a row other than the previous one`);
        this.note(`${fn === 'DIFFERENCE' ? 'difference' : 'percentDifference'}() against the previous row: the current value minus the previous one${fn === 'DIFFERENCE' ? '' : ', divided by the previous one'}`);
        return { ast: m, window: { type: fn === 'DIFFERENCE' ? 'difference' : 'percent_difference', order_by: this.sortCols(a[1], fn), partition_by: this.list(a[3], 'a partition').map((d) => this.dimRef(d)), offset: -1 } };
      }
      case 'WINDOWAVG': {
        const m = this.measure(a[0], fn);
        const p = lit(a[2]); const f = lit(a[3]);
        if (!Number.isInteger(p) || !Number.isInteger(f) || p < 0 || f < 0) throw new Residue('windowAvg() with a frame that isn\'t literal row counts');
        return { ast: m, window: { type: 'moving_average', order_by: this.sortCols(a[1], fn), partition_by: this.list(a[4], 'a partition').map((d) => this.dimRef(d)), frame: { preceding: p, following: f } } };
      }
      case 'PERIODOVERPERIODLASTVALUE': {
        const { m, ti } = this.pop(a, fn);
        return { ast: m, time_intelligence: ti };
      }
      case 'PERIODOVERPERIODDIFFERENCE': case 'PERIODOVERPERIODPERCENTDIFFERENCE': {
        const { m, ti } = this.pop(a, fn);
        const prior = N.ref(`metric:${this.cx.helper({ ast: m, time_intelligence: ti, english: 'prior period' }, ti.type === 'prior_year' ? 'prior year' : `prior ${ti.unit}`)}`);
        const diff = N.bin('-', m, prior);
        return { ast: fn === 'PERIODOVERPERIODDIFFERENCE' ? diff : N.bin('/', diff, prior) };
      }
      default: return null;
    }
  }

  // LAC-W: sumOver(measure, [partition], level)
  over(fn, a) {
    const outer = OVER[fn];
    const level = word(a[2]) || (a[1] && strip(a[1]).t !== 'qslist' ? word(a[1]) : null) || 'POST_AGG_FILTER';
    if (!['PRE_FILTER', 'PRE_AGG', 'POST_AGG_FILTER'].includes(level)) throw new Residue(`${fn.toLowerCase()}() at level ${level}`);
    const dims = a[1] && strip(a[1]).t === 'qslist' ? this.list(a[1], 'a partition').map((d) => this.dimRef(d)) : [];
    const name = fn.toLowerCase().replace('over', 'Over');
    if (level === 'POST_AGG_FILTER') {
      const m = this.composes(a[0], outer, name);
      return { ast: m, grain: { type: 'fixed', dimensions: dims, keep_selections: true } };
    }
    // PRE_FILTER / PRE_AGG: the function aggregates the rows of each partition
    const inner = strip(a[0]);
    let ast;
    if (fnOf(inner) && AGG[fnOf(inner)] && !inner.args[1]) {
      if (AGG[fnOf(inner)] !== outer) throw new Residue(`${name}() of ${fnOf(inner).toLowerCase()}() at ${level}`);
      ast = this.aggregate(outer, [inner.args[0]], false, fnOf(inner)).n;
    } else {
      const v = this.L(inner, true);
      if (v.agg) throw new Residue(`${name}() of an aggregated expression at ${level}`);
      ast = N.call(outer, [v.n]);
    }
    if (level === 'PRE_FILTER') return { ast, grain: { type: 'fixed', dimensions: dims } };
    this.note(`${name}(…, PRE_AGG): QuickSight works it out on each row before the visual aggregates; here it is the ${dims.length ? `per-${dims.join(', ')}` : 'overall'} value for each visual row (after filters) — the same when the visual is grouped by ${dims.length ? 'those fields or finer' : 'anything'} and doesn't aggregate it again`);
    return { ast, grain: { type: 'fixed', dimensions: dims, keep_selections: true } };
  }

  // an aggregate that the outer re-aggregation leaves unchanged: SUM of SUMs / COUNTs, MIN of MINs, MAX of MAXes
  composes(x, outer, name) {
    const inner = strip(x);
    const f = AGG[fnOf(inner)] || AGG_IF[fnOf(inner)];
    const ok = { SUM: ['SUM', 'COUNT'], MIN: ['MIN'], MAX: ['MAX'] }[outer] || [];
    if (!f || !ok.includes(f)) throw new Residue(`${name}() of ${f ? `${fnOf(inner).toLowerCase()}()` : 'an expression'} re-aggregates the visual's values in a way no single aggregate gives`);
    const v = this.L(inner);
    if (!v.agg) throw new Residue(`${name}() of a row-level value`);
    return v.n;
  }

  measure(x, fn) {
    const v = this.L(strip(x));
    if (!v.agg) throw new Residue(`${fn.toLowerCase()}() of a row-level value (it needs an aggregated measure)`);
    return v.n;
  }

  // a table calculation's sort fields -> order_by (a date sort follows the date level the visual shows it at)
  sortCols(x, fn) {
    const items = this.list(x, 'a sort order');
    if (!items.length) throw new Residue(`${fn.toLowerCase()}() with no sort field`);
    return items.map((i) => {
      if (i.sortDir === 'DESC') throw new Residue(`${fn.toLowerCase()}() sorted descending (neutral windows run in ascending order)`);
      const r = this.dimRef(i);
      const shown = (this.cx.along || []).find((d) => d === r || this.cx.bucketBase?.get(d) === r);
      return shown || r;
    });
  }

  pop(a, fn) {
    const m = this.measure(a[0], fn);
    const date = this.dimRef(a[1]);
    const per = word(a[2]) || 'YEAR';
    const unit = PERIOD[per];
    const k = a[3] === undefined ? 1 : lit(a[3]);
    if (!unit || !Number.isInteger(k) || k <= 0) throw new Residue(`${fn} over ${per} ${a[3] ? 'with that offset' : ''}`.trim());
    if (['hour', 'minute'].includes(unit)) throw new Residue(`period comparison by ${unit}`);
    return { m, ti: unit === 'year' && k === 1 ? { type: 'prior_year', date } : { type: 'prior_period', date, n: k, unit } };
  }

  // ---------------------------------------------------------------- scalar functions
  scalar(fn, x, inAgg) {
    const a = x.args;
    const A = (k) => this.L(a[k], inAgg);
    const all = () => a.map((y) => this.L(y, inAgg));
    const call = (f, parts, ty, nArgs) => this.mix(parts, N.call(f, nArgs || parts.map((p) => p.n)), ty);
    const need = (n) => { if (a.length < n) throw new Residue(`${fn.toLowerCase()}() with ${a.length} argument(s)`); };
    const unitOf = (k, def) => {
      const u = a[k] === undefined ? def : String(a[k].v ?? '').toUpperCase();
      if (!UNIT[u]) throw new Residue(`date period '${a[k]?.v ?? u}'`);
      return UNIT[u];
    };
    const sundayWeek = (d) => N.call('DATEADD', [N.str('day'), N.num(-1), N.call('DATE_TRUNC', [N.str('week'), N.call('DATEADD', [N.str('day'), N.num(1), d])])]);
    switch (fn) {
      case 'ISNULL': { need(1); const v = A(0); return { ...v, n: N.isnull(v.n), ty: 'boolean', lit: false }; }
      case 'ISNOTNULL': { need(1); const v = A(0); return { ...v, n: N.isnull(v.n, true), ty: 'boolean', lit: false }; }
      case 'COALESCE': { need(2); const ps = all(); return call('COALESCE', ps, ps.find((p) => p.ty)?.ty); }
      case 'NULLIF': { need(2); const ps = all(); return call('NULLIF', ps, ps[0].ty); }
      case 'SWITCH': {
        need(3);
        const subj = A(0); const parts = [subj]; const whens = [];
        let k = 1;
        for (; k + 1 < a.length; k += 2) { const v = A(k); const r = A(k + 1); parts.push(v, r); whens.push([N.bin('=', subj.n, v.n), r.n]); }
        const e = k < a.length ? A(k) : null;
        if (e) parts.push(e);
        return this.mix(parts, N.case(whens, e ? e.n : null), parts[2]?.ty);
      }
      case 'ABS': case 'CEIL': case 'FLOOR': case 'SQRT': case 'EXP': case 'LN': { need(1); const v = A(0); return call(fn, [v], fn === 'ABS' ? v.ty : fn === 'CEIL' || fn === 'FLOOR' ? 'integer' : 'number'); }
      case 'LOG': { need(1); return call('LOG10', [A(0)], 'number'); }
      case 'MOD': { need(2); const ps = all(); return call('MOD', ps, ps[0].ty); }
      case 'ROUND': { need(1); const v = A(0); const d = a[1] ? A(1) : { n: N.num(0), lit: true }; return call('ROUND', [v, d], 'number'); }
      case 'DECIMALTOINT': { need(1); return call('TRUNC', [A(0)], 'integer'); }
      case 'INTTODECIMAL': { need(1); const v = A(0); return { ...v, n: N.cast(v.n, 'NUMBER'), ty: 'number', lit: false }; }
      case 'PARSEINT': case 'PARSEDECIMAL': {
        need(1); const v = A(0);
        this.note(`${fn === 'PARSEINT' ? 'parseInt' : 'parseDecimal'}(): QuickSight gives NULL for text that isn't a number, a warehouse CAST may fail instead`);
        return { ...v, n: N.cast(v.n, fn === 'PARSEINT' ? 'INTEGER' : 'NUMBER'), ty: fn === 'PARSEINT' ? 'integer' : 'number', lit: false };
      }
      case 'TOSTRING': { need(1); if (a[1]) throw new Residue('toString() with a format'); const v = A(0); return { ...v, n: N.cast(v.n, 'TEXT'), ty: 'text', lit: false }; }
      case 'TOLOWER': case 'TOUPPER': case 'TRIM': { need(1); return call(fn === 'TOLOWER' ? 'LOWER' : fn === 'TOUPPER' ? 'UPPER' : 'TRIM', [A(0)], 'text'); }
      case 'STRLEN': { need(1); return call('LENGTH', [A(0)], 'integer'); }
      case 'LEFT': case 'RIGHT': { need(2); return call(fn, all(), 'text'); }
      case 'SUBSTRING': { need(3); return call('SUBSTR', all(), 'text'); }
      case 'REPLACE': { need(3); return call('REPLACE', all(), 'text'); }
      case 'SPLIT': { need(3); return call('SPLIT_PART', all(), 'text'); }
      case 'CONCAT': { need(1); const ps = all(); return this.mix(ps, ps.slice(1).reduce((acc, p) => N.bin('||', acc, p.n), ps[0].n), 'text'); }
      case 'CONTAINS': case 'STARTSWITH': case 'ENDSWITH': {
        need(2); const s = A(0); const sub = A(1);
        const mode = word(a[2]);
        if (a[2] && !['CASE_SENSITIVE', 'CASE_INSENSITIVE'].includes(mode)) throw new Residue(`${fn.toLowerCase()}() with mode ${a[2].v}`);
        const ci = mode === 'CASE_INSENSITIVE';
        const f = { CONTAINS: 'CONTAINS', STARTSWITH: 'STARTSWITH', ENDSWITH: 'ENDSWITH' }[fn];
        return this.mix([s, sub], N.call(f, ci ? [N.call('LOWER', [s.n]), N.call('LOWER', [sub.n])] : [s.n, sub.n]), 'boolean');
      }
      case 'LOCATE': { need(2); if (a[2]) throw new Residue('locate() from a start position'); const s = A(0); const sub = A(1); return this.mix([s, sub], N.call('POSITION', [sub.n, s.n]), 'integer'); }
      case 'NOW': return { n: N.call('CURRENT_TIMESTAMP', []), ty: 'timestamp' };
      case 'DATEDIFF': {
        need(2); const d1 = A(0); const d2 = A(1); const u = unitOf(2, 'DD');
        if (u === 'week') throw new Residue('dateDiff() in weeks (QuickSight counts Sunday-based weeks)');
        return this.mix([d1, d2], N.call('DATEDIFF', [N.str(u), d1.n, d2.n]), 'integer');
      }
      case 'ADDDATETIME': { need(3); const k = A(0); const u = unitOf(1); const d = A(2); return this.mix([k, d], N.call('DATEADD', [N.str(u), k.n, d.n]), d.ty || 'timestamp'); }
      case 'TRUNCDATE': {
        need(2); const u = unitOf(0); const d = A(1);
        return { ...d, n: u === 'week' ? sundayWeek(d.n) : N.call('DATE_TRUNC', [N.str(u), d.n]), ty: d.ty || 'timestamp', lit: false };
      }
      case 'EXTRACT': {
        need(2); const d = A(1); const p = String(a[0]?.v ?? '').toUpperCase();
        if (p === 'WD') return { ...d, n: N.bin('+', N.call('DAYOFWEEK', [d.n]), N.num(1)), ty: 'integer', lit: false };
        const f = { YYYY: 'YEAR', Q: 'QUARTER', MM: 'MONTH', DD: 'DAY', HH: 'HOUR', MI: 'MINUTE' }[p];
        if (!f) throw new Residue(`extract('${a[0]?.v}')`);
        return { ...d, n: N.call(f, [d.n]), ty: 'integer', lit: false };
      }
      case 'EPOCHDATE': { need(1); const v = A(0); return { ...v, n: N.call('DATEADD', [N.str('second'), v.n, N.cast(N.str('1970-01-01 00:00:00'), 'TIMESTAMP')]), ty: 'timestamp', lit: false }; }
      case 'FORMATDATE': {
        need(1); const d = A(0);
        const pat = a[1] === undefined ? 'MM/dd/yyyy' : a[1].t === 'str' ? a[1].v : null;
        if (pat === null) throw new Residue('formatDate() with a pattern that isn\'t literal');
        return { ...d, n: formatDate(d.n, pat), ty: 'text', lit: false };
      }
      case 'PARSEDATE': {
        need(1); const s = A(0);
        const pat = a[1] === undefined ? 'yyyy-MM-dd' : a[1].t === 'str' ? a[1].v : null;
        if (pat === 'yyyy-MM-dd') return { ...s, n: N.cast(s.n, 'DATE'), ty: 'date', lit: false };
        if (pat === 'yyyy-MM-dd HH:mm:ss' || pat === "yyyy-MM-dd'T'HH:mm:ss") return { ...s, n: N.cast(s.n, 'TIMESTAMP'), ty: 'timestamp', lit: false };
        throw new Residue(`parseDate() with the pattern '${pat}': the neutral language parses only ISO dates`);
      }
      default: throw new Residue(`function ${fn.toLowerCase()}() has no neutral form`);
    }
  }
}

// Java-style date pattern -> neutral text; unsupported letters throw
export function formatDate(d, pat) {
  const pad = (f) => N.call('RIGHT', [N.bin('||', N.str('0'), N.cast(N.call(f, [d]), 'TEXT')), N.num(2)]);
  const txt = (f) => N.cast(N.call(f, [d]), 'TEXT');
  const MAP = {
    yyyy: () => txt('YEAR'), yy: () => N.call('RIGHT', [txt('YEAR'), N.num(2)]), MMMM: () => N.call('MONTHNAME_FULL', [d]), MMM: () => N.call('MONTHNAME', [d]),
    MM: () => pad('MONTH'), M: () => txt('MONTH'), dd: () => pad('DAY'), d: () => txt('DAY'), EEEE: () => N.call('DAYNAME_FULL', [d]), EEE: () => N.call('DAYNAME', [d]), E: () => N.call('DAYNAME', [d]),
    HH: () => pad('HOUR'), H: () => txt('HOUR'), mm: () => pad('MINUTE'),
  };
  const parts = [];
  const re = /'([^']*)'|([A-Za-z])\2*|[^A-Za-z']+/g;
  let m;
  while ((m = re.exec(pat))) {
    if (m[1] !== undefined) { if (m[1]) parts.push(N.str(m[1])); continue; }
    if (m[2]) { const f = MAP[m[0]]; if (!f) throw new Residue(`formatDate() pattern letter '${m[0]}'`); parts.push(f()); continue; }
    parts.push(N.str(m[0]));
  }
  if (!parts.length) throw new Residue('formatDate() with an empty pattern');
  return parts.slice(1).reduce((acc, p) => N.bin('||', acc, p), parts[0]);
}
