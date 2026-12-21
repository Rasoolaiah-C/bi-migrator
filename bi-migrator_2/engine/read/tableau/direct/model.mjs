// The workbook's data model, read straight from ATA's parsed .twb (read/tableau/via-powerbi/vendor/twb.mjs):
// data sources and their connections, logical tables, columns, relationships (object model and
// classic joins, several columns per join kept as lists), parameters, and an index that resolves the
// [field] names Tableau formulas and shelves use. Nothing here is translated into any target.

import { createHash } from 'node:crypto';

export const TYPE = { string: 'text', integer: 'integer', real: 'number', date: 'date', datetime: 'timestamp', boolean: 'boolean' };
const KEYISH = /(_KEY|_ID|^ID|^KEY|_CODE| ID| Key)$/i;
// connection classes that read files (the file travels with a .twbx) and those that aren't a source at all
const FILE_CLASSES = new Set(['excel-direct', 'textscan', 'excel', 'csv', 'json', 'pdf', 'statfile']);
const EXTRACT_CLASSES = new Set(['hyper', 'dataengine']);
const PUBLISHED_CLASSES = new Set(['sqlproxy']);
const KIND_OF = { sqlserver: 'sqlserver', snowflake: 'snowflake', postgres: 'postgres', redshift: 'redshift', bigquery: 'bigquery', databricks: 'databricks', oracle: 'oracle', mysql: 'mysql', teradata: 'teradata', 'azure_sqldb': 'sqlserver', 'azure-sql': 'sqlserver', 'excel-direct': 'excel', textscan: 'csv' };

export const norm = (s) => String(s || '').toLowerCase().replace(/[\s_]+/g, '');
export const hash = (...p) => createHash('sha1').update(p.join('|')).digest('hex').slice(0, 8);
export const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';

function formatFor(code) {
  const f = String(code || '');
  if (!f) return undefined;
  if (/^p/i.test(f)) return '0.0%';
  if (/^c/i.test(f)) return '$#,##0.00';
  if (/^n/i.test(f)) return '#,##0.##';
  return undefined;
}

export class TableauModel {
  constructor(ir, { sources } = {}) {
    this.ir = ir;
    this.sources = sources || {};
    this.tables = new Map();      // summary table name -> { name, conn, rel, ds, columns: [], source_ref, problem? }
    this.tableKeys = new Map();   // physical key -> table name (one table per physical table, shared across data sources)
    this.relationships = [];      // { from: [refs], to: [refs], fromTable, toTable, cardinality, active, join? }
    this.dsInfo = new Map();      // datasource name -> { caption, index, byCaption, byNorm, calcs, primary, relTables }
    this.dataSources = [];        // summary data_sources
    this.dsKeys = new Map();
    this.params = new Map();      // name / caption (lower case) -> summary parameter
    this.paramList = [];
    this.gaps = [];               // { item, english, severity }
    this.notes = [];
  }

  gap(item, english, severity = 'degraded', suggestion) { this.gaps.push({ item, english, severity, ...(suggestion ? { suggestion } : {}) }); }

  build() {
    for (const g of this.ir.gaps || []) this.gap(`${g.kind}${g.datasource ? `:${g.datasource}` : ''}`, g.detail.replace(/Power BI|Power Query|Table\.Combine/g, 'the target'), g.kind === 'story' ? 'cosmetic' : 'degraded');
    for (const ds of this.ir.datasources) {
      const info = this.addDatasource(ds);
      if (info.primary) this.addRelationships(ds, info);
    }
    this.addParameters();
    return this;
  }

  // ------------------------------------------------------------ connections -> data_sources
  connectionOf(c) {
    if (!c) return null;
    // ATA's --sources map fills what the workbook doesn't say (keyed by connection name, caption or '*')
    const extra = this.sources[c.name] || this.sources[c.caption] || this.sources['*'];
    const merged = extra && !c.server && !FILE_CLASSES.has(c.class) ? { ...c, ...Object.fromEntries(Object.entries(extra).filter(([k, v]) => v && !c[k])) } : c;
    return merged;
  }

  dataSourceId(c) {
    if (!c || !c.class || EXTRACT_CLASSES.has(c.class) || PUBLISHED_CLASSES.has(c.class)) return null;
    const conn = Object.fromEntries(Object.entries({ class: c.class, server: c.server, port: c.port, dbname: c.dbname, schema: c.schema, warehouse: c.warehouse, httpPath: c.httpPath, filename: c.filename }).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    const key = JSON.stringify(conn);
    if (!this.dsKeys.has(key)) {
      const id = `ds-${this.dataSources.length + 1}`;
      this.dsKeys.set(key, id);
      const file = FILE_CLASSES.has(c.class);
      const type = KIND_OF[c.class] || c.class;
      this.dataSources.push({
        id, type,
        ...(c.server ? { host: c.server } : {}), ...(file && c.filename ? { path: c.filename } : {}),
        ...(c.dbname && !file ? { database: c.dbname } : {}), ...(c.schema ? { schema: c.schema } : {}), ...(c.warehouse ? { warehouse: c.warehouse } : {}),
        english: file ? `${type} file ${c.filename || '(name not in the workbook)'}` : `${type} connection${c.server ? ` to ${c.server}` : ' (server not in the workbook)'}${c.dbname ? `, database ${c.dbname}` : ''}`,
        connection: conn,
      });
    }
    return this.dsKeys.get(key);
  }

  // ------------------------------------------------------------ tables + columns
  uniqueTableName(base) { let n = base; let k = 2; while (this.tables.has(n)) n = `${base} (${k++})`; return n; }
  uniqueColumn(t, base) {
    const taken = (x) => t.columns.some((c) => c.name.toLowerCase() === x.toLowerCase());
    let n = base; let k = 2;
    while (taken(n)) n = `${base} (${k++})`;
    return n;
  }

  addDatasource(ds) {
    const info = { name: ds.name, caption: ds.caption, index: new Map(), byCaption: new Map(), byNorm: new Map(), calcs: new Map(), relTables: new Map(), primary: null, cols: new Map(ds.columns.map((c) => [c.name, c])) };
    this.dsInfo.set(ds.name, info);
    const conns = ds.connections.map((c) => this.connectionOf(c));
    const connByName = new Map(conns.map((c) => [c.name, c]));
    const defaultConn = conns[0];
    const where = `datasource:${ds.caption}`;
    if (defaultConn && EXTRACT_CLASSES.has(defaultConn.class)) this.gap(where, `Data source "${ds.caption}" reads only a Tableau extract (.hyper), not the database it was extracted from; point its tables at the original source.`, 'degraded', 'Pick the warehouse connection for it at Pre-check.');
    if (defaultConn && PUBLISHED_CLASSES.has(defaultConn.class)) this.gap(where, `Data source "${ds.caption}" is published on Tableau Server; its tables and joins live there, not in the workbook. Only the fields the workbook uses are known.`, 'degraded', 'Download the published data source (.tdsx) and migrate it with the workbook.');

    let tables = ds.tables;
    if (!tables.length && ds.columns.some((c) => !c.calc && !c.group && !c.bin && !c.unsupportedCalc && !c.name.startsWith('__tableau_internal'))) {
      tables = [{ id: '__datasource__', kind: 'unknown', table: ds.caption, caption: ds.caption, columns: [] }];
      this.gap(where, `Data source "${ds.caption}" has no connection or table in the workbook; its fields are kept on a table named "${ds.caption}" that has to be pointed at the real data.`, 'degraded');
    }
    const physKey = (t) => {
      const c = connByName.get(t.connection) || defaultConn;
      return t.kind === 'sql' ? `sql|${c?.server}|${c?.dbname}|${t.sql}` : `tbl|${c?.class}|${c?.server}|${t.database || c?.dbname}|${t.schema || c?.schema}|${t.table}|${t.kind}`;
    };
    const perDs = new Map();
    for (const t of tables) perDs.set(physKey(t), (perDs.get(physKey(t)) || 0) + 1);
    for (const t of tables) {
      const c = connByName.get(t.connection) || defaultConn;
      // the same physical table twice in one data source is a role-playing table (Ship Date / Due Date over one
      // date table): each logical table stays separate so each keeps its own relationship
      const key = perDs.get(physKey(t)) > 1 ? `${physKey(t)}|${ds.name}|${t.id}` : physKey(t);
      let name = this.tableKeys.get(key);
      if (!name) {
        name = this.uniqueTableName(t.caption || (t.kind === 'sql' ? t.id : t.table) || t.id || 'Table');
        this.tableKeys.set(key, name);
        this.tables.set(name, { name, conn: c, rel: t, ds: ds.caption, columns: [], source_ref: t.objectId || t.id || name });
      }
      info.relTables.set(t.id, name);
      if (!info.primary) info.primary = name;
    }
    if (!info.primary) {
      if (ds.columns.length) this.gap(where, `Data source "${ds.caption}" has no table the workbook describes; it was left out.`, 'degraded');
      return info;
    }

    const addCol = (tableName, local, remote, datatype) => {
      const t = this.tables.get(tableName);
      if (!t) return;
      const meta = info.cols.get(local);
      if (meta && (meta.calc || meta.group || meta.bin || meta.unsupportedCalc)) return;
      let col = t.columns.find((c) => c.physical === remote);
      if (!col) {
        const display = meta?.caption || (remote && local !== remote && local.startsWith(remote) ? remote : local) || remote;
        const dt = datatype || meta?.datatype || 'string';
        const type = TYPE[dt] || 'text';
        col = {
          name: this.uniqueColumn(t, display), physical: remote, type,
          role: KEYISH.test(display) || KEYISH.test(remote) ? 'key' : type === 'date' || type === 'timestamp' ? 'date' : ['number', 'integer'].includes(type) && meta?.role !== 'dimension' ? 'measure_base' : 'dimension',
          ...(meta?.hidden ? { hidden: true } : {}), ...(formatFor(meta?.defaultFormat) ? { format: formatFor(meta.defaultFormat) } : {}),
          tableauRole: meta?.role,
        };
        t.columns.push(col);
      }
      this.index(info, local, meta?.caption, { kind: 'column', table: tableName, column: col.name, type: col.type });
    };
    if (ds.metadata.length) {
      for (const m of ds.metadata) {
        const tn = info.relTables.get(m.parent) || (tables.length === 1 ? info.primary : null);
        if (!tn) { this.notes.push(`column ${m.localName}: its table '${m.parent}' isn't in ${ds.caption}`); continue; }
        addCol(tn, m.localName, m.remoteName || m.localName, m.localType);
      }
    }
    for (const t of tables) {
      const tn = info.relTables.get(t.id);
      for (const c of t.columns) {
        const taken = info.index.get(c.name);
        if (taken && taken.table === tn) continue;
        addCol(tn, taken ? `${c.name} (${t.table || t.id})` : c.name, c.name, c.datatype);
      }
    }
    for (const c of ds.columns) {
      if (c.calc || c.group || c.bin || c.unsupportedCalc || info.index.has(c.name)) continue;
      if (c.name.startsWith('__tableau_internal_object_id__') || c.name === 'Number of Records' || c.name.startsWith(':')) continue;
      if (tables.length > 1) this.notes.push(`column [${c.name}] in ${ds.caption} has no metadata record; placed on ${info.primary}`);
      addCol(info.primary, c.name, c.name, c.datatype);
    }
    for (const c of ds.columns) {
      if (c.calc || c.group || c.bin || c.unsupportedCalc) {
        info.calcs.set(c.name, { ...c, ds: ds.name });
        this.index(info, c.name, c.caption, { kind: 'calc', ds: ds.name, name: c.name });
      }
    }
    // Tableau's automatic row count
    const nr = { name: 'Number of Records', caption: 'Number of Records', datatype: 'integer', role: 'measure', calc: { formula: '1' }, ds: ds.name, auto: true };
    if (!info.calcs.has('Number of Records') && !info.index.has('Number of Records')) { info.calcs.set('Number of Records', nr); this.index(info, 'Number of Records', null, { kind: 'calc', ds: ds.name, name: 'Number of Records' }); }
    return info;
  }

  index(info, local, caption, ref) {
    if (!info.index.has(local)) info.index.set(local, ref);
    if (caption && !info.byCaption.has(caption.toLowerCase())) info.byCaption.set(caption.toLowerCase(), ref);
    for (const k of [local, caption]) if (k && !info.byNorm.has(norm(k))) info.byNorm.set(norm(k), ref);
  }

  // ------------------------------------------------------------ relationships
  findColumn(tableName, ref, info) {
    const t = this.tables.get(tableName);
    if (!t) return null;
    const viaIndex = info.index.get(ref);
    if (viaIndex?.kind === 'column' && viaIndex.table === tableName) return viaIndex.column;
    const bare = ref.replace(/ \([^)]*\)$/, '');
    return (t.columns.find((c) => c.physical === ref || c.physical === bare || c.name === ref || c.name === bare)
      || t.columns.find((c) => norm(c.physical) === norm(bare)))?.name || null;
  }

  connected(a, b) {
    const adj = new Map();
    for (const r of this.relationships) {
      if (r.active === false) continue;
      if (!adj.has(r.fromTable)) adj.set(r.fromTable, new Set()); if (!adj.has(r.toTable)) adj.set(r.toTable, new Set());
      adj.get(r.fromTable).add(r.toTable); adj.get(r.toTable).add(r.fromTable);
    }
    const seen = new Set([a]); const q = [a];
    while (q.length) { const x = q.shift(); if (x === b) return true; for (const y of adj.get(x) || []) if (!seen.has(y)) { seen.add(y); q.push(y); } }
    return false;
  }

  addRelationships(ds, info) {
    // pairs of the same two tables (one join / one relationship on several columns) become one relationship
    const groups = new Map();
    for (const j of ds.joins) {
      const from = info.relTables.get(j.leftTable) || info.primary;
      const to = info.relTables.get(j.rightTable);
      const where = `relationship:${ds.caption}:${j.leftTable || ''}.${j.leftColumn}=${j.rightTable || ''}.${j.rightColumn}`;
      if (!to || from === to) { this.gap(where, `Join ${j.leftTable || ''}.${j.leftColumn} = ${j.rightTable || ''}.${j.rightColumn} in "${ds.caption}" joins a table to itself or one that isn't described; rebuild it by hand.`, 'degraded'); continue; }
      const fc = this.findColumn(from, j.leftColumn, info);
      const tc = this.findColumn(to, j.rightColumn, info);
      if (!fc || !tc) { this.gap(where, `Join column not found: ${from}.${j.leftColumn} = ${to}.${j.rightColumn}.`, 'degraded'); continue; }
      const k = `${from}|${to}|${j.joinType}`;
      if (!groups.has(k)) groups.set(k, { from, to, joinType: j.joinType, logical: j.logical, pairs: [] });
      const g = groups.get(k);
      if (!g.pairs.some(([a, b]) => a === fc && b === tc)) g.pairs.push([fc, tc]);
    }
    for (const g of groups.values()) {
      const from = g.pairs.map(([c]) => `${g.from}.${c}`); const to = g.pairs.map(([, c]) => `${g.to}.${c}`);
      if (this.relationships.some((r) => r.fromTable === g.from && r.toTable === g.to && JSON.stringify(r.from) === JSON.stringify(from))) continue;
      const rel = { from, to, fromTable: g.from, toTable: g.to, cardinality: 'many_to_one', active: true };
      if (!g.logical) rel.join = g.joinType === 'inner' ? 'inner' : g.joinType === 'full' ? 'full' : 'left';
      if (g.joinType === 'right') this.notes.push(`${ds.caption}: right join ${g.from} -> ${g.to} kept as a relationship from ${g.from}; check totals`);
      if (this.connected(g.from, g.to)) { rel.active = false; this.notes.push(`relationship ${g.from} -> ${g.to} is inactive: the two tables are already related through another path`); }
      this.relationships.push(rel);
    }
  }

  // ------------------------------------------------------------ parameters
  addParameters() {
    for (const p of this.ir.parameters || []) {
      const type = { string: 'text', integer: 'integer', real: 'number', date: 'date', datetime: 'timestamp', boolean: 'boolean' }[p.datatype] || 'text';
      const num = type === 'integer' || type === 'number';
      const cast = (v) => (v === undefined || v === null || v === '' ? null : num ? Number(v) : type === 'boolean' ? /^true$/i.test(v) : String(v));
      const name = this.uniqueParam(p.caption || p.name);
      let allowed; let what;
      if (p.domain === 'list' && p.members?.length) {
        const values = p.members.map((m) => cast(m.value));
        allowed = { kind: 'list', values };
        what = `one of ${values.slice(0, 8).join(', ')}${values.length > 8 ? ', …' : ''}`;
      } else if (p.domain === 'range' && num && p.range?.min != null && p.range?.max != null && Number.isFinite(Number(p.range.min)) && Number.isFinite(Number(p.range.max))) {
        allowed = { kind: 'range', min: Number(p.range.min), max: Number(p.range.max), ...(Number(p.range.step) ? { step: Number(p.range.step) } : {}) };
        what = `a number from ${allowed.min} to ${allowed.max}${allowed.step ? ` in steps of ${allowed.step}` : ''}`;
      } else {
        allowed = { kind: 'any' };
        what = p.domain === 'range' && p.range ? `a ${type} between ${p.range.min ?? '…'} and ${p.range.max ?? '…'}` : `any ${type === 'text' ? 'text' : type}`;
      }
      const def = cast(p.value);
      const param = { id: `prm-${slug(name)}-${hash(p.name)}`, name, english: `Parameter ${name}: ${what}${def !== null ? `; ${def} by default` : ''}.`, type, default: def, allowed, used_by: [], source_ref: p.name };
      this.paramList.push(param);
      this.params.set(p.name, param);
      this.params.set(String(p.caption || p.name).toLowerCase(), param);
    }
  }
  uniqueParam(base) { let n = base; let k = 2; while (this.paramList.some((p) => p.name === n)) n = `${base} (${k++})`; return n; }

  // ------------------------------------------------------------ resolving [names]
  resolve(dsName, name, qual) {
    if (qual === 'Parameters') { const p = this.params.get(name) || this.params.get(String(name).toLowerCase()); return p ? { kind: 'param', param: p } : null; }
    const info = this.dsInfo.get(qual && this.dsInfo.has(qual) ? qual : dsName) || [...this.dsInfo.values()].find((i) => i.caption === qual);
    if (info) {
      const r = info.index.get(name) || info.byCaption.get(String(name).toLowerCase()) || info.byNorm.get(norm(name));
      if (r) return r;
    }
    const p = this.params.get(name) || this.params.get(String(name).toLowerCase());
    return p ? { kind: 'param', param: p } : null;
  }

  calc(dsName, name) { return this.dsInfo.get(dsName)?.calcs.get(name) || null; }

  // the many side among tables: one that is never the one side toward the others
  pickHome(tables, dsName) {
    const list = [...new Set(tables)].filter(Boolean);
    if (!list.length) return this.dsInfo.get(dsName)?.primary || [...this.tables.keys()][0] || null;
    if (list.length === 1) return list[0];
    const oneSide = (t) => this.relationships.some((r) => r.toTable === t && list.includes(r.fromTable));
    return list.find((t) => !oneSide(t)) || list[0];
  }
}
