// QuickSight calculated-field language -> the shared SQL-expression AST (powerbi/sqlexpr.mjs)
// plus QuickSight functions as sqlexpr `fns` overrides.
//
//   {Field Name}   ifelse(c1, v1, c2, v2, else)   sumIf({x}, cond)   dateDiff({a}, {b}, 'DD')
//   truncDate('MM', {d})   extract('YYYY', {d})   in({x}, ['a', 'b'])   'text' / "text"

import { TranslationGap } from '../../../../lib/powerbi/sqlexpr.mjs';

const KW = new Set(['AND', 'OR', 'NOT', 'TRUE', 'FALSE', 'NULL']);

export function parseQs(src) {
  const s = String(src); const t = []; let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && s[i + 1] === '*') { const j = s.indexOf('*/', i + 2); i = j < 0 ? s.length : j + 2; continue; }
    if (c === '$' && s[i + 1] === '{') { const j = s.indexOf('}', i); t.push({ k: 'param', v: s.slice(i + 2, j) }); i = j + 1; continue; }
    if (c === '{') { const j = s.indexOf('}', i); t.push({ k: 'ref', v: s.slice(i + 1, j) }); i = j + 1; continue; }
    if (c === "'" || c === '"') { const j = s.indexOf(c, i + 1); t.push({ k: 'str', v: s.slice(i + 1, j) }); i = j + 1; continue; }
    const n = /^\d+(\.\d+)?/.exec(s.slice(i)); if (n) { t.push({ k: 'num', v: Number(n[0]) }); i += n[0].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i)); if (id) { const u = id[0].toUpperCase(); t.push(KW.has(u) ? { k: 'kw', v: u } : { k: 'id', v: id[0] }); i += id[0].length; continue; }
    const op = /^(<>|!=|<=|>=|[-+*/%=<>(),\[\]])/.exec(s.slice(i)); if (op) { t.push({ k: 'op', v: op[1] }); i += op[1].length; continue; }
    throw new TranslationGap(`unexpected '${c}' in calculated field`);
  }
  let p = 0;
  const is = (k, v) => t[p]?.k === k && (v === undefined || t[p].v === v);
  const eat = (k, v) => { if (!is(k, v)) throw new TranslationGap(`expected ${v || k} near '${t[p]?.v ?? 'end'}'`); return t[p++]; };
  const or = () => { let a = and(); while (is('kw', 'OR')) { p++; a = { t: 'bin', op: 'OR', a, b: and() }; } return a; };
  const and = () => { let a = not(); while (is('kw', 'AND')) { p++; a = { t: 'bin', op: 'AND', a, b: not() }; } return a; };
  const not = () => { if (is('kw', 'NOT')) { p++; return { t: 'un', op: 'NOT', a: not() }; } return cmp(); };
  const cmp = () => { let a = add(); while (is('op') && ['=', '<>', '!=', '<', '<=', '>', '>='].includes(t[p].v)) { const op = t[p++].v; a = { t: 'bin', op: op === '!=' ? '<>' : op, a, b: add() }; } return a; };
  const add = () => { let a = mul(); while (is('op', '+') || is('op', '-')) { const op = t[p++].v; a = { t: 'bin', op, a, b: mul() }; } return a; };
  const mul = () => { let a = un(); while (is('op', '*') || is('op', '/') || is('op', '%')) { const op = t[p++].v; a = { t: 'bin', op, a, b: un() }; } return a; };
  const un = () => { if (is('op', '-')) { p++; const a = un(); return a.t === 'num' ? { t: 'num', v: -a.v } : { t: 'un', op: '-', a }; } return prim(); };
  const prim = () => {
    const x = t[p++];
    if (!x) throw new TranslationGap('unexpected end of calculated field');
    if (x.k === 'num') return { t: 'num', v: x.v };
    if (x.k === 'str') return { t: 'str', v: x.v };
    if (x.k === 'ref') return { t: 'ref', name: x.v, raw: `{${x.v}}` };
    if (x.k === 'param') throw new TranslationGap(`parameter \${${x.v}} — QuickSight analysis parameters are not converted (replace with a value or a what-if parameter)`);
    if (x.k === 'kw' && (x.v === 'TRUE' || x.v === 'FALSE')) return { t: 'bool', v: x.v === 'TRUE' };
    if (x.k === 'kw' && x.v === 'NULL') return { t: 'null' };
    if (x.k === 'op' && x.v === '(') { const e = or(); eat('op', ')'); return { t: 'paren', a: e }; }
    if (x.k === 'op' && x.v === '[') {
      const items = [];
      const item = () => { const e = or(); if (is('id') && /^(ASC|DESC)$/i.test(t[p].v)) e.sortDir = t[p++].v.toUpperCase(); return e; };
      if (!is('op', ']')) { items.push(item()); while (is('op', ',')) { p++; items.push(item()); } }
      eat('op', ']'); return { t: 'qslist', items };
    }
    if (x.k === 'id' && is('op', '(')) {
      p++; const args = [];
      if (!is('op', ')')) { args.push(or()); while (is('op', ',')) { p++; args.push(or()); } }
      eat('op', ')');
      const fn = x.v.toLowerCase();
      if (fn === 'ifelse') {
        const whens = []; for (let k = 0; k + 1 < args.length; k += 2) whens.push([args[k], args[k + 1]]);
        return { t: 'case', whens, else: args.length % 2 ? args[args.length - 1] : null };
      }
      if (fn === 'in' || fn === 'notin') return { t: 'in', a: args[0], list: args[1]?.items || [], not: fn === 'notin' };
      return { t: 'call', fn: `QS_${fn.toUpperCase()}`, args };
    }
    if (x.k === 'id') return { t: 'str', v: x.v }; // bare keyword argument (CASE_INSENSITIVE, ...)
    throw new TranslationGap(`unexpected '${x.v}' in calculated field`);
  };
  const e = or();
  if (p < t.length) throw new TranslationGap(`unexpected '${t[p].v}'`);
  return e;
}

const SAME = {
  QS_SUM: 'SUM', QS_AVG: 'AVG', QS_MIN: 'MIN', QS_MAX: 'MAX', QS_COUNT: 'COUNT', QS_DISTINCT_COUNT: 'COUNT_DISTINCT', QS_MEDIAN: 'MEDIAN', QS_STDEV: 'STDDEV', QS_STDEVP: 'STDDEV_POP', QS_VAR: 'VARIANCE', QS_VARP: 'VAR_POP',
  QS_ABS: 'ABS', QS_SQRT: 'SQRT', QS_EXP: 'EXP', QS_LN: 'LN', QS_LOG: 'LOG10', QS_MOD: 'MOD', QS_CEIL: 'CEIL', QS_FLOOR: 'FLOOR', QS_COALESCE: 'COALESCE', QS_NULLIF: 'NULLIF',
  QS_TOLOWER: 'LOWER', QS_TOUPPER: 'UPPER', QS_TRIM: 'TRIM', QS_STRLEN: 'LENGTH', QS_LEFT: 'LEFT', QS_RIGHT: 'RIGHT', QS_SUBSTRING: 'SUBSTRING', QS_REPLACE: 'REPLACE', QS_CONCAT: 'CONCAT', QS_NOW: 'NOW',
};
const UNIT = { YYYY: 'YEAR', Q: 'QUARTER', MM: 'MONTH', WK: 'WEEK', DD: 'DAY', HH: 'HOUR', MI: 'MINUTE', SS: 'SECOND' };

export const QS_FNS = new Proxy({}, {
  get(_, fn) {
    if (typeof fn !== 'string' || !fn.startsWith('QS_')) return undefined;
    return (n, sc, E) => {
      if (SAME[fn]) return E.call({ ...n, fn: SAME[fn] }, sc);
      const A = () => n.args.map((x) => E.emit(x, sc));
      const ag = (rs) => rs.some((r) => r.agg);
      const unit = (k) => { const u = UNIT[String(n.args[k]?.v || '').toUpperCase()]; if (!u) throw new TranslationGap(`date period ${n.args[k]?.v}`); return u; };
      let rs;
      switch (fn) {
        case 'QS_ISNULL': rs = A(); return { d: `ISBLANK(${rs[0].d})`, ty: 'bool', agg: ag(rs), nn: true };
        case 'QS_ISNOTNULL': rs = A(); return { d: `NOT ISBLANK(${rs[0].d})`, ty: 'bool', agg: ag(rs), nn: true };
        case 'QS_ROUND': rs = A(); return { d: `ROUND(${rs[0].d}, ${rs[1]?.d ?? 0})`, ty: 'num', agg: ag(rs) };
        case 'QS_DECIMALTOINT': rs = A(); return { d: `TRUNC(${rs[0].d})`, ty: 'int', agg: ag(rs) };
        case 'QS_INTTODECIMAL': rs = A(); return rs[0];
        case 'QS_PARSEINT': case 'QS_PARSEDECIMAL': rs = A(); return { d: `VALUE(${rs[0].d})`, ty: 'num', agg: ag(rs) };
        case 'QS_TOSTRING': rs = A(); if (rs[1]) throw new TranslationGap('toString with a format'); return { d: `CONVERT(${rs[0].d}, STRING)`, ty: 'str', agg: ag(rs) };
        case 'QS_CONTAINS': {
          rs = A(); const ci = String(n.args[2]?.v || '').toUpperCase() === 'CASE_INSENSITIVE';
          return { d: `${ci ? 'CONTAINSSTRING' : 'CONTAINSSTRINGEXACT'}(${rs[0].d}, ${rs[1].d})`, ty: 'bool', agg: ag(rs) };
        }
        case 'QS_LOCATE': rs = A(); return { d: `FIND(${rs[1].d}, ${rs[0].d}, ${rs[2]?.d ?? 1}, 0)`, ty: 'int', agg: ag(rs) };
        case 'QS_DATEDIFF': {
          rs = [E.emit(n.args[0], sc), E.emit(n.args[1], sc)];
          const u = n.args[2] ? unit(2) : 'DAY';
          return { d: `DATEDIFF(${rs[0].d}, ${rs[1].d}, ${u})`, ty: 'int', agg: ag(rs) };
        }
        case 'QS_ADDDATETIME': { const u = unit(1); const k = E.emit(n.args[0], sc); const d = E.emit(n.args[2], sc); return { d: E.dateAdd(u, k.d, d.d), ty: 'date', agg: k.agg || d.agg }; }
        case 'QS_TRUNCDATE': { const u = unit(0); const d = E.emit(n.args[1], sc); return { d: E.trunc(u, d.d), ty: 'date', agg: d.agg }; }
        case 'QS_EXTRACT': {
          const d = E.emit(n.args[1], sc);
          if (String(n.args[0]?.v || '').toUpperCase() === 'WD') return { d: `WEEKDAY(${d.d}, 1)`, ty: 'int', agg: d.agg };   // 1 = Sunday … 7 = Saturday, as QuickSight
          const u = unit(0); return { d: E.part(u, d.d), ty: 'int', agg: d.agg };
        }
        case 'QS_FORMATDATE': {
          // Java-style pattern -> DAX FORMAT pattern (yyyy MM dd HH mm ss MMM pass through; E -> d, a -> AM/PM)
          const d = E.emit(n.args[0], sc); const pat = String(n.args[1]?.v || 'yyyy-MM-dd').replace(/E+/g, (m) => (m.length > 3 ? 'dddd' : 'ddd')).replace(/a/g, 'AM/PM');
          return { d: `FORMAT(${d.d}, ${JSON.stringify(pat)})`, ty: 'str', agg: d.agg };
        }
        case 'QS_PARSEDATE': {
          const sv = E.emit(n.args[0], sc); const pat = String(n.args[1]?.v || 'yyyy-MM-dd');
          E.warn(`parseDate(..., '${pat}') -> DATEVALUE(): the parse follows the Power BI locale, not the pattern`);
          return { d: `DATEVALUE(${sv.d})`, ty: 'date', agg: sv.agg };
        }
        case 'QS_PERCENTILE': case 'QS_PERCENTILECONT': case 'QS_PERCENTILEDISC': {
          const col = E.emit(n.args[0], { ...sc, agg: true }); const pct = E.emit(n.args[1], sc);
          const home = E.ctx?.home || (/'([^']+)'\[/.exec(col.d) || [])[1];
          if (!home) throw new TranslationGap(`${fn.slice(3).toLowerCase()}: no base table`);
          if (fn === 'QS_PERCENTILEDISC') E.warn('percentileDisc -> PERCENTILEX.INC (interpolated); values between rows may differ');
          return { d: `PERCENTILEX.INC('${home}', ${col.d}, ${pct.d} / 100)`, ty: 'num', agg: true };
        }
        case 'QS_SUMOVER': case 'QS_AVGOVER': case 'QS_COUNTOVER': case 'QS_MINOVER': case 'QS_MAXOVER': case 'QS_PERCENTOFTOTAL': {
          // level-aware aggregation: the aggregate re-evaluated over the partition's grain
          // (ALLEXCEPT on the partition columns; the whole visual when the partition is empty)
          const agg = E.emit(n.args[0], sc);
          if (!agg.agg) throw new TranslationGap(`${fn.slice(3).toLowerCase()} needs an aggregated first argument`);
          const parts = (n.args[1]?.items || []).map((x) => E.emit(x, { ...sc, agg: true }).d);   // bare column refs (the partition grain)
          const home = E.ctx?.home || (/'([^']+)'\[/.exec(agg.d) || [])[1];
          if (!home) throw new TranslationGap(`${fn.slice(3).toLowerCase()}: no base table`);
          const level = String(n.args[2]?.v || n.args[1]?.v || '').toUpperCase();
          if (/PRE_FILTER/.test(level)) E.warn(`${fn.slice(3).toLowerCase()}(..., PRE_FILTER) is computed before QuickSight's filters; the DAX honours the visual's filters`);
          const over = parts.length ? `CALCULATE(${agg.d}, ALLEXCEPT('${home}', ${parts.join(', ')}))` : `CALCULATE(${agg.d}, ALLSELECTED('${home}'))`;
          if (fn === 'QS_PERCENTOFTOTAL') return { d: `DIVIDE(${agg.d}, ${over})`, ty: 'num', agg: true };
          return { d: over, ty: agg.ty, agg: true };
        }
        case 'QS_SUMIF': case 'QS_AVGIF': case 'QS_COUNTIF': case 'QS_MINIF': case 'QS_MAXIF': case 'QS_DISTINCT_COUNTIF': case 'QS_DISTINCTCOUNTIF': {
          const base = { QS_SUMIF: 'SUM', QS_AVGIF: 'AVG', QS_COUNTIF: 'COUNT', QS_MINIF: 'MIN', QS_MAXIF: 'MAX', QS_DISTINCT_COUNTIF: 'COUNT_DISTINCT', QS_DISTINCTCOUNTIF: 'COUNT_DISTINCT' }[fn];
          // agg(ifelse(cond, x, NULL)) — aggregates skip NULL
          return E.call({ t: 'call', fn: base, args: [{ t: 'case', whens: [[n.args[1], n.args[0]]], else: null }] }, sc);
        }
        default:
          if (/^QS_(PERCENTOFTOTAL|RUNNING|RANK|DENSERANK|PERCENTILERANK|SUMOVER|AVGOVER|COUNTOVER|MINOVER|MAXOVER|DIFFERENCE|PERCENTDIFFERENCE|LAG|LEAD|PERIODOVERPERIOD|PERIODTODATE|WINDOW)/.test(fn)) throw new TranslationGap(`${fn.slice(3).toLowerCase()} (table calculation / level-aware aggregation) — add a visual calculation or a CALCULATE measure`);
          throw new TranslationGap(`function ${fn.slice(3).toLowerCase()}()`);
      }
    };
  },
});
