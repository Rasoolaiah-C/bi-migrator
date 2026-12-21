// Neutral formula (contracts/neutral-formula.md, parsed by write-powerbi's sqlexpr.mjs) -> warehouse SQL.
//
// The neutral language is already ANSI-style SQL, so this is mostly re-binding: ${Table.Column} becomes
// <alias>.<physical column>, ${param:X} a bound parameter, and each function the dialect spells
// differently goes through sqlgen.mjs (write-streamlit's warehouse dialects). Aggregates and metric
// references are not rendered here: the caller decides at what grain they run (cx.agg / cx.metric).
// Anything a dialect can't express exactly throws TranslationGap, never an approximation.
//
//   const r = render(ast, cx);   // -> { sql, ty, pred }
//   cx = { D, col(name) -> { sql, ty }, metric(name) -> { sql, ty }, agg(node, cx) -> { sql, ty },
//          param(name) -> sql, user(name) -> sql, lookup(valueRef, keyRef, keySql) -> sql }

import { TranslationGap, dateDiff } from '../../../skills/write/write-streamlit/scripts/lib/streamlit/sqlgen.mjs';

export { TranslationGap };

export const AGGS = new Set(['SUM', 'AVG', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'COUNT_DISTINCT', 'COUNTD', 'MEDIAN', 'PERCENTILE',
  'STDDEV', 'STDDEV_SAMP', 'STDEV', 'STDDEV_POP', 'VARIANCE', 'VAR_SAMP', 'VAR_POP']);
const UNITS = new Set(['year', 'quarter', 'month', 'week', 'day', 'hour', 'minute', 'second']);
const gap = (m) => { throw new TranslationGap(m); };

export const isAgg = (n) => n?.t === 'call' && AGGS.has(n.fn);

const unitOf = (n) => {
  const u = n?.t === 'str' ? n.v : n?.t === 'id' ? n.name : null;
  const x = String(u || '').toLowerCase().replace(/s$/, '');
  if (!UNITS.has(x)) gap(`date unit ${u ?? '(expression)'}`);
  return x;
};

// neutral DAYOFWEEK: 0 = Sunday (summary/daxlower.mjs)
function dow(D, e) {
  if (D.name === 'snowflake') return `DAYOFWEEK(${e})`;
  if (D.name === 'postgres' || D.name === 'redshift') return `CAST(EXTRACT(DOW FROM ${e}) AS INTEGER)`;
  if (D.name === 'sqlserver') return `((DATEPART(weekday, ${e}) + @@DATEFIRST - 1) % 7)`;
  if (D.name === 'sqlite') return `CAST(STRFTIME('%w', ${e}) AS INTEGER)`;
  return `(${D.weekday(e)} - 1)`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAYS_FULL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
// names from the month / weekday number: exact on every dialect, whatever the session language
const nameCase = (D, num, names) => `CASE ${num} ${names.map((n, k) => `WHEN ${names.length === 12 ? k + 1 : k} THEN ${D.str(n)}`).join(' ')} END`;

const CAST = {
  NUMBER: 'castFloat', NUMERIC: 'castFloat', DECIMAL: 'castFloat', DOUBLE: 'castFloat', FLOAT: 'castFloat', REAL: 'castFloat',
  INTEGER: 'castInt', INT: 'castInt', BIGINT: 'castInt', SMALLINT: 'castInt',
  TEXT: 'castStr', VARCHAR: 'castStr', STRING: 'castStr', CHAR: 'castStr', NVARCHAR: 'castStr',
  DATE: 'castDate', TIMESTAMP: 'castTs', DATETIME: 'castTs', TIMESTAMP_NTZ: 'castTs',
};
const CAST_TY = { castFloat: 'num', castInt: 'int', castStr: 'str', castDate: 'date', castTs: 'ts' };

export function render(n, cx) {
  const { D } = cx;
  const R = (x) => render(x, cx);
  // a predicate where a value is needed (SQL Server has no boolean values) and the other way round
  const val = (r) => (r.pred && !D.hasBool ? D.boolValue(r.sql) : r.sql);
  const cond = (r) => (r.pred ? r.sql : r.ty === 'bool' && !D.hasBool ? D.boolCond(r.sql) : r.sql);
  switch (n.t) {
    case 'num': return { sql: String(n.v), ty: Number.isInteger(Number(n.v)) ? 'int' : 'num' };
    case 'str': return { sql: D.str(n.v), ty: 'str' };
    case 'null': return { sql: 'NULL', ty: null };
    case 'bool': return D.hasBool ? { sql: n.v ? 'TRUE' : 'FALSE', ty: 'bool' } : { sql: n.v ? '(1 = 1)' : '(1 = 0)', ty: 'bool', pred: true };
    case 'paren': { const r = R(n.a); return { ...r, sql: `(${r.sql})` }; }
    case 'ref': return ref(n.name, cx);
    case 'id': case 'col': gap(`bare name ${n.name} (neutral formulas reference fields as \${Table.Column})`); break;
    case 'interval': gap('INTERVAL arithmetic (use DATEADD)'); break;
    case 'un': {
      const a = R(n.a);
      if (n.op === 'NOT') return { sql: `NOT (${cond(a)})`, ty: 'bool', pred: true };
      return { sql: `-(${a.sql})`, ty: a.ty };
    }
    case 'bin': {
      const a = R(n.a); const b = R(n.b);
      switch (n.op) {
        case 'AND': case 'OR': return { sql: `(${cond(a)} ${n.op} ${cond(b)})`, ty: 'bool', pred: true };
        case '=': case '<>': case '<': case '<=': case '>': case '>=': return { sql: `${val(a)} ${n.op} ${val(b)}`, ty: 'bool', pred: true };
        // SQL division, made divide-by-zero safe and never integer division
        case '/': return { sql: `(${D.castFloat(a.sql)} / NULLIF(${b.sql}, 0))`, ty: 'num' };
        case '%': return { sql: D.mod(a.sql, b.sql), ty: a.ty };
        case '||': return { sql: D.concat([a.sql, b.sql]), ty: 'str' };
        case '+': case '-': case '*': {
          // date +/- n days
          if ((a.ty === 'date' || a.ty === 'ts') && (n.op === '+' || n.op === '-') && (b.ty === 'int' || b.ty === 'num')) return { sql: D.dateAdd('day', n.op === '-' ? `-(${b.sql})` : b.sql, a.sql), ty: a.ty };
          return { sql: `${a.sql} ${n.op} ${b.sql}`, ty: a.ty === 'int' && b.ty === 'int' ? 'int' : 'num' };
        }
        default: gap(`operator ${n.op}`);
      }
      break;
    }
    case 'isnull': { const a = R(n.a); return { sql: `${val(a)} IS ${n.not ? 'NOT ' : ''}NULL`, ty: 'bool', pred: true }; }
    case 'distinctfrom': { const a = R(n.a); const b = R(n.b); const eq = D.nullSafeEq(val(a), val(b)); return { sql: n.not ? eq : `NOT (${eq})`, ty: 'bool', pred: true }; }
    case 'in': { const a = R(n.a); return { sql: `${val(a)} ${n.not ? 'NOT ' : ''}IN (${n.list.map((x) => val(R(x))).join(', ')})`, ty: 'bool', pred: true }; }
    case 'between': { const a = R(n.a); return { sql: `${val(a)} ${n.not ? 'NOT ' : ''}BETWEEN ${val(R(n.lo))} AND ${val(R(n.hi))}`, ty: 'bool', pred: true }; }
    case 'like': {
      const a = R(n.a); const p = R(n.pat);
      return { sql: n.ci ? `LOWER(${a.sql}) ${n.not ? 'NOT ' : ''}LIKE LOWER(${p.sql})` : `${a.sql} ${n.not ? 'NOT ' : ''}LIKE ${p.sql}`, ty: 'bool', pred: true };
    }
    case 'case': {
      const subj = n.subject ? val(R(n.subject)) : null;
      const parts = []; let ty = null;
      for (const [w, t] of n.whens) { const tr = R(t); ty ||= tr.ty; parts.push(`WHEN ${subj ? val(R(w)) : cond(R(w))} THEN ${val(tr)}`); }
      if (n.else) { const e = R(n.else); ty ||= e.ty; parts.push(`ELSE ${val(e)}`); }
      return { sql: `CASE ${subj ? `${subj} ` : ''}${parts.join(' ')} END`, ty };
    }
    case 'cast': {
      const a = R(n.a); const f = CAST[n.type];
      if (n.type === 'BOOLEAN' || n.type === 'BOOL') return { sql: D.hasBool ? `CAST(${val(a)} AS BOOLEAN)` : val(a), ty: 'bool' };
      if (!f) gap(`CAST to ${n.type}`);
      return { sql: D[f](val(a)), ty: CAST_TY[f] };
    }
    case 'call': return call(n, cx);
    default: gap(`expression ${n.t}`);
  }
  return null;
}

function ref(name, cx) {
  if (name.startsWith('param:')) { const p = cx.param(name.slice(6)); return typeof p === 'string' ? { sql: p, ty: 'num' } : p; }
  if (name.startsWith('metric:')) { if (!cx.metric) gap(`metric ${name.slice(7)} in a row-level formula`); return cx.metric(name.slice(7)); }
  if (name.startsWith('user:')) { if (!cx.user) gap(`${name} (the signed-in user) outside a security rule`); return cx.user(name.slice(5)); }
  return cx.col(name);
}

function call(n, cx) {
  const { D } = cx;
  const fn = n.fn;
  if (AGGS.has(fn)) { if (!cx.agg) gap(`aggregate ${fn}() in a row-level formula`); return cx.agg(n, cx); }
  const A = () => n.args.map((x) => render(x, cx));
  const need = (k) => { if (n.args.length < k) gap(`${fn}() needs ${k} argument(s)`); };
  const v = (r) => (r.pred && !D.hasBool ? D.boolValue(r.sql) : r.sql);
  const c = (r) => (r.pred ? r.sql : r.ty === 'bool' && !D.hasBool ? D.boolCond(r.sql) : r.sql);
  let rs;
  switch (fn) {
    case 'COALESCE': case 'IFNULL': case 'NVL': rs = A(); return { sql: `COALESCE(${rs.map(v).join(', ')})`, ty: rs.find((r) => r.ty)?.ty || null };
    case 'NULLIF': need(2); rs = A(); return { sql: `NULLIF(${v(rs[0])}, ${v(rs[1])})`, ty: rs[0].ty };
    case 'ZEROIFNULL': need(1); rs = A(); return { sql: `COALESCE(${rs[0].sql}, 0)`, ty: rs[0].ty || 'num' };
    case 'NULLIFZERO': need(1); rs = A(); return { sql: `NULLIF(${rs[0].sql}, 0)`, ty: rs[0].ty || 'num' };
    case 'IFF': case 'IF': case 'IIF': need(2); rs = A(); return { sql: `CASE WHEN ${c(rs[0])} THEN ${v(rs[1])}${rs[2] ? ` ELSE ${v(rs[2])}` : ''} END`, ty: rs[1].ty || rs[2]?.ty || null };
    case 'ABS': case 'SIGN': need(1); rs = A(); return { sql: `${fn}(${rs[0].sql})`, ty: rs[0].ty };
    case 'SQRT': case 'EXP': case 'LN': need(1); rs = A(); return { sql: `${fn}(${rs[0].sql})`, ty: 'num' };
    case 'LOG10': need(1); rs = A(); return { sql: D.log(rs[0].sql), ty: 'num' };
    case 'LOG': rs = A(); return rs.length === 1 ? { sql: D.name === 'postgres' || D.name === 'redshift' ? `LOG(${rs[0].sql})` : `LN(${rs[0].sql})`, ty: 'num' } : { sql: D.log(rs[1].sql, rs[0].sql), ty: 'num' }; // neutral LOG(base, x)
    case 'POWER': case 'POW': need(2); rs = A(); return { sql: `POWER(${rs[0].sql}, ${rs[1].sql})`, ty: 'num' };
    case 'ROUND': need(1); rs = A(); return { sql: D.name === 'sqlserver' || rs[1] ? `ROUND(${rs[0].sql}, ${rs[1]?.sql ?? 0})` : `ROUND(${rs[0].sql})`, ty: rs[1] ? 'num' : 'int' };
    case 'TRUNC': case 'TRUNCATE':
      need(1); if (n.args[1]) gap(`${fn} with digits`); rs = A(); return { sql: D.trunc(rs[0].sql), ty: 'int' };
    case 'FLOOR': need(1); rs = A(); if (D.name === 'sqlite') return { sql: `CAST((CASE WHEN ${rs[0].sql} < CAST(${rs[0].sql} AS INTEGER) THEN CAST(${rs[0].sql} AS INTEGER) - 1 ELSE CAST(${rs[0].sql} AS INTEGER) END) AS INTEGER)`, ty: 'int' }; return { sql: `FLOOR(${rs[0].sql})`, ty: 'int' };
    case 'CEIL': case 'CEILING': need(1); rs = A(); if (D.name === 'sqlite') return { sql: `CAST((CASE WHEN ${rs[0].sql} > CAST(${rs[0].sql} AS INTEGER) THEN CAST(${rs[0].sql} AS INTEGER) + 1 ELSE CAST(${rs[0].sql} AS INTEGER) END) AS INTEGER)`, ty: 'int' }; return { sql: `${D.name === 'sqlserver' ? 'CEILING' : 'CEIL'}(${rs[0].sql})`, ty: 'int' };
    case 'MOD': need(2); rs = A(); return { sql: D.mod(rs[0].sql, rs[1].sql), ty: rs[0].ty };
    case 'GREATEST': case 'LEAST': rs = A(); if (D.name === 'sqlite') return { sql: `${fn === 'GREATEST' ? 'MAX' : 'MIN'}(${rs.map(v).join(', ')})`, ty: rs[0].ty }; return { sql: `${fn}(${rs.map(v).join(', ')})`, ty: rs[0].ty };
    case 'UPPER': case 'LOWER': need(1); rs = A(); return { sql: `${fn}(${rs[0].sql})`, ty: 'str' };
    case 'TRIM': case 'BTRIM': need(1); if (n.args[1]) gap('TRIM with characters'); rs = A(); return { sql: D.name === 'sqlserver' ? `LTRIM(RTRIM(${rs[0].sql}))` : `TRIM(${rs[0].sql})`, ty: 'str' };
    case 'LTRIM': case 'RTRIM': need(1); rs = A(); return { sql: `${fn}(${rs[0].sql})`, ty: 'str' };
    case 'LENGTH': case 'LEN': case 'CHAR_LENGTH': need(1); rs = A(); return { sql: D.len(rs[0].sql), ty: 'int' };
    case 'LEFT': need(2); rs = A(); return { sql: D.left(rs[0].sql, rs[1].sql), ty: 'str' };
    case 'RIGHT': need(2); rs = A(); return { sql: D.right(rs[0].sql, rs[1].sql), ty: 'str' };
    case 'SUBSTR': case 'SUBSTRING': case 'MID': need(2); rs = A(); return { sql: D.substr(rs[0].sql, rs[1].sql, rs[2]?.sql), ty: 'str' };
    case 'REPLACE': need(3); rs = A(); return { sql: `REPLACE(${rs[0].sql}, ${rs[1].sql}, ${rs[2].sql})`, ty: 'str' };
    case 'CONCAT': rs = A(); return { sql: D.concat(rs.map(v)), ty: 'str' };
    case 'CONTAINS': need(2); rs = A(); return { sql: `${D.position(rs[1].sql, rs[0].sql)} > 0`, ty: 'bool', pred: true };
    case 'STARTSWITH': need(2); rs = A(); return { sql: `${D.left(rs[0].sql, D.len(rs[1].sql))} = ${rs[1].sql}`, ty: 'bool', pred: true };
    case 'ENDSWITH': need(2); rs = A(); return { sql: `${D.right(rs[0].sql, D.len(rs[1].sql))} = ${rs[1].sql}`, ty: 'bool', pred: true };
    case 'POSITION': need(2); rs = A(); return { sql: D.position(rs[0].sql, rs[1].sql), ty: 'int' };
    case 'STRPOS': case 'INSTR': need(2); rs = A(); return { sql: D.position(rs[1].sql, rs[0].sql), ty: 'int' };
    case 'SPLIT_PART': need(3); rs = A(); return { sql: D.splitPart(rs[0].sql, rs[1].sql, rs[2].sql), ty: 'str' };
    case 'CURRENT_DATE': case 'TODAY': return { sql: D.today(), ty: 'date' };
    case 'CURRENT_TIMESTAMP': case 'NOW': case 'GETDATE': case 'SYSDATE': case 'SYSTIMESTAMP': return { sql: D.now(), ty: 'ts' };
    case 'YEAR': case 'QUARTER': case 'MONTH': case 'WEEK': case 'DAY': case 'HOUR': case 'MINUTE': case 'SECOND':
      need(1); rs = A(); return { sql: D.extract(fn.toLowerCase(), rs[0].sql), ty: 'int' };
    case 'DAYOFWEEK': case 'DOW': need(1); rs = A(); return { sql: dow(D, rs[0].sql), ty: 'int' };
    case 'EXTRACT': case 'DATE_PART': {
      need(2); const u = String(n.args[0].v || n.args[0].name || '').toUpperCase(); const d = render(n.args[1], cx);
      if (u === 'DOW' || u === 'DAYOFWEEK') return { sql: dow(D, d.sql), ty: 'int' };
      return { sql: D.extract(unitOf({ t: 'str', v: u }), d.sql), ty: 'int' };
    }
    case 'DATE_TRUNC': case 'DATETRUNC': { need(2); const d = render(n.args[1], cx); return { sql: D.dateTrunc(unitOf(n.args[0]), d.sql), ty: d.ty === 'ts' ? 'ts' : 'date' }; }
    case 'DATEADD': case 'DATE_ADD': case 'TIMESTAMPADD': { need(3); const k = render(n.args[1], cx); const d = render(n.args[2], cx); return { sql: D.dateAdd(unitOf(n.args[0]), k.sql, d.sql), ty: d.ty === 'ts' ? 'ts' : 'date' }; }
    case 'DATEDIFF': case 'DATE_DIFF': { need(3); const a = render(n.args[1], cx); const b = render(n.args[2], cx); return { sql: dateDiff(D, unitOf(n.args[0]), a.sql, b.sql), ty: 'int' }; }
    case 'DATE': case 'TO_DATE':
      rs = A();
      if (rs.length === 3) return { sql: D.makeDate(rs[0].sql, rs[1].sql, rs[2].sql), ty: 'date' };
      if (rs.length > 1) gap(`${fn} with a format string`);
      return { sql: D.castDate(rs[0].sql), ty: 'date' };
    case 'MONTHNAME': need(1); rs = A(); return { sql: nameCase(D, D.extract('month', rs[0].sql), MONTHS), ty: 'str' };
    case 'MONTHNAME_FULL': need(1); rs = A(); return { sql: nameCase(D, D.extract('month', rs[0].sql), MONTHS_FULL), ty: 'str' };
    case 'DAYNAME': need(1); rs = A(); return { sql: nameCase(D, dow(D, rs[0].sql), DAYS), ty: 'str' };
    case 'DAYNAME_FULL': need(1); rs = A(); return { sql: nameCase(D, dow(D, rs[0].sql), DAYS_FULL), ty: 'str' };
    case 'LOOKUP': {
      need(3);
      if (n.args[0].t !== 'ref' || n.args[1].t !== 'ref') gap('LOOKUP of an expression');
      if (!cx.lookup) gap('LOOKUP here');
      const key = render(n.args[2], cx); const dflt = n.args[3] ? render(n.args[3], cx) : null;
      const q = cx.lookup(n.args[0].name, n.args[1].name, key.sql);
      return { sql: dflt ? `COALESCE(${q.sql}, ${dflt.sql})` : q.sql, ty: q.ty };
    }
    default: gap(`function ${fn}()`);
  }
  return null;
}

// aggregate call -> SQL over its (already rendered) argument
export function aggSql(D, n, arg, p) {
  switch (n.fn) {
    case 'PERCENTILE': if (p === undefined) gap('PERCENTILE without a fraction'); return D.percentile(arg, p);
    case 'SUM': return `SUM(${arg})`;
    case 'AVG': case 'AVERAGE': return `AVG(${D.castFloat(arg)})`;
    case 'MIN': return `MIN(${arg})`;
    case 'MAX': return `MAX(${arg})`;
    case 'COUNT': return n.star || arg === null ? 'COUNT(*)' : n.distinct ? `COUNT(DISTINCT ${arg})` : `COUNT(${arg})`;
    case 'COUNT_DISTINCT': case 'COUNTD': return `COUNT(DISTINCT ${arg})`;
    case 'MEDIAN': return D.median(arg);
    case 'STDDEV': case 'STDDEV_SAMP': case 'STDEV': return D.stdev(arg);
    case 'STDDEV_POP': return D.stdevp(arg);
    case 'VARIANCE': case 'VAR_SAMP': return D.variance(arg);
    case 'VAR_POP': return D.variancep(arg);
    default: gap(`aggregate ${n.fn}`);
  }
  return null;
}

// COUNT(1) / COUNT(*) count rows: no argument to render
export const countsRows = (n) => n.fn === 'COUNT' && (n.star || !n.args.length || (n.args.length === 1 && n.args[0].t === 'num'));
