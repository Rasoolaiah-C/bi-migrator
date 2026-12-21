// LookML `sql:` text -> neutral formula AST (core/neutral.mjs), with no target in between.
//
//   const ast = lowerSql(text, ctx);
//   ctx = {
//     dialect,                         // the connection's class: snowflake, postgres, bigquery, ...
//     mode: 'row' | 'measure',         // aggregates are allowed only in a measure
//     ref(name, hint),                 // ${name} / ${view.name} -> neutral node (throws Residue)
//     tableCol(column, quoted, hint),  // ${TABLE}.COLUMN -> neutral node
//   }
//
// The SQL is parsed with the hub's own expression parser (write-powerbi/.../sqlexpr.mjs parseSql, the parser the
// neutral language is defined by), then every node is mapped to the neutral language. Warehouse functions that
// differ from the neutral ones are rewritten by dialect (NVL / IFF / DAYOFWEEKISO / BigQuery DATE_TRUNC order ...).
// Anything without an exact neutral form throws Residue: never approximated.

import { parseSql } from '../../../write/write-powerbi/scripts/lib/powerbi/sqlexpr.mjs';
import { N, Residue } from '../../core/neutral.mjs';

const REF = /^\$\{([^}]+)\}/;
const UNIT = { YEAR: 'year', YEARS: 'year', YY: 'year', YYYY: 'year', QUARTER: 'quarter', QUARTERS: 'quarter', QQ: 'quarter', MONTH: 'month', MONTHS: 'month', MM: 'month', MON: 'month', WEEK: 'week', WEEKS: 'week', WK: 'week', DAY: 'day', DAYS: 'day', DD: 'day', D: 'day', HOUR: 'hour', HOURS: 'hour', HH: 'hour', MINUTE: 'minute', MINUTES: 'minute', MI: 'minute', SECOND: 'second', SECONDS: 'second', SS: 'second' };
const AGG = { SUM: 'SUM', AVG: 'AVG', AVERAGE: 'AVG', MIN: 'MIN', MAX: 'MAX', MEDIAN: 'MEDIAN', STDDEV: 'STDDEV', STDDEV_SAMP: 'STDDEV', STDEV: 'STDDEV', STDDEV_POP: 'STDDEV_POP', VARIANCE: 'VARIANCE', VAR_SAMP: 'VARIANCE', VAR_POP: 'VAR_POP' };
const SAME = new Set(['COALESCE', 'NULLIF', 'ZEROIFNULL', 'NULLIFZERO', 'ABS', 'ROUND', 'FLOOR', 'MOD', 'POWER', 'SQRT', 'EXP', 'LN', 'LOG10', 'SIGN', 'GREATEST', 'LEAST',
  'UPPER', 'LOWER', 'TRIM', 'LENGTH', 'LEFT', 'RIGHT', 'REPLACE', 'CONCAT', 'SPLIT_PART', 'CONTAINS', 'STARTSWITH', 'ENDSWITH', 'YEAR', 'QUARTER', 'MONTH', 'DAY', 'HOUR', 'MINUTE']);
const RENAME = { CEILING: 'CEIL', CEIL: 'CEIL', SUBSTRING: 'SUBSTR', SUBSTR: 'SUBSTR', LEN: 'LENGTH', CHAR_LENGTH: 'LENGTH', CHARACTER_LENGTH: 'LENGTH', POW: 'POWER', DAYOFMONTH: 'DAY' };
const NOW_DATE = new Set(['CURRENT_DATE', 'TODAY', 'CURDATE']);
const NOW_TS = new Set(['CURRENT_TIMESTAMP', 'GETDATE', 'NOW', 'SYSDATE', 'SYSTIMESTAMP', 'LOCALTIMESTAMP', 'GETUTCDATE']);
const DATE_FNS = new Set(['DATE_TRUNC', 'DATEADD', 'DATEDIFF', 'YEAR', 'QUARTER', 'MONTH', 'DAY', 'HOUR', 'MINUTE', 'DAYOFWEEK', 'DAYOFWEEKISO', 'EXTRACT', 'DATE_PART', 'TO_DATE']);
const NUM_FNS = new Set(['SUM', 'AVG', 'AVERAGE', 'MEDIAN', 'STDDEV', 'ABS', 'ROUND', 'FLOOR', 'CEIL', 'CEILING', 'MOD', 'POWER', 'SQRT', 'ZEROIFNULL', 'NULLIFZERO', 'SIGN']);
const TYPE = { VARCHAR: 'TEXT', STRING: 'TEXT', TEXT: 'TEXT', CHAR: 'TEXT', NVARCHAR: 'TEXT', NCHAR: 'TEXT', CHARACTER: 'TEXT',
  INT: 'INTEGER', INTEGER: 'INTEGER', BIGINT: 'INTEGER', SMALLINT: 'INTEGER', TINYINT: 'INTEGER', INT64: 'INTEGER',
  NUMBER: 'NUMBER', NUMERIC: 'NUMBER', DECIMAL: 'NUMBER', FLOAT: 'NUMBER', FLOAT64: 'NUMBER', DOUBLE: 'NUMBER', REAL: 'NUMBER',
  DATE: 'DATE', TIMESTAMP: 'TIMESTAMP', TIMESTAMP_NTZ: 'TIMESTAMP', TIMESTAMP_LTZ: 'TIMESTAMP', TIMESTAMP_TZ: 'TIMESTAMP', DATETIME: 'TIMESTAMP', BOOLEAN: 'BOOLEAN', BOOL: 'BOOLEAN' };

export function lowerSql(text, ctx) {
  let ast;
  try { ast = parseSql(String(text), { refs: [REF] }); } catch (e) { throw new Residue(`the SQL doesn't parse as an expression (${e.message})`); }
  return new Lower(ctx).e(ast);
}

// ${a} / NULLIF(${b}, 0)  ->  ${a} / ${b}: the neutral `/` is divide-by-zero safe (NULL), which is what NULLIF gives
const nullifZero = (n) => n.t === 'call' && n.fn === 'NULLIF' && n.args.length === 2 && n.args[1].t === 'num' && n.args[1].v === 0;

class Lower {
  constructor(ctx) { this.ctx = ctx; this.dialect = String(ctx.dialect || '').toLowerCase(); }

  e(n, hint) {
    switch (n.t) {
      case 'num': return N.num(n.v);
      case 'str': return N.str(n.v);
      case 'null': return N.null();
      case 'bool': return N.bool(n.v);
      case 'paren': return this.e(n.a, hint);
      case 'ref':
        if (n.name === 'TABLE') throw new Residue('${TABLE} is used without a column');
        return this.ctx.ref(n.name, hint);
      case 'col':
        if (n.of.t === 'ref' && n.of.name === 'TABLE') return this.ctx.tableCol(n.name, n.quoted, hint);
        throw new Residue(`qualified column ${n.of.name || '?'}.${n.name} (only \${TABLE}.column and \${field} references can be bound)`);
      case 'id': throw new Residue(`bare identifier ${n.name} (not a \${...} reference)`);
      case 'bin': return this.bin(n, hint);
      case 'un': return n.op === 'NOT' ? N.not(this.e(n.a)) : N.neg(this.e(n.a, 'number'));
      case 'isnull': return N.isnull(this.e(n.a), n.not);
      case 'in': { const lit = n.list.find((x) => x.t === 'num' || x.t === 'str'); const h = lit ? (lit.t === 'num' ? 'number' : 'text') : undefined; return N.in(this.e(n.a, h), n.list.map((x) => this.e(x, h)), n.not); }
      case 'between': {
        const a = this.e(n.a, hint); const r = N.bin('AND', N.bin('>=', a, this.e(n.lo)), N.bin('<=', a, this.e(n.hi)));
        return n.not ? N.not(r) : r;
      }
      case 'like': {
        const a = this.e(n.a, 'text'); const p = this.e(n.pat, 'text');
        return n.ci ? N.like(N.call('LOWER', [a]), N.call('LOWER', [p]), n.not) : N.like(a, p, n.not);
      }
      case 'cast': {
        const t = TYPE[String(n.type).replace(/\(.*$/, '').toUpperCase()];
        if (!t) throw new Residue(`cast to ${n.type}`);
        return N.cast(this.e(n.a, t === 'TEXT' ? undefined : t.toLowerCase()), t);
      }
      case 'case': return N.case(n.whens.map(([c, v]) => [this.e(c), this.e(v, hint)]), n.else ? this.e(n.else, hint) : null, n.subject ? this.e(n.subject) : null);
      case 'call': return this.call(n, hint);
      case 'interval': throw new Residue('INTERVAL arithmetic');
      case 'distinctfrom': throw new Residue('IS DISTINCT FROM');
      default: throw new Residue(`SQL construct ${n.t}`);
    }
  }

  bin(n, hint) {
    const op = n.op;
    if (op === '%') return N.call('MOD', [this.e(n.a, 'number'), this.e(n.b, 'number')]);
    if (['+', '-', '*', '/'].includes(op)) {
      const r = op === '/' && nullifZero(n.b.t === 'paren' ? n.b.a : n.b) ? (n.b.t === 'paren' ? n.b.a : n.b).args[0] : n.b;
      return N.bin(op, this.e(n.a, 'number'), this.e(r, 'number'));
    }
    if (op === '||') return N.bin('||', this.e(n.a, 'text'), this.e(n.b, 'text'));
    if (['=', '<>', '<', '<=', '>', '>='].includes(op)) {
      // the literal side tells the column's type
      const lit = [n.a, n.b].find((x) => x.t === 'num' || x.t === 'str');
      const h = lit ? (lit.t === 'num' ? 'number' : 'text') : undefined;
      return N.bin(op, this.e(n.a, h), this.e(n.b, h));
    }
    if (op === 'AND' || op === 'OR') return N.bin(op, this.e(n.a), this.e(n.b));
    throw new Residue(`operator ${op}`);
  }

  unit(x) {
    const raw = x?.t === 'str' ? x.v : x?.t === 'id' ? x.name : x?.t === 'ref' ? null : null;
    const u = raw && UNIT[String(raw).toUpperCase()];
    if (!u) throw new Residue(`date unit ${raw ?? '?'}`);
    return u;
  }

  call(n, hint) {
    const fn = n.fn;
    const D = this.dialect;
    const args = n.args;
    const A = (i, h) => this.e(args[i], h);
    const want = (k) => { if (args.length !== k) throw new Residue(`${fn} with ${args.length} argument(s)`); };
    const aggOk = () => { if (this.ctx.mode !== 'measure') throw new Residue(`aggregate ${fn}() inside a row-level expression`); };
    if (fn === 'COUNT') {
      aggOk();
      if (n.star || (args.length === 1 && args[0].t === 'num')) return N.call('COUNT', [N.num(1)]);
      want(1);
      return n.distinct ? N.call('COUNT_DISTINCT', [A(0)]) : N.call('COUNT', [A(0)]);
    }
    if (fn === 'COUNT_DISTINCT' || fn === 'COUNTD') { aggOk(); want(1); return N.call('COUNT_DISTINCT', [A(0)]); }
    if (AGG[fn]) {
      aggOk(); want(1);
      if (n.distinct) throw new Residue(`${fn}(DISTINCT ...)`);
      return N.call(AGG[fn], [A(0, ['MIN', 'MAX'].includes(fn) ? hint : 'number')]);
    }
    if (NOW_DATE.has(fn)) { if (args.length) throw new Residue(`${fn} with arguments`); return N.call('CURRENT_DATE', []); }
    if (NOW_TS.has(fn)) { if (args.length) throw new Residue(`${fn} with arguments`); return N.call('CURRENT_TIMESTAMP', []); }
    if (SAME.has(fn)) return N.call(fn, args.map((x, i) => this.e(x, NUM_FNS.has(fn) ? 'number' : ['YEAR', 'QUARTER', 'MONTH', 'DAY', 'HOUR', 'MINUTE'].includes(fn) ? 'date' : (fn === 'COALESCE' || fn === 'NULLIF' || fn === 'GREATEST' || fn === 'LEAST') ? hint : i === 0 && ['UPPER', 'LOWER', 'TRIM', 'LENGTH', 'LEFT', 'RIGHT', 'REPLACE', 'SPLIT_PART', 'CONTAINS', 'STARTSWITH', 'ENDSWITH'].includes(fn) ? 'text' : undefined)));
    if (RENAME[fn]) return N.call(RENAME[fn], args.map((x) => this.e(x, ['CEIL', 'POWER'].includes(RENAME[fn]) ? 'number' : undefined)));
    if (fn === 'TRUNC' || fn === 'TRUNCATE') {
      // Snowflake / Oracle TRUNC(date, 'MONTH') is a date truncation; TRUNC(x [, n]) a number one
      if (args.length === 2 && args[1].t === 'str' && UNIT[String(args[1].v).toUpperCase()]) return N.call('DATE_TRUNC', [N.str(this.unit(args[1])), A(0, 'date')]);
      return N.call('TRUNC', args.map((x) => this.e(x, 'number')));
    }
    if (fn === 'NVL' || fn === 'IFNULL' || (fn === 'ISNULL' && args.length === 2)) { want(2); return N.call('COALESCE', [A(0, hint), A(1, hint)]); }
    if (fn === 'NVL2') { want(3); return N.case([[N.isnull(A(0), true), A(1, hint)]], A(2, hint)); }
    if (fn === 'IFF' || fn === 'IF') { want(3); return N.case([[A(0), A(1, hint)]], A(2, hint)); }
    if (fn === 'DATE_TRUNC') {
      want(2);
      if (args[0].t === 'str') return N.call('DATE_TRUNC', [N.str(this.unit(args[0])), A(1, 'date')]);
      if (D === 'bigquery' && args[1].t === 'id') return N.call('DATE_TRUNC', [N.str(this.unit(args[1])), A(0, 'date')]);
      throw new Residue('DATE_TRUNC arguments');
    }
    if (fn === 'DATEADD' || fn === 'TIMESTAMPADD') { want(3); return N.call('DATEADD', [N.str(this.unit(args[0])), A(1, 'number'), A(2, 'date')]); }
    if (fn === 'DATEDIFF' || fn === 'TIMESTAMPDIFF') {
      if (args.length === 3) {
        if (['snowflake', 'sqlserver', 'redshift', 'databricks', 'mssql', 'synapse', 'azure-sql', ''].includes(D) || fn === 'TIMESTAMPDIFF') return N.call('DATEDIFF', [N.str(this.unit(args[0])), A(1, 'date'), A(2, 'date')]);
        throw new Residue(`DATEDIFF(unit, a, b) on ${D}`);
      }
      // MySQL / Spark DATEDIFF(end, start): whole days
      if (args.length === 2 && ['mysql', 'databricks', 'spark', 'hive'].includes(D)) return N.call('DATEDIFF', [N.str('day'), A(1, 'date'), A(0, 'date')]);
      throw new Residue(`DATEDIFF with ${args.length} arguments on ${D || 'this warehouse'}`);
    }
    if (fn === 'DATE_DIFF' && D === 'bigquery') { want(3); return N.call('DATEDIFF', [N.str(this.unit(args[2])), A(1, 'date'), A(0, 'date')]); }
    if (fn === 'DAYOFWEEK') {
      want(1);
      // neutral DAYOFWEEK: 0 = Sunday. Snowflake (default WEEK_START) 0 = Sunday; MySQL / Spark / BigQuery 1 = Sunday
      if (D === 'snowflake') return N.call('DAYOFWEEK', [A(0, 'date')]);
      if (['mysql', 'databricks', 'spark', 'bigquery'].includes(D)) return N.bin('+', N.call('DAYOFWEEK', [A(0, 'date')]), N.num(1));
      throw new Residue(`DAYOFWEEK on ${D || 'an unknown warehouse'}`);
    }
    if (fn === 'DAYOFWEEKISO') { want(1); return this.isoDow(A(0, 'date')); }
    if (fn === 'EXTRACT' || fn === 'DATE_PART') {
      want(2);
      const part = String(args[0].t === 'str' ? args[0].v : args[0].name || '').toUpperCase();
      const d = A(1, 'date');
      if (['YEAR', 'QUARTER', 'MONTH', 'DAY', 'HOUR', 'MINUTE'].includes(part)) return N.call(part, [d]);
      if (part === 'DOW' && ['postgres', 'redshift', 'snowflake'].includes(D)) return N.call('DAYOFWEEK', [d]);
      if (part === 'ISODOW' && ['postgres', 'snowflake'].includes(D)) return this.isoDow(d);
      if (part === 'DAYOFWEEK' && D === 'bigquery') return N.bin('+', N.call('DAYOFWEEK', [d]), N.num(1));
      throw new Residue(`EXTRACT(${part}) on ${D || 'this warehouse'}`);
    }
    if ((fn === 'TO_DATE' || fn === 'DATE') && args.length === 1) return N.cast(A(0, 'date'), 'DATE');
    if (fn === 'TO_TIMESTAMP' && args.length === 1) return N.cast(A(0, 'date'), 'TIMESTAMP');
    if (fn === 'TO_VARCHAR' && args.length === 1) return N.cast(A(0), 'TEXT');
    if (fn === 'TO_NUMBER' && args.length === 1) return N.cast(A(0, 'text'), 'NUMBER');
    throw new Residue(`${fn}() has no neutral form`);
  }

  // ISO day of week, 1 = Monday ... 7 = Sunday, from the neutral DAYOFWEEK (0 = Sunday)
  isoDow(d) { return N.bin('+', N.call('MOD', [N.bin('+', N.call('DAYOFWEEK', [d]), N.num(6)), N.num(7)]), N.num(1)); }
}

export { DATE_FNS };
