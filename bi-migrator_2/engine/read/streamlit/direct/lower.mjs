// pandas values -> neutral formula AST (summary/neutral.mjs), with no target in between.
//
// The reader (index.mjs) evaluates the app's Python into a few kinds of values; this module is the arithmetic on them:
//
//   series  { k: 'series', frame, ast, type, name, ctl }   a row-level column expression over one table
//   scalar  { k: 'scalar', ast, frame, notes, window }      an aggregate: its AST holds `leaf` nodes
//   lit     { k: 'lit', v }                                 a Python constant
//
// A `leaf` node ({ t: 'leaf', fn, arg, conds }) is one pandas reduction (df["x"].sum(), len(df), ("x", "nunique") in
// .agg) over a frame's rows with its fixed row conditions; the reader turns each leaf into a metric and a composite
// scalar into a metric over ${metric:...} references. pandas semantics are kept: a comparison with a missing value is
// False (so a boolean column is CASE WHEN ... THEN TRUE ELSE FALSE END), `!=` keeps missing values, `~` negates
// False-for-missing. Anything without an exact neutral form throws Residue; never approximated.

import { N, Residue } from '../../../summary/neutral.mjs';

export const AGG = { sum: 'SUM', mean: 'AVG', average: 'AVG', avg: 'AVG', min: 'MIN', max: 'MAX', median: 'MEDIAN', count: 'COUNT', nunique: 'COUNT_DISTINCT', std: 'STDDEV', var: 'VARIANCE', size: 'ROWS', len: 'ROWS' };
export const LABEL = { SUM: 'Sum of', AVG: 'Average of', MIN: 'Min of', MAX: 'Max of', MEDIAN: 'Median of', COUNT: 'Count of', COUNT_DISTINCT: 'Distinct count of', STDDEV: 'Std dev of', VARIANCE: 'Variance of' };
export const PERIOD = { M: 'month', MS: 'month', ME: 'month', Q: 'quarter', QS: 'quarter', QE: 'quarter', Y: 'year', A: 'year', YS: 'year', AS: 'year', YE: 'year', W: 'week', 'W-SUN': 'week', D: 'day', H: 'hour', h: 'hour', T: 'minute', min: 'minute' };
const DATE = new Set(['date', 'timestamp']);

export const lit = (v) => ({ k: 'lit', v });
export const isLit = (v) => v?.k === 'lit';
export const isRow = (v) => v?.k === 'series';
export const isScalar = (v) => v?.k === 'scalar';

export function litN(v) {
  if (v === null || v === undefined) return N.null();
  if (typeof v === 'number') return N.num(v);
  if (typeof v === 'boolean') return N.bool(v);
  return N.str(v);
}
const litType = (v) => (typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v === 'boolean' ? 'boolean' : v === null ? null : 'text');
export const typeOf = (v) => (isLit(v) ? litType(v.v) : v?.type || (isScalar(v) ? 'number' : null));

export function series(frame, ast, type, extra = {}) { return { k: 'series', frame, ast, type, ctl: [], ...extra }; }
export function scalar(ast, extra = {}) { return { k: 'scalar', ast, notes: [], ...extra }; }

// one reduction over a frame's rows
export function leaf(fn, s, conds, py, frame = s?.frame) {
  if (fn !== 'ROWS' && !s?.ast) throw new Residue(`${fn.toLowerCase()} of a value that isn't a column expression`);
  if (fn === 'COUNT_DISTINCT' && s.type === 'boolean') { /* fine */ }
  // a column typed text only by its name (the query result isn't known): pandas would fail on text, so it's a number
  if (['SUM', 'AVG', 'MEDIAN', 'STDDEV', 'VARIANCE'].includes(fn) && s.type === 'text' && s.ast?.t === 'ref' && s.frame?.t?.retype) s.frame.t.retype(s.ast.name, 'number');
  else if (['SUM', 'AVG', 'MEDIAN', 'STDDEV', 'VARIANCE'].includes(fn) && s.type === 'text') throw new Residue(`${fn.toLowerCase()} of a text value`);
  // pandas sums / averages a boolean column as 1 / 0
  const arg = fn === 'ROWS' ? null : s.type === 'boolean' && ['SUM', 'AVG'].includes(fn) ? N.case([[s.ast, N.num(1)]], N.num(0)) : s.ast;
  return scalar({ t: 'leaf', fn, arg, conds: conds || [], argName: s?.name, table: frame?.t?.name, py }, { py, frame, leaves: true });
}

export const astOf = (v) => {
  if (isLit(v)) return litN(v.v);
  if (v?.k === 'param') return v.ast;
  if (isRow(v) || isScalar(v)) { if (!v.ast) throw new Residue('a widget selection used as a value'); return v.ast; }
  throw new Residue(`a ${v?.k === 'opaque' ? `value the reader can't follow (${v.why || v.py || '?'})` : v?.k || 'missing'} value in an expression`);
};

// same rows: two series must come from the same table (pandas aligns them on the index)
function rowFrame(a, b) {
  const fa = isRow(a) ? a.frame : null; const fb = isRow(b) ? b.frame : null;
  if (fa && fb && fa.t !== fb.t) throw new Residue(`columns of two different tables (${fa.t.name}, ${fb.t.name}) in one row expression`);
  return fa || fb;
}
function combine(a, b, ast, type, extra = {}) {
  if (isRow(a) || isRow(b)) {
    if (isScalar(a) || isScalar(b)) throw new Residue('a row value combined with an aggregate (pandas broadcasts the total to every row)');
    return series(rowFrame(a, b), ast, type, { ctl: [...(a.ctl || []), ...(b.ctl || [])], ...extra });
  }
  if (isScalar(a) || isScalar(b) || a?.k === 'param' || b?.k === 'param') return scalar(ast, { frame: a.frame || b.frame, notes: [...(a.notes || []), ...(b.notes || [])], agg: a.agg || b.agg, ...extra });
  throw new Residue('an expression over two constants');
}

const PY = { '+': (x, y) => x + y, '-': (x, y) => x - y, '*': (x, y) => x * y, '/': (x, y) => x / y, '//': (x, y) => Math.floor(x / y), '%': (x, y) => ((x % y) + y) % y, '**': (x, y) => x ** y };

export function arith(op, a, b) {
  if (isLit(a) && isLit(b)) { if (PY[op] && typeof a.v === 'number' && typeof b.v === 'number') return lit(PY[op](a.v, b.v)); if (op === '+' && typeof a.v === 'string') return lit(a.v + b.v); throw new Residue(`${op} on constants`); }
  if (a?.ctl?.length || b?.ctl?.length) throw new Residue('arithmetic on a widget selection');
  const ta = typeOf(a); const tb = typeOf(b);
  const A = astOf(a); const B = astOf(b);
  if (DATE.has(ta) || DATE.has(tb)) {
    if (op === '-' && DATE.has(ta) && DATE.has(tb) && isRow(a)) return combine(a, b, null, 'timedelta', { td: [A, B], tdTypes: [ta, tb] });
    throw new Residue('date arithmetic with pandas offsets');
  }
  if (op === '+' && (ta === 'text' || tb === 'text')) return combine(a, b, N.bin('||', A, B), 'text');
  const num = ta === 'integer' && tb === 'integer' && op !== '/' ? 'integer' : 'number';
  if (['+', '-', '*', '/'].includes(op)) return combine(a, b, N.bin(op, A, B), num);
  if (op === '//') return combine(a, b, N.call('FLOOR', [N.bin('/', A, B)]), 'integer');
  if (op === '**') return combine(a, b, N.call('POWER', [A, B]), 'number');
  if (op === '%') {
    const r = combine(a, b, N.call('MOD', [A, B]), num);
    // Python's % takes the divisor's sign; the same as MOD only for a non-negative dividend and a positive divisor
    if (!(isLit(b) && b.v > 0)) throw new Residue("Python's % on a value that may be negative (it takes the divisor's sign, MOD the dividend's)");
    (r.notes ||= []).push("Python's % and MOD differ for a negative dividend");
    return r;
  }
  throw new Residue(`operator ${op}`);
}

const CMPOP = { '==': '=', '!=': '<>', '<': '<', '<=': '<=', '>': '>', '>=': '>=' };
export function compare(op, a, b) {
  if (isLit(a) && isLit(b)) throw new Residue('a comparison of two constants');
  if (op === 'is' || op === 'is not') {
    if (isLit(b) && b.v === null) return combine(a, b, N.isnull(astOf(a), op === 'is not'), 'boolean');
    throw new Residue(`'${op}' comparison`);
  }
  if (!CMPOP[op]) throw new Residue(`comparison ${op}`);
  const A = astOf(a); const B = astOf(b);
  if ((isLit(b) && b.v === null) || (isLit(a) && a.v === null)) return combine(a, b, N.bool(op === '!='), 'boolean'); // NaN == x is False, NaN != x is True
  let ast = N.bin(CMPOP[op], A, B);
  // pandas: a missing value is "not equal" to anything
  if (op === '!=') ast = N.bin('OR', ast, N.isnull(isLit(a) ? B : A));
  return combine(a, b, ast, 'boolean', { cond: true });
}

// a condition as a value that is never NULL (pandas booleans have no missing state)
export function boolify(ast) {
  if (!ast) return ast;
  if (ast.t === 'isnull' || ast.t === 'bool') return ast;
  if (ast.t === 'case' && ast.whens.every(([, v]) => v.t === 'bool') && ast.else?.t === 'bool') return ast;
  return N.case([[ast, N.bool(true)]], N.bool(false));
}
// a value used as a row condition: a bare boolean column needs `= TRUE` in some targets
export function asCond(ast) { return ast && ast.t === 'ref' ? N.bin('=', ast, N.bool(true)) : ast; }

export function logic(op, a, b) {
  const nop = op === '&' || op === 'and' ? 'AND' : 'OR';
  const A = a.ast; const B = b.ast;
  const ctl = [...(a.ctl || []), ...(b.ctl || [])];
  if (ctl.length && nop === 'OR') throw new Residue('a widget selection combined with OR');
  if (isLit(a) || isLit(b)) throw new Residue(`'${op}' with a constant`);
  const ast = A && B ? N.bin(nop, asCond(A), asCond(B)) : asCond(A || B) || null;
  if (isRow(a) || isRow(b)) return series(rowFrame(a, b), ast, 'boolean', { ctl, cond: true });
  return scalar(ast, { frame: a.frame || b.frame, notes: [...(a.notes || []), ...(b.notes || [])] });
}
export function negate(a) {
  if (a.ctl?.length) throw new Residue('a negated widget selection');
  const ast = N.not(boolify(asCond(astOf(a))));
  return isRow(a) ? series(a.frame, ast, 'boolean', { cond: true }) : scalar(ast, { frame: a.frame, notes: a.notes });
}

// CASE from [cond, value] arms (np.where, a if c else b, if / elif / return chains)
export function choose(arms, otherwise) {
  const all = [...arms.flat(), otherwise].filter(Boolean);
  if (all.some((v) => v.ctl?.length)) throw new Residue('a widget selection inside a conditional value');
  const ast = N.case(arms.map(([c, v]) => [asCond(astOf(c)), astOf(v)]), otherwise ? astOf(otherwise) : null);
  const type = [...arms.map(([, v]) => typeOf(v)), otherwise && typeOf(otherwise)].find(Boolean) || 'text';
  const row = all.find(isRow); const agg = all.find(isScalar);
  if (row && agg) throw new Residue('a row value and an aggregate in one conditional');
  if (row) { for (const v of all) if (isRow(v) && v.frame.t !== row.frame.t) throw new Residue('columns of two tables in one conditional'); return series(row.frame, ast, type); }
  if (agg) return scalar(ast, { frame: agg.frame, notes: all.flatMap((v) => v.notes || []) });
  throw new Residue('a conditional over constants');
}

// ------------------------------------------------------------------ series / scalar methods
const num = (v, what) => { if (!isLit(v) || typeof v.v !== 'number') throw new Residue(`${what} that isn't a number constant`); return v.v; };

// s.method(args) for a row-level series or an aggregate scalar; null when the method isn't one of these
export function valueMethod(s, name, args, kw) {
  const A = () => astOf(s);
  const mk = (ast, type = s.type, extra = {}) => (isRow(s) ? series(s.frame, ast, type, { name: s.name, ...extra }) : scalar(ast, { frame: s.frame, notes: s.notes, agg: s.agg, ...extra }));
  switch (name) {
    case 'fillna': { const v = args[0] ?? kw.value; if (!isLit(v) && !isScalar(v) && !isRow(v)) throw new Residue('fillna with a non-constant'); return mk(N.call('COALESCE', [A(), astOf(v)]), s.type || typeOf(v)); }
    case 'round': { const n = args[0] ?? kw.decimals; const d = n ? num(n, 'round()') : 0; return mk(N.call('ROUND', [A(), N.num(d)]), d ? 'number' : 'integer', { notes: [...(s.notes || []), ...(isScalar(s) ? [] : [])] }); }
    case 'abs': return mk(N.call('ABS', [A()]));
    case 'clip': {
      let e = A(); const lo = args[0] ?? kw.lower; const hi = args[1] ?? kw.upper;
      if (lo && !(isLit(lo) && lo.v === null)) e = N.call('GREATEST', [e, astOf(lo)]);
      if (hi && !(isLit(hi) && hi.v === null)) e = N.call('LEAST', [e, astOf(hi)]);
      return mk(e);
    }
    case 'isna': case 'isnull': return mk(N.isnull(A()), 'boolean', { cond: true });
    case 'notna': case 'notnull': return mk(N.isnull(A(), true), 'boolean', { cond: true });
    case 'between': {
      const inc = isLit(kw.inclusive) ? kw.inclusive.v : 'both';
      const lo = N.bin(inc === 'both' || inc === 'left' || inc === true ? '>=' : '>', A(), astOf(args[0]));
      const hi = N.bin(inc === 'both' || inc === 'right' || inc === true ? '<=' : '<', A(), astOf(args[1]));
      return mk(N.bin('AND', lo, hi), 'boolean', { cond: true });
    }
    case 'isin': {
      const v = args[0];
      if (v?.k === 'list' || v?.k === 'tuple') { if (!v.items.every(isLit)) throw new Residue('isin over values that aren\'t constants'); return mk(N.in(A(), v.items.map((x) => litN(x.v))), 'boolean', { cond: true }); }
      return null;
    }
    case 'map': case 'replace': {
      const d = args[0];
      if (d?.k === 'dict') {
        const whens = [...d.map].map(([k, v]) => { if (!isLit(v)) throw new Residue(`${name}() to a value that isn't a constant`); return [N.bin('=', A(), litN(d.keys.get(k))), litN(v.v)]; });
        // map: unmatched -> NaN; replace: unmatched keep their value
        return mk(N.case(whens, name === 'replace' ? A() : N.null()), typeOf([...d.map.values()][0]) || s.type);
      }
      if (name === 'replace' && isLit(args[0]) && isLit(args[1])) return mk(N.case([[N.bin('=', A(), litN(args[0].v)), litN(args[1].v)]], A()));
      return null;
    }
    case 'astype': {
      const t = String(isLit(args[0]) ? args[0].v : args[0]?.name || '').toLowerCase();
      if (/^(int|int64|int32|integer)$/.test(t)) { if (isRow(s)) throw new Residue('astype(int) fails on missing values in pandas'); return mk(N.cast(N.call('TRUNC', [A()]), 'INTEGER'), 'integer'); }
      if (/^(float|float64|float32|number)$/.test(t)) return mk(N.cast(A(), 'NUMBER'), 'number');
      if (/^(str|string|object)$/.test(t)) { if (s.type !== 'text' && s.type !== 'integer') throw new Residue(`astype(str) of a ${s.type || 'value'} (Python's text form of it)`); return mk(N.cast(A(), 'TEXT'), 'text'); }
      if (/datetime64/.test(t)) return mk(N.cast(A(), 'TIMESTAMP'), 'timestamp');
      throw new Residue(`astype(${t})`);
    }
    default: return null;
  }
}

// s.str.<name>(...)
export function strMethod(s, name, args, kw) {
  const A = s.ast;
  const mk = (ast, type = 'text', extra = {}) => series(s.frame, ast, type, { name: s.name, ...extra });
  const pat = args[0] ?? kw.pat;
  const caseOff = isLit(kw.case) && kw.case.v === false;
  const lower = (x) => (caseOff ? N.call('LOWER', [x]) : x);
  switch (name) {
    case 'upper': return mk(N.call('UPPER', [A]));
    case 'lower': return mk(N.call('LOWER', [A]));
    case 'strip': if (args.length) throw new Residue('strip() of given characters'); return mk(N.call('TRIM', [A]));
    case 'len': return mk(N.call('LENGTH', [A]), 'integer');
    case 'contains': case 'startswith': case 'endswith': {
      const regex = name === 'contains' && !(isLit(kw.regex) && kw.regex.v === false);
      const notes = [];
      if (isLit(pat)) { if (regex && /[.^$*+?()[\]{}|\\]/.test(pat.v)) throw new Residue(`a regular expression (${pat.v})`); } else if (regex) notes.push('str.contains treats the typed text as a regular expression; the target matches it literally');
      const fn = { contains: 'CONTAINS', startswith: 'STARTSWITH', endswith: 'ENDSWITH' }[name];
      return mk(N.call(fn, [lower(A), lower(astOf(pat))]), 'boolean', { cond: true, notes, patV: pat });
    }
    case 'replace': {
      if (!isLit(args[0]) || !isLit(args[1])) throw new Residue('str.replace with non-constant text');
      if (!(isLit(kw.regex) && kw.regex.v === false) && /[.^$*+?()[\]{}|\\]/.test(args[0].v)) throw new Residue('str.replace with a regular expression');
      return mk(N.call('REPLACE', [A, N.str(args[0].v), N.str(args[1].v)]));
    }
    case 'slice': { const st = args[0] ? num(args[0], 'slice start') : 0; const en = args[1] ? num(args[1], 'slice stop') : null; if (st < 0 || (en !== null && en < 0)) throw new Residue('a negative slice'); return mk(en === null ? N.call('SUBSTR', [A, N.num(st + 1)]) : N.call('SUBSTR', [A, N.num(st + 1), N.num(en - st)])); }
    default: throw new Residue(`str.${name}()`);
  }
}

// s.dt.<name> (attribute or call)
export function dtMember(s, name, args = []) {
  const A = s.ast;
  const mk = (ast, type, extra = {}) => series(s.frame, ast, type, { name: s.name, ...extra });
  if (s.period) {
    if (name === 'to_timestamp' || name === 'start_time') return mk(N.call('DATE_TRUNC', [N.str(s.period), s.base]), 'timestamp');
    throw new Residue(`a pandas period's ${name}`);
  }
  if (s.type === 'timedelta') {
    if (name === 'days') {
      const exact = s.tdTypes.every((t) => t === 'date');
      return mk(N.call('DATEDIFF', [N.str('day'), s.td[1], s.td[0]]), 'integer', exact ? {} : { notes: ['pandas .dt.days counts whole 24-hour days; DATEDIFF counts day boundaries (the same for dates without a time)'] });
    }
    throw new Residue(`timedelta .dt.${name}`);
  }
  const P = { year: 'YEAR', month: 'MONTH', day: 'DAY', quarter: 'QUARTER', hour: 'HOUR', minute: 'MINUTE' };
  if (P[name]) return mk(N.call(P[name], [A]), 'integer');
  if (name === 'date') return mk(N.cast(A, 'DATE'), 'date');
  if (name === 'dayofweek' || name === 'weekday' || name === 'day_of_week') return mk(N.call('MOD', [N.bin('+', N.call('DAYOFWEEK', [A]), N.num(6)), N.num(7)]), 'integer');
  if (name === 'day_name') return mk(N.call('DAYNAME_FULL', [A]), 'text');
  if (name === 'month_name') return mk(N.call('MONTHNAME_FULL', [A]), 'text');
  if (name === 'normalize') return mk(N.call('DATE_TRUNC', [N.str('day'), A]), s.type);
  if (name === 'floor') { const f = isLit(args[0]) ? String(args[0].v) : ''; const u = { D: 'day', d: 'day', H: 'hour', h: 'hour', T: 'minute', min: 'minute' }[f]; if (!u) throw new Residue(`dt.floor('${f}')`); return mk(N.call('DATE_TRUNC', [N.str(u), A]), s.type); }
  if (name === 'to_period') {
    const f = isLit(args[0]) ? String(args[0].v) : '';
    const u = PERIOD[f];
    if (!u) throw new Residue(`to_period('${f}')`);
    // a Period column: grouped / shown the same as the period's first day
    return mk(N.call('DATE_TRUNC', [N.str(u), A]), 'timestamp', { period: u, base: A, notes: ['a pandas Period is shown as its first day'] });
  }
  throw new Residue(`dt.${name}`);
}

// window functions on an aggregated frame's column (cumsum, rank, diff, pct_change, shift)
export function windowOf(s, name, args, kw) {
  const agg = s.agg;
  if (!agg) throw new Residue(`${name}() of rows (a running calculation over the app's rows, not its groups)`);
  if (agg.dims.length !== 1) throw new Residue(`${name}() over a table grouped by ${agg.dims.length} columns (pandas runs it down the rows in their order)`);
  const by = agg.cols.get(agg.dims[0]).ref;
  const order = (agg.sort?.length && agg.sort[0].col !== agg.dims[0]) ? null : by;
  if (!order) throw new Residue(`${name}() after sorting by a value`);
  const dir = agg.sort?.[0]?.dir === 'desc' ? 'desc' : 'asc';
  const w = (type, extra = {}) => scalar(s.ast, { frame: s.frame, notes: s.notes, window: { type, order_by: [order], partition_by: [], ...(dir === 'desc' ? { direction: 'desc' } : {}), ...extra } });
  if (name === 'cumsum') return w('running_total');
  if (name === 'diff') { const n = args[0] ? num(args[0], 'diff()') : 1; if (n !== 1) throw new Residue(`diff(${n})`); return w('difference'); }
  if (name === 'pct_change') { const n = args[0] ? num(args[0], 'pct_change()') : 1; if (n !== 1) throw new Residue(`pct_change(${n})`); return w('percent_difference'); }
  if (name === 'shift') { const n = args[0] ? num(args[0], 'shift()') : 1; return w('lookup', { offset: -n }); }
  if (name === 'rank') {
    const asc = !(isLit(kw.ascending) && kw.ascending.v === false);
    const m = isLit(kw.method) ? kw.method.v : 'average';
    if (m !== 'min' && m !== 'dense') throw new Residue(`rank(method='${m}') (ties share the average rank)`);
    return scalar(s.ast, { frame: s.frame, notes: s.notes, window: { type: m === 'dense' ? 'dense_rank' : 'rank', order_by: [by], partition_by: [], direction: asc ? 'asc' : 'desc' } });
  }
  throw new Residue(`${name}()`);
}
