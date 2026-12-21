// Warehouse SQL dialects for the *-to-streamlit converters.
// Canonical copy: shared/lib/streamlit/ (vendored into every *-to-streamlit plugin).
//
// The generated Streamlit app pushes every query down to the same warehouse the source
// tool read (Tableau live connection / Power BI DirectQuery-or-Import source), so source
// formulas are translated to that warehouse's SQL. A function a dialect cannot express
// exactly throws TranslationGap: the caller reports a gap, never an approximation.

export class TranslationGap extends Error {}

const gap = (msg) => { throw new TranslationGap(msg); };
const UNITS = new Set(['year', 'quarter', 'month', 'week', 'day', 'hour', 'minute', 'second']);
const unit = (u) => {
  const x = String(u || '').toLowerCase().replace(/s$/, '');
  if (!UNITS.has(x)) gap(`date unit '${u}'`);
  return x;
};

// ------------------------------------------------------------------ base (ANSI-ish)

const base = {
  hasBool: true,
  q: (s) => `"${String(s).replace(/"/g, '""')}"`,
  str: (s) => `'${String(s).replace(/'/g, "''")}'`,
  date: (s) => `DATE '${String(s).slice(0, 10)}'`,
  ts: (s) => `TIMESTAMP '${String(s).replace('T', ' ').slice(0, 19)}'`,
  table(db, schema, t) { return [db, schema, t].filter(Boolean).map((x) => this.q(x)).join('.'); },
  concat(parts) { return parts.length === 1 ? parts[0] : `(${parts.join(' || ')})`; },
  castStr: (e) => `CAST(${e} AS VARCHAR)`,
  castFloat: (e) => `CAST(${e} AS DOUBLE PRECISION)`,
  castInt: (e) => `CAST(${e} AS BIGINT)`,
  trunc: (e) => `CAST(TRUNC(${e}) AS BIGINT)`,
  castDate: (e) => `CAST(${e} AS DATE)`,
  castTs: (e) => `CAST(${e} AS TIMESTAMP)`,
  extract(u, e) {
    const x = unit(u);
    return `EXTRACT(${x.toUpperCase()} FROM ${e})`;
  },
  weekday: () => gap('weekday number on this warehouse'),
  dateTrunc(u, e) { return `DATE_TRUNC('${unit(u)}', ${e})`; },
  dateAdd(u, n, e) { return `DATEADD(${unit(u)}, ${n}, ${e})`; },
  dateDiffDays: (a, b) => `DATEDIFF(day, ${a}, ${b})`,
  makeDate: () => gap('building a date from parts on this warehouse'),
  len: (e) => `LENGTH(${e})`,
  left: (e, n) => `LEFT(${e}, ${n})`,
  right: (e, n) => `RIGHT(${e}, ${n})`,
  substr: (e, s, n) => (n === undefined ? `SUBSTRING(${e}, ${s})` : `SUBSTRING(${e}, ${s}, ${n})`),
  position: (sub, s) => `POSITION(${sub} IN ${s})`,
  splitPart: () => gap('SPLIT on this warehouse'),
  median: (e) => `PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ${e})`,
  percentile: (e, p) => `PERCENTILE_CONT(${p}) WITHIN GROUP (ORDER BY ${e})`,
  stdev: (e) => `STDDEV_SAMP(${e})`,
  stdevp: (e) => `STDDEV_POP(${e})`,
  variance: (e) => `VAR_SAMP(${e})`,
  variancep: (e) => `VAR_POP(${e})`,
  log: (e, b) => (b === undefined ? `LOG(10, ${e})` : `LOG(${b}, ${e})`),
  mod: (a, b) => `MOD(${a}, ${b})`,
  nullSafeEq: (a, b) => `${a} IS NOT DISTINCT FROM ${b}`,
  today: () => 'CURRENT_DATE',
  now: () => 'CURRENT_TIMESTAMP',
  // predicate <-> value for dialects without a boolean type
  boolValue: (pred) => pred,
  boolCond: (val) => val,
  // what to put in .streamlit/secrets.toml and requirements.txt
  url: 'dialect+driver://USER:PASSWORD@HOST/DATABASE',
  packages: [],
};

const make = (name, over) => Object.assign(Object.create(base), { name }, over);

// ------------------------------------------------------------------ dialects

export const DIALECTS = {
  snowflake: make('snowflake', {
    trunc: (e) => `TRUNC(${e})`,
    weekday: (e) => `(DAYOFWEEK(${e}) + 1)`, // DAYOFWEEK: 0 = Sunday with the default WEEK_START
    dateDiffDays: (a, b) => `DATEDIFF(day, ${a}, ${b})`,
    makeDate: (y, m, d) => `DATE_FROM_PARTS(${y}, ${m}, ${d})`,
    median: (e) => `MEDIAN(${e})`,
    splitPart: (s, d, n) => `SPLIT_PART(${s}, ${d}, ${n})`,
    url: 'snowflake://USER:PASSWORD@ACCOUNT/DATABASE/SCHEMA?warehouse=WAREHOUSE&role=ROLE',
    packages: ['snowflake-sqlalchemy>=1.6'],
  }),
  postgres: make('postgres', {
    castStr: (e) => `CAST(${e} AS TEXT)`,
    weekday: (e) => `(EXTRACT(DOW FROM ${e}) + 1)`,
    dateAdd: (u, n, e) => `(${e} + (${n}) * INTERVAL '1 ${unit(u)}')`,
    dateDiffDays: (a, b) => `(CAST(${b} AS DATE) - CAST(${a} AS DATE))`,
    makeDate: (y, m, d) => `MAKE_DATE(CAST(${y} AS INT), CAST(${m} AS INT), CAST(${d} AS INT))`,
    log: (e, b) => (b === undefined ? `LOG(${e})` : `LOG(${b}, ${e})`),
    splitPart: (s, d, n) => `SPLIT_PART(${s}, ${d}, ${n})`,
    url: 'postgresql+psycopg2://USER:PASSWORD@HOST:5432/DATABASE',
    packages: ['psycopg2-binary>=2.9'],
  }),
  redshift: make('redshift', {
    weekday: (e) => `(EXTRACT(DOW FROM ${e}) + 1)`,
    makeDate: () => gap('building a date from parts on Redshift'),
    median: (e) => `MEDIAN(${e})`,
    log: (e, b) => (b === undefined ? `LOG(${e})` : `(LN(${e}) / LN(${b}))`),
    splitPart: (s, d, n) => `SPLIT_PART(${s}, ${d}, ${n})`,
    url: 'redshift+redshift_connector://USER:PASSWORD@HOST:5439/DATABASE',
    packages: ['sqlalchemy-redshift>=0.8', 'redshift_connector>=2.0'],
  }),
  sqlserver: make('sqlserver', {
    hasBool: false,
    q: (s) => `[${String(s).replace(/]/g, ']]')}]`,
    str: (s) => `N'${String(s).replace(/'/g, "''")}'`,
    date: (s) => `CAST('${String(s).slice(0, 10)}' AS DATE)`,
    ts: (s) => `CAST('${String(s).replace('T', ' ').slice(0, 19)}' AS DATETIME2)`,
    concat(parts) { return parts.length === 1 ? parts[0] : `CONCAT(${parts.join(', ')})`; },
    castStr: (e) => `CAST(${e} AS NVARCHAR(4000))`,
    castFloat: (e) => `CAST(${e} AS FLOAT)`,
    trunc: (e) => `CAST(ROUND(${e}, 0, 1) AS BIGINT)`,
    castTs: (e) => `CAST(${e} AS DATETIME2)`,
    extract(u, e) { return `DATEPART(${unit(u)}, ${e})`; },
    weekday: () => gap('weekday number on SQL Server (depends on SET DATEFIRST)'),
    dateTrunc(u, e) { return `DATETRUNC(${unit(u)}, ${e})`; },
    dateAdd: (u, n, e) => `DATEADD(${unit(u)}, ${n}, ${e})`,
    dateDiffDays: (a, b) => `DATEDIFF(day, ${a}, ${b})`,
    makeDate: (y, m, d) => `DATEFROMPARTS(${y}, ${m}, ${d})`,
    len: (e) => `LEN(${e})`,
    position: (sub, s) => `CHARINDEX(${sub}, ${s})`,
    median: () => gap('MEDIAN as an aggregate on SQL Server (PERCENTILE_CONT is a window function there)'),
    percentile: () => gap('PERCENTILE as an aggregate on SQL Server'),
    stdev: (e) => `STDEV(${e})`,
    stdevp: (e) => `STDEVP(${e})`,
    variance: (e) => `VAR(${e})`,
    variancep: (e) => `VARP(${e})`,
    log: (e, b) => (b === undefined ? `LOG10(${e})` : `LOG(${e}, ${b})`),
    mod: (a, b) => `(${a} % ${b})`,
    nullSafeEq: (a, b) => `(${a} = ${b} OR (${a} IS NULL AND ${b} IS NULL))`,
    today: () => 'CAST(GETDATE() AS DATE)',
    now: () => 'GETDATE()',
    boolValue: (pred) => `CASE WHEN ${pred} THEN 1 WHEN NOT (${pred}) THEN 0 END`,
    boolCond: (val) => `(${val} = 1)`,
    url: 'mssql+pyodbc://USER:PASSWORD@HOST:1433/DATABASE?driver=ODBC+Driver+18+for+SQL+Server',
    packages: ['pyodbc>=5.0'],
  }),
  bigquery: make('bigquery', {
    q: (s) => `\`${String(s).replace(/`/g, '\\`')}\``,
    str: (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`,
    concat(parts) { return parts.length === 1 ? parts[0] : `CONCAT(${parts.join(', ')})`; },
    castStr: (e) => `CAST(${e} AS STRING)`,
    castFloat: (e) => `CAST(${e} AS FLOAT64)`,
    castInt: (e) => `CAST(${e} AS INT64)`,
    trunc: (e) => `CAST(TRUNC(${e}) AS INT64)`,
    castTs: (e) => `CAST(${e} AS DATETIME)`,
    weekday: (e) => `EXTRACT(DAYOFWEEK FROM ${e})`,
    dateTrunc(u, e) { return `DATETIME_TRUNC(CAST(${e} AS DATETIME), ${unit(u).toUpperCase()})`; },
    dateAdd: (u, n, e) => `DATETIME_ADD(CAST(${e} AS DATETIME), INTERVAL ${n} ${unit(u).toUpperCase()})`,
    dateDiffDays: (a, b) => `DATE_DIFF(CAST(${b} AS DATE), CAST(${a} AS DATE), DAY)`,
    makeDate: (y, m, d) => `DATE(${y}, ${m}, ${d})`,
    substr: (e, s, n) => (n === undefined ? `SUBSTR(${e}, ${s})` : `SUBSTR(${e}, ${s}, ${n})`),
    position: (sub, s) => `STRPOS(${s}, ${sub})`,
    splitPart: () => gap('SPLIT part on BigQuery'),
    median: () => gap('exact MEDIAN as an aggregate on BigQuery (APPROX_QUANTILES is approximate)'),
    percentile: () => gap('exact PERCENTILE as an aggregate on BigQuery'),
    log: (e, b) => (b === undefined ? `LOG10(${e})` : `LOG(${e}, ${b})`),
    url: 'bigquery://PROJECT/DATASET',
    packages: ['sqlalchemy-bigquery>=1.9'],
  }),
  databricks: make('databricks', {
    q: (s) => `\`${String(s).replace(/`/g, '``')}\``,
    castStr: (e) => `CAST(${e} AS STRING)`,
    castFloat: (e) => `CAST(${e} AS DOUBLE)`,
    trunc: (e) => `CAST(${e} AS BIGINT)`,
    weekday: (e) => `DAYOFWEEK(${e})`,
    dateAdd: (u, n, e) => `TIMESTAMPADD(${unit(u).toUpperCase()}, ${n}, ${e})`,
    dateDiffDays: (a, b) => `DATEDIFF(${b}, ${a})`,
    makeDate: (y, m, d) => `MAKE_DATE(${y}, ${m}, ${d})`,
    median: (e) => `PERCENTILE(${e}, 0.5)`,
    percentile: (e, p) => `PERCENTILE(${e}, ${p})`,
    splitPart: (s, d, n) => `SPLIT_PART(${s}, ${d}, ${n})`,
    nullSafeEq: (a, b) => `${a} <=> ${b}`,
    url: 'databricks://token:ACCESS_TOKEN@HOST?http_path=HTTP_PATH&catalog=CATALOG&schema=SCHEMA',
    packages: ['databricks-sqlalchemy>=2.0'],
  }),
  mysql: make('mysql', {
    q: (s) => `\`${String(s).replace(/`/g, '``')}\``,
    concat(parts) { return parts.length === 1 ? parts[0] : `CONCAT(${parts.join(', ')})`; },
    castStr: (e) => `CAST(${e} AS CHAR)`,
    castFloat: (e) => `CAST(${e} AS DOUBLE)`,
    castInt: (e) => `CAST(${e} AS SIGNED)`,
    trunc: (e) => `CAST(TRUNCATE(${e}, 0) AS SIGNED)`,
    castTs: (e) => `CAST(${e} AS DATETIME)`,
    weekday: (e) => `DAYOFWEEK(${e})`,
    dateTrunc: () => gap('DATE_TRUNC on MySQL'),
    dateAdd: (u, n, e) => `DATE_ADD(${e}, INTERVAL ${n} ${unit(u).toUpperCase()})`,
    dateDiffDays: (a, b) => `DATEDIFF(${b}, ${a})`,
    median: () => gap('MEDIAN on MySQL'),
    percentile: () => gap('PERCENTILE on MySQL'),
    log: (e, b) => (b === undefined ? `LOG10(${e})` : `LOG(${b}, ${e})`),
    position: (sub, s) => `LOCATE(${sub}, ${s})`,
    nullSafeEq: (a, b) => `${a} <=> ${b}`,
    url: 'mysql+pymysql://USER:PASSWORD@HOST:3306/DATABASE',
    packages: ['pymysql>=1.1'],
  }),
  // Local testing only (the converter tests run the generated app against SQLite).
  sqlite: make('sqlite', {
    castStr: (e) => `CAST(${e} AS TEXT)`,
    castFloat: (e) => `CAST(${e} AS REAL)`,
    castInt: (e) => `CAST(${e} AS INTEGER)`,
    trunc: (e) => `CAST(${e} AS INTEGER)`,
    date: (s) => `'${String(s).slice(0, 10)}'`,
    ts: (s) => `'${String(s).replace('T', ' ').slice(0, 19)}'`,
    castDate: (e) => `DATE(${e})`,
    castTs: (e) => `DATETIME(${e})`,
    extract(u, e) {
      const f = { year: '%Y', month: '%m', day: '%d', hour: '%H', minute: '%M', second: '%S', week: '%W' }[unit(u)];
      if (unit(u) === 'quarter') return `((CAST(STRFTIME('%m', ${e}) AS INTEGER) + 2) / 3)`;
      return `CAST(STRFTIME('${f}', ${e}) AS INTEGER)`;
    },
    weekday: (e) => `(CAST(STRFTIME('%w', ${e}) AS INTEGER) + 1)`,
    dateTrunc(u, e) {
      const x = unit(u);
      if (x === 'year') return `DATE(${e}, 'start of year')`;
      if (x === 'month') return `DATE(${e}, 'start of month')`;
      if (x === 'day') return `DATE(${e})`;
      if (x === 'quarter') return `DATE(${e}, 'start of month', '-' || ((CAST(STRFTIME('%m', ${e}) AS INTEGER) - 1) % 3) || ' months')`;
      return gap(`DATE_TRUNC('${x}') on SQLite`);
    },
    dateAdd(u, n, e) {
      const x = unit(u);
      if (x === 'quarter') return `DATE(${e}, ((${n}) * 3) || ' months')`;
      if (x === 'week') return `DATE(${e}, ((${n}) * 7) || ' days')`;
      return `DATE(${e}, (${n}) || ' ${x}s')`;
    },
    dateDiffDays: (a, b) => `CAST(JULIANDAY(DATE(${b})) - JULIANDAY(DATE(${a})) AS INTEGER)`,
    makeDate: (y, m, d) => `DATE(PRINTF('%04d-%02d-%02d', ${y}, ${m}, ${d}))`,
    left: (e, n) => `SUBSTR(${e}, 1, ${n})`,
    right: (e, n) => `SUBSTR(${e}, -(${n}))`,
    substr: (e, s, n) => (n === undefined ? `SUBSTR(${e}, ${s})` : `SUBSTR(${e}, ${s}, ${n})`),
    position: (sub, s) => `INSTR(${s}, ${sub})`,
    median: () => gap('MEDIAN on SQLite'),
    percentile: () => gap('PERCENTILE on SQLite'),
    stdev: () => gap('STDEV on SQLite'),
    stdevp: () => gap('STDEVP on SQLite'),
    variance: () => gap('VAR on SQLite'),
    variancep: () => gap('VARP on SQLite'),
    log: (e, b) => (b === undefined ? `LOG10(${e})` : `(LN(${e}) / LN(${b}))`),
    mod: (a, b) => `(${a} % ${b})`,
    nullSafeEq: (a, b) => `${a} IS ${b}`,
    today: () => "DATE('now')",
    now: () => "DATETIME('now')",
    url: 'sqlite:///PATH/TO/FILE.db',
    packages: [],
  }),
};

// Tableau connection class / Power Query connector -> dialect
const CLASS_TO_DIALECT = {
  snowflake: 'snowflake', postgres: 'postgres', postgresql: 'postgres', redshift: 'redshift',
  sqlserver: 'sqlserver', azure_sql_dw: 'sqlserver', azuresqldb: 'sqlserver', synapse: 'sqlserver',
  bigquery: 'bigquery', databricks: 'databricks', 'spark-databricks': 'databricks', mysql: 'mysql',
  sqlite: 'sqlite',
};

export function dialectFor(cls) {
  const k = String(cls || '').toLowerCase();
  return DIALECTS[CLASS_TO_DIALECT[k] || k] || null;
}

// DATEDIFF with the source tools' boundary-crossing semantics (Tableau DATEDIFF, DAX DATEDIFF):
// year / quarter / month from calendar-part arithmetic, which is exact on every dialect.
export function dateDiff(D, u, a, b) {
  const x = unit(u);
  if (D.name === 'snowflake' || D.name === 'sqlserver') return `DATEDIFF(${x}, ${a}, ${b})`;
  const y = (e) => D.extract('year', e);
  if (x === 'year') return `(${y(b)} - ${y(a)})`;
  if (x === 'quarter') return `((${y(b)} - ${y(a)}) * 4 + ${D.extract('quarter', b)} - ${D.extract('quarter', a)})`;
  if (x === 'month') return `((${y(b)} - ${y(a)}) * 12 + ${D.extract('month', b)} - ${D.extract('month', a)})`;
  if (x === 'day') return D.dateDiffDays(a, b);
  return gap(`DATEDIFF('${x}') on ${D.name}`);
}

// ------------------------------------------------------------------ query assembly

// A grouped element query. dims/measures: [{ sql, alias }]; windows reference measures by their
// SQL (window functions over aggregates are valid in GROUP BY queries on every dialect above).
// `{where}` is the runtime filter slot: the Streamlit app substitutes " AND <col> IN (...)" there.
// GROUP BY / ORDER BY use select-list ordinals (an expression holding a bound parameter is
// a different expression per occurrence on some warehouses); SQL Server needs expressions.
export function buildSelect(D, { dims = [], measures = [], from, where = [], having = [], order = true }) {
  const cols = [...dims, ...measures].map((c) => `  ${c.sql} AS ${D.q(c.alias)}`);
  const grouped = dims.length > 0 && measures.length > 0;
  const distinct = dims.length > 0 && !measures.length;
  const lines = [`SELECT${distinct ? ' DISTINCT' : ''}`, cols.join(',\n') || '  1 AS one', `FROM ${from}`, `WHERE 1 = 1${where.map((w) => `\n  AND ${w}`).join('')}{where}`];
  const keys = D.name === 'sqlserver' ? dims.map((d) => d.sql) : dims.map((_, i) => String(i + 1));
  if (grouped) lines.push(`GROUP BY ${keys.join(', ')}`);
  if (having.length) lines.push(`HAVING ${having.join('\n  AND ')}`);
  if (order && dims.length) lines.push(`ORDER BY ${D.name === 'sqlserver' ? dims.map((d) => D.q(d.alias)).join(', ') : keys.join(', ')}`);
  return lines.join('\n');
}

// One column's distinct values / range, for a sidebar filter's options.
export const valuesSql = (D, col, from) => `SELECT DISTINCT ${col} AS v\nFROM ${from}\nORDER BY 1`;
export const rangeSql = (D, col, from) => `SELECT MIN(${col}) AS lo, MAX(${col}) AS hi\nFROM ${from}`;
