// Power BI semantic model -> Tableau datasource(s).
//
// Each Power BI table whose Power Query resolves to a warehouse table / native SQL becomes a
// logical table (an <object-graph> object) on the same warehouse; active relationships become
// Tableau relationships (noodles). Tableau's logical layer must be one connected tree, so each
// connected group of related tables becomes its own federated datasource, and a relationship
// that would close a cycle is reported as a gap. What-if parameter tables (GENERATESERIES)
// become Tableau parameters; measure-only tables disappear (their measures move to the
// datasource the measures read).

import { parseM, mParameters } from '../../../lib/powerbi/mparse.mjs';
import { calcTableSource, warehouseLike } from '../../../lib/powerbi/calctable.mjs';
import { parseDax } from '../../../lib/powerbi/daxparse.mjs';
import { el, hash, br } from '../../../../skills/write/write-tableau/scripts/lib/xmlw.mjs';

const PORTS = { postgres: '5432', redshift: '5439', mysql: '3306', oracle: '1521', teradata: '1025' };
const NUMERIC = new Set(['int64', 'double', 'decimal', 'currency']);

export function tableauType(col) {
  const t = String(col.dataType || 'string').toLowerCase();
  if (t === 'int64') return 'integer';
  if (NUMERIC.has(t)) return 'real';
  if (t === 'boolean') return 'boolean';
  if (t === 'datetime' || t === 'date') return /h|General Date|Time/i.test(col.formatString || '') ? 'datetime' : 'date';
  return 'string';
}

// Power BI format string -> Tableau default-format (best effort; unknown -> none)
export function tableauFormat(fmt) {
  if (!fmt) return undefined;
  const f = String(fmt).replace(/\\/g, '');
  const dec = (/\.(0+)/.exec(f)?.[1] || '').length;
  if (/%/.test(f)) return `p0${dec ? '.' + '0'.repeat(dec) : ''}%`;
  if (/[$€£¥]/.test(f)) return 'C1033%';
  if (/#,0|#,##0/.test(f)) return `n#,##0${dec ? '.' + '0'.repeat(dec) : ''}`;
  if (/^0(\.0+)?$/.test(f)) return `n0${dec ? '.' + '0'.repeat(dec) : ''}`;
  return undefined;
}

const roleOf = (col, dt, keys) => {
  if (dt === 'string' || dt === 'boolean') return { role: 'dimension', type: 'nominal' };
  if (dt === 'date' || dt === 'datetime') return { role: 'dimension', type: 'ordinal' };
  if (String(col.summarizeBy || '').toLowerCase() === 'none' || keys.has(col.name)) return { role: 'dimension', type: 'ordinal' };
  return { role: 'measure', type: 'quantitative' };
};

export class TableauModel {
  constructor(pbi, opts = {}) {
    this.pbi = pbi;
    this.opts = opts;
    this.gaps = [];
    this.warnings = [];
    this.datasources = [];
    this.colIndex = new Map(); // `${table}\u0001${col}` -> field
    this.tableDs = new Map(); // pbi table -> ds
    this.params = []; // Tableau parameters (from what-if tables)
    this.paramByColumn = new Map(); // `${table}\u0001${col}` -> param
    this.measureTables = new Set();
    this.skippedTables = new Set();
  }

  key(t, c) { return `${t}\u0001${c}`; }
  field(t, c) { return this.colIndex.get(this.key(t, c)); }
  gap(g) { this.gaps.push(g); }
  warn(w) { this.warnings.push(w); }

  build() {
    const m = this.pbi.model;
    const mparams = mParameters(m.expressions);
    const physical = new Map(); // table -> parsed source
    for (const t of m.tables) {
      const part = t.partitions?.[0];
      const kind = part?.source?.type;
      if (kind === 'calculated' || kind === 'calculatedTable') {
        if (this.whatIf(t, part.source.expression)) continue;
        if (this.isMeasureTable(t)) { this.measureTables.add(t.name); continue; }
        // a date table the warehouse can generate becomes a custom SQL relation
        const gen = calcTableSource(part.source.expression, warehouseLike(m.tables, parseM, mparams));
        if (gen) { physical.set(t.name, gen); this.warn(`${t.name}: calculated table ${String(part.source.expression).trim().slice(0, 60)} -> Tableau custom SQL that generates the same rows on ${gen.class}; verify with parity`); continue; }
        this.skippedTables.add(t.name);
        this.gap({ kind: 'table', table: t.name, detail: `calculated table (DAX): ${String(part.source.expression).slice(0, 120)} — build it as a warehouse view or Tableau custom SQL`, formula: part.source.expression });
        continue;
      }
      const src = parseM(part?.source?.expression || '', mparams);
      if (src.kind === 'table' || src.kind === 'sql') {
        physical.set(t.name, src);
        if (src.steps.length) this.warn(`${t.name}: Power Query steps not replayed in Tableau (${src.steps.join(', ')}) — add them as data source filters / custom SQL, or move them into a warehouse view`);
        if (!src.server) this.warn(`${t.name}: the ${src.class} server name could not be resolved from Power Query — set it in Tableau's connection dialog`);
        continue;
      }
      if (this.isMeasureTable(t)) { this.measureTables.add(t.name); continue; }
      this.skippedTables.add(t.name);
      this.gap({ kind: 'table', table: t.name, detail: `source is ${src.detail || 'not a warehouse table'} — land it in the warehouse (or connect Tableau to the file), then add it to the datasource` });
    }

    // components over active relationships between physical tables
    const rels = [];
    for (const r of m.relationships || []) {
      const label = `${r.fromTable}[${r.fromColumn}] → ${r.toTable}[${r.toColumn}]`;
      if (!physical.has(r.fromTable) || !physical.has(r.toTable)) continue;
      if (r.isActive === false) { this.gap({ kind: 'relationship', detail: `inactive relationship ${label}: Tableau has no inactive relationships (USERELATIONSHIP) — add a second copy of ${r.toTable} related on ${r.fromColumn} if it is needed` }); continue; }
      if (String(r.crossFilteringBehavior || '').toLowerCase() === 'bothdirections') this.warn(`relationship ${label} filters both directions in Power BI; Tableau relationships always do (no change needed)`);
      if (r.fromCardinality === 'many' && r.toCardinality === 'many') this.warn(`many-to-many relationship ${label}: Tableau evaluates it at each table's native grain; verify totals in parity`);
      rels.push(r);
    }
    const parent = new Map([...physical.keys()].map((t) => [t, t]));
    const find = (x) => { while (parent.get(x) !== x) x = parent.get(x); return x; };
    const tree = [];
    for (const r of rels) {
      const a = find(r.fromTable); const b = find(r.toTable);
      if (a === b) { this.gap({ kind: 'relationship', detail: `relationship ${r.fromTable}[${r.fromColumn}] → ${r.toTable}[${r.toColumn}] would close a loop; a Tableau logical model must be a tree — duplicate ${r.toTable} as a second logical table if both paths are needed` }); continue; }
      parent.set(a, b); tree.push(r);
    }
    const groups = new Map();
    for (const t of physical.keys()) { const g = find(t); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(t); }
    // biggest group first: it is the primary datasource
    const ordered = [...groups.values()].sort((a, b) => b.length - a.length || this.measureCount(b) - this.measureCount(a));
    ordered.forEach((tables, i) => this.makeDatasource(tables, tree.filter((r) => tables.includes(r.fromTable)), physical, i, ordered.length));
    if (ordered.length > 1) this.warn(`the model splits into ${ordered.length} unrelated table groups, so the workbook has ${ordered.length} Tableau datasources; a measure or visual mixing them needs data blending (reported as a gap)`);
    for (const r of m.roles || []) this.gap({ kind: 'security', detail: `RLS role '${r.name}' (${(r.tablePermissions || []).map((p) => `${p.name}: ${p.filterExpression}`).join('; ')}) — recreate as a Tableau user filter / entitlement table (opt-in)` });
    return this;
  }

  measureCount(tables) { return tables.reduce((s, t) => s + (this.pbi.model.tables.find((x) => x.name === t)?.measures?.length || 0), 0); }

  isMeasureTable(t) {
    return (t.measures || []).length > 0 && (t.columns || []).filter((c) => c.type !== 'calculated' && !c.isHidden).length <= 1;
  }

  // 'Discount'[Discount] = GENERATESERIES(0, 0.5, 0.05) + measure SELECTEDVALUE('Discount'[Discount], 0.1)
  whatIf(t, expr) {
    let ast; try { ast = parseDax(expr); } catch { return false; }
    const num = (a) => (a?.t === 'num' ? Number(a.v) : a?.t === 'un' && a.e?.t === 'num' ? -Number(a.e.v) : NaN);
    const litv = (a) => (a?.t === 'str' ? a.v : num(a));
    const col = (t.columns || [])[0];
    if (!col || ast.t === undefined) return false;
    const defaults = (t.measures || []).map((ms) => { try { return parseDax(ms.expression); } catch { return null; } })
      .filter((a) => a?.t === 'call' && a.fn === 'SELECTEDVALUE' && a.args[1]).map((a) => litv(a.args[1]));
    const caption = t.name.replace(/^Param - /, '');
    let p;
    if (ast.t === 'call' && ast.fn === 'GENERATESERIES') {
      // what-if parameter: range
      const [min, max, step = { t: 'num', v: '1' }] = ast.args;
      if (![num(min), num(max), num(step)].every(Number.isFinite)) return false;
      const isInt = [num(min), num(max), num(step)].every(Number.isInteger);
      const value = Number.isFinite(defaults[0]) ? defaults[0] : num(min);
      p = { domain: 'range', min: num(min), max: num(max), step: num(step), value, datatype: isInt ? 'integer' : 'real' };
    } else {
      // disconnected list table: DATATABLE("Value", STRING, {{"a"}, {"b"}}) or { "a", "b" }
      let rows; let datatype;
      if (ast.t === 'call' && ast.fn === 'DATATABLE' && ast.args.length === 3 && ast.args[2].t === 'list') {
        const ty = String(ast.args[1].name || '').toUpperCase();
        datatype = { STRING: 'string', INTEGER: 'integer', DOUBLE: 'real', CURRENCY: 'real', BOOLEAN: 'boolean' }[ty];
        rows = ast.args[2].items.map((r) => (r.t === 'list' && r.items.length === 1 ? litv(r.items[0]) : undefined));
      } else if (ast.t === 'list') {
        rows = ast.items.map(litv);
        datatype = rows.every((x) => typeof x === 'string') ? 'string' : rows.every(Number.isInteger) ? 'integer' : 'real';
      }
      if (!datatype || !rows?.length || rows.some((x) => x === undefined || Number.isNaN(x))) return false;
      p = { domain: 'list', members: rows, value: defaults[0] ?? rows[0], datatype };
    }
    p = { name: `Parameter ${this.params.length + 1}`, caption, table: t.name, column: col.name, ...p };
    this.params.push(p);
    this.paramByColumn.set(this.key(t.name, col.name), p);
    for (const ms of t.measures || []) p.measures = [...(p.measures || []), ms.name];
    return true;
  }

  oneSideKeys(table) {
    return (this.pbi.model.relationships || []).filter((r) => r.toTable === table && r.isActive !== false).map((r) => r.toColumn);
  }

  // column used to count a table's rows (COUNTROWS): a one-side key (unique, never blank in practice), else an id-like column
  rowKey(table) {
    const t = this.pbi.model.tables.find((x) => x.name === table);
    const cols = (t?.columns || []).filter((c) => c.type !== 'calculated' && this.field(table, c.name));
    const pk = this.oneSideKeys(table).find((c) => this.field(table, c));
    if (pk) return { col: pk, exact: true };
    const id = cols.find((c) => /(^|[\s_])(id|key)$/i.test(c.name)) || cols[0];
    return id ? { col: id.name, exact: false } : null;
  }

  makeDatasource(tables, rels, physical, i, n) {
    const caption = n === 1 ? this.pbi.name : i === 0 ? `${this.pbi.name}` : `${this.pbi.name} (${tables[0]})`;
    const ds = { name: `federated.${hash(`${this.pbi.name}|${tables.join('|')}`, 28).toLowerCase()}`, caption, connections: [], tables: [], rels: [], calcs: [] };
    const used = new Set();
    const keysOf = new Map(tables.map((t) => [t, new Set((this.pbi.model.relationships || []).flatMap((r) => [r.fromTable === t ? r.fromColumn : null, r.toTable === t ? r.toColumn : null]).filter(Boolean))]));
    for (const tname of tables) {
      const t = this.pbi.model.tables.find((x) => x.name === tname);
      const src = physical.get(tname);
      const conn = this.connection(ds, src);
      const relName = tname;
      const obj = { pbi: tname, relName, objectId: `${relName}_${hash(`${this.pbi.name}|${tname}`)}`, conn: conn.name, src, columns: [] };
      let ord = 0;
      for (const c of t.columns || []) {
        if (c.type === 'calculated' || c.type === 'rowNumber') continue;
        const remote = src.renames[c.sourceColumn || c.name] || c.sourceColumn || c.name;
        let local = remote;
        if (used.has(local.toLowerCase())) local = `${remote} (${relName})`;
        used.add(local.toLowerCase());
        const datatype = tableauType(c);
        const f = { ds, table: tname, pbi: c.name, local, remote, caption: c.name, datatype, ...roleOf(c, datatype, keysOf.get(tname)), hidden: !!c.isHidden, fmt: tableauFormat(c.formatString), ordinal: ord++, description: c.description };
        obj.columns.push(f);
        this.colIndex.set(this.key(tname, c.name), f);
      }
      ds.tables.push(obj);
      this.tableDs.set(tname, ds);
    }
    for (const r of rels) {
      const a = this.field(r.fromTable, r.fromColumn); const b = this.field(r.toTable, r.toColumn);
      if (!a || !b) { this.gap({ kind: 'relationship', detail: `relationship ${r.fromTable}[${r.fromColumn}] → ${r.toTable}[${r.toColumn}] uses a calculated or missing column` }); continue; }
      ds.rels.push({ from: a, to: b, fromObj: ds.tables.find((x) => x.pbi === r.fromTable).objectId, toObj: ds.tables.find((x) => x.pbi === r.toTable).objectId });
    }
    ds.usedLocals = used;
    this.datasources.push(ds);
  }

  connection(ds, src) {
    // native SQL after an untyped navigation step (Snowflake.Databases(...){[Name="DB"]}) leaves the database in `schema`
    const database = src.database || (src.kind === 'sql' ? src.schema : undefined);
    const k = [src.class, src.server, database, src.warehouse, src.httpPath].join('|');
    let c = ds.connections.find((x) => x.key === k);
    if (c) return c;
    const attrs = { class: src.class, server: src.server, dbname: database, warehouse: src.warehouse, port: PORTS[src.class] };
    if (src.class === 'bigquery') { attrs.project = database; attrs.CATALOG = database; }
    if (src.class === 'databricks') attrs['v-http-path'] = src.httpPath;
    c = { key: k, name: `${src.class}.${hash(k, 26).toLowerCase()}`, caption: src.server || src.class, attrs };
    ds.connections.push(c);
    return c;
  }

  // a new calc field name unique in the datasource
  calcName(ds, base) {
    let i = ds.calcs.length + 1; let n;
    do { n = `Calculation_${hash(`${ds.name}|${base}|${i}`, 16).replace(/[A-F]/g, (x) => String(x.charCodeAt(0) % 10))}`; i++; } while (ds.usedLocals.has(n.toLowerCase()));
    ds.usedLocals.add(n.toLowerCase());
    return n;
  }
}

// ----------------------------------------------------------------------------------- XML

function relationEl(o) {
  if (o.src.kind === 'sql') return el('relation', { connection: o.conn, name: o.relName, type: 'text' }, [{ text: o.src.sql }]);
  const parts = [o.src.schema, o.src.table].filter(Boolean).map(br).join('.');
  return el('relation', { connection: o.conn, name: o.relName, table: parts, type: 'table' });
}

const AGG = { string: 'Count', boolean: 'Count', date: 'Year', datetime: 'Year', integer: 'Sum', real: 'Sum' };

export function datasourceEl(ds) {
  const conn = el('connection', { class: 'federated' }, [
    el('named-connections', {}, ds.connections.map((c) => el('named-connection', { caption: c.caption, name: c.name }, [el('connection', c.attrs)]))),
    ds.tables.length === 1 ? relationEl(ds.tables[0]) : el('relation', { type: 'collection' }, ds.tables.map(relationEl)),
    el('cols', {}, ds.tables.flatMap((o) => o.columns.map((f) => el('map', { key: br(f.local), value: `${br(o.relName)}.${br(f.remote)}` })))),
    el('metadata-records', {}, ds.tables.flatMap((o) => o.columns.map((f) => el('metadata-record', { class: 'column' }, [
      el('remote-name', {}, [{ text: f.remote }]),
      el('local-name', {}, [{ text: br(f.local) }]),
      el('parent-name', {}, [{ text: br(o.relName) }]),
      el('remote-alias', {}, [{ text: f.remote }]),
      el('ordinal', {}, [{ text: String(f.ordinal) }]),
      el('local-type', {}, [{ text: f.datatype }]),
      el('aggregation', {}, [{ text: AGG[f.datatype] || 'Count' }]),
      el('contains-null', {}, [{ text: 'true' }]),
      el('object-id', {}, [{ text: br(o.objectId) }]),
    ])))),
  ]);
  const cols = [];
  for (const o of ds.tables) for (const f of o.columns) cols.push(columnEl(f));
  for (const c of ds.calcs) cols.push(columnEl(c));
  for (const o of ds.tables) cols.push(el('column', { caption: o.pbi, datatype: 'table', name: `[__tableau_internal_object_id__].${br(o.objectId)}`, role: 'measure', type: 'quantitative' }));
  const graph = el('object-graph', {}, [
    el('objects', {}, ds.tables.map((o) => el('object', { caption: o.pbi, id: o.objectId }, [el('properties', { context: '' }, [relationEl(o)])]))),
    ds.rels.length ? el('relationships', {}, ds.rels.map((r) => el('relationship', {}, [
      el('expression', { op: '=' }, [el('expression', { op: br(r.from.local) }), el('expression', { op: br(r.to.local) })]),
      el('first-end-point', { 'object-id': r.fromObj }),
      el('second-end-point', { 'object-id': r.toObj, 'unique-key': 'true' }),
    ]))) : null,
  ]);
  return el('datasource', { caption: ds.caption, inline: 'true', name: ds.name, version: '18.1' }, [
    conn,
    el('aliases', { enabled: 'yes' }),
    ...cols,
    el('layout', { 'dim-ordering': 'alphabetic', 'measure-ordering': 'alphabetic', 'show-structure': 'true' }),
    graph,
  ]);
}

export function columnEl(f) {
  return el('column', {
    caption: f.caption, datatype: f.datatype, 'default-format': f.fmt, hidden: f.hidden ? 'true' : undefined,
    name: br(f.local), role: f.role, type: f.type,
  }, [
    f.description ? el('desc', {}, [el('formatted-text', {}, [el('run', {}, [{ text: f.description }])])]) : null,
    f.formula !== undefined ? el('calculation', { class: 'tableau', formula: f.formula }) : null,
  ]);
}

const paramLit = (p, v) => (p.datatype === 'string' ? `"${String(v).replace(/"/g, '""')}"` : String(v));

export function paramColumnEl(p) {
  const nominal = p.datatype === 'string' || p.datatype === 'boolean';
  return el('column', {
    caption: p.caption, datatype: p.datatype, name: br(p.name), 'param-domain-type': p.domain, role: 'measure', type: nominal ? 'nominal' : 'quantitative', value: paramLit(p, p.value),
  }, [
    el('calculation', { class: 'tableau', formula: paramLit(p, p.value) }),
    p.domain === 'range'
      ? el('range', { granularity: String(p.step), max: String(p.max), min: String(p.min) })
      : el('members', {}, p.members.map((m) => el('member', { value: paramLit(p, m) }))),
  ]);
}

export function parametersEl(params) {
  if (!params.length) return null;
  return el('datasource', { hasconnection: 'false', inline: 'true', name: 'Parameters', version: '18.1' }, params.map(paramColumnEl));
}
