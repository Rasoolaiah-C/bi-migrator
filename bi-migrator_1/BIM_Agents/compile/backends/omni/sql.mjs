// Neutral formula AST (write-powerbi/scripts/lib/powerbi/sqlexpr.mjs parseSql) -> warehouse SQL for Omni.
//
// Omni dimensions and measures are SQL run on the warehouse the summary's data sources point at, so the
// neutral formula becomes SQL in that warehouse's dialect. The neutral language is the compiler's canonical
// form (Snowflake-style function names and semantics: DATE_TRUNC('unit', d), DATEADD('unit', n, d),
// DATEDIFF('unit', a, b) counting unit boundaries, DAYOFWEEK 0 = Sunday, weeks start on Monday, DATE(y, m, d)),
// so every function is rendered with those semantics in each dialect. A construct with no exact form in the
// dialect throws TranslationGap: the caller builds a placeholder and reports it, never an approximation.
//
//   const S = new OmniSql('snowflake', { ref: (name) => '${view.field}', typeOf: (name) => 'date', lookup });
//   S.row(ast)            row-level SQL (dimensions, aggregate arguments, filter conditions)
//   S.aggregate(fn, sql)  the SQL aggregate for a custom (non aggregate_type) Omni measure
//   S.warnings            notes about semantics the caller should surface

import { TranslationGap } from '../../../write/write-powerbi/scripts/lib/powerbi/sqlexpr.mjs';

export { TranslationGap };

export const AGG_FNS = new Set(['SUM', 'AVG', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'COUNT_DISTINCT', 'COUNTD', 'MEDIAN', 'STDDEV', 'STDDEV_SAMP', 'STDEV', 'STDDEV_POP', 'VARIANCE', 'VAR_SAMP', 'VAR_POP', 'PERCENTILE', 'APPROX_COUNT_DISTINCT', 'ANY_VALUE', 'COUNTIF', 'SUMIF']);

const FAMILY = { snowflake: 'snowflake', postgres: 'postgres', postgresql: 'postgres', redshift: 'redshift', databricks: 'databricks', spark: 'databricks', bigquery: 'bigquery', sqlserver: 'sqlserver', 'azure-sql': 'sqlserver', synapse: 'sqlserver', mssql: 'sqlserver', mysql: 'mysql', oracle: 'oracle' };
export const dialectOf = (t) => FAMILY[String(t || '').toLowerCase()] || 'snowflake';

const QUOTE = {
  dq: (c) => `"${String(c).replace(/"/g, '""')}"`,
  bt: (c) => `\`${String(c).replace(/`/g, '``')}\``,
  br: (c) => `[${String(c).replace(/]/g, ']]')}]`,
};
export const quoteIdent = (dialect, c) => (['databricks', 'bigquery', 'mysql'].includes(dialect) ? QUOTE.bt : dialect === 'sqlserver' ? QUOTE.br : QUOTE.dq)(c);
export const sqlStr = (s) => `'${String(s).replace(/'/g, "''")}'`;

const UNITS = { YEAR: 'year', YEARS: 'year', YY: 'year', YYYY: 'year', QUARTER: 'quarter', QUARTERS: 'quarter', QQ: 'quarter', MONTH: 'month', MONTHS: 'month', MM: 'month', WEEK: 'week', WEEKS: 'week', WK: 'week', DAY: 'day', DAYS: 'day', DD: 'day', HOUR: 'hour', HOURS: 'hour', HH: 'hour', MINUTE: 'minute', MINUTES: 'minute', MI: 'minute', SECOND: 'second', SECONDS: 'second', SS: 'second' };
const CMP = new Set(['=', '<>', '<', '<=', '>', '>=']);
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const strip = (s) => { let x = s; while (/^\(.*\)$/s.test(x) && balanced(x.slice(1, -1))) x = x.slice(1, -1); return x; };
function balanced(d) { let n = 0; let q = false; for (const c of d) { if (c === "'") q = !q; if (q) continue; if (c === '(') n++; else if (c === ')') { n--; if (n < 0) return false; } } return n === 0; }

export class OmniSql {
  constructor(dialect, { ref, typeOf = () => null, lookup } = {}) {
    this.d = dialectOf(dialect);
    this.refFn = ref;
    this.typeOf = typeOf;
    this.lookupFn = lookup;
    this.warnings = [];
  }

  warn(w) { if (!this.warnings.includes(w)) this.warnings.push(w); }
  q(c) { return quoteIdent(this.d, c); }

  // top-level row SQL, without redundant outer parentheses
  row(ast) { return strip(this.value(ast)); }

  // a boolean expression where a value is expected: SQL Server has no boolean values
  value(n) {
    const s = this.r(n);
    if (this.d === 'sqlserver' && this.isPred(n)) return `(CASE WHEN ${s} THEN 1 WHEN NOT ${s} THEN 0 END)`;
    return s;
  }

  isPred(n) {
    if (!n) return false;
    if (n.t === 'paren') return this.isPred(n.a);
    if (n.t === 'bin') return CMP.has(n.op) || n.op === 'AND' || n.op === 'OR';
    if (n.t === 'un') return n.op === 'NOT';
    if (['isnull', 'in', 'between', 'like', 'distinctfrom'].includes(n.t)) return true;
    if (n.t === 'call') return ['CONTAINS', 'STARTSWITH', 'ENDSWITH'].includes(n.fn);
    return false;
  }

  unit(n) {
    const raw = n?.t === 'str' ? n.v : n?.t === 'id' ? n.name : null;
    const u = raw && UNITS[String(raw).toUpperCase()];
    if (!u) throw new TranslationGap(`date unit ${raw ?? '?'}`);
    return u;
  }

  dateType(n) {
    if (n?.t === 'paren') return this.dateType(n.a);
    if (n?.t === 'ref') return this.typeOf(n.name);
    if (n?.t === 'cast') return /^DATE$/i.test(n.type) ? 'date' : /TIMESTAMP|DATETIME/i.test(n.type) ? 'timestamp' : null;
    if (n?.t === 'call' && ['CURRENT_DATE', 'TODAY'].includes(n.fn)) return 'date';
    if (n?.t === 'call' && n.fn === 'DATE') return 'date';
    return null;
  }

  r(n) {
    switch (n.t) {
      case 'num': return String(n.v);
      case 'str': return sqlStr(n.v);
      case 'null': return 'NULL';
      case 'bool': return this.d === 'sqlserver' ? (n.v ? '1' : '0') : (n.v ? 'TRUE' : 'FALSE');
      case 'paren': return `(${strip(this.r(n.a))})`;
      case 'ref': return this.refFn(n.name);
      case 'id': case 'col': throw new TranslationGap(`bare identifier ${n.name} (not a \${...} reference)`);
      case 'interval': throw new TranslationGap('INTERVAL literal');
      case 'un': return n.op === 'NOT' ? `(NOT ${this.r(n.a)})` : `(-${this.r(n.a)})`;
      case 'isnull': return `(${this.r(n.a)} IS ${n.not ? 'NOT ' : ''}NULL)`;
      case 'in': return `(${this.r(n.a)} ${n.not ? 'NOT IN' : 'IN'} (${n.list.map((x) => strip(this.r(x))).join(', ')}))`;
      case 'between': return `(${this.r(n.a)} ${n.not ? 'NOT ' : ''}BETWEEN ${this.r(n.lo)} AND ${this.r(n.hi)})`;
      case 'like': {
        const ilike = ['snowflake', 'postgres', 'redshift', 'databricks'].includes(this.d);
        if (n.ci && !ilike) return `(LOWER(${this.r(n.a)}) ${n.not ? 'NOT ' : ''}LIKE LOWER(${this.r(n.pat)}))`;
        return `(${this.r(n.a)} ${n.not ? 'NOT ' : ''}${n.ci ? 'ILIKE' : 'LIKE'} ${this.r(n.pat)})`;
      }
      case 'distinctfrom':
        if (this.d === 'mysql') throw new TranslationGap('IS DISTINCT FROM on MySQL');
        return `(${this.r(n.a)} IS ${n.not ? 'NOT ' : ''}DISTINCT FROM ${this.r(n.b)})`;
      case 'case': {
        const parts = n.whens.map(([c, v]) => `WHEN ${strip(n.subject ? this.r(c) : this.r(c))} THEN ${strip(this.value(v))}`);
        return `(CASE ${n.subject ? `${strip(this.r(n.subject))} ` : ''}${parts.join(' ')}${n.else ? ` ELSE ${strip(this.value(n.else))}` : ''} END)`;
      }
      case 'cast': return `CAST(${strip(this.r(n.a))} AS ${this.castType(n.type)})`;
      case 'bin': return this.bin(n);
      case 'call': return this.call(n);
      default: throw new TranslationGap(`unsupported expression (${n.t})`);
    }
  }

  castType(t) {
    const T = String(t).toUpperCase();
    const d = this.d;
    if (/^(NUMBER|NUMERIC|DECIMAL|DOUBLE|FLOAT|REAL|FLOAT64)$/.test(T)) return { snowflake: 'FLOAT', postgres: 'DOUBLE PRECISION', redshift: 'DOUBLE PRECISION', databricks: 'DOUBLE', bigquery: 'FLOAT64', sqlserver: 'FLOAT', mysql: 'DOUBLE', oracle: 'NUMBER' }[d];
    if (/^(INTEGER|INT|BIGINT|SMALLINT|INT64)$/.test(T)) return { snowflake: 'INTEGER', postgres: 'BIGINT', redshift: 'BIGINT', databricks: 'BIGINT', bigquery: 'INT64', sqlserver: 'BIGINT', mysql: 'SIGNED', oracle: 'NUMBER(38)' }[d];
    if (/^(TEXT|VARCHAR|STRING|CHAR|NVARCHAR)$/.test(T)) return { snowflake: 'VARCHAR', postgres: 'TEXT', redshift: 'VARCHAR(65535)', databricks: 'STRING', bigquery: 'STRING', sqlserver: 'NVARCHAR(4000)', mysql: 'CHAR', oracle: 'VARCHAR2(4000)' }[d];
    if (T === 'DATE') return 'DATE';
    if (/^(TIMESTAMP|DATETIME|TIMESTAMP_NTZ)$/.test(T)) return { sqlserver: 'DATETIME2', bigquery: 'TIMESTAMP', mysql: 'DATETIME' }[d] || 'TIMESTAMP';
    if (/^(BOOLEAN|BOOL)$/.test(T)) return { sqlserver: 'BIT', bigquery: 'BOOL', mysql: 'UNSIGNED' }[d] || 'BOOLEAN';
    throw new TranslationGap(`CAST to ${t}`);
  }

  bin(n) {
    const a = this.r(n.a); const b = this.r(n.b);
    switch (n.op) {
      case 'AND': case 'OR': return `(${a} ${n.op} ${b})`;
      case '/': return `(${a} / NULLIF(${strip(b)}, 0))`;
      case '%': return this.d === 'sqlserver' ? `(${a} % ${b})` : `MOD(${strip(a)}, ${strip(b)})`;
      case '||': return this.concat([a, b]);
      case '+': case '-': case '*': return `(${a} ${n.op} ${b})`;
      default:
        if (CMP.has(n.op)) return `(${a} ${n.op} ${b})`;
        throw new TranslationGap(`operator ${n.op}`);
    }
  }

  // SQL || semantics (NULL in, NULL out), numbers converted to text
  concat(parts) {
    if (this.d === 'sqlserver') return `(${parts.map((p) => `CAST(${strip(p)} AS NVARCHAR(4000))`).join(' + ')})`;
    if (this.d === 'bigquery') return `CONCAT(${parts.map((p) => `CAST(${strip(p)} AS STRING)`).join(', ')})`;
    if (this.d === 'mysql') return `CONCAT(${parts.map(strip).join(', ')})`;
    return `(${parts.join(' || ')})`;
  }

  // a date part as an integer
  part(unit, d) {
    const U = unit.toUpperCase();
    switch (this.d) {
      case 'snowflake': case 'databricks': case 'mysql':
        if (U === 'SECOND' && this.d === 'snowflake') return `SECOND(${d})`;
        return `${U}(${d})`;
      case 'sqlserver': return `DATEPART(${unit}, ${d})`;
      case 'bigquery': return `EXTRACT(${U} FROM ${d})`;
      default: return `CAST(${U === 'SECOND' ? `FLOOR(EXTRACT(SECOND FROM ${d}))` : `EXTRACT(${U} FROM ${d})`} AS INTEGER)`;
    }
  }

  dow(d) { // 0 = Sunday
    switch (this.d) {
      case 'snowflake': this.warn('DAYOFWEEK: Snowflake returns 0 = Sunday with the default WEEK_START (0); check the connection session parameters'); return `DAYOFWEEK(${d})`;
      case 'databricks': return `(DAYOFWEEK(${d}) - 1)`;
      case 'bigquery': return `(EXTRACT(DAYOFWEEK FROM ${d}) - 1)`;
      case 'sqlserver': return `((DATEPART(weekday, ${d}) + @@DATEFIRST - 1) % 7)`;
      case 'mysql': return `(DAYOFWEEK(${d}) - 1)`;
      default: return `CAST(EXTRACT(DOW FROM ${d}) AS INTEGER)`;
    }
  }

  isoWeek(d) {
    switch (this.d) {
      case 'snowflake': return `WEEKISO(${d})`;
      case 'databricks': return `WEEKOFYEAR(${d})`;
      case 'bigquery': return `EXTRACT(ISOWEEK FROM ${d})`;
      case 'sqlserver': return `DATEPART(iso_week, ${d})`;
      case 'mysql': return `WEEK(${d}, 3)`;
      default: return `CAST(EXTRACT(WEEK FROM ${d}) AS INTEGER)`;
    }
  }

  trunc(unit, d, dn) {
    switch (this.d) {
      case 'snowflake': case 'postgres': case 'redshift': case 'databricks': return `DATE_TRUNC(${sqlStr(unit)}, ${d})`;
      case 'sqlserver': this.warn('DATE_TRUNC -> DATETRUNC (SQL Server 2022 / Azure SQL)'); return `DATETRUNC(${unit === 'week' ? 'iso_week' : unit}, ${d})`;
      case 'bigquery': {
        const ty = this.dateType(dn);
        const U = unit === 'week' ? 'ISOWEEK' : unit.toUpperCase();
        if (ty === 'date') return `DATE_TRUNC(${d}, ${U})`;
        if (ty === 'timestamp') return `TIMESTAMP_TRUNC(${d}, ${U})`;
        throw new TranslationGap('DATE_TRUNC on BigQuery needs a known DATE or TIMESTAMP argument');
      }
      default: throw new TranslationGap(`DATE_TRUNC on ${this.d}`);
    }
  }

  dateAdd(unit, k, d, dn) {
    switch (this.d) {
      case 'snowflake': case 'redshift': case 'databricks': return `DATEADD(${unit === 'week' && this.d === 'databricks' ? 'WEEK' : unit}, ${strip(k)}, ${strip(d)})`;
      case 'sqlserver': return `DATEADD(${unit}, ${strip(k)}, ${strip(d)})`;
      case 'postgres': {
        const [n, u] = unit === 'quarter' ? [`3 * ${k}`, 'month'] : unit === 'week' ? [`7 * ${k}`, 'day'] : [k, unit];
        return `(${d} + (${n}) * INTERVAL '1 ${u}')`;
      }
      case 'bigquery': {
        const ty = this.dateType(dn);
        const U = unit.toUpperCase();
        if (ty === 'date') return `DATE_ADD(${strip(d)}, INTERVAL ${strip(k)} ${U})`;
        if (ty === 'timestamp' && ['DAY', 'HOUR', 'MINUTE', 'SECOND'].includes(U)) return `TIMESTAMP_ADD(${strip(d)}, INTERVAL ${strip(k)} ${U})`;
        throw new TranslationGap(`DATEADD by ${unit} on BigQuery needs a DATE argument`);
      }
      default: throw new TranslationGap(`DATEADD on ${this.d}`);
    }
  }

  dayDiff(a, b) {
    switch (this.d) {
      case 'postgres': return `(CAST(${b} AS DATE) - CAST(${a} AS DATE))`;
      case 'databricks': return `DATEDIFF(CAST(${b} AS DATE), CAST(${a} AS DATE))`;
      case 'bigquery': return `DATE_DIFF(CAST(${b} AS DATE), CAST(${a} AS DATE), DAY)`;
      default: throw new TranslationGap(`day difference on ${this.d}`);
    }
  }

  epoch(x) {
    switch (this.d) {
      case 'postgres': return `EXTRACT(EPOCH FROM ${x})`;
      case 'databricks': return `UNIX_TIMESTAMP(${x})`;
      case 'bigquery': return `UNIX_SECONDS(CAST(${x} AS TIMESTAMP))`;
      default: throw new TranslationGap(`epoch seconds on ${this.d}`);
    }
  }

  // DATEDIFF counting unit boundaries crossed (Snowflake semantics; weeks start on Monday)
  dateDiff(unit, a, b, an, bn) {
    if (this.d === 'snowflake' || this.d === 'redshift') return `DATEDIFF(${unit}, ${strip(a)}, ${strip(b)})`;
    if (this.d === 'sqlserver') {
      if (unit === 'week') { this.warn('DATEDIFF(week) uses DATETRUNC(iso_week) (SQL Server 2022 / Azure SQL)'); return `(DATEDIFF(day, DATETRUNC(iso_week, ${strip(a)}), DATETRUNC(iso_week, ${strip(b)})) / 7)`; }
      return `DATEDIFF(${unit}, ${strip(a)}, ${strip(b)})`;
    }
    if (this.d === 'mysql' || this.d === 'oracle') throw new TranslationGap(`DATEDIFF on ${this.d}`);
    const Y = (x) => this.part('year', x);
    switch (unit) {
      case 'year': return `(${Y(b)} - ${Y(a)})`;
      case 'quarter': return `((${Y(b)} - ${Y(a)}) * 4 + ${this.part('quarter', b)} - ${this.part('quarter', a)})`;
      case 'month': return `((${Y(b)} - ${Y(a)}) * 12 + ${this.part('month', b)} - ${this.part('month', a)})`;
      case 'day': return this.dayDiff(a, b);
      case 'week': return `CAST(${this.dayDiff(this.trunc('week', a, an), this.trunc('week', b, bn))} / 7 AS INTEGER)`;
      default: {
        const secs = { hour: 3600, minute: 60, second: 1 }[unit];
        if (this.d === 'bigquery') return `TIMESTAMP_DIFF(TIMESTAMP_TRUNC(CAST(${strip(b)} AS TIMESTAMP), ${unit.toUpperCase()}), TIMESTAMP_TRUNC(CAST(${strip(a)} AS TIMESTAMP), ${unit.toUpperCase()}), ${unit.toUpperCase()})`;
        return `CAST((${this.epoch(this.trunc(unit, b, bn))} - ${this.epoch(this.trunc(unit, a, an))}) / ${secs} AS BIGINT)`;
      }
    }
  }

  nameCase(idx, names, base) { // idx: SQL for the 0-/1-based number; base: its first value
    return `(CASE ${idx} ${names.map((n, k) => `WHEN ${k + base} THEN ${sqlStr(n)}`).join(' ')} END)`;
  }

  call(n) {
    const fn = n.fn;
    const A = () => n.args.map((x) => this.value(x));
    const need = (k) => { if (n.args.length < k) throw new TranslationGap(`${fn} needs ${k} argument(s)`); };
    let a;
    if (AGG_FNS.has(fn)) throw new TranslationGap(`aggregate ${fn}() inside a row-level expression`);
    switch (fn) {
      case 'COALESCE': case 'IFNULL': case 'NVL': case 'ISNULL': a = A(); need(1); return `COALESCE(${a.map(strip).join(', ')})`;
      case 'NULLIF': a = A(); need(2); return `NULLIF(${strip(a[0])}, ${strip(a[1])})`;
      case 'ZEROIFNULL': a = A(); need(1); return `COALESCE(${strip(a[0])}, 0)`;
      case 'NULLIFZERO': a = A(); need(1); return `NULLIF(${strip(a[0])}, 0)`;
      case 'IFF': case 'IF': case 'IIF': {
        need(2);
        const c = strip(this.r(n.args[0])); const t = strip(this.value(n.args[1])); const e = n.args[2] ? strip(this.value(n.args[2])) : 'NULL';
        return `(CASE WHEN ${c} THEN ${t} ELSE ${e} END)`;
      }
      case 'ABS': case 'SQRT': case 'EXP': case 'SIGN': case 'FLOOR': a = A(); need(1); return `${fn}(${strip(a[0])})`;
      case 'CEIL': case 'CEILING': a = A(); need(1); return `${this.d === 'sqlserver' ? 'CEILING' : 'CEIL'}(${strip(a[0])})`;
      case 'LN': a = A(); need(1); return `${this.d === 'sqlserver' ? 'LOG' : 'LN'}(${strip(a[0])})`;
      case 'LOG10': a = A(); need(1); return `LOG10(${strip(a[0])})`;
      case 'LOG': a = A(); if (a.length !== 2) throw new TranslationGap('LOG needs (base, x)');
        return ['bigquery', 'sqlserver'].includes(this.d) ? `LOG(${strip(a[1])}, ${strip(a[0])})` : `LOG(${strip(a[0])}, ${strip(a[1])})`;
      case 'POWER': case 'POW': a = A(); need(2); return `POWER(${strip(a[0])}, ${strip(a[1])})`;
      case 'ROUND': a = A(); need(1); return `ROUND(${strip(a[0])}, ${a[1] ? strip(a[1]) : '0'})`;
      case 'TRUNC': case 'TRUNCATE': {
        a = A(); need(1);
        if (this.d === 'sqlserver') return `ROUND(${strip(a[0])}, ${a[1] ? strip(a[1]) : '0'}, 1)`;
        if (this.d === 'databricks' || this.d === 'mysql') {
          if (a[1]) throw new TranslationGap(`TRUNC with decimals on ${this.d}`);
          return `(CASE WHEN ${a[0]} < 0 THEN CEIL(${strip(a[0])}) ELSE FLOOR(${strip(a[0])}) END)`;
        }
        return `TRUNC(${strip(a[0])}${a[1] ? `, ${strip(a[1])}` : ''})`;
      }
      case 'MOD': a = A(); need(2); return this.d === 'sqlserver' ? `(${a[0]} % ${a[1]})` : `MOD(${strip(a[0])}, ${strip(a[1])})`;
      case 'GREATEST': case 'LEAST':
        a = A(); need(2);
        if (this.d !== 'snowflake') this.warn(`${fn}: NULL handling differs between warehouses (Snowflake returns NULL when any argument is NULL); verify with parity`);
        if (this.d === 'sqlserver') this.warn(`${fn} needs SQL Server 2022 / Azure SQL`);
        return `${fn}(${a.map(strip).join(', ')})`;
      case 'UPPER': case 'LOWER': case 'TRIM': a = A(); need(1); if (a[1]) throw new TranslationGap('TRIM with characters'); return `${fn}(${strip(a[0])})`;
      case 'LENGTH': case 'LEN': case 'CHAR_LENGTH': a = A(); need(1);
        if (this.d === 'sqlserver') { this.warn('LENGTH -> LEN: SQL Server ignores trailing spaces'); return `LEN(${strip(a[0])})`; }
        return `LENGTH(${strip(a[0])})`;
      case 'LEFT': case 'RIGHT': a = A(); need(2); return `${fn}(${strip(a[0])}, ${strip(a[1])})`;
      case 'SUBSTR': case 'SUBSTRING': case 'MID': a = A(); need(2);
        if (this.d === 'sqlserver') return `SUBSTRING(${strip(a[0])}, ${strip(a[1])}, ${a[2] ? strip(a[2]) : `LEN(${strip(a[0])})`})`;
        return `SUBSTR(${a.map(strip).join(', ')})`;
      case 'REPLACE': a = A(); if (a.length !== 3) throw new TranslationGap('REPLACE needs 3 arguments'); return `REPLACE(${a.map(strip).join(', ')})`;
      case 'CONCAT': a = A(); need(1); return this.concat(a);
      case 'CONTAINS': case 'STARTSWITH': case 'ENDSWITH': {
        a = A(); need(2);
        const [s, x] = a.map(strip);
        if (['snowflake', 'databricks'].includes(this.d)) return `${fn}(${s}, ${x})`;
        if (fn === 'CONTAINS') {
          if (this.d === 'bigquery') return `(STRPOS(${s}, ${x}) > 0)`;
          if (this.d === 'sqlserver') { this.warn('CONTAINS -> CHARINDEX: case sensitivity follows the column collation'); return `(CHARINDEX(${x}, ${s}) > 0)`; }
          return `(POSITION(${x} IN ${s}) > 0)`;
        }
        if (this.d === 'bigquery') return `${fn === 'STARTSWITH' ? 'STARTS_WITH' : 'ENDS_WITH'}(${s}, ${x})`;
        const len = this.d === 'sqlserver' ? 'LEN' : 'LENGTH';
        return `(${fn === 'STARTSWITH' ? 'LEFT' : 'RIGHT'}(${s}, ${len}(${x})) = ${x})`;
      }
      case 'POSITION': case 'STRPOS': case 'CHARINDEX': case 'INSTR': {
        a = A(); need(2);
        const [needle, hay] = (fn === 'STRPOS' || fn === 'INSTR' ? [a[1], a[0]] : [a[0], a[1]]).map(strip);
        if (this.d === 'bigquery') return `STRPOS(${hay}, ${needle})`;
        if (this.d === 'sqlserver') return `CHARINDEX(${needle}, ${hay})`;
        if (['postgres', 'redshift'].includes(this.d)) return `POSITION(${needle} IN ${hay})`;
        return `POSITION(${needle}, ${hay})`;
      }
      case 'SPLIT_PART': {
        a = A(); need(3);
        if (['snowflake', 'postgres', 'redshift', 'databricks'].includes(this.d)) return `SPLIT_PART(${a.map(strip).join(', ')})`;
        if (this.d === 'bigquery' && n.args[2].t === 'num' && Number(n.args[2].v) >= 1) return `SPLIT(${strip(a[0])}, ${strip(a[1])})[SAFE_OFFSET(${Number(n.args[2].v) - 1})]`;
        throw new TranslationGap(`SPLIT_PART on ${this.d}`);
      }
      case 'CURRENT_DATE': case 'TODAY': case 'GETDATE_DATE':
        return { postgres: 'CURRENT_DATE', redshift: 'CURRENT_DATE', sqlserver: 'CAST(GETDATE() AS DATE)', oracle: 'TRUNC(SYSDATE)', mysql: 'CURRENT_DATE' }[this.d] || 'CURRENT_DATE()';
      case 'CURRENT_TIMESTAMP': case 'NOW': case 'GETDATE': case 'SYSDATE': case 'SYSTIMESTAMP':
        return { postgres: 'CURRENT_TIMESTAMP', redshift: 'GETDATE()', sqlserver: 'GETDATE()', oracle: 'SYSTIMESTAMP', mysql: 'CURRENT_TIMESTAMP' }[this.d] || 'CURRENT_TIMESTAMP()';
      case 'YEAR': case 'MONTH': case 'DAY': case 'QUARTER': case 'HOUR': case 'MINUTE': case 'SECOND': a = A(); need(1); return this.part(fn.toLowerCase(), strip(a[0]));
      case 'DAYOFWEEK': case 'DOW': a = A(); need(1); return this.dow(strip(a[0]));
      case 'WEEK': case 'WEEKOFYEAR': case 'WEEKISO': a = A(); need(1); return this.isoWeek(strip(a[0]));
      case 'DAYOFYEAR': case 'DOY': a = A(); need(1);
        return { snowflake: `DAYOFYEAR(${a[0]})`, databricks: `DAYOFYEAR(${a[0]})`, mysql: `DAYOFYEAR(${a[0]})`, bigquery: `EXTRACT(DAYOFYEAR FROM ${a[0]})`, sqlserver: `DATEPART(dayofyear, ${a[0]})` }[this.d] || `CAST(EXTRACT(DOY FROM ${a[0]}) AS INTEGER)`;
      case 'EXTRACT': case 'DATE_PART': case 'DATEPART': {
        need(2);
        const u = String(n.args[0].v ?? n.args[0].name ?? '').toUpperCase();
        const d = strip(this.value(n.args[1]));
        if (u === 'DOW' || u === 'DAYOFWEEK') return this.dow(d);
        if (u === 'DOY' || u === 'DAYOFYEAR') return this.call({ t: 'call', fn: 'DAYOFYEAR', args: [n.args[1]] });
        if (u === 'WEEK' || u === 'ISOWEEK' || u === 'WEEKISO') return this.isoWeek(d);
        return this.part(this.unit({ t: 'str', v: u }), d);
      }
      case 'DATE_TRUNC': case 'DATETRUNC': {
        need(2);
        const k = n.args[0].t === 'str' || n.args[0].t === 'id' ? 0 : 1; // the unit is the string argument
        const dn = n.args[1 - k];
        return this.trunc(this.unit(n.args[k]), strip(this.value(dn)), dn);
      }
      case 'DATEADD': case 'DATE_ADD': case 'TIMESTAMPADD': {
        need(3);
        const [u, k, d] = n.args;
        return this.dateAdd(this.unit(u), this.value(k), this.value(d), d);
      }
      case 'ADD_MONTHS': need(2); return this.dateAdd('month', this.value(n.args[1]), this.value(n.args[0]), n.args[0]);
      case 'DATEDIFF': case 'DATE_DIFF': case 'TIMESTAMPDIFF': {
        need(3);
        const k = n.args.findIndex((x) => x.t === 'str' || x.t === 'id');
        if (k !== 0) throw new TranslationGap('DATEDIFF with the unit not first');
        const [, an, bn] = n.args;
        return this.dateDiff(this.unit(n.args[0]), this.value(an), this.value(bn), an, bn);
      }
      case 'DATE': case 'TO_DATE': case 'DATE_FROM_PARTS': case 'DATEFROMPARTS': case 'MAKE_DATE': {
        a = A();
        if (a.length === 3) {
          const f = { snowflake: 'DATE_FROM_PARTS', postgres: 'MAKE_DATE', databricks: 'MAKE_DATE', bigquery: 'DATE', sqlserver: 'DATEFROMPARTS' }[this.d];
          if (!f) throw new TranslationGap(`DATE(y, m, d) on ${this.d}`);
          return `${f}(${a.map(strip).join(', ')})`;
        }
        if (a.length === 1) return `CAST(${strip(a[0])} AS DATE)`;
        throw new TranslationGap(`${fn} with a format string`);
      }
      case 'TO_CHAR': case 'TO_VARCHAR': a = A(); if (a.length > 1) throw new TranslationGap(`${fn} with a format string`); return `CAST(${strip(a[0])} AS ${this.castType('TEXT')})`;
      case 'TO_NUMBER': case 'TO_DECIMAL': case 'TO_DOUBLE': a = A(); if (a.length > 1) throw new TranslationGap(`${fn} with a format string`); return `CAST(${strip(a[0])} AS ${this.castType('NUMBER')})`;
      case 'MONTHNAME': case 'MONTHNAME_FULL': {
        a = A(); need(1);
        if (fn === 'MONTHNAME' && this.d === 'snowflake') return `MONTHNAME(${strip(a[0])})`;
        return this.nameCase(this.part('month', strip(a[0])), MONTHS.map((m) => (fn === 'MONTHNAME' ? m.slice(0, 3) : m)), 1);
      }
      case 'DAYNAME': case 'DAYNAME_FULL': {
        a = A(); need(1);
        if (fn === 'DAYNAME' && this.d === 'snowflake') return `DAYNAME(${strip(a[0])})`;
        return this.nameCase(this.dow(strip(a[0])), DAYS.map((x) => (fn === 'DAYNAME' ? x.slice(0, 3) : x)), 0);
      }
      case 'LOOKUP': {
        need(3);
        const [v, k, key, def] = n.args;
        if (v.t !== 'ref' || k.t !== 'ref' || !this.lookupFn) throw new TranslationGap('LOOKUP needs two column references');
        const L = this.lookupFn(v.name, k.name);
        this.warn(`LOOKUP(${v.name}) -> a correlated subquery on ${L.from}; Power BI's LOOKUPVALUE fails on duplicate keys, this takes the largest value`);
        const sub = `(SELECT MAX(lkp.${L.value}) FROM ${L.from} lkp WHERE lkp.${L.key} = ${strip(this.value(key))})`;
        return def ? `COALESCE(${sub}, ${strip(this.value(def))})` : sub;
      }
      default: throw new TranslationGap(`function ${fn}() has no Omni (${this.d}) mapping`);
    }
  }

  // a custom aggregate (no Omni aggregate_type): STDDEV / VARIANCE families
  aggregate(fn, arg) {
    const ss = this.d === 'sqlserver';
    switch (fn) {
      case 'STDDEV': case 'STDDEV_SAMP': case 'STDEV': return `${ss ? 'STDEV' : 'STDDEV_SAMP'}(${arg})`;
      case 'STDDEV_POP': return `${ss ? 'STDEVP' : 'STDDEV_POP'}(${arg})`;
      case 'VARIANCE': case 'VAR_SAMP': return `${ss ? 'VAR' : 'VAR_SAMP'}(${arg})`;
      case 'VAR_POP': return `${ss ? 'VARP' : 'VAR_POP'}(${arg})`;
      default: throw new TranslationGap(`aggregate ${fn}`);
    }
  }
}
