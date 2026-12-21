// MBQL (legacy, or pMBQL after the vendored pmbql-normalize.mjs) -> neutral formula AST (summary/neutral.mjs).
//
//   new Lower(cx, 'row' | 'measure').e(clause)   -> { a: ast, ty: summary type }
//   lowerAggregation(clause, cx)                 -> { ast, filters: [ast], window, named, notes }
//   bucket(unit, ast, notes)                     -> { ast, type }   (a breakout's temporal-unit)
//
//   cx = {
//     field(clause, mode)   -> { ast, type, raw, rawType, unit }  ["field", id | name, opts] (throws Residue)
//     expression(name)      -> { ast, type }                      ["expression", name]
//     segment(id)           -> ast                                ["segment", id]
//     metric(id)            -> ast (${metric:...})                ["metric", id]
//     value(ast, label)     -> ast   an aggregate's operand as a value of the question's own table
//     helper(spec, k)       -> ast   a structured sub-aggregate (filters / window) as a hidden helper metric
//     cumulative()          -> { window, note } | null            the running-total window over the breakouts
//     notes: []                                                   assumptions (-> confidence 'interpreted')
//   }
//
// Metabase semantics carried exactly: `!=` / does-not-contain keep empty values (Metabase adds `OR x IS NULL`),
// a date literal compared with a date field is a whole day (or the field's temporal unit), time-interval is a range
// over truncated "now", `log` is base 10, stddev / var are the population forms, count-where / sum-where are
// metric filters, cum-sum / cum-count are running totals along the breakouts. Anything else throws Residue.

import { N, Residue } from '../../../summary/neutral.mjs';

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
export const isClause = (x) => Array.isArray(x) && typeof x[0] === 'string';
const now = () => N.call('CURRENT_TIMESTAMP', []);
const TEMPORAL_TYPES = new Set(['date', 'timestamp']);

export const UNIT_LABEL = {
  minute: 'Minute', hour: 'Hour', day: 'Day', week: 'Week', month: 'Month', quarter: 'Quarter', year: 'Year',
  'minute-of-hour': 'Minute of Hour', 'hour-of-day': 'Hour of Day', 'day-of-week': 'Day of Week', 'day-of-month': 'Day of Month',
  'day-of-year': 'Day of Year', 'month-of-year': 'Month of Year', 'quarter-of-year': 'Quarter of Year',
};
export const WEEK_NOTE = "Metabase starts weeks on its 'start of week' setting (Sunday unless an admin changed it); the formula assumes Sunday";
const DOW_NOTE = "Metabase numbers weekdays from its 'start of week' setting (Sunday = 1 unless an admin changed it); the formula assumes Sunday";
export const EMPTY_NOTE = 'Metabase sums 1 / the value per matching row, so a group with no matching row shows 0; a filtered metric can show an empty value there';
const UNITS = new Set(['minute', 'hour', 'day', 'week', 'month', 'quarter', 'year']);

// the start of `unit` containing x (weeks start on Sunday: the neutral DAYOFWEEK is 0 on Sunday)
export function trunc(unit, x, notes) {
  if (unit === 'week') { notes?.push(WEEK_NOTE); return N.call('DATEADD', [N.str('day'), N.neg(N.call('DAYOFWEEK', [x])), N.call('DATE_TRUNC', [N.str('day'), x])]); }
  return N.call('DATE_TRUNC', [N.str(unit), x]);
}
const add = (unit, n, x) => (n === 0 ? x : N.call('DATEADD', [N.str(unit), N.num(n), x]));

export function bucket(unit, x, notes) {
  switch (unit) {
    case 'minute': case 'hour': return { ast: trunc(unit, x), type: 'timestamp' };
    case 'day': case 'week': case 'month': case 'quarter': case 'year': return { ast: trunc(unit, x, notes), type: 'date' };
    case 'minute-of-hour': return { ast: N.call('MINUTE', [x]), type: 'integer' };
    case 'hour-of-day': return { ast: N.call('HOUR', [x]), type: 'integer' };
    case 'day-of-month': return { ast: N.call('DAY', [x]), type: 'integer' };
    case 'month-of-year': return { ast: N.call('MONTH', [x]), type: 'integer' };
    case 'quarter-of-year': return { ast: N.call('QUARTER', [x]), type: 'integer' };
    case 'day-of-week': notes?.push(DOW_NOTE); return { ast: N.bin('+', N.call('DAYOFWEEK', [x]), N.num(1)), type: 'integer' };
    case 'day-of-year': return { ast: N.bin('+', N.call('DATEDIFF', [N.str('day'), N.call('DATE_TRUNC', [N.str('year'), x]), x]), N.num(1)), type: 'integer' };
    default: throw new Residue(`temporal unit ${unit} (no neutral form)`);
  }
}

const DATE_LIT = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const isDateLit = (v) => typeof v === 'string' && DATE_LIT.test(v);
const hasTime = (v) => /[T ]\d{2}:\d{2}/.test(v);
const dateLit = (v) => (hasTime(v) ? N.cast(N.str(v.replace(' ', 'T')), 'TIMESTAMP') : N.cast(N.str(v), 'DATE'));
// [lo, hi) of the `unit` that holds literal v
function litRange(v, unit, notes) {
  const u = unit || (hasTime(v) ? 'minute' : 'day');
  if (!UNITS.has(u)) throw new Residue(`a date compared at the ${u} level`);
  const lit = dateLit(v);
  const lo = u === 'day' && !hasTime(v) ? lit : trunc(u, lit, notes);
  return [lo, add(u, 1, lo)];
}

const AGG_OPS = new Set(['count', 'sum', 'avg', 'min', 'max', 'median', 'stddev', 'var', 'distinct', 'percentile', 'cum-sum', 'cum-count', 'count-where', 'sum-where', 'distinct-where', 'share', 'metric', 'aggregation-options', 'offset']);
const SAME = { abs: 'ABS', ceil: 'CEIL', floor: 'FLOOR', sqrt: 'SQRT', exp: 'EXP', power: 'POWER', log: 'LOG10', upper: 'UPPER', lower: 'LOWER', trim: 'TRIM', replace: 'REPLACE', 'split-part': 'SPLIT_PART', coalesce: 'COALESCE' };
const NUM_FN = new Set(['ABS', 'CEIL', 'FLOOR', 'SQRT', 'EXP', 'POWER', 'LOG10']);
const GET = { 'get-year': 'YEAR', 'get-quarter': 'QUARTER', 'get-month': 'MONTH', 'get-day': 'DAY', 'get-hour': 'HOUR', 'get-minute': 'MINUTE' };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const typeOfCall = (fn, args) => (NUM_FN.has(fn) ? 'number' : fn === 'COALESCE' ? args[0]?.ty : 'text');

export class Lower {
  constructor(cx, mode = 'row') { this.cx = cx; this.mode = mode; }
  get notes() { return this.cx.notes; }

  e(x) {
    if (x === null || x === undefined) return { a: N.null(), ty: 'text' };
    if (typeof x === 'number') return { a: N.num(x), ty: Number.isInteger(x) ? 'integer' : 'number' };
    if (typeof x === 'string') return { a: N.str(x), ty: 'text' };
    if (typeof x === 'boolean') return { a: N.bool(x), ty: 'boolean' };
    if (!isClause(x)) throw new Residue(`unsupported value ${JSON.stringify(x).slice(0, 60)}`);
    const [op, ...a] = x;
    const E = (y) => this.e(y);
    if (AGG_OPS.has(op)) {
      if (this.mode !== 'measure') throw new Residue(`an aggregation (${op}) inside a row-level expression`);
      return { a: aggInner(x, this.cx), ty: 'number' };
    }
    switch (op) {
      case 'value': return this.e(a[0]);
      case 'field': { const f = this.cx.field(x, this.mode); return { a: f.ast, ty: f.type, f }; }
      case 'expression': { const f = this.cx.expression(a[0]); return { a: f.ast, ty: f.type }; }
      case 'segment': return { a: this.cx.segment(a[0]), ty: 'boolean' };
      case 'absolute-datetime': return { a: dateLit(String(a[0]).slice(0, a[1] && a[1] !== 'default' && a[1] !== 'minute' ? 10 : 19)), ty: 'timestamp' };
      case 'relative-datetime': {
        if (a[0] === 'current' || a[0] === 0 && !a[1]) return { a: now(), ty: 'timestamp' };
        const unit = a[1] || 'day';
        if (!UNITS.has(unit)) throw new Residue(`relative-datetime in ${unit}`);
        return { a: trunc(unit, add(unit, Number(a[0]), now()), this.notes), ty: unit === 'minute' || unit === 'hour' ? 'timestamp' : 'date' };
      }
      case 'now': return { a: now(), ty: 'timestamp' };
      case 'today': return { a: N.call('CURRENT_DATE', []), ty: 'date' };
      case '+': case '-': {
        // date +/- ["interval", n, unit]
        if (a.some((y) => isClause(y) && y[0] === 'interval')) {
          let acc = E(a[0]);
          for (const y of a.slice(1)) {
            if (!(isClause(y) && y[0] === 'interval')) throw new Residue('date arithmetic mixing intervals and numbers');
            if (!UNITS.has(y[2])) throw new Residue(`interval in ${y[2]}`);
            acc = { a: N.call('DATEADD', [N.str(y[2]), N.num(op === '-' ? -Number(y[1]) : Number(y[1])), acc.a]), ty: acc.ty };
          }
          return acc;
        }
        return this.arith(op, a);
      }
      case '*': case '/': return this.arith(op, a);
      case '=': case '!=': case '<': case '<=': case '>': case '>=': return { a: this.cmp(op, a), ty: 'boolean' };
      case 'in': return { a: this.cmp('=', a), ty: 'boolean' };
      case 'not-in': return { a: this.cmp('!=', a), ty: 'boolean' };
      case 'between': {
        const L = E(a[0]);
        if (TEMPORAL_TYPES.has(L.f?.rawType || L.ty) && isDateLit(a[1]) && isDateLit(a[2]) && L.f) {
          const lo = litRange(a[1], unitOf(L.f), this.notes)[0]; const hi = litRange(a[2], unitOf(L.f), this.notes)[1];
          return { a: N.bin('AND', N.bin('>=', L.f.raw, lo), N.bin('<', L.f.raw, hi)), ty: 'boolean' };
        }
        return { a: N.bin('AND', N.bin('>=', L.a, E(a[1]).a), N.bin('<=', L.a, E(a[2]).a)), ty: 'boolean' };
      }
      case 'and': case 'or': return { a: a.map((y) => E(y).a).reduce((l, r) => N.bin(op.toUpperCase(), l, r)), ty: 'boolean' };
      case 'not': return { a: N.not(E(a[0]).a), ty: 'boolean' };
      case 'is-null': return { a: N.isnull(E(a[0]).a), ty: 'boolean' };
      case 'not-null': return { a: N.isnull(E(a[0]).a, true), ty: 'boolean' };
      case 'is-empty': case 'not-empty': {
        const L = E(a[0]);
        const empty = L.ty === 'text' ? N.bin('OR', N.isnull(L.a), N.bin('=', L.a, N.str(''))) : N.isnull(L.a);
        return { a: op === 'is-empty' ? empty : L.ty === 'text' ? N.bin('AND', N.isnull(L.a, true), N.bin('<>', L.a, N.str(''))) : N.isnull(L.a, true), ty: 'boolean' };
      }
      case 'contains': case 'starts-with': case 'ends-with': case 'does-not-contain': return { a: this.strMatch(op, a), ty: 'boolean' };
      case 'time-interval': return { a: this.timeInterval(a), ty: 'boolean' };
      case 'during': {
        const L = E(a[0]);
        if (!L.f || !isDateLit(a[1])) throw new Residue('during over a non-field / non-date value');
        const [lo, hi] = litRange(a[1], a[2], this.notes);
        return { a: N.bin('AND', N.bin('>=', L.f.raw, lo), N.bin('<', L.f.raw, hi)), ty: 'boolean' };
      }
      case 'inside': {
        const [lat, lon, n, w, s, e] = a;
        const la = E(lat).a; const lo = E(lon).a;
        return { a: N.bin('AND', N.bin('AND', N.bin('>=', la, N.num(s)), N.bin('<=', la, N.num(n))), N.bin('AND', N.bin('>=', lo, N.num(w)), N.bin('<=', lo, N.num(e)))), ty: 'boolean' };
      }
      case 'case': case 'if': {
        const [pairs, opts] = a;
        if (!Array.isArray(pairs) || !pairs.length) throw new Residue('case without branches');
        const whens = pairs.map(([c, v]) => [E(c).a, E(v)]);
        const dflt = isObj(opts) && opts.default !== undefined ? E(opts.default) : null;
        const ty = [...whens.map((w) => w[1]), dflt].filter(Boolean).find((v) => v.a.t !== 'null')?.ty || 'text';
        return { a: N.case(whens.map(([c, v]) => [c, v.a]), dflt ? dflt.a : null), ty };
      }
      case 'concat': return { a: N.call('CONCAT', a.map((y) => E(y).a)), ty: 'text' };
      case 'substring': {
        const args = [E(a[0]).a, E(a[1]).a]; if (a[2] !== undefined) args.push(E(a[2]).a);
        return { a: N.call('SUBSTR', args), ty: 'text' };
      }
      case 'length': return { a: N.call('LENGTH', [E(a[0]).a]), ty: 'integer' };
      case 'round': return { a: N.call('ROUND', [E(a[0]).a]), ty: 'integer' };
      case 'text': return { a: N.cast(E(a[0]).a, 'TEXT'), ty: 'text' };
      case 'float': return { a: N.cast(E(a[0]).a, 'NUMBER'), ty: 'number' };
      case 'date': return { a: N.cast(E(a[0]).a, 'DATE'), ty: 'date' };
      case 'datetime': if (a.length > 1) throw new Residue('datetime() with a format mode'); return { a: N.cast(E(a[0]).a, 'TIMESTAMP'), ty: 'timestamp' };
      case 'datetime-add': case 'datetime-subtract': {
        if (!UNITS.has(a[2])) throw new Residue(`${op} in ${a[2]}`);
        const n = E(a[1]).a;
        return { a: N.call('DATEADD', [N.str(a[2]), op === 'datetime-subtract' ? (n.t === 'num' ? N.num(-n.v) : N.neg(n)) : n, E(a[0]).a]), ty: E(a[0]).ty };
      }
      case 'datetime-diff': {
        const unit = a[2];
        if (!UNITS.has(unit)) throw new Residue(`datetime-diff in ${unit}`);
        const A = E(a[0]); const B = E(a[1]);
        // DATEDIFF counts unit boundaries crossed, Metabase whole units elapsed: the same only between dates (or for seconds)
        if (!(A.ty === 'date' && B.ty === 'date' && !['minute', 'hour'].includes(unit))) this.notes.push(`Metabase counts whole ${unit}s elapsed between the two values; DATEDIFF counts ${unit} boundaries crossed, which can be one more when the times of day differ`);
        return { a: N.call('DATEDIFF', [N.str(unit), A.a, B.a]), ty: 'integer' };
      }
      case 'get-day-of-week': {
        const d = E(a[0]).a;
        if (a[1] === 'iso') return { a: N.bin('+', N.call('MOD', [N.bin('+', N.call('DAYOFWEEK', [d]), N.num(6)), N.num(7)]), N.num(1)), ty: 'integer' };
        this.notes.push(DOW_NOTE);
        return { a: N.bin('+', N.call('DAYOFWEEK', [d]), N.num(1)), ty: 'integer' };
      }
      case 'temporal-extract': {
        const fn = { year: 'YEAR', quarter: 'QUARTER', month: 'MONTH', day: 'DAY', hour: 'HOUR', minute: 'MINUTE' }[a[1]];
        if (!fn) throw new Residue(`temporal-extract ${a[1]}`);
        return { a: N.call(fn, [E(a[0]).a]), ty: 'integer' };
      }
      case 'month-name': return { a: N.case(MONTHS.map((m, k) => [N.num(k + 1), N.str(m)]), null, E(a[0]).a), ty: 'text' };
      case 'day-name': this.notes.push(DOW_NOTE); return { a: N.case(DAYS.map((d, k) => [N.num(k + 1), N.str(d)]), null, E(a[0]).a), ty: 'text' };
      case 'quarter-name': return { a: N.bin('||', N.str('Q'), N.cast(E(a[0]).a, 'TEXT')), ty: 'text' };
      default:
        if (GET[op]) return { a: N.call(GET[op], [E(a[0]).a]), ty: 'integer' };
        if (SAME[op]) { const args = a.map(E); return { a: N.call(SAME[op], args.map((v) => v.a)), ty: typeOfCall(SAME[op], args) }; }
        throw new Residue(`MBQL ${op} (no neutral form)`);
    }
  }

  arith(op, a) {
    const xs = a.map((y) => this.e(y));
    const ty = op === '/' || xs.some((v) => v.ty === 'number') ? 'number' : xs.every((v) => v.ty === 'integer') ? 'integer' : 'number';
    if (op === '-' && xs.length === 1) return { a: N.neg(xs[0].a), ty };
    return { a: xs.map((v) => v.a).reduce((l, r) => N.bin(op, l, r)), ty };
  }

  cmp(op, a) {
    const L = this.e(a[0]);
    const vals = a.slice(1);
    // a date literal against a date field: Metabase compares whole days (or the field's temporal unit)
    if (L.f && TEMPORAL_TYPES.has(L.f.rawType) && vals.length && vals.every(isDateLit) && !String(unitOf(L.f) || '').includes('-of-')) {
      const u = unitOf(L.f); const x = L.f.raw;
      const rs = vals.map((v) => litRange(v, u, this.notes));
      const inside = (r) => N.bin('AND', N.bin('>=', x, r[0]), N.bin('<', x, r[1]));
      switch (op) {
        case '=': return rs.map(inside).reduce((l, r) => N.bin('OR', l, r));
        case '!=': return N.bin('OR', N.not(rs.map(inside).reduce((l, r) => N.bin('OR', l, r))), N.isnull(x));
        case '<': return N.bin('<', x, rs[0][0]);
        case '<=': return N.bin('<', x, rs[0][1]);
        case '>': return N.bin('>=', x, rs[0][1]);
        case '>=': return N.bin('>=', x, rs[0][0]);
        default: break;
      }
    }
    if (vals.length === 1 && vals[0] === null) {
      if (op === '=') return N.isnull(L.a);
      if (op === '!=') return N.isnull(L.a, true);
    }
    const V = vals.map((v) => this.e(v).a);
    const nullable = isClause(a[0]) && ['field', 'expression'].includes(a[0][0]);
    switch (op) {
      case '=': return V.length > 1 ? N.in(L.a, V) : N.bin('=', L.a, V[0]);
      case '!=': {
        const c = V.length > 1 ? N.in(L.a, V, true) : N.bin('<>', L.a, V[0]);
        return nullable ? N.bin('OR', c, N.isnull(L.a)) : c;
      }
      default: return N.bin(op, L.a, V[0]);
    }
  }

  strMatch(op, a) {
    const args = [...a];
    const opts = isObj(args[args.length - 1]) ? args.pop() : {};
    const cs = opts['case-sensitive'] !== false;
    const [s, ...vals] = args;
    const S = this.e(s).a;
    const fn = { contains: 'CONTAINS', 'does-not-contain': 'CONTAINS', 'starts-with': 'STARTSWITH', 'ends-with': 'ENDSWITH' }[op];
    const one = (v) => {
      const V = typeof v === 'string' ? N.str(cs ? v : v.toLowerCase()) : cs ? this.e(v).a : N.call('LOWER', [this.e(v).a]);
      return N.call(fn, [cs ? S : N.call('LOWER', [S]), V]);
    };
    if (op === 'does-not-contain') return N.bin('OR', vals.map((v) => N.not(one(v))).reduce((l, r) => N.bin('AND', l, r)), N.isnull(S));
    return vals.map(one).reduce((l, r) => N.bin('OR', l, r));
  }

  // ["time-interval", field, n | "current" | "last" | "next", unit, (offset-n, offset-unit)?, {include-current}?]
  timeInterval(a) {
    const args = [...a];
    const opts = isObj(args[args.length - 1]) ? args.pop() : {};
    const [fld, nRaw, unitRaw, offN, offUnit] = args;
    const L = this.e(fld);
    const x = L.f ? L.f.raw : L.a;
    const unit = String(unitRaw || 'day');
    if (!UNITS.has(unit)) throw new Residue(`time-interval in ${unit}`);
    let n = nRaw === 'current' ? 0 : nRaw === 'last' ? -1 : nRaw === 'next' ? 1 : Number(nRaw);
    if (!Number.isFinite(n)) throw new Residue(`time-interval ${nRaw}`);
    const inc = !!opts['include-current'];
    const cur = trunc(unit, now(), this.notes);
    let lo; let hi;
    if (n === 0) { lo = cur; hi = add(unit, 1, cur); } else if (n < 0) { lo = add(unit, n, cur); hi = inc ? add(unit, 1, cur) : cur; } else { lo = inc ? cur : add(unit, 1, cur); hi = add(unit, n + 1, cur); }
    if (offN !== undefined && typeof offN === 'number') {
      if (!UNITS.has(offUnit)) throw new Residue(`time-interval offset in ${offUnit}`);
      lo = add(offUnit, offN, lo); hi = add(offUnit, offN, hi);
    }
    return N.bin('AND', N.bin('>=', x, lo), N.bin('<', x, hi));
  }
}

const unitOf = (f) => (f.unit && f.unit !== 'default' ? f.unit : null);

// ------------------------------------------------------------------ aggregations

const AGG_FN = { sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX', median: 'MEDIAN', stddev: 'STDDEV_POP', var: 'VAR_POP', distinct: 'COUNT_DISTINCT' };

export function lowerAggregation(x, cx) {
  let named;
  if (isClause(x) && x[0] === 'aggregation-options') { named = x[2]?.['display-name'] || x[2]?.name; x = x[1]; }
  return { ...aggSpec(x, cx, true), named };
}

// an aggregate inside arithmetic: a plain one stays inline, a structured one becomes a hidden helper metric
function aggInner(x, cx) {
  if (x[0] === 'aggregation-options') return aggInner(x[1], cx);
  const s = aggSpec(x, cx, false);
  for (const n of s.notes || []) cx.notes.push(n);
  return s.filters?.length || s.window ? cx.helper(s) : s.ast;
}

function aggSpec(x, cx, top) {
  if (typeof x === 'number') return { ast: N.num(x) };
  if (!isClause(x)) throw new Residue(`aggregation ${JSON.stringify(x)}`);
  const [op, ...a] = x;
  const row = (y) => new Lower(cx, 'row').e(y);
  const val = (y, label) => cx.value(row(y).a, label);
  const label = (y) => (isClause(y) && y[0] === 'expression' ? y[1] : 'value');
  switch (op) {
    case 'aggregation-options': return aggSpec(a[0], cx, top);
    case 'count': return { ast: N.call('COUNT', [a[0] !== undefined ? val(a[0], label(a[0])) : N.num(1)]) };
    case 'sum': case 'avg': case 'min': case 'max': case 'median': case 'stddev': case 'var': case 'distinct':
      return { ast: N.call(AGG_FN[op], [val(a[0], label(a[0]))]) };
    case 'percentile': {
      if (typeof a[1] !== 'number') throw new Residue('percentile with a non-literal fraction');
      return { ast: N.call('PERCENTILE', [val(a[0], label(a[0])), N.num(a[1])]) };
    }
    case 'cum-sum': case 'cum-count': {
      if (!top) throw new Residue(`${op} inside an expression`);
      const ast = op === 'cum-sum' ? N.call('SUM', [val(a[0], label(a[0]))]) : N.call('COUNT', [a[0] !== undefined ? val(a[0], label(a[0])) : N.num(1)]);
      const w = cx.cumulative();
      return w ? { ast, window: w.window, notes: w.note ? [w.note] : [] } : { ast };
    }
    case 'count-where': return { ast: N.call('COUNT', [N.num(1)]), filters: [row(a[0]).a], notes: [EMPTY_NOTE] };
    case 'sum-where': return { ast: N.call('SUM', [val(a[0], label(a[0]))]), filters: [row(a[1]).a], notes: [EMPTY_NOTE] };
    case 'distinct-where': return { ast: N.call('COUNT_DISTINCT', [val(a[0], label(a[0]))]), filters: [row(a[1]).a], notes: [EMPTY_NOTE] };
    case 'share': {
      const p = row(a[0]).a;
      const num = cx.helper({ ast: N.call('COUNT', [N.num(1)]), filters: [p] }, 1);
      return { ast: N.bin('/', num, N.call('COUNT', [N.num(1)])), notes: [EMPTY_NOTE] };
    }
    case 'metric': return { ast: cx.metric(a[0]) };
    case 'offset': throw new Residue('offset (a value from another row of the result)');
    default: return { ast: new Lower(cx, 'measure').e(x).a }; // arithmetic / functions over aggregates (notes go to cx.notes)
  }
}
