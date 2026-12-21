// Qlik data connections -> the converter's sources.json entries, so Power BI connects to the
// same database the Qlik app does (Snowflake account + warehouse + database, SQL Server host,
// Databricks HTTP path …). App exports redact connection strings; Qlik Cloud's REST API
// (GET /api/v1/data-connections) returns them without passwords.

const CLASS_OF = [
  [/snowflake/i, 'snowflake'],
  [/redshift/i, 'redshift'],
  [/postgres/i, 'postgres'],
  [/databricks|spark/i, 'databricks'],
  [/big\s*query|google_?bq/i, 'bigquery'],
  [/sql\s*server|mssql|azure\s*sql|synapse|sqloledb|sqlncli|msoledbsql/i, 'sqlserver'],
  [/oracle/i, 'oracle'],
  [/mysql|maria/i, 'mysql'],
  [/teradata/i, 'teradata'],
];

export function classOf(...hints) {
  const s = hints.filter(Boolean).join(' ');
  for (const [re, c] of CLASS_OF) if (re.test(s)) return c;
  return null;
}

// CUSTOM CONNECT TO "provider=…;host=…;warehouse=…;database=…;" (or ODBC/OLEDB strings)
export function parseConnectStatement(stmt, datasourceID) {
  const raw = String(stmt || '');
  const inner = /CONNECT\s+(?:\d+\s+)?TO\s+(?:"([^"]*)"|'([^']*)'|\[([^\]]*)\])/i.exec(raw);
  const body = inner ? (inner[1] ?? inner[2] ?? inner[3]) : raw;
  const kv = {};
  for (const part of body.split(';')) {
    const m = /^\s*([^=]+?)\s*=\s*(.*?)\s*$/.exec(part);
    if (m) kv[m[1].toLowerCase().replace(/[\s_]/g, '')] = m[2].replace(/^\{|\}$/g, '');
  }
  const pick = (...keys) => { for (const k of keys) if (kv[k]) return kv[k]; return undefined; };
  const cls = classOf(datasourceID, kv.provider, kv.driver, kv.dsn, raw);
  if (!cls) return null;
  const out = { class: cls };
  let server = pick('server', 'host', 'serverhost', 'hostname', 'datasource', 'account');
  // an account locator (xy12345 or xy12345.eu-west-1) -> its host name
  if (cls === 'snowflake' && server && !/snowflakecomputing\.(com|cn)/i.test(server) && !/^https?:\/\//i.test(server)) server = `${server}.snowflakecomputing.com`;
  if (server) out.server = server.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const port = pick('port'); if (port && !/^(443|1433|5432|5439|3306)$/.test(port)) out.port = port;
  const wh = pick('warehouse'); if (wh) out.warehouse = wh;
  const db = pick('database', 'db', 'dbname', 'initialcatalog', cls === 'databricks' ? 'catalog' : '_'); if (db) out.dbname = db;
  const schema = pick('schema', 'currentschema'); if (schema) out.schema = schema;
  const http = pick('httppath'); if (http) out.httpPath = http;
  const project = pick('projectid', 'project', cls === 'bigquery' ? 'catalog' : '_'); if (project) out.project = project;
  return out;
}

// a script's connection name may carry its space: 'Finance:Snowflake_Prod'
export function splitName(name) {
  const m = /^([^:]+):(.+)$/.exec(String(name));
  return m ? { space: m[1].trim(), conn: m[2].trim() } : { space: null, conn: String(name).trim() };
}

// the connections a script uses -> { found: { name: entry }, missing: [name], files: [name] }
export function sourcesFor(used, list, spaces = new Map()) {
  const found = {}; const missing = []; const files = [];
  for (const name of used) {
    const { space, conn } = splitName(name);
    const hits = list.filter((c) => String(c.qName).toLowerCase() === conn.toLowerCase());
    const hit = hits.length > 1 && space ? hits.find((c) => (spaces.get(c.space) || '').toLowerCase() === space.toLowerCase()) : hits[0];
    if (!hit) { missing.push(name); continue; }
    if (/folder|file|datafiles/i.test(`${hit.qType || ''} ${hit.datasourceID || ''}`) && !classOf(hit.datasourceID, hit.qConnectStatement)) { files.push(name); continue; }
    const entry = parseConnectStatement(hit.qConnectStatement, hit.datasourceID || hit.qType);
    if (entry?.server || entry?.project || entry?.httpPath) found[name] = entry;
    else missing.push(name);
  }
  return { found, missing, files };
}

async function getAll(tenant, apiKey, path, fetchImpl) {
  const out = [];
  let url = `${tenant}${path}`;
  for (let page = 0; url && page < 50; page++) {
    const r = await fetchImpl(url, { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' } });
    if (r.status === 401 || r.status === 403) throw new Error(`Qlik Cloud refused the API key (${r.status}). Check the key and that it belongs to ${tenant}.`);
    if (!r.ok) throw new Error(`Qlik Cloud ${path} returned ${r.status}`);
    const j = await r.json();
    out.push(...(j.data || []));
    const next = j.links?.next?.href;
    url = next ? (next.startsWith('http') ? next : `${tenant}${next}`) : null;
  }
  return out;
}

export function normTenant(t) {
  let s = String(t || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  return s;
}

// every data connection the API key can see, plus space names (for 'Space:Conn' names)
export async function fetchQlikConnections(tenantUrl, apiKey, fetchImpl = fetch) {
  const tenant = normTenant(tenantUrl);
  if (!tenant || !apiKey) throw new Error('Qlik Cloud tenant URL and API key are both needed');
  const list = await getAll(tenant, apiKey, '/api/v1/data-connections?limit=100', fetchImpl);
  const spaces = new Map();
  try { for (const s of await getAll(tenant, apiKey, '/api/v1/spaces?limit=100', fetchImpl)) spaces.set(s.id, s.name); } catch { /* names only help with duplicates */ }
  return { list, spaces };
}
