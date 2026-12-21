// ThoughtSpot formula syntax tree (ATA's parser, read/thoughtspot/via-powerbi/vendor/tsformula.mjs, unchanged) -> neutral.
//
//   sum ( x ) / unique count ( x ) ...         SUM / COUNT_DISTINCT ... (a metric)
//   sum_if ( c , x ) at the top               SUM(x) + metric filter c; nested: SUM(CASE WHEN c THEN x END)
//   group_aggregate ( agg , { d } , q )       agg + grain fixed [d] (query_filters() keeps the selections, { } ignores them)
//   group_aggregate ( agg , query_groups ( ) + { d } , .. )   grain include [d];  - { d }  grain exclude [d]
//   group_sum ( m , d )                       SUM(m) + grain fixed [d], keeping the selections
//   cumulative_sum ( m , d )                  window running_total along d
//   moving_average ( m , n1 , n2 , d )        window moving_average along d, n1 rows before .. n2 after
//   rank ( m , 'asc' | 'desc' )               window rank (across the answer's rows)
//   a structured call inside a larger formula -> a hidden helper metric "<name> (part n)" referenced by the formula
//   an attribute formula over group_* (fixed)  a calculated field reading the hidden helper metric per row
// Whatever has no exact neutral form throws Residue (the item becomes unresolved with a gap).

import { parseTsFormula } from '../via-powerbi/vendor/tsformula.mjs';
import { TranslationGap } from '../../../lib/powerbi/sqlexpr.mjs';
import { N, Residue } from '../../../summary/neutral.mjs';

export function parseFormula(src) {
  try { return parseTsFormula(String(src ?? '')); } catch (e) {
    if (e instanceof TranslationGap) throw new Residue(`the formula doesn't parse (${e.message})`);
    throw e;
  }
}

const fnOf = (n) => (n.t === 'call' ? n.fn.replace(/^TS_/, '').toLowerCase() : null);
const unparen = (n) => { while (n?.t === 'paren') n = n.a; return n; };

export const AGG = { sum: 'SUM', average: 'AVG', avg: 'AVG', min: 'MIN', max: 'MAX', count: 'COUNT', unique_count: 'COUNT_DISTINCT', stddev: 'STDDEV', variance: 'VARIANCE', median: 'MEDIAN' };
const AGG_IF = { sum_if: 'SUM', average_if: 'AVG', avg_if: 'AVG', min_if: 'MIN', max_if: 'MAX', count_if: 'COUNT', unique_count_if: 'COUNT_DISTINCT', stddev_if: 'STDDEV', variance_if: 'VARIANCE' };
const GROUP = { group_aggregate: null, group_sum: 'SUM', group_average: 'AVG', group_avg: 'AVG', group_count: 'COUNT', group_max: 'MAX', group_min: 'MIN', group_unique_count: 'COUNT_DISTINCT', group_stddev: 'STDDEV', group_variance: 'VARIANCE' };
const WINDOW = new Set(['cumulative_sum', 'cumulative_average', 'cumulative_max', 'cumulative_min', 'moving_sum', 'moving_average', 'moving_max', 'moving_min', 'rank', 'rank_percentile']);
const isStructured = (f) => f in GROUP || WINDOW.has(f);
const DATE_UNIT = { add_days: 'day', add_weeks: 'week', add_months: 'month', add_years: 'year', add_hours: 'hour', add_minutes: 'minute', add_seconds: 'second', add_quarters: 'quarter' };
const DIFF_UNIT = { diff_days: 'day', diff_years: 'year', diff_time: 'second', diff_months: 'month', diff_quarters: 'quarter', diff_weeks: 'week', diff_hours: 'hour', diff_minutes: 'minute', diff_seconds: 'second' };
// DATEDIFF counts unit boundaries; ThoughtSpot's diff_days / diff_years / diff_time are boundary counts too
const DIFF_EXACT = new Set(['diff_days', 'diff_years', 'diff_time']);
const START_OF = { start_of_month: 'month', start_of_quarter: 'quarter', start_of_year: 'year', start_of_week: 'week' };
const SAME = { abs: 'ABS', sqrt: 'SQRT', exp: 'EXP', ln: 'LN', log10: 'LOG10', sign: 'SIGN', pow: 'POWER', power: 'POWER', mod: 'MOD', lower: 'LOWER', upper: 'UPPER', trim: 'TRIM', left: 'LEFT', right: 'RIGHT', strlen: 'LENGTH', length: 'LENGTH', greatest: 'GREATEST', least: 'LEAST', year: 'YEAR', month_number: 'MONTH', quarter_number: 'QUARTER', day: 'DAY', hour_of_day: 'HOUR', contains: 'CONTAINS', ceil: 'CEIL', floor: 'FLOOR' };

// ------------------------------------------------------------------ classification

// 'agg' (a metric), 'lod' (row level over group_* only: a calculated field reading helper metrics) or 'row'
export function classify(ast, env) {
  let agg = false; let group = false;
  const visit = (n, inGroup) => {
    if (!n || typeof n !== 'object') return;
    if (n.t === 'call') {
      const f = fnOf(n);
      if (f in GROUP) { group = true; n.args.forEach((a) => visit(a, true)); return; }
      if ((AGG[f] || AGG_IF[f] || WINDOW.has(f)) && !inGroup) agg = true;
    }
    if (n.t === 'ref' && !inGroup && env.kindOfRef(n.name) === 'agg') agg = true;
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) v.forEach((x) => (Array.isArray(x) ? x.forEach((y) => visit(y, inGroup)) : visit(x, inGroup)));
      else if (v && typeof v === 'object') visit(v, inGroup);
    }
  };
  visit(ast, false);
  return agg ? 'agg' : group ? 'lod' : 'row';
}

// ------------------------------------------------------------------ lowering

// env: { ref(name) -> { kind: col|field, ref, type, agg } | { kind: metric, name } | { kind: param, name, type },
//        typeOf(neutral ast) -> summary type, helper(structured, sourceNode) -> helper metric name }
class Lower {
  constructor(env, mode) { this.env = env; this.mode = mode; this.notes = []; }
  note(t) { if (!this.notes.includes(t)) this.notes.push(t); }

  L(n, inAgg = false) {
    switch (n.t) {
      case 'num': return N.num(n.v);
      case 'str': return N.str(n.v);
      case 'bool': return N.bool(n.v);
      case 'null': return N.null();
      case 'paren': return this.L(n.a, inAgg);
      case 'ref': return this.ref(n.name, inAgg);
      case 'un': return n.op === 'NOT' ? N.not(this.L(n.a, inAgg)) : N.neg(this.L(n.a, inAgg));
      case 'bin': {
        const a = this.L(n.a, inAgg); const b = this.L(n.b, inAgg);
        if (n.op === '%') return N.call('MOD', [a, b]);
        if (['=', '<>', '<', '<=', '>', '>='].includes(n.op)) this.checkCompare(a, [b]);
        return N.bin(n.op, a, b);
      }
      case 'in': {
        const a = this.L(n.a, inAgg); const list = n.list.map((x) => this.L(x, inAgg));
        this.checkCompare(a, list);
        return N.in(a, list, !!n.not);
      }
      case 'case': return N.case(n.whens.map(([c, v]) => [this.L(c, inAgg), this.L(v, inAgg)]), n.else ? this.L(n.else, inAgg) : null);
      case 'tsset': throw new Residue('a { } set outside group_aggregate');
      case 'call': return this.call(n, inAgg);
      default: throw new Residue(`formula element ${n.t}`);
    }
  }

  // a text value compared with numbers (or the reverse): kept as written, flagged for review
  checkCompare(a, others) {
    const ta = this.env.typeOf(a);
    for (const b of others) {
      const tb = this.env.typeOf(b);
      const num = (t) => t === 'number' || t === 'integer';
      if ((ta === 'text' && num(tb) && b.t === 'num') || (tb === 'text' && num(ta) && a.t === 'num')) this.note('it compares a text value with a number, as the ThoughtSpot formula does; check the result');
    }
  }

  ref(name, inAgg) {
    const r = this.env.ref(name);
    if (r.kind === 'param') return N.ref(`param:${r.name}`);
    if (r.kind === 'metric') {
      if (this.mode === 'row') throw new Residue(`it reads the aggregate formula [${name}] per row`);
      if (inAgg) throw new Residue(`the aggregate formula [${name}] inside another aggregate`);
      return N.ref(`metric:${r.name}`);
    }
    if (this.mode === 'agg' && !inAgg) throw new Residue(`it reads [${name}] outside an aggregate (a value per row inside an aggregate formula)`);
    return N.ref(r.ref);
  }

  // [column] as a dimension: Table.Column
  dim(n) {
    const x = unparen(n);
    if (x?.t !== 'ref') throw new Residue('a grouping / ordering attribute that is not a column');
    const r = this.env.ref(x.name);
    if (r.kind !== 'col' && r.kind !== 'field') throw new Residue(`[${x.name}] is not an attribute column`);
    return r.ref;
  }

  call(n, inAgg) {
    const f = fnOf(n);
    const a = n.args;
    const A = (k) => this.L(a[k], inAgg);
    const need = (k) => { if (a.length < k) throw new Residue(`${f}() needs ${k} argument(s)`); };
    if (AGG[f]) {
      if (this.mode === 'row') throw new Residue(`${f}() in a row-level formula`);
      if (inAgg) throw new Residue(`${f}() inside another aggregate`);
      need(1);
      return N.call(AGG[f], [this.L(a[0], true)]);
    }
    if (AGG_IF[f]) {
      if (this.mode === 'row') throw new Residue(`${f}() in a row-level formula`);
      if (inAgg) throw new Residue(`${f}() inside another aggregate`);
      need(1);
      const cond = this.L(a[0], true); const val = a[1] ? this.L(a[1], true) : N.num(1);
      return N.call(AGG_IF[f], [N.case([[cond, val]], null)]);
    }
    if (isStructured(f)) {
      if (inAgg) throw new Residue(`${f}() inside an aggregate`);
      const s = structured(n, this.env, this.mode);
      return N.ref(`metric:${this.env.helper(s, n)}`);
    }
    if (SAME[f]) {
      if ((f === 'ceil' || f === 'floor') && a.length > 1) throw new Residue(`${f}() with a second argument`);
      if (f === 'greatest' || f === 'least') need(2);
      return N.call(SAME[f], a.map((_, k) => A(k)));
    }
    switch (f) {
      case 'safe_divide': { need(2); const x = A(0); const y = A(1); return N.case([[N.bin('=', y, N.num(0)), N.num(0)]], N.bin('/', x, y)); }
      case 'ifnull': need(2); return N.call('COALESCE', [A(0), A(1)]);
      case 'isnull': need(1); return N.isnull(A(0));
      case 'round': {
        need(1);
        if (a.length === 1) return N.call('ROUND', [A(0)]);
        // round ( x , m ): to the nearest multiple of m
        const m = A(1);
        return N.bin('*', N.call('ROUND', [N.bin('/', A(0), m)]), m);
      }
      case 'log2': need(1); return N.bin('/', N.call('LN', [A(0)]), N.call('LN', [N.num(2)]));
      case 'concat': { need(1); const parts = a.map((_, k) => A(k)); return parts.reduce((x, y) => N.bin('||', x, y)); }
      case 'substr': {
        need(2);
        // ThoughtSpot counts from 0
        const start = unparen(a[1]).t === 'num' ? N.num(unparen(a[1]).v + 1) : N.bin('+', A(1), N.num(1));
        return N.call('SUBSTR', [A(0), start, ...(a[2] ? [A(2)] : [])]);
      }
      case 'strpos': need(2); return N.bin('-', N.call('POSITION', [A(1), A(0)]), N.num(1));
      case 'to_string': need(1); return N.cast(A(0), 'TEXT');
      case 'to_double': need(1); return N.cast(A(0), 'NUMBER');
      case 'to_bool': need(1); return N.cast(A(0), 'BOOLEAN');
      case 'to_integer': {
        need(1);
        const x = A(0);
        // a number is truncated toward zero
        return ['number', 'integer'].includes(this.env.typeOf(x)) ? N.call('TRUNC', [x]) : N.cast(x, 'INTEGER');
      }
      case 'date': need(1); return N.cast(A(0), 'DATE');
      case 'today': return N.call('CURRENT_DATE', []);
      case 'now': return N.call('CURRENT_TIMESTAMP', []);
      case 'month': need(1); return N.call('MONTHNAME_FULL', [A(0)]);
      case 'day_of_week': need(1); return N.call('DAYNAME_FULL', [A(0)]);
      // Monday = 1 ... Sunday = 7 (neutral DAYOFWEEK: Sunday = 0)
      case 'day_number_of_week': need(1); return N.bin('+', N.call('MOD', [N.bin('+', N.call('DAYOFWEEK', [A(0)]), N.num(6)), N.num(7)]), N.num(1));
      case 'day_number_of_year': case 'day_of_year': { need(1); const d = A(0); return N.bin('+', N.call('DATEDIFF', [N.str('day'), N.call('DATE_TRUNC', [N.str('year'), d]), d]), N.num(1)); }
      case 'is_weekend': need(1); return N.in(N.call('DAYOFWEEK', [A(0)]), [N.num(0), N.num(6)]);
      default: break;
    }
    if (START_OF[f]) {
      need(1);
      if (f === 'start_of_week') this.note('start_of_week: the summary starts weeks on Monday; ThoughtSpot uses the week start set for the cluster / calendar');
      return N.call('DATE_TRUNC', [N.str(START_OF[f]), A(0)]);
    }
    if (DATE_UNIT[f]) { need(2); return N.call('DATEADD', [N.str(DATE_UNIT[f]), A(1), A(0)]); }
    if (DIFF_UNIT[f]) {
      need(2);
      if (!DIFF_EXACT.has(f)) this.note(`${f}: DATEDIFF counts ${DIFF_UNIT[f]} boundaries crossed; check that ThoughtSpot counts the same way`);
      return N.call('DATEDIFF', [N.str(DIFF_UNIT[f]), A(1), A(0)]);
    }
    throw new Residue(`${f}() has no neutral form`);
  }
}

// a structured call (group_*, cumulative_*, moving_*, rank) -> { ast, grain?, filters?, window?, notes }
function structured(n, env, outerMode) {
  const f = fnOf(n);
  const a = n.args;
  const lo = new Lower(env, 'agg');
  // the measure a window / group function aggregates: an aggregate, an aggregate formula, or a measure column (its aggregation)
  const measure = (x, fallback = 'SUM') => {
    const u = unparen(x);
    if (u?.t === 'ref') {
      const r = env.ref(u.name);
      if (r.kind === 'metric') return N.ref(`metric:${r.name}`);
      if (r.kind === 'col' || r.kind === 'field') return N.call(r.agg || fallback, [N.ref(r.ref)]);
      throw new Residue(`[${u.name}] is not a measure`);
    }
    return lo.L(x);
  };
  const done = (s) => ({ ...s, notes: lo.notes });
  if (f in GROUP) {
    if (f === 'group_aggregate') {
      if (a.length < 2) throw new Residue('group_aggregate() needs an aggregate and its groupings');
      const inner = lo.L(a[0]);
      const grain = groupings(a[1], lo);
      const fl = groupFilters(a[2], lo);
      const s = withFilters({ ast: inner, grain }, fl);
      if (outerMode === 'row' && (s.grain?.type !== 'fixed' || !s.grain.dimensions.length)) throw new Residue('group_aggregate read per row needs fixed groupings { .. }');
      return done(s);
    }
    if (!a.length) throw new Residue(`${f}() needs a measure`);
    const inner = N.call(GROUP[f], [measureValue(a[0], env, lo)]);
    const dims = a.slice(1).map((x) => lo.dim(x));
    if (outerMode === 'row' && !dims.length) throw new Residue(`${f}() without attributes read per row`);
    return done({ ast: inner, grain: { type: 'fixed', dimensions: dims, keep_selections: true } });
  }
  if (outerMode === 'row') throw new Residue(`${f}() (a window over the answer) in a row-level formula`);
  switch (f) {
    case 'cumulative_sum': {
      if (a.length < 2) throw new Residue('cumulative_sum() needs a measure and an attribute');
      return done({ ast: measure(a[0]), window: { type: 'running_total', order_by: a.slice(1).map((x) => lo.dim(x)), partition_by: [] } });
    }
    case 'moving_average': {
      if (a.length < 4) throw new Residue('moving_average() needs a measure, two window sizes and an attribute');
      const [p, q] = [unparen(a[1]), unparen(a[2])];
      if (p?.t !== 'num' || q?.t !== 'num') throw new Residue('moving_average() window sizes that are not numbers');
      lo.note('ThoughtSpot moves the window along the attribute at the date bucket the answer shows (e.g. monthly); build it on a visual grouped the same way');
      return done({ ast: measure(a[0]), window: { type: 'moving_average', order_by: a.slice(3).map((x) => lo.dim(x)), partition_by: [], frame: { preceding: p.v, following: q.v } } });
    }
    case 'rank': {
      if (!a.length) throw new Residue('rank() needs a measure');
      const d = a[1] ? unparen(a[1]) : null;
      if (d && d.t !== 'str') throw new Residue('rank() with an order that is not \'asc\' / \'desc\'');
      const direction = d && /^asc/i.test(d.v) ? 'asc' : 'desc';
      lo.note('ThoughtSpot ranks across all the rows of the answer that shows it; the window has no order_by, so the target ranks across the visual\'s rows');
      return done({ ast: measure(a[0]), window: { type: 'rank', order_by: [], partition_by: [], direction } });
    }
    default: throw new Residue(`${f}() has no neutral window type`);
  }
}

// group_sum ( m , .. ): m is a measure column / row formula (aggregated by the group function), not an aggregate
function measureValue(x, env, lo) {
  const u = unparen(x);
  if (u?.t === 'ref') {
    const r = env.ref(u.name);
    if (r.kind === 'col' || r.kind === 'field') return N.ref(r.ref);
    throw new Residue(`[${u.name}] inside a group function is not a column`);
  }
  return lo.L(x, true);
}

function setItems(n) { const u = unparen(n); return u?.t === 'tsset' ? u.items : null; }
const isCall = (n, name) => fnOf(unparen(n) || {}) === name;

// groupings: { d.. } -> fixed; query_groups ( ) -> the view; query_groups ( ) + { d } -> include; - { d } -> exclude
function groupings(n, lo) {
  const u = unparen(n);
  const items = setItems(u);
  if (items) return { type: 'fixed', dimensions: items.map((x) => lo.dim(x)) };
  if (isCall(u, 'query_groups')) return { type: 'view' };
  if (u?.t === 'bin' && (u.op === '+' || u.op === '-') && isCall(u.a, 'query_groups') && setItems(u.b)) {
    const dims = setItems(u.b).map((x) => lo.dim(x));
    return u.op === '+' ? { type: 'include', dimensions: dims, aggregate: 'sum' } : { type: 'exclude', dimensions: dims };
  }
  throw new Residue('group_aggregate groupings other than { .. }, query_groups ( ) and query_groups ( ) +/- { .. }');
}

// filters: query_filters ( ) -> keep; { } -> ignore all; { c } -> ignore all, apply c; query_filters ( ) + { c } -> keep and apply c;
// query_filters ( ) - { d } -> ignore the selections on d
function groupFilters(n, lo) {
  if (!n) return { keep: true, conds: [], ignore: [] };
  const u = unparen(n);
  const row = new Lower(lo.env, 'row');
  const conds = (items) => items.map((x) => { const c = row.L(x); lo.notes.push(...row.notes); return c; });
  if (isCall(u, 'query_filters')) return { keep: true, conds: [], ignore: [] };
  const items = setItems(u);
  if (items) return { keep: false, conds: conds(items), ignore: [] };
  if (u?.t === 'bin' && isCall(u.a, 'query_filters') && setItems(u.b)) {
    if (u.op === '+') return { keep: true, conds: conds(setItems(u.b)), ignore: [] };
    if (u.op === '-') return { keep: true, conds: [], ignore: setItems(u.b).map((x) => lo.dim(x)) };
  }
  throw new Residue('group_aggregate filters other than { .. }, query_filters ( ) and query_filters ( ) +/- { .. }');
}

function withFilters(s, fl) {
  const g = { ...s.grain };
  if (!fl.keep) g.ignore_filters_on = ['*'];
  else if (fl.ignore.length) g.ignore_filters_on = fl.ignore;
  if (g.type === 'fixed' && fl.keep) g.keep_selections = true;
  const grain = g.type === 'view' && !g.ignore_filters_on ? null : g;
  return { ast: s.ast, ...(grain ? { grain } : {}), ...(fl.conds.length ? { filters: fl.conds } : {}) };
}

// a row-level (or lod) formula -> { ast, notes }
export function lowerRow(ast, env) {
  const lo = new Lower(env, 'row');
  return { ast: lo.L(ast), notes: lo.notes };
}

// an aggregate formula -> { ast, filters?, grain?, window?, notes }
export function lowerMetric(ast, env) {
  const u = unparen(ast);
  const f = fnOf(u);
  const lo = new Lower(env, 'agg');
  if (f && AGG_IF[f] && u.args.length) {
    // the whole formula is one conditional aggregate: the aggregate + a metric filter
    const row = new Lower(env, 'row');
    const cond = row.L(u.args[0]);
    const val = u.args[1] ? row.L(u.args[1]) : N.num(1);
    return { ast: N.call(AGG_IF[f], [val]), filters: [cond], notes: row.notes };
  }
  if (f && isStructured(f)) return structured(u, env, 'agg');
  return { ast: lo.L(ast), notes: lo.notes };
}
