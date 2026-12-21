// QuickSight datasets -> neutral tables, columns, relationships and data sources.
//
// A dataset is a tree of logical tables: leaves read one physical table (a warehouse table, custom SQL or an
// S3 file), inner nodes join two subtrees (JoinInstruction). QuickSight flattens the tree into one wide table;
// the summary keeps it as a star instead: one table per leaf, one relationship per join (several `a = b` pairs
// in an ON clause -> one relationship with column lists). The leftmost leaf (the one every join hangs off) takes
// the dataset's name. Data transforms: renames -> column names (physical_name keeps the warehouse name), casts ->
// a calculated field over the loaded column, projections -> hidden columns, row filters -> the leaf's SQL when
// they can be pushed down to it exactly, CreateColumnsOperation -> calculated fields (lowered by index.mjs).

import { createHash } from 'node:crypto';
import { Residue } from '../../../summary/neutral.mjs';
import { parseExpr, PARAM } from './lower.mjs';

export const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';
export const hash = (...p) => createHash('sha1').update(p.join('|')).digest('hex').slice(0, 8);
export const arnId = (a) => String(a || '').split('/').pop();
export const titleCase = (s) => String(s).replace(/[_]+/g, ' ').trim().split(/\s+/).map((w) => (/^id$/i.test(w) ? 'ID' : w === w.toUpperCase() && w.length > 1 ? w[0] + w.slice(1).toLowerCase() : w[0].toUpperCase() + w.slice(1))).join(' ');

export const TYPE = { STRING: 'text', INTEGER: 'integer', DECIMAL: 'number', DATETIME: 'timestamp', BOOLEAN: 'boolean', BIT: 'boolean', JSON: 'text' };
export const CAST_TYPE = { text: 'TEXT', integer: 'INTEGER', number: 'NUMBER', timestamp: 'TIMESTAMP', date: 'DATE', boolean: 'BOOLEAN' };
const DS_CLASS = { SNOWFLAKE: 'snowflake', POSTGRESQL: 'postgres', AURORA_POSTGRESQL: 'postgres', REDSHIFT: 'redshift', SQLSERVER: 'sqlserver', MYSQL: 'mysql', AURORA: 'mysql', MARIADB: 'mysql', ORACLE: 'oracle', DATABRICKS: 'databricks', BIGQUERY: 'bigquery', TERADATA: 'teradata', ATHENA: 'athena', PRESTO: 'presto', TRINO: 'trino' };
const DS_PARAMS = ['SnowflakeParameters', 'PostgreSqlParameters', 'AuroraPostgreSqlParameters', 'RedshiftParameters', 'SqlServerParameters', 'MySqlParameters', 'AuroraParameters', 'MariaDbParameters', 'OracleParameters', 'DatabricksParameters', 'TeradataParameters', 'PrestoParameters', 'TrinoParameters', 'BigQueryParameters', 'AthenaParameters'];
const QUOTE = { bigquery: '`', mysql: '`', databricks: '`' };
const JOIN = { LEFT: 'left', INNER: 'inner', OUTER: 'full', FULL: 'full', RIGHT: 'right' };

export class QsModel {
  constructor(input, { sources = {}, dialect, gap, note, question } = {}) {
    this.input = input; this.sources = sources || {}; this.dialect = dialect;
    this.gap = gap; this.note = note; this.question = question;
    this.tables = []; this.tableNames = new Set();
    this.relationships = [];
    this.dataSources = []; this.dsByArn = new Map();
    this.datasets = new Map(); // dataset ARN -> record (null when the dataset isn't in the input)
  }

  // ---------------------------------------------------------------- data sources
  connection(arn) {
    if (!arn) return null;
    if (this.dsByArn.has(arnId(arn))) return this.dsByArn.get(arnId(arn));
    const d = this.input.dataSources.get(arn) || [...this.input.dataSources.values()].find((x) => arnId(x.Arn) === arnId(arn));
    const pick = this.sources[arnId(arn)] || (d?.Name && this.sources[d.Name]) || this.sources['*'];
    const typeClass = DS_CLASS[d?.Type];
    if (!pick && !typeClass) {
      this.dsByArn.set(arnId(arn), null);
      this.gap(`connection:${arnId(arn)}`, `QuickSight data source ${arnId(arn)} isn't described in the export and isn't in the sources map; the tables that read it have no connection.`, 'degraded', `Pass sources with { "${arnId(arn)}": { "class": "snowflake", "server": "...", "dbname": "..." } }.`);
      return null;
    }
    const p = DS_PARAMS.map((k) => d?.DataSourceParameters?.[k]).find(Boolean) || {};
    const conn = { class: (pick && pick.class) || typeClass, ...(pick || {}) };
    if (!conn.server && p.Host) conn.server = p.Host;
    if (!conn.dbname && p.Database) conn.dbname = p.Database;
    if (!conn.warehouse && p.Warehouse) conn.warehouse = p.Warehouse;
    if (!conn.port && p.Port) conn.port = p.Port;
    const c = Object.fromEntries(['class', 'server', 'warehouse', 'dbname', 'httpPath', 'port', 'schema'].filter((k) => conn[k] !== undefined).map((k) => [k, conn[k]]));
    const id = `ds-${this.dataSources.length + 1}`;
    const rec = { id, type: conn.class, ...(conn.server ? { host: conn.server } : {}), ...(conn.dbname ? { database: conn.dbname } : {}), ...(conn.schema ? { schema: conn.schema } : {}), ...(conn.warehouse ? { warehouse: conn.warehouse } : {}), english: `${conn.class} connection${d?.Name ? ` '${d.Name}'` : ` ${arnId(arn)}`}${conn.server ? ` to ${conn.server}` : ''}${conn.dbname ? `, database ${conn.dbname}` : ''}`, connection: c };
    this.dataSources.push(rec);
    if (!conn.server) this.question(`Which server should the QuickSight data source ${d?.Name || arnId(arn)} (${conn.class}) use? It isn't in the export.`);
    const out = { id, conn, dialect: this.dialect || conn.class };
    this.dsByArn.set(arnId(arn), out);
    return out;
  }

  // ---------------------------------------------------------------- tables
  uniqueTable(base, dsName) {
    let n = base;
    if (this.tableNames.has(n.toLowerCase())) n = `${base} (${dsName})`;
    let k = 2; const b = n;
    while (this.tableNames.has(n.toLowerCase())) n = `${b} ${k++}`;
    this.tableNames.add(n.toLowerCase());
    return n;
  }

  dataset(arn) {
    const key = arnId(arn);
    if (this.datasets.has(key)) return this.datasets.get(key);
    const ds = this.input.datasets.get(arn) || [...this.input.datasets.values()].find((d) => arnId(d.Arn) === key || d.DataSetId === key);
    if (!ds) {
      this.datasets.set(key, null);
      this.gap(`dataset:${key}`, `Dataset ${key} is used by the analysis but its definition (describe-data-set JSON) isn't in the export; its visuals and calculated fields can't be migrated.`, 'degraded', 'Add the dataset JSON to the export.');
      return null;
    }
    const rec = { arn: ds.Arn || key, key, ds, name: ds.Name || key, leaves: [], cols: new Map(), created: [], casts: [], root: null, edges: [] };
    this.datasets.set(key, rec);
    const where = `Dataset ${rec.name}`;
    if (ds.ImportMode === 'SPICE') this.note(`${where} is a SPICE copy in QuickSight; the summary reads its source tables directly (refresh schedules aren't migrated).`);
    const logical = ds.LogicalTableMap || {}; const phys = ds.PhysicalTableMap || {};
    const referenced = new Set(Object.values(logical).flatMap((l) => [l.Source?.JoinInstruction?.LeftOperand, l.Source?.JoinInstruction?.RightOperand]).filter(Boolean));
    const rootId = Object.keys(logical).find((k) => !referenced.has(k)) || Object.keys(logical)[0];
    const byId = new Map();
    const filters = [];
    const walk = (lid, depth) => {
      const l = logical[lid];
      if (!l) throw new Residue(`logical table ${lid} is missing`);
      if (depth > 40) throw new Residue('the join tree nests more than 40 levels');
      let node;
      if (l.Source?.PhysicalTableId) {
        const leaf = this.leaf(rec, lid, l, phys[l.Source.PhysicalTableId], l.Source.PhysicalTableId);
        rec.leaves.push(leaf);
        node = { lid, l, leaves: [leaf] };
      } else if (l.Source?.JoinInstruction) {
        const j = l.Source.JoinInstruction;
        const L = walk(j.LeftOperand, depth + 1); const R = walk(j.RightOperand, depth + 1);
        node = { lid, l, join: j, left: L, right: R, leaves: [...L.leaves, ...R.leaves] };
        byId.set(lid, node);
        this.join(rec, node, byId);
      } else if (l.Source?.DataSetArn) {
        throw new Residue(`logical table ${l.Alias || lid} is built on another dataset (${arnId(l.Source.DataSetArn)})`);
      } else throw new Residue(`logical table ${l.Alias || lid} has no source`);
      byId.set(lid, node);
      this.transforms(rec, node, filters);
      return node;
    };
    let root = null;
    try { root = rootId ? walk(rootId, 0) : null; } catch (e) {
      if (!(e instanceof Residue)) throw e;
      this.gap(`dataset:${key}`, `${where}: ${e.message}; the dataset isn't migrated.`, 'degraded', 'Rebuild the dataset in the target by hand.');
      for (const leaf of rec.leaves) this.tableNames.delete(leaf.name.toLowerCase());
      rec.leaves = []; rec.edges = [];
      this.datasets.set(key, null);
      return null;
    }
    rec.root = rec.leaves[0] || null;
    // projections and the dataset's output columns: what the analysis can see
    const projected = rec.projected || (ds.OutputColumns?.length ? new Set(ds.OutputColumns.map((c) => c.Name)) : null);
    for (const leaf of rec.leaves) for (const c of leaf.cols) {
      if (!rec.cols.has(c.name)) rec.cols.set(c.name, c);
      if (projected && !projected.has(c.name) && !rec.created.some((x) => x.name === c.name)) c.hidden = true;
    }
    for (const f of filters) this.rowFilter(rec, f, byId);
    // casts the warehouse doesn't do: the loaded column stays hidden, a calculated field converts it
    for (const leaf of rec.leaves) for (const c of leaf.cols) {
      if (!c.castOp) continue;
      const to = TYPE[c.castOp.NewColumnType];
      if (!to || to === c.type || (c.type === 'integer' && to === 'number')) { if (to) c.type = to; continue; }
      const raw = `${c.name} (as loaded)`;
      rec.casts.push({ leaf, name: c.name, raw, to, from: c.type, format: c.castOp.Format, sub: c.castOp.SubType });
      rec.cols.set(c.name, { cast: true, name: c.name, leaf });
      c.name = raw; c.hidden = true;
    }
    for (const leaf of rec.leaves) this.finishLeaf(rec, leaf);
    for (const e of rec.edges) if (e.rel) this.relationships.push(e.rel);
    return rec;
  }

  leaf(rec, lid, l, p, pid) {
    const src = p?.RelationalTable || p?.CustomSql || p?.S3Source;
    const conn = this.connection(src?.DataSourceArn);
    const base = rec.leaves.length === 0 ? rec.name : titleCase(l.Alias || p?.RelationalTable?.Name || p?.CustomSql?.Name || lid);
    const name = this.uniqueTable(base, rec.name);
    const cols = (p?.RelationalTable?.InputColumns || p?.CustomSql?.Columns || p?.S3Source?.InputColumns || []).map((c) => ({ name: c.Name, physical: c.Name, type: TYPE[c.Type] || 'text', srcType: c.Type }));
    const leaf = { lid, pid, p, alias: l.Alias || lid, name, conn, cols, keys: new Set(), filters: [] };
    for (const c of cols) c.leaf = leaf;
    return leaf;
  }

  // the column called `name` in a subtree (the leftmost one, as QuickSight resolves a duplicate)
  find(node, name) {
    for (const leaf of node.leaves) { const c = leaf.cols.find((x) => x.name === name); if (c) return c; }
    return null;
  }

  join(rec, node, byId) {
    const j = node.join;
    const where = `Dataset ${rec.name}: join ${node.l.Alias || node.lid}`;
    let pairs;
    try { pairs = this.onPairs(node, byId); } catch (e) {
      if (!(e instanceof Residue)) throw e;
      this.gap(`join:${rec.name}/${node.l.Alias || node.lid}`, `${where} (${j.OnClause}): ${e.message}; the relationship isn't built.`, 'degraded', 'Relate the tables in the target by hand.');
      return;
    }
    const from = pairs.map((p) => p.l); const to = pairs.map((p) => p.r);
    const lt = new Set(from.map((c) => c.leaf)); const rt = new Set(to.map((c) => c.leaf));
    if (lt.size !== 1 || rt.size !== 1) {
      this.gap(`join:${rec.name}/${node.l.Alias || node.lid}`, `${where} (${j.OnClause}) matches columns of several tables on one side; the relationship isn't built.`, 'degraded', 'Relate the tables in the target by hand.');
      return;
    }
    const L = [...lt][0]; const R = [...rt][0];
    for (const c of [...from, ...to]) c.leaf.keys.add(c.name);
    const type = JOIN[String(j.Type || 'LEFT').toUpperCase()] || 'left';
    if (type === 'right') this.gap(`join:${rec.name}/${node.l.Alias || node.lid}`, `${where} is a RIGHT join in QuickSight (every ${R.name} row is kept, matched or not); the relationship keeps every ${L.name} row instead.`, 'degraded', 'Check totals by the joined table with parity.');
    const unique = j.RightJoinKeyProperties?.UniqueKey === true;
    const one2one = unique && j.LeftJoinKeyProperties?.UniqueKey === true;
    if (!unique) rec.assumed = true;
    rec.edges.push({ from: L, to: R, node, cols: () => [from.map((c) => `${L.name}.${c.name}`), to.map((c) => `${R.name}.${c.name}`)], type, one2one });
  }

  // ON clause -> [{ l: left column, r: right column }], every condition `{a} = {b}` joined by AND
  onPairs(node, byId) {
    const ast = parseExpr(node.join.OnClause);
    const eqs = [];
    const flat = (n) => {
      while (n?.t === 'paren') n = n.a;
      if (n?.t === 'bin' && n.op === 'AND') { flat(n.a); flat(n.b); return; }
      if (n?.t === 'bin' && n.op === '=' && n.a?.t === 'ref' && n.b?.t === 'ref') { eqs.push([n.a.name, n.b.name]); return; }
      throw new Residue('the ON clause is not a list of column = column conditions');
    };
    flat(ast);
    const locate = (name, side) => {
      if (name.startsWith(PARAM)) throw new Residue('the ON clause reads a parameter');
      const dot = name.indexOf('.');
      if (dot > 0 && byId.has(name.slice(0, dot))) {
        const sub = byId.get(name.slice(0, dot));
        const c = this.find(sub, name.slice(dot + 1));
        if (c && side.leaves.includes(c.leaf)) return c;
        return null;
      }
      return this.find(side, name);
    };
    return eqs.map(([a, b]) => {
      let l = locate(a, node.left); let r = locate(b, node.right);
      if (!l || !r) { l = locate(b, node.left); r = locate(a, node.right); }
      if (!l || !r) throw new Residue(`can't place {${a}} = {${b}} on the two sides of the join`);
      return { l, r };
    });
  }

  transforms(rec, node, filters) {
    const where = `Dataset ${rec.name}${node.l.Alias ? ` (${node.l.Alias})` : ''}`;
    for (const t of node.l.DataTransforms || []) {
      const [kind, d] = Object.entries(t)[0] || [];
      if (kind === 'RenameColumnOperation') {
        const c = this.find(node, d.ColumnName);
        const cr = rec.created.find((x) => x.name === d.ColumnName);
        if (c) c.name = d.NewColumnName; else if (cr) cr.name = d.NewColumnName;
        else this.gap(`dataset:${rec.key}`, `${where}: rename of ${d.ColumnName} to ${d.NewColumnName} names a column that isn't there.`, 'cosmetic');
      } else if (kind === 'CastColumnTypeOperation') {
        const c = this.find(node, d.ColumnName);
        if (c) c.castOp = d; else this.gap(`dataset:${rec.key}`, `${where}: cast of ${d.ColumnName} names a column that isn't there.`, 'cosmetic');
      } else if (kind === 'CreateColumnsOperation') {
        for (const c of d.Columns || []) rec.created.push({ name: c.ColumnName, expression: c.Expression, id: c.ColumnId });
      } else if (kind === 'FilterOperation') {
        filters.push({ node, expr: d.ConditionExpression });
      } else if (kind === 'ProjectOperation') {
        rec.projected = new Set(d.ProjectedColumns || []);
      } else if (kind === 'TagColumnOperation') {
        const c = this.find(node, d.ColumnName);
        for (const tag of d.Tags || []) {
          if (c && tag.ColumnDescription?.Text) c.english = tag.ColumnDescription.Text;
          if (c && tag.ColumnGeographicRole) c.geo = tag.ColumnGeographicRole;
        }
      } else if (kind === 'UntagColumnOperation') {
        continue;
      } else if (kind === 'OverrideDatasetParameterOperation') {
        this.gap(`dataset:${rec.key}`, `${where}: dataset parameter override ${d.ParameterName} isn't migrated.`, 'degraded');
      } else if (kind) this.gap(`dataset:${rec.key}`, `${where}: data transform ${kind} isn't migrated.`, 'degraded');
    }
  }

  // a dataset row filter -> the SQL of the one table it reads, when filtering that table first gives the same rows
  rowFilter(rec, f, byId) {
    const where = `Dataset ${rec.name}: row filter ${f.expr}`;
    const fail = (why) => this.gap(`dataset:${rec.key}`, `${where} isn't applied (${why}).`, 'degraded', 'Add the condition to the table\'s SQL or as a filter on every page.');
    let ast;
    try { ast = parseExpr(f.expr); } catch (e) { if (!(e instanceof Residue)) throw e; return fail(e.message); }
    const cols = [];
    const visit = (n) => { if (!n || typeof n !== 'object') return; if (n.t === 'ref') cols.push(n.name); for (const v of Object.values(n)) if (Array.isArray(v)) v.forEach(visit); else if (v && typeof v === 'object') visit(v); };
    visit(ast);
    const hits = cols.map((n) => this.find(f.node, n));
    if (!cols.length || hits.some((c) => !c)) return fail('it reads something that isn\'t a column of the dataset\'s tables');
    const leaves = new Set(hits.map((c) => c.leaf));
    if (leaves.size !== 1) return fail('it reads columns of several tables');
    const leaf = [...leaves][0];
    // the filter commutes with every join between its node and the leaf: the leaf's side of each join keeps its rows
    const path = (n) => (n.leaves.length === 1 ? [] : n.left.leaves.includes(leaf) ? [{ n, side: 'left' }, ...path(n.left)] : [{ n, side: 'right' }, ...path(n.right)]);
    for (const { n, side } of path(f.node)) {
      const t = String(n.join.Type || 'LEFT').toUpperCase();
      const ok = side === 'left' ? ['LEFT', 'INNER'].includes(t) : ['RIGHT', 'INNER'].includes(t);
      if (!ok) return fail(`it filters ${leaf.name} after a ${t} join that keeps unmatched rows`);
    }
    if (!leaf.conn) return fail(`${leaf.name} has no warehouse connection`);
    const q = QUOTE[leaf.conn.dialect] || '"';
    const qi = (s) => `${q}${String(s).replace(new RegExp(q === '`' ? '`' : '"', 'g'), q + q)}${q}`;
    try { leaf.filters.push(sqlCondition(ast, (name) => qi(leaf.cols.find((c) => c.name === name)?.physical ?? name))); } catch (e) { if (!(e instanceof Residue)) throw e; return fail(e.message); }
    this.note(`Dataset ${rec.name}: row filter ${f.expr} is applied in the SQL of table ${leaf.name}.`);
  }

  finishLeaf(rec, leaf) {
    const p = leaf.p; const conn = leaf.conn;
    const q = QUOTE[conn?.dialect] || '"';
    const qi = (s) => `${q}${String(s).replace(new RegExp(q === '`' ? '`' : '"', 'g'), q + q)}${q}`;
    let physical; let english;
    const rt = p?.RelationalTable; const cs = p?.CustomSql;
    if (conn && (rt || cs)) {
      const database = rt ? rt.Catalog || conn.conn.dbname : undefined;
      if (leaf.filters.length) {
        const from = rt ? [database, rt.Schema, rt.Name].filter(Boolean).map(qi).join('.') : `(${cs.SqlQuery}) q`;
        const sql = `SELECT * FROM ${from} WHERE ${leaf.filters.map((f) => `(${f})`).join(' AND ')}`;
        physical = { sql, load: [{ kind: 'warehouse', data_source: conn.id, relation: { kind: 'sql', sql } }] };
        english = `${rt ? [database, rt.Schema, rt.Name].filter(Boolean).join('.') : 'custom SQL'} on ${conn.conn.class}, filtered as the dataset filters it`;
      } else if (rt) {
        const rel = { ...(database ? { database } : {}), ...(rt.Schema ? { schema: rt.Schema } : {}), table: rt.Name };
        physical = { ...rel, load: [{ kind: 'warehouse', data_source: conn.id, relation: { kind: 'table', ...rel } }] };
        english = `${[database, rt.Schema, rt.Name].filter(Boolean).join('.')} on ${conn.conn.class}`;
      } else {
        physical = { sql: cs.SqlQuery, load: [{ kind: 'warehouse', data_source: conn.id, relation: { kind: 'sql', sql: cs.SqlQuery } }] };
        english = `custom SQL ${cs.Name || ''} on ${conn.conn.class}`.replace(/\s+/g, ' ');
      }
    } else {
      physical = { table: rt?.Name || cs?.Name || leaf.alias };
      english = p?.S3Source ? 'an S3 file' : 'a source the export does not describe';
      this.gap(`table:${leaf.name}`, `Table ${leaf.name} has no warehouse source in the export (${p?.S3Source ? 'an S3 / uploaded file' : !p ? 'no physical table' : 'no connection for its data source'}); point it at the real table.`, 'degraded', 'Pick the connection at Pre-check.');
      if (leaf.filters.length) this.gap(`table:${leaf.name}`, `Table ${leaf.name}: the dataset's row filter isn't applied (no SQL to put it in).`, 'degraded');
    }
    const columns = leaf.cols.map((c) => ({
      name: c.name, ...(c.physical !== c.name ? { physical_name: c.physical } : {}), type: c.type, role: roleOf(c, leaf),
      ...(c.english ? { english: c.english } : {}), ...(c.hidden ? { hidden: true } : {}),
    }));
    const t = { id: `t-${slug(leaf.name)}-${hash(rec.key, leaf.lid)}`, name: leaf.name, english: `Table ${leaf.name}: ${english}.`, ...(conn ? { data_source: conn.id } : {}), physical, columns, source_ref: `${rec.name}:${leaf.alias}` };
    leaf.table = t;
    this.tables.push(t);
    for (const e of rec.edges.filter((x) => x.to === leaf || x.from === leaf)) {
      if (e.rel || !e.from.table || !e.to.table) continue;
      const [from, to] = e.cols();
      const by = from.map((x) => x.slice(e.from.name.length + 1)).join(' and ');
      e.rel = {
        from: from.length === 1 ? from[0] : from, to: to.length === 1 ? to[0] : to, cardinality: e.one2one ? 'one_to_one' : 'many_to_one', active: true,
        ...(e.type === 'inner' || e.type === 'full' ? { join: e.type } : {}),
        english: `Each ${e.from.name} row belongs to ${e.one2one ? 'exactly ' : ''}one ${e.to.name} (by ${by})${e.type === 'inner' ? `; ${e.from.name} rows with no match are dropped (inner join)` : e.type === 'full' ? '; unmatched rows of both sides are kept (full outer join)' : ''}.`,
      };
    }
  }

  // the table a row expression over `tables` lives on: one the others can be reached from (many -> one)
  homeOf(rec, tables) {
    const reach = (t) => {
      const seen = new Set([t]); const stack = [t];
      while (stack.length) { const x = stack.pop(); for (const e of rec.edges) if (e.rel && e.from.name === x && !seen.has(e.to.name)) { seen.add(e.to.name); stack.push(e.to.name); } }
      return seen;
    };
    const list = [...new Set(tables)];
    if (!list.length) return rec.root?.name || null;
    const order = rec.leaves.map((l) => l.name);
    const cands = list.filter((t) => list.every((u) => reach(t).has(u)));
    if (cands.length) return cands.sort((a, b) => order.indexOf(a) - order.indexOf(b))[0];
    const r = rec.root?.name;
    if (r && list.every((u) => reach(r).has(u))) return r;
    return null;
  }
}

function roleOf(c, leaf) {
  if (c.type === 'timestamp' || c.type === 'date') return 'date';
  if (leaf.keys.has(c.name) || /(^|_|\s)(id|key)$/i.test(c.name)) return 'key';
  if (c.type === 'number' || c.type === 'integer') return 'measure_base';
  return 'dimension';
}

// a QuickSight condition over one table's own columns -> warehouse SQL (a small, exact subset)
export function sqlCondition(n, col) {
  const lit = (x) => (x.t === 'num' ? String(x.v) : x.t === 'str' ? `'${String(x.v).replace(/'/g, "''")}'` : x.t === 'bool' ? (x.v ? 'TRUE' : 'FALSE') : x.t === 'null' ? 'NULL' : null);
  const S = (x) => {
    const l = lit(x); if (l !== null) return l;
    switch (x.t) {
      case 'paren': return `(${S(x.a)})`;
      case 'ref': if (x.name.startsWith(PARAM)) throw new Residue('it reads a parameter'); return col(x.name);
      case 'un': return x.op === 'NOT' ? `NOT (${S(x.a)})` : `-(${S(x.a)})`;
      case 'bin': if (!['AND', 'OR', '=', '<>', '<', '<=', '>', '>=', '+', '-', '*', '/'].includes(x.op)) throw new Residue(`operator ${x.op}`); return `(${S(x.a)} ${x.op} ${S(x.b)})`;
      case 'in': { const items = x.list.map((i) => { const v = lit(i); if (v === null) throw new Residue('an IN list that isn\'t literal values'); return v; }); return `(${S(x.a)} ${x.not ? 'NOT IN' : 'IN'} (${items.join(', ')}))`; }
      case 'call':
        if (x.fn === 'QS_ISNULL') return `(${S(x.args[0])} IS NULL)`;
        if (x.fn === 'QS_ISNOTNULL') return `(${S(x.args[0])} IS NOT NULL)`;
        throw new Residue(`function ${x.fn.slice(3).toLowerCase()}() in a row filter`);
      default: throw new Residue(`${x.t} in a row filter`);
    }
  };
  return S(n);
}
