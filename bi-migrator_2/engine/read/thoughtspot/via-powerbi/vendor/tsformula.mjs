// ThoughtSpot formula language -> the shared SQL-expression AST (powerbi/sqlexpr.mjs),
// plus the ThoughtSpot-specific functions as sqlexpr `fns` overrides.
//
//   if ( c ) then a else if ( d ) then b else e     sum ( x )  unique count ( x )
//   safe_divide ( a , b )   x in { "a" , "b" }       [TABLE::COL]  [Column Name]

import { TranslationGap } from '../../../../lib/powerbi/sqlexpr.mjs';
import { daxStr } from '../../../../lib/powerbi/daxfmt.mjs';

const KW = new Set(['IF', 'THEN', 'ELSE', 'AND', 'OR', 'NOT', 'IN', 'TRUE', 'FALSE', 'NULL']);

function tokenize(src) {
  const s = String(src); const t = []; let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '[') { const j = s.indexOf(']', i); if (j < 0) throw new TranslationGap('unterminated [column]'); t.push({ k: 'ref', v: s.slice(i + 1, j) }); i = j + 1; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1; let v = '';
      while (j < s.length && s[j] !== c) { if (s[j] === '\\') { v += s[j + 1]; j += 2; continue; } v += s[j++]; }
      t.push({ k: 'str', v }); i = j + 1; continue;
    }
    const n = /^\d+(\.\d+)?([eE][-+]?\d+)?/.exec(s.slice(i));
    if (n) { t.push({ k: 'num', v: Number(n[0]) }); i += n[0].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i));
    if (id) { const u = id[0].toUpperCase(); t.push(KW.has(u) ? { k: 'kw', v: u } : { k: 'id', v: id[0] }); i += id[0].length; continue; }
    const op = /^(!=|<>|<=|>=|[-+*/%=<>(),{}])/.exec(s.slice(i));
    if (op) { t.push({ k: 'op', v: op[1] }); i += op[1].length; continue; }
    throw new TranslationGap(`unexpected '${c}' in formula`);
  }
  return t;
}

export function parseTsFormula(src) {
  const t = tokenize(src); let p = 0;
  const peek = (o = 0) => t[p + o];
  const is = (k, v) => peek()?.k === k && (v === undefined || peek().v === v);
  const eat = (k, v) => { if (!is(k, v)) throw new TranslationGap(`expected ${v || k} near '${peek()?.v ?? 'end'}'`); return t[p++]; };
  const expr = () => {
    if (is('kw', 'IF') && !(peek(1)?.k === 'op' && peek(1).v === '(' && looksCallIf())) {
      p++; eat('op', '('); const c = expr(); eat('op', ')'); eat('kw', 'THEN'); const a = expr();
      let b = null; if (is('kw', 'ELSE')) { p++; b = expr(); }
      return { t: 'case', whens: [[c, a]], else: b };
    }
    return or();
  };
  // if (c, a, b) function form: a comma at depth 1 before the closing paren
  const looksCallIf = () => {
    let d = 0; let b = 0;
    for (let j = p + 1; j < t.length; j++) {
      const x = t[j];
      if (x.k === 'op' && x.v === '(') d++;
      else if (x.k === 'op' && x.v === ')') { d--; if (d === 0) return false; }
      else if (x.k === 'op' && x.v === '{') b++;
      else if (x.k === 'op' && x.v === '}') b--;
      else if (x.k === 'op' && x.v === ',' && d === 1 && b === 0) return true;
    }
    return false;
  };
  const or = () => { let a = and(); while (is('kw', 'OR')) { p++; a = { t: 'bin', op: 'OR', a, b: and() }; } return a; };
  const and = () => { let a = not(); while (is('kw', 'AND')) { p++; a = { t: 'bin', op: 'AND', a, b: not() }; } return a; };
  const not = () => { if (is('kw', 'NOT')) { p++; return { t: 'un', op: 'NOT', a: not() }; } return cmp(); };
  const cmp = () => {
    let a = add();
    for (;;) {
      if (is('op') && ['=', '!=', '<>', '<', '<=', '>', '>='].includes(peek().v)) { const op = t[p++].v; a = { t: 'bin', op: op === '!=' ? '<>' : op, a, b: add() }; continue; }
      const neg = is('kw', 'NOT') && peek(1)?.k === 'kw' && peek(1).v === 'IN' ? (p++, true) : false;
      if (is('kw', 'IN')) {
        p++; eat('op', '{'); const list = [];
        if (!is('op', '}')) { list.push(add()); while (is('op', ',')) { p++; list.push(add()); } }
        eat('op', '}'); a = { t: 'in', a, list, not: neg }; continue;
      }
      return a;
    }
  };
  const add = () => { let a = mul(); while (is('op', '+') || is('op', '-')) { const op = t[p++].v; a = { t: 'bin', op, a, b: mul() }; } return a; };
  const mul = () => { let a = un(); while (is('op', '*') || is('op', '/') || is('op', '%')) { const op = t[p++].v; a = { t: 'bin', op, a, b: un() }; } return a; };
  const un = () => { if (is('op', '-')) { p++; const a = un(); return a.t === 'num' ? { t: 'num', v: -a.v } : { t: 'un', op: '-', a }; } return prim(); };
  const prim = () => {
    const x = t[p++];
    if (!x) throw new TranslationGap('unexpected end of formula');
    if (x.k === 'num') return { t: 'num', v: x.v };
    if (x.k === 'str') return { t: 'str', v: x.v };
    if (x.k === 'ref') return { t: 'ref', name: x.v, raw: `[${x.v}]` };
    if (x.k === 'kw' && x.v === 'TRUE') return { t: 'bool', v: true };
    if (x.k === 'kw' && x.v === 'FALSE') return { t: 'bool', v: false };
    if (x.k === 'kw' && x.v === 'NULL') return { t: 'null' };
    if (x.k === 'kw' && x.v === 'IF') { p--; return callIf(); }
    if (x.k === 'op' && x.v === '(') { const e = expr(); eat('op', ')'); return { t: 'paren', a: e }; }
    if (x.k === 'op' && x.v === '{') {
      // set literal (group_aggregate's query_groups() / filters) — only valid as a function argument
      const items = [];
      if (!is('op', '}')) { items.push(expr()); while (is('op', ',')) { p++; items.push(expr()); } }
      eat('op', '}');
      return { t: 'tsset', items };
    }
    if (x.k === 'id') {
      let fn = x.v.toLowerCase();
      if (fn === 'unique' && is('id') && peek().v.toLowerCase() === 'count') { p++; fn = 'unique_count'; }
      if (!is('op', '(')) throw new TranslationGap(`unknown name ${x.v}`);
      p++; const args = [];
      if (!is('op', ')')) { args.push(expr()); while (is('op', ',')) { p++; args.push(expr()); } }
      eat('op', ')');
      return { t: 'call', fn: `TS_${fn.toUpperCase()}`, args };
    }
    throw new TranslationGap(`unexpected '${x.v}' in formula`);
  };
  const callIf = () => {
    p++; eat('op', '('); const c = expr(); eat('op', ','); const a = expr(); let b = null;
    if (is('op', ',')) { p++; b = expr(); }
    eat('op', ')');
    return { t: 'case', whens: [[c, a]], else: b };
  };
  const e = expr();
  if (p < t.length) throw new TranslationGap(`unexpected '${t[p].v}' after the formula`);
  return e;
}

const AGG = { TS_SUM: 'SUM', TS_AVERAGE: 'AVG', TS_AVG: 'AVG', TS_MIN: 'MIN', TS_MAX: 'MAX', TS_COUNT: 'COUNT', TS_UNIQUE_COUNT: 'COUNT_DISTINCT', TS_STDDEV: 'STDDEV', TS_VARIANCE: 'VARIANCE', TS_MEDIAN: 'MEDIAN' };
const SAME = { TS_ABS: 'ABS', TS_SQRT: 'SQRT', TS_EXP: 'EXP', TS_LN: 'LN', TS_LOG10: 'LOG10', TS_SIGN: 'SIGN', TS_POW: 'POWER', TS_MOD: 'MOD', TS_LOWER: 'LOWER', TS_UPPER: 'UPPER', TS_IFNULL: 'COALESCE', TS_GREATEST: 'GREATEST', TS_LEAST: 'LEAST', TS_YEAR: 'YEAR', TS_DAY: 'DAY', TS_MONTH_NUMBER: 'MONTH', TS_QUARTER_NUMBER: 'QUARTER', TS_HOUR_OF_DAY: 'HOUR', TS_TODAY: 'CURRENT_DATE', TS_NOW: 'NOW', TS_STRLEN: 'LENGTH', TS_LEFT: 'LEFT', TS_RIGHT: 'RIGHT' };

// sqlexpr fns overrides: receive (node, scope, emitter)
export const TS_FNS = new Proxy({}, {
  get(_, fn) {
    if (typeof fn !== 'string' || !fn.startsWith('TS_')) return undefined;
    return (n, sc, E) => {
      if (AGG[fn]) return E.call({ ...n, fn: AGG[fn] }, sc);
      if (SAME[fn]) return E.call({ ...n, fn: SAME[fn] }, sc);
      const A = () => n.args.map((x) => E.emit(x, sc));
      const ag = (rs) => rs.some((r) => r.agg);
      let rs;
      switch (fn) {
        case 'TS_SAFE_DIVIDE': rs = A(); return { d: `DIVIDE(${rs[0].d}, ${rs[1].d}, 0)`, ty: 'num', agg: ag(rs) };
        case 'TS_ISNULL': rs = A(); return { d: `ISBLANK(${rs[0].d})`, ty: 'bool', agg: ag(rs), nn: true };
        case 'TS_ROUND': case 'TS_CEIL': case 'TS_FLOOR': {
          rs = A();
          const f = { TS_ROUND: 'MROUND', TS_CEIL: 'CEILING', TS_FLOOR: 'FLOOR' }[fn];
          if (!rs[1]) return E.call({ ...n, fn: fn === 'TS_ROUND' ? 'ROUND' : fn.slice(3) }, sc);
          return { d: `${f}(${rs[0].d}, ${rs[1].d})`, ty: 'num', agg: ag(rs) };
        }
        case 'TS_LOG2': rs = A(); return { d: `LOG(${rs[0].d}, 2)`, ty: 'num', agg: ag(rs) };
        case 'TS_CONCAT': rs = A(); E.warn('concat: a NULL argument becomes an empty string in DAX'); return { d: rs.map((r) => (r.ty === 'str' ? r.d : `${r.d} & ""`)).join(' & '), ty: 'str', agg: ag(rs) };
        case 'TS_CONTAINS': rs = A(); return { d: `CONTAINSSTRING(${rs[0].d}, ${rs[1].d})`, ty: 'bool', agg: ag(rs) };
        case 'TS_SUBSTR': rs = A(); return { d: `MID(${rs[0].d}, ${rs[1].d} + 1, ${rs[2] ? rs[2].d : `LEN(${rs[0].d})`})`, ty: 'str', agg: ag(rs) };
        case 'TS_STRPOS': rs = A(); return { d: `FIND(${rs[1].d}, ${rs[0].d}, 1, 0) - 1`, ty: 'num', agg: ag(rs) };
        case 'TS_TO_STRING': rs = A(); return { d: `CONVERT(${rs[0].d}, STRING)`, ty: 'str', agg: ag(rs) };
        case 'TS_TO_INTEGER': rs = A(); return { d: rs[0].ty === 'str' ? `INT(VALUE(${rs[0].d}))` : `TRUNC(${rs[0].d})`, ty: 'int', agg: ag(rs) };
        case 'TS_TO_DOUBLE': rs = A(); return { d: rs[0].ty === 'str' ? `VALUE(${rs[0].d})` : rs[0].d, ty: 'num', agg: ag(rs) };
        case 'TS_MONTH': rs = A(); return { d: `FORMAT(${rs[0].d}, "MMMM")`, ty: 'str', agg: ag(rs) };
        case 'TS_DAY_OF_WEEK': rs = A(); return { d: `FORMAT(${rs[0].d}, "dddd")`, ty: 'str', agg: ag(rs) };
        case 'TS_DAY_NUMBER_OF_WEEK': rs = A(); return { d: `WEEKDAY(${rs[0].d}, 2)`, ty: 'int', agg: ag(rs) };
        case 'TS_WEEK_NUMBER_OF_YEAR': rs = A(); E.warn('week_number_of_year -> WEEKNUM(d, 2); check the week start'); return { d: `WEEKNUM(${rs[0].d}, 2)`, ty: 'int', agg: ag(rs) };
        case 'TS_DATE': rs = A(); return { d: `DATE(YEAR(${rs[0].d}), MONTH(${rs[0].d}), DAY(${rs[0].d}))`, ty: 'date', agg: ag(rs) };
        case 'TS_DIFF_DAYS': rs = A(); return { d: `DATEDIFF(${rs[1].d}, ${rs[0].d}, DAY)`, ty: 'int', agg: ag(rs) };
        case 'TS_DIFF_MONTHS': case 'TS_DIFF_YEARS': case 'TS_DIFF_HOURS': case 'TS_DIFF_MINUTES': case 'TS_DIFF_SECONDS': case 'TS_DIFF_WEEKS': case 'TS_DIFF_QUARTERS': {
          rs = A(); const u = fn.slice(8, -1);
          E.warn(`diff_${u.toLowerCase()}s: DAX DATEDIFF counts ${u.toLowerCase()} boundaries; ThoughtSpot may count whole elapsed periods`);
          return { d: `DATEDIFF(${rs[1].d}, ${rs[0].d}, ${u})`, ty: 'int', agg: ag(rs) };
        }
        case 'TS_ADD_DAYS': rs = A(); return { d: `${rs[0].d} + ${rs[1].d}`, ty: 'date', agg: ag(rs) };
        case 'TS_ADD_WEEKS': rs = A(); return { d: `${rs[0].d} + 7 * (${rs[1].d})`, ty: 'date', agg: ag(rs) };
        case 'TS_ADD_MONTHS': rs = A(); return { d: `EDATE(${rs[0].d}, ${rs[1].d})`, ty: 'date', agg: ag(rs) };
        case 'TS_ADD_YEARS': rs = A(); return { d: `EDATE(${rs[0].d}, 12 * (${rs[1].d}))`, ty: 'date', agg: ag(rs) };
        case 'TS_START_OF_MONTH': rs = A(); return { d: `DATE(YEAR(${rs[0].d}), MONTH(${rs[0].d}), 1)`, ty: 'date', agg: ag(rs) };
        case 'TS_START_OF_YEAR': rs = A(); return { d: `DATE(YEAR(${rs[0].d}), 1, 1)`, ty: 'date', agg: ag(rs) };
        case 'TS_START_OF_QUARTER': rs = A(); return { d: `DATE(YEAR(${rs[0].d}), (QUARTER(${rs[0].d}) - 1) * 3 + 1, 1)`, ty: 'date', agg: ag(rs) };
        case 'TS_START_OF_WEEK': rs = A(); E.warn('start_of_week -> Monday start; check the ThoughtSpot week start'); return { d: `DATE(YEAR(${rs[0].d}), MONTH(${rs[0].d}), DAY(${rs[0].d})) - WEEKDAY(${rs[0].d}, 3)`, ty: 'date', agg: ag(rs) };
        case 'TS_SUM_IF': case 'TS_AVERAGE_IF': case 'TS_AVG_IF': case 'TS_COUNT_IF': case 'TS_UNIQUE_COUNT_IF': case 'TS_MAX_IF': case 'TS_MIN_IF': {
          // <agg>_if ( condition , value ) -> agg ( if ( condition ) then value else null ): aggregates skip blanks
          const base = { TS_SUM_IF: 'SUM', TS_AVERAGE_IF: 'AVG', TS_AVG_IF: 'AVG', TS_COUNT_IF: 'COUNT', TS_UNIQUE_COUNT_IF: 'COUNT_DISTINCT', TS_MAX_IF: 'MAX', TS_MIN_IF: 'MIN' }[fn];
          const [cond, val] = n.args;
          if (!cond) throw new TranslationGap(`${fn.slice(3).toLowerCase()}: missing condition`);
          const value = val || cond;   // count_if ( condition ) counts the rows where it holds
          return E.call({ t: 'call', fn: base, args: [{ t: 'case', whens: [[cond, val ? value : { t: 'num', v: 1 }]], else: null }] }, sc);
        }
        case 'TS_GROUP_AGGREGATE': case 'TS_GROUP_SUM': case 'TS_GROUP_AVERAGE': case 'TS_GROUP_COUNT': case 'TS_GROUP_MAX': case 'TS_GROUP_MIN': case 'TS_GROUP_UNIQUE_COUNT':
          throw new TranslationGap(`${fn.slice(3).toLowerCase()} (level-of-detail aggregate) — rebuild with CALCULATE + ALLEXCEPT for the visual's grain`);
        default:
          if (/^TS_(CUMULATIVE|MOVING)_/.test(fn)) throw new TranslationGap(`${fn.slice(3).toLowerCase()} (window over the answer) — add a visual calculation in Power BI`);
          throw new TranslationGap(`function ${fn.slice(3).toLowerCase()}()`);
      }
    };
  },
});

export { daxStr };
