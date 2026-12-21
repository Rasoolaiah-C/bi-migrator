// DAX calculated tables that a warehouse can generate itself: CALENDAR(DATE(..), DATE(..)) and
// GENERATESERIES(lo, hi, step). Each becomes a native SQL source on the warehouse the model's
// other tables read, so a date table or a what-if table survives the migration instead of being
// a gap. Canonical copy: shared/lib/powerbi/ (vendored into every powerbi-to-* plugin).
//
//   calcTableSource(expression, like) -> { kind: 'sql', class, server, …, sql, synthesized, columns } | null
//     like: a parsed warehouse source of another table (from mparse.parseM), for the connection
//     columns: the output column names ("Date" or "Value")

const DATE_RE = /^\s*CALENDAR\s*\(\s*DATE\s*\(\s*(\d{4})\s*,\s*(\d{1,2})\s*,\s*(\d{1,2})\s*\)\s*,\s*DATE\s*\(\s*(\d{4})\s*,\s*(\d{1,2})\s*,\s*(\d{1,2})\s*\)\s*\)\s*$/i;
const SERIES_RE = /^\s*GENERATESERIES\s*\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*(?:,\s*(-?\d+(?:\.\d+)?)\s*)?\)\s*$/i;

const Q = {
  snowflake: (n) => `"${n}"`, postgres: (n) => `"${n}"`, redshift: (n) => `"${n}"`, oracle: (n) => `"${n}"`,
  sqlserver: (n) => `[${n}]`, bigquery: (n) => `\`${n}\``, databricks: (n) => `\`${n}\``, mysql: (n) => `\`${n}\``,
};

function dateSql(cls, from, to) {
  const days = Math.round((Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10)) - Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10))) / 86400000) + 1;
  const q = (Q[cls] || Q.snowflake)('Date');
  switch (cls) {
    case 'snowflake': return `SELECT DATEADD(day, ROW_NUMBER() OVER (ORDER BY SEQ4()) - 1, DATE '${from}') AS ${q} FROM TABLE(GENERATOR(ROWCOUNT => ${days}))`;
    case 'postgres': case 'redshift': return `SELECT d::date AS ${q} FROM generate_series(DATE '${from}', DATE '${to}', INTERVAL '1 day') AS d`;
    case 'bigquery': return `SELECT d AS ${q} FROM UNNEST(GENERATE_DATE_ARRAY(DATE '${from}', DATE '${to}')) AS d`;
    case 'databricks': return `SELECT explode(sequence(DATE '${from}', DATE '${to}', INTERVAL 1 DAY)) AS ${q}`;
    case 'sqlserver': return `SELECT DATEADD(day, n, '${from}') AS ${q} FROM (SELECT TOP (${days}) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) - 1 AS n FROM sys.all_objects a CROSS JOIN sys.all_objects b) x`;
    case 'mysql': return `WITH RECURSIVE d AS (SELECT DATE '${from}' AS ${q} UNION ALL SELECT ${q} + INTERVAL 1 DAY FROM d WHERE ${q} < DATE '${to}') SELECT ${q} FROM d`;
    case 'oracle': return `SELECT DATE '${from}' + LEVEL - 1 AS ${q} FROM dual CONNECT BY LEVEL <= ${days}`;
    default: return null;
  }
}

function seriesSql(cls, lo, hi, step) {
  const n = Math.floor((hi - lo) / step) + 1;
  if (!(n > 0) || n > 1000000) return null;
  const q = (Q[cls] || Q.snowflake)('Value');
  switch (cls) {
    case 'snowflake': return `SELECT ${lo} + (ROW_NUMBER() OVER (ORDER BY SEQ4()) - 1) * ${step} AS ${q} FROM TABLE(GENERATOR(ROWCOUNT => ${n}))`;
    case 'postgres': case 'redshift': return `SELECT v AS ${q} FROM generate_series(${lo}, ${hi}, ${step}) AS v`;
    case 'bigquery': return `SELECT v AS ${q} FROM UNNEST(GENERATE_ARRAY(${lo}, ${hi}, ${step})) AS v`;
    case 'databricks': return `SELECT explode(sequence(${lo}, ${hi}, ${step})) AS ${q}`;
    case 'sqlserver': return `SELECT ${lo} + n * ${step} AS ${q} FROM (SELECT TOP (${n}) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) - 1 AS n FROM sys.all_objects a CROSS JOIN sys.all_objects b) x`;
    case 'mysql': return `WITH RECURSIVE s AS (SELECT ${lo} AS ${q} UNION ALL SELECT ${q} + ${step} FROM s WHERE ${q} + ${step} <= ${hi}) SELECT ${q} FROM s`;
    case 'oracle': return `SELECT ${lo} + (LEVEL - 1) * ${step} AS ${q} FROM dual CONNECT BY LEVEL <= ${n}`;
    default: return null;
  }
}

export function calcTableSource(expression, like) {
  if (!like?.class) return null;
  const text = String(expression || '').replace(/\s+/g, ' ');
  const pad = (x) => String(x).padStart(2, '0');
  let sql; let synthesized; let columns;
  const d = DATE_RE.exec(text);
  const s = !d && SERIES_RE.exec(text);
  if (d) {
    const from = `${d[1]}-${pad(d[2])}-${pad(d[3])}`; const to = `${d[4]}-${pad(d[5])}-${pad(d[6])}`;
    if (from > to) return null;
    sql = dateSql(like.class, from, to); synthesized = 'date'; columns = ['Date'];
  } else if (s) {
    const lo = Number(s[1]); const hi = Number(s[2]); const step = s[3] === undefined ? 1 : Number(s[3]);
    if (!(step > 0) || hi < lo) return null;
    sql = seriesSql(like.class, lo, hi, step); synthesized = 'series'; columns = ['Value'];
  }
  if (!sql) return null;
  return { kind: 'sql', class: like.class, server: like.server, warehouse: like.warehouse, httpPath: like.httpPath, database: like.database, schema: like.schema, sql, renames: {}, steps: [], synthesized, columns };
}

// the first warehouse source among a model's tables (for the connection a synthesized table uses)
export function warehouseLike(tables, parseM, params) {
  for (const t of tables) {
    const e = t.partitions?.[0]?.source;
    if (!e || e.type === 'calculated') continue;
    const src = parseM(e.expression || '', params);
    if (src.class && (src.kind === 'table' || src.kind === 'sql')) return src;
  }
  return null;
}
