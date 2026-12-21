// Power Query (M) partition expression -> where the data lives in the warehouse.
// Canonical copy: shared/lib/powerbi/ (vendored into every powerbi-to-* plugin).
// Omni queries the warehouse directly, so a Power BI table can become an Omni view only
// when its M resolves to a warehouse table or SQL. Transform steps Omni can't replay are
// reported, never silently dropped.

const CONNECTORS = [
  [/Snowflake\.Databases/, 'snowflake'], [/Sql\.Databases?/, 'sqlserver'], [/PostgreSQL\.Database/, 'postgres'],
  [/AmazonRedshift\.Database/, 'redshift'], [/MySQL\.Database/, 'mysql'], [/Oracle\.Database/, 'oracle'],
  [/GoogleBigQuery\.Database/, 'bigquery'], [/Databricks\.(?:Catalogs|Contents)/, 'databricks'], [/Teradata\.Database/, 'teradata'],
];
const FILES = /\b(Excel\.Workbook|Csv\.Document|File\.Contents|SharePoint\.\w+|Web\.Contents|Folder\.Files|Json\.Document|Xml\.Tables|OData\.Feed|Odbc\.\w+|PowerPlatform\.Dataflows|Lakehouse\.Contents|CommonDataService\.Database|Salesforce\.\w+|AnalysisServices\.Database|PowerBI\.Dataflows)\b/;
const REPLAYABLE = new Set(['RenameColumns', 'TransformColumnTypes', 'SelectColumns', 'RemoveColumns', 'ReorderColumns']);

const mstr = (s) => s.replace(/""/g, '"');

function args(text) {
  // top-level comma split of a call's argument list
  const out = []; let cur = ''; let d = 0; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { cur += c; if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } continue; }
    if (c === '"') { q = true; cur += c; continue; }
    if ('([{'.includes(c)) d++;
    if (')]}'.includes(c)) d--;
    if (c === ',' && d === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function callArgs(text, re) {
  const m = re.exec(text);
  if (!m) return null;
  let i = text.indexOf('(', m.index + m[0].length - 1);
  if (i < 0) return [];
  let d = 0; let q = false; const start = i + 1;
  for (; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') i++; else q = false; } continue; }
    if (c === '"') q = true;
    else if (c === '(') d++;
    else if (c === ')') { d--; if (d === 0) return args(text.slice(start, i)); }
  }
  return null;
}

export function parseM(expr, params = {}) {
  const text = String(expr || '');
  const val = (a) => {
    if (a === undefined) return undefined;
    const s = /^"((?:[^"]|"")*)"$/.exec(a.trim());
    if (s) return mstr(s[1]);
    const id = a.trim().replace(/^#"(.*)"$/, '$1');
    return params[id] !== undefined ? params[id] : undefined;
  };
  const steps = [...text.matchAll(/\bTable\.(\w+)\s*\(/g)].map((m) => m[1]).filter((s) => !REPLAYABLE.has(s));
  const renames = {};
  for (const m of text.matchAll(/Table\.RenameColumns\s*\(/g)) {
    const a = callArgs(text.slice(m.index), /Table\.RenameColumns\s*\(/);
    for (const pr of (a?.[1] || '').matchAll(/\{\s*"((?:[^"]|"")*)"\s*,\s*"((?:[^"]|"")*)"\s*\}/g)) renames[mstr(pr[2])] = mstr(pr[1]);
  }
  const base = { renames, steps: [...new Set(steps)] };
  const conn = CONNECTORS.find(([re]) => re.test(text));
  if (!conn) {
    const f = FILES.exec(text);
    return { kind: f ? 'file' : 'unsupported', detail: f ? f[1] : 'no recognized warehouse connector', ...base };
  }
  const [re, cls] = conn;
  const a = callArgs(text, new RegExp(re.source + String.raw`\s*\(`)) || [];
  const server = val(a[0]);
  let database = ['sqlserver', 'postgres', 'redshift', 'mysql'].includes(cls) ? val(a[1]) : undefined;
  const warehouse = cls === 'snowflake' ? val(a[1]) : undefined;
  const httpPath = cls === 'databricks' ? val(a[1]) : undefined;

  // native SQL
  const nq = callArgs(text, /Value\.NativeQuery\s*\(/);
  const inlineQuery = /\[\s*Query\s*=\s*"((?:[^"]|"")*)"/.exec(text);
  const sql = nq ? val(nq[1]) : inlineQuery ? mstr(inlineQuery[1]) : undefined;

  // navigation records {[Name="X", Kind="Y"]} / {[Schema="s", Item="t"]}
  const nav = [...text.matchAll(/\{\s*\[([^\]]*)\]\s*\}/g)].map((m) => Object.fromEntries([...m[1].matchAll(/(\w+)\s*=\s*("(?:[^"]|"")*"|[#\w"]+)/g)].map((kv) => [kv[1], val(kv[2])])));
  let schema; let table;
  for (const r of nav) {
    if (r.Item !== undefined) { schema = r.Schema ?? schema; table = r.Item; continue; }
    const kind = String(r.Kind || '').toLowerCase();
    if (kind === 'database') database = r.Name;
    else if (kind === 'schema') schema = r.Name;
    else if (kind === 'table' || kind === 'view') table = r.Name;
    else if (r.Name !== undefined) {
      // untyped Name navigation: [project|db], schema, table in order
      if (cls === 'bigquery') { if (!database) database = r.Name; else if (!schema) schema = r.Name; else table = r.Name; }
      else if (!schema && !table) schema = r.Name; else table = r.Name;
    }
  }
  if (sql && !table) return { kind: 'sql', class: cls, server, warehouse, httpPath, database, schema, sql, ...base };
  if (!table) return { kind: 'unsupported', class: cls, detail: 'could not find the source table in the Power Query navigation', ...base };
  return { kind: 'table', class: cls, server, warehouse, httpPath, database, schema, table, ...base };
}

// shared M parameters ("value" meta [IsParameterQuery = true, ...]) -> { name: value }
export function mParameters(expressions = []) {
  const out = {};
  for (const e of expressions) {
    const m = /^\s*"((?:[^"]|"")*)"\s*meta\s*\[/.exec(e.expression || '');
    if (m) out[e.name] = mstr(m[1]);
  }
  return out;
}
