// Qlik IR + parsed load script -> Power BI semantic model (TMSL) with a field
// resolver the report builder uses for chart dimensions / measures.

import { randomUUID } from 'node:crypto';
import { parseScript, expandVariables, splitTop } from './qvs.mjs';
import { parseExpr, translate, isAggregate, walk, TranslationGap, CHART_FNS } from './qexpr.mjs';
import { partitionM, M_TYPE } from '../../../../lib/powerbi/mquery.mjs';
import { daxCol, daxStr } from '../../../../lib/powerbi/daxfmt.mjs';

const CONN_CLASS = {
  snowflake: 'snowflake', sqlserver: 'sqlserver', mssql: 'sqlserver', 'microsoft sql server': 'sqlserver', 'microsoft_sql_server': 'sqlserver', azure_sql: 'sqlserver',
  postgres: 'postgres', postgresql: 'postgres', redshift: 'redshift', 'amazon redshift': 'redshift', amazon_redshift: 'redshift', bigquery: 'bigquery', 'google bigquery': 'bigquery', google_bigquery: 'bigquery',
  databricks: 'databricks', oracle: 'oracle', mysql: 'mysql', teradata: 'teradata',
};
const NUM_AGGS = new Set(['SUM', 'AVG', 'MEDIAN', 'STDEV', 'FRACTILE', 'RANGESUM', 'RANGEAVG', 'RANGEMAX', 'RANGEMIN']);
const DATE_FNS = new Set(['YEAR', 'MONTH', 'DAY', 'WEEK', 'WEEKDAY', 'MONTHSTART', 'MONTHEND', 'YEARSTART', 'YEAREND', 'QUARTERSTART', 'WEEKSTART', 'DAYSTART', 'ADDMONTHS', 'ADDYEARS', 'NETWORKDAYS']);
const INT_NAME = /^(YEAR|FISCAL_YEAR|MONTH_NUMBER|MONTH_NUM|MONTH_NO|DAY_OF_MONTH|DAY_NUMBER|WEEK_NUMBER|WEEK_NUM|QUARTER_NUMBER|QUARTER_NUM)$/i;
const DATE_NAME = /(^|[_\s])(DATE|DT|TIMESTAMP)$|^DATE$|[_\s]DATE[_\s]?TIME$/i;
const NUM_NAME = /(AMOUNT|AMT|PRICE|COST|REVENUE|PROFIT|SALES|QTY|QUANTITY|PCT|PERCENT|RATE|MARGIN|DISCOUNT|TAX|BALANCE|TOTAL|VALUE|WEIGHT|SCORE)$/i;
const KEYISH =/(_KEY|_ID|^ID|^KEY|_CODE)$/i;
// Agg({<Field = {"value"}>} OtherField) with one value: fn, field, quote, value, aggregated field
const SET_AGG = /\b(\w+)\s*\(\s*\{\s*\$?\s*<\s*(\[[^\]]+\]|[\w.$#]+)\s*=\s*\{\s*(["'])([^"']*)\3\s*\}\s*>\s*\}\s*(\[[^\]]+\]|[\w.$#]+)\s*\)/g;
const WIDE_AGGS = new Set(['SUM', 'AVG', 'MIN', 'MAX', 'MEDIAN', 'COUNT', 'STDEV']);
const AGG_WORDS = { SUM: 'Sum', AVG: 'Average', COUNT: 'Count', MIN: 'Min', MAX: 'Max', MEDIAN: 'Median', STDEV: 'Standard deviation' };
const unbr = (s) => String(s).trim().replace(/^\[|\]$/g, '');
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// does an expression (string literals aside) still name this field?
const refersTo = (e, field) => new RegExp(`\\[${esc(field)}\\]|(?<![\\w.$#])${esc(field)}(?![\\w.$#])`, 'i').test(String(e).replace(/'[^']*'|"[^"]*"/g, "''"));
// identifier a file's data most likely got when it was landed (Snowflake/Oracle fold to upper case)
const warehouseIdent = (cls, s) => {
  const id = String(s).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'DATA';
  return ['snowflake', 'oracle'].includes(cls) ? id.toUpperCase() : id.toLowerCase();
};
export const normExpr = (e) => String(e || '').replace(/^\s*=/, '').replace(/\s+/g, '').toLowerCase();

export class QlikModel {
  constructor(ir, opts = {}) {
    this.ir = ir;
    this.opts = opts;
    this.gaps = [];
    this.warnings = [];
    this.tables = new Map();
    this.relationships = [];
    this.registry = new Map(); // FIELD -> [{ table, column }]
    this.types = new Map();    // FIELD -> 'double'|'int64'|'dateTime'|'string'
    this.measures = new Map(); // key -> binding
    this.measureNames = new Set();
    this.masterByExpr = new Map();
    this.masterByTitle = new Map();
    this.mappings = new Map();
  }

  // ------------------------------------------------------------------ build
  build() {
    const script = parseScript(this.ir.script || '');
    this.script = script;
    this.vars = { ...script.variables, ...this.ir.variables };
    this.gaps.push(...script.gaps);
    this.warnings.push(...script.warnings);
    if (script.sectionAccess || this.ir.sectionAccess) this.gaps.push({ kind: 'security', detail: 'Section Access (row-level security) found — recreate it as Power BI roles (Modeling -> Manage roles); not converted automatically' });
    if (!script.tables.length) this.gaps.push({ kind: 'script', detail: 'no tables found in the load script' });
    this.wide = this.wideCrosstabs(script);
    this.expand = (e) => this.rewriteWide(expandVariables(e, this.vars));
    this.dmTables = dataManagerTables(this.ir.script || '');
    this.derived = derivedFields(this.ir.script || '');
    this.calendars = calendarDefinitions(this.ir.script || '');
    for (const f of this.derived.keys()) if (!this.types.has(f)) this.types.set(f, 'dateTime');
    this.inferTypes(script);
    for (const t of script.tables) this.addTable(t);
    for (const mp of Object.values(script.mappings)) this.addMapping(mp);
    this.addRelationships();
    for (const t of script.tables) this.addLoadExpressions(t);
    for (const m of this.ir.masterMeasures) this.addMasterMeasure(m);
    return this;
  }

  // ------------------------------------------------------------------ types
  inferTypes(script) {
    const exprs = [
      ...this.ir.masterMeasures.map((m) => m.expr),
      ...Object.values(this.ir.objects).flatMap((o) => [...o.measures.map((m) => m.expr), ...o.dims.map((d) => d.expr)]),
      ...script.tables.flatMap((t) => t.fields.filter((f) => f.expr).map((f) => f.expr)),
    ].filter(Boolean);
    const mark = (n, ty) => { if (n?.t === 'field') { const k = n.name.toUpperCase(); if (!this.types.has(k) || ty === 'dateTime') this.types.set(k, ty); } };
    const fieldsIn = (n, ty) => walk(n, (x) => { if (x.t === 'field') mark(x, ty); });
    for (const e of exprs) {
      let ast;
      try { ast = parseExpr(this.expandSafe(e)); } catch { continue; }
      walk(ast, (x) => {
        if (x.t === 'call' && NUM_AGGS.has(x.fn) && x.args[0]) {
          // direct field or arithmetic over fields inside a numeric aggregate
          if (x.args[0].t === 'field') mark(x.args[0], 'double');
          else if (x.args[0].t === 'bin' && '+-*/'.includes(x.args[0].op)) fieldsIn(x.args[0], 'double');
        }
        if (x.t === 'bin' && '+-*/'.includes(x.op) && x.op.length === 1) { mark(x.l, 'double'); mark(x.r, 'double'); }
        if (x.t === 'bin' && ['<', '>', '<=', '>='].includes(x.op)) { if (x.r.t === 'num') mark(x.l, 'double'); if (x.l.t === 'num') mark(x.r, 'double'); }
        if (x.t === 'call' && DATE_FNS.has(x.fn)) mark(x.args[0], 'dateTime');
        // Date(field[, fmt]) / Timestamp(field[, fmt]) in a LOAD: the field holds dates
        if (x.t === 'call' && ['DATE', 'TIMESTAMP'].includes(x.fn)) mark(x.args[0], 'dateTime');
        if (x.t === 'call' && x.set) {
          for (const mm of x.set.matchAll(/([\w.$#]+|\[[^\]]+\])\s*[-+*]?=\s*\{([^}]*)\}/g)) {
            const vals = mm[2].split(',').map((v) => v.trim()).filter(Boolean);
            if (vals.length && vals.every((v) => /^-?\d+(\.\d+)?$/.test(v) || /^"[<>]/.test(v))) this.types.set(mm[1].replace(/^\[|\]$/g, '').toUpperCase(), 'double');
          }
        }
      });
    }
    // name-based hints where usage says nothing
    for (const t of script.tables) for (const f of t.fields) {
      const k = f.name.toUpperCase();
      if (KEYISH.test(f.name)) { if (this.types.get(k) !== 'double') this.types.set(k, 'string'); continue; }
      if (INT_NAME.test(f.name)) this.types.set(k, 'int64');
      else if (!this.types.has(k) && DATE_NAME.test(f.name)) this.types.set(k, 'dateTime');
      else if (!this.types.has(k) && NUM_NAME.test(f.name)) this.types.set(k, 'double');
    }
    for (const [k, v] of this.types) if (v === 'double' && INT_NAME.test(k)) this.types.set(k, 'int64');
  }

  expandSafe(e) { return this.rewriteWide(expandVariables(e, { ...(this.script?.variables || {}), ...this.ir.variables })); }

  // ------------------------------------------------------------------ CROSSTABLE kept wide
  // CROSSTABLE (Attribute, Value) LOAD key, A, B, C … turns columns into rows. When the app
  // only ever reads it as Agg({<Attribute = {"A"}>} Value) (one attribute at a time) and never
  // uses Attribute/Value any other way, the wide source table is the better Power BI model:
  // one typed column per attribute, measures over those columns, no unpivot. Anything else
  // (Attribute as a dimension or filter, Value summed across attributes, several values in one
  // set) keeps the unpivot, exactly as Qlik loads it.
  wideCrosstabs(script) {
    const wide = new Map(); // source object -> { attr, value, cols: Map(lower -> column) }
    const objs = Object.values(this.ir.objects || {});
    const exprs = [
      ...(this.ir.masterMeasures || []).map((m) => m.expr),
      ...objs.flatMap((o) => [...(o.measures || []).map((m) => m.expr), ...(o.dims || []).map((d) => d.expr)]),
      ...(this.ir.masterDims || []).map((d) => d.expr),
      ...script.tables.flatMap((t) => t.fields.filter((f) => f.expr).map((f) => f.expr)),
    ].filter(Boolean).map((e) => expandVariables(e, this.vars));
    const fieldUses = new Set([
      ...objs.flatMap((o) => [...(o.dims || []).flatMap((d) => [d.field, ...(d.drill || [])]), o.listbox?.field]),
      ...(this.ir.masterDims || []).flatMap((d) => [d.field, ...(d.drill || [])]),
    ].filter(Boolean).map((f) => String(f).replace(/^\[|\]$/g, '').toUpperCase()));
    for (const t of script.tables) {
      const src = t.sources.length === 1 ? t.sources[0] : null;
      const u = src?.unpivot;
      if (!u?.columns?.length) continue;
      const attr = u.attr.toUpperCase();
      const value = u.value.toUpperCase();
      if (fieldUses.has(attr) || fieldUses.has(value)) continue;
      if (script.tables.some((o) => o !== t && o.fields.some((f) => [attr, value].includes(f.name.toUpperCase())))) continue;
      const cols = new Map(u.columns.map((c) => [c.toLowerCase(), c]));
      let hits = 0; let numeric = true; let ok = true;
      for (const e of exprs) {
        const rest = e.replace(SET_AGG, (m, fn, f1, _q, v, f2) => {
          if (unbr(f1).toUpperCase() !== attr || unbr(f2).toUpperCase() !== value) return m;
          if (!WIDE_AGGS.has(fn.toUpperCase()) || /[*?]/.test(v) || !cols.has(v.trim().toLowerCase())) { ok = false; return m; }
          hits++;
          if (!NUM_AGGS.has(fn.toUpperCase()) && !['MIN', 'MAX'].includes(fn.toUpperCase())) numeric = false;
          return '0';
        });
        if (refersTo(rest, u.attr) || refersTo(rest, u.value)) ok = false;
        if (!ok) break;
      }
      if (!ok || !hits) continue;
      wide.set(src, { attr, value, cols });
      for (const c of u.columns) if (numeric && !this.types.has(c.toUpperCase())) this.types.set(c.toUpperCase(), 'double');
      this.warnings.push(`${t.name}: CROSSTABLE kept as the wide source table (one column per ${u.attr}) — the app only reads one ${u.attr} at a time, so its measures read those columns directly`);
    }
    return wide;
  }

  rewriteWide(e) {
    if (!this.wide?.size || !e) return e;
    let out = String(e);
    for (const w of this.wide.values()) {
      out = out.replace(SET_AGG, (m, fn, f1, _q, v, f2) => {
        if (unbr(f1).toUpperCase() !== w.attr || unbr(f2).toUpperCase() !== w.value) return m;
        const col = w.cols.get(v.trim().toLowerCase());
        return col ? `${fn}([${col}])` : m;
      });
    }
    return out;
  }

  // a readable model name for a chart measure Qlik shows by its expression:
  // Sum([Male]) -> "Sum of Male"; Avg({<Region = {"EU"}>} Sales) -> "Average of Sales (EU)"
  measureTitle(expr) {
    const e = this.expand(String(expr || '').replace(/^\s*=/, ''));
    const m = /^\s*(\w+)\s*\(\s*(?:\{\s*\$?\s*<\s*(\[[^\]]+\]|[\w.$#]+)\s*=\s*\{\s*(["'])([^"']*)\3\s*\}\s*>\s*\}\s*)?(DISTINCT\s+)?(\[[^\]]+\]|[\w.$#]+)\s*\)\s*$/i.exec(e);
    const word = m && AGG_WORDS[m[1].toUpperCase()];
    if (!word) return expr;
    return `${word}${m[5] ? ' distinct' : ''} of ${unbr(m[6])}${m[4] ? ` (${m[4]})` : ''}`;
  }

  // Data Manager names a table after its file, which can repeat the sheet and carry the file's
  // slug: "Sales (fy-2019-20-tab)_Sales" -> "Sales". Script-written names are kept.
  tableName(t) {
    if (!this.dmTables?.has(t.name.toUpperCase())) return t.name;
    const noSlug = t.name.replace(/\s*\((?=[^)]*[-_])[^)\s]{12,}\)\s*/g, ' ');
    const seen = new Set();
    const n = noSlug.split('_').map((s) => s.trim()).filter((s) => s && !seen.has(s.toLowerCase()) && seen.add(s.toLowerCase())).join('_').trim();
    return n || t.name;
  }
  typeOf(field) { return this.types.get(String(field).toUpperCase()) || 'string'; }

  // ------------------------------------------------------------------ tables + sources
  uniqueTable(base) { let n = base; let k = 2; while (this.tables.has(n)) n = `${base} (${k++})`; return n; }

  sourceConn(src) {
    const cfg = this.opts.sources || {};
    const name = src.connection || Object.keys(this.ir.connections)[0] || '*';
    const pick = cfg[name] || cfg['*'] || {};
    if (src.kind === 'csv' || src.kind === 'excel') {
      // the files of this lib:// connection were landed in a warehouse: read the tables there
      const own = cfg[name];
      if (own && !own.folder && (own.class || CONN_CLASS[String(own.type || '').toLowerCase()])) return this.fileInWarehouse(src, name, own);
      let folder = pick.folder || this.opts.dataFolder;
      if (!folder) {
        folder = `C:\\QlikData\\${name}`;
        this.flagOnce(`folder:${name}`, { kind: 'connection', detail: `file connection lib://${name} -> placeholder folder ${folder}; pass --data-folder or --sources to point at the real files` });
      }
      // the file is read the way the script reads it: its delimiter, encoding and quoting
      return src.kind === 'csv'
        ? { conn: { class: 'textscan', filename: folder, delimiter: src.format?.delimiter, encoding: src.format?.encoding, quoted: src.format?.quoted }, rel: { kind: 'table', table: src.path } }
        : { conn: { class: 'excel-direct', filename: `${folder.replace(/[\\/]+$/, '')}/${src.path}` }, rel: { kind: 'table', table: src.format?.sheet || 'Sheet1' } };
    }
    const qType = (this.ir.connections[name]?.type || pick.type || '').toLowerCase();
    const cls = pick.class || CONN_CLASS[qType];
    if (!cls) {
      this.flagOnce(`conn:${name}`, { kind: 'connection', detail: `connection '${name}' (${qType || 'type unknown'}) has no Power Query template — pass --sources with { "${name}": { "class": "snowflake", "server": … } }` });
      return { conn: null, rel: null };
    }
    if (!pick.server) this.flagOnce(`server:${name}`, { kind: 'connection', detail: `connection '${name}' (${cls}): server not in the export (connection strings are redacted) — set it with --sources or in Power Query` });
    const conn = { class: cls, server: pick.server || '<server>', warehouse: pick.warehouse, dbname: pick.dbname || src.database, schema: pick.schema || src.schema, port: pick.port, httpPath: pick.httpPath, project: pick.project };
    const rel = src.table ? { kind: 'table', database: src.database || pick.dbname, schema: src.schema || pick.schema, table: src.table } : { kind: 'sql', sql: src.native };
    if (!src.table && !conn.dbname) conn.dbname = /\bFROM\s+"?(\w+)"?\."?\w+"?\."?\w+/i.exec(src.native || '')?.[1]; // db of the first 3-part name
    if (src.where) this.flagOnce(`where:${src.native}`, { kind: 'script', detail: `SQL WHERE kept inside the native query for ${src.table || 'a SQL load'}` });
    return { conn, rel };
  }

  // a file load whose data lives in a warehouse table. sources.json:
  //   "DataFiles": { "class": "snowflake", "server": "…", "warehouse": "…", "dbname": "…", "schema": "…",
  //                  "tables": { "<file name, with or without extension>": "TABLE" | "SCHEMA.TABLE" | "DB.SCHEMA.TABLE"
  //                              | { "table": "…", "schema"?: "…", "database"?: "…", "kind"?: "View" } } }
  // A file not in "tables" (or "table", for one file) reads the table named like the file.
  fileInWarehouse(src, name, wh) {
    const cls = wh.class || CONN_CLASS[String(wh.type).toLowerCase()];
    const file = String(src.path || '').replace(/^.*[\\/]/, '');
    const base = file.replace(/\.[^.]+$/, '');
    const sheet = src.kind === 'excel' ? src.format?.sheet : null;
    const tables = wh.tables && typeof wh.tables === 'object' ? wh.tables : {};
    const find = (k) => { if (!k) return null; const hit = Object.keys(tables).find((x) => x.toLowerCase() === String(k).toLowerCase()); return hit ? tables[hit] : null; };
    let ref = [src.path, file, base, sheet && `${base}/${sheet}`, sheet && `${file}/${sheet}`, src.label].map(find).find(Boolean);
    if (!ref && !Object.keys(tables).length && wh.table) ref = wh.table;
    let view = !!wh.views;
    if (typeof ref === 'object' && ref) { view = /^view$/i.test(ref.kind || '') || view; ref = [ref.database, ref.schema, ref.table].filter(Boolean).join('.'); }
    if (!ref) {
      ref = warehouseIdent(cls, sheet ? `${base}_${sheet}` : base);
      this.flagOnce(`whtable:${src.path}`, { kind: 'connection', detail: `${file} (lib://${name}) is read from the ${cls} table ${ref}, named after the file — set "tables" for "${name}" in sources.json if it is called something else` });
    }
    const parts = String(ref).split('.');
    const table = parts.pop();
    const schema = parts.pop() || wh.schema;
    const database = parts.pop() || wh.dbname;
    if (!wh.server) this.flagOnce(`server:${name}`, { kind: 'connection', detail: `lib://${name} (${cls}): no server given — set it in sources.json or in Power Query` });
    if (!schema || !database) this.flagOnce(`whdb:${name}`, { kind: 'connection', detail: `lib://${name} (${cls}): database or schema missing for ${table} — set "dbname"/"schema" in sources.json` });
    const conn = { class: cls, server: wh.server || '<server>', warehouse: wh.warehouse, dbname: database, schema, port: wh.port, httpPath: wh.httpPath, project: wh.project };
    return { conn, rel: { kind: 'table', database, schema, table, objectKind: view ? 'View' : undefined }, warehouse: true };
  }

  flagOnce(key, gap) { this.flagged ||= new Set(); if (!this.flagged.has(key)) { this.flagged.add(key); this.gaps.push(gap); } }

  mExpression(t, columns) {
    const exprs = [];
    for (const src of t.sources) {
      if (src.kind === 'inline') { exprs.push(inlineM(src.data)); continue; }
      if (src.kind === 'qvd' || src.kind === 'qvx') {
        this.gaps.push({ kind: 'connection', table: t.name, detail: `${src.path}: QVD/QVX files can't be read by Power BI — land the data in a warehouse or CSV/Parquet and repoint this query` });
        exprs.push(['let', `    Data = error "qlik-to-powerbi: QVD source ${src.path} must be landed first"`, 'in', '    Data']);
        continue;
      }
      const { conn, rel, warehouse } = this.sourceConn(src);
      const fileSrc = src.kind === 'csv' || src.kind === 'excel';
      const mTypes = fileSrc ? columns.filter((c) => !c.type && c.dataType !== 'string').map((c) => [c.sourceColumn, M_TYPE[c.dataType]]) : null;
      const unpivot = this.wide.has(src) ? null : src.unpivot;
      // a file landed in a warehouse keeps its columns under the warehouse's names (MAIN_SPECIALITY):
      // match them back to the names the script loads
      const matchNames = warehouse ? [...(src.unpivot ? [...src.unpivot.keep, ...(src.unpivot.columns || [])] : []), ...columns.filter((c) => !c.type).map((c) => c.sourceColumn), src.filter?.column].filter(Boolean) : null;
      exprs.push(partitionM(conn, rel || { kind: 'table' }, null, mTypes, { filter: src.filter, unpivot, matchNames }).expression);
    }
    if (exprs.length === 1) return exprs[0];
    // concatenated loads -> Table.Combine of nested let-expressions
    return ['let', ...exprs.map((e, k) => `    S${k + 1} = ${e.join('\n        ')},`), `    Data = Table.Combine({${exprs.map((_, k) => `S${k + 1}`).join(', ')}})`, 'in', '    Data'];
  }

  addTable(t) {
    const name = this.uniqueTable(this.tableName(t));
    const table = { name, qlik: t, columns: [], measures: [] };
    if (name !== t.name) table.description = `Qlik table: ${t.name}`;
    this.tables.set(name, table);
    let fields = t.fields;
    const w = t.sources.length === 1 && this.wide.get(t.sources[0]);
    if (w) {
      const u = t.sources[0].unpivot;
      fields = [...fields.filter((f) => ![w.attr, w.value].includes(f.name.toUpperCase())), ...u.columns.map((c) => ({ name: c, column: c }))];
    }
    if (!fields.length || t.star) {
      const known = this.knownFields(t);
      if (known) fields = [...fields, ...known.filter((k) => !fields.some((f) => f.name.toUpperCase() === k.toUpperCase())).map((k) => ({ name: k, column: k }))];
      else if (t.star) this.gaps.push({ kind: 'script', table: name, detail: 'LOAD */SELECT * with no field list in the export — only explicitly named fields were added; add the rest in Power Query' });
    }
    for (const f of fields) {
      if (f.expr) { this.register(f.name, name, f.name); continue; } // calc column, built after relationships
      const col = { name: f.name, dataType: this.typeOf(f.name), sourceColumn: f.column || f.name, summarizeBy: 'none' };
      table.columns.push(col);
      this.register(f.name, name, col.name);
    }
    table.fields = fields;
    table.partitionSource = t;
  }

  knownFields(t) {
    // discovery's converter-input lists every table's final fields (no types)
    const lists = this.ir.tableFields || {};
    const exact = lists[t.name];
    if (exact) return exact;
    const sig = new Set(t.fields.map((f) => f.name.toUpperCase()));
    const hit = Object.values(lists).find((l) => sig.size && [...sig].every((f) => l.map((x) => x.toUpperCase()).includes(f)));
    return hit || null;
  }

  addMapping(mp) {
    if (mp.fields.length < 2) { this.gaps.push({ kind: 'script', detail: `mapping table ${mp.name} needs two fields` }); return; }
    const name = this.uniqueTable(`Map - ${mp.name}`);
    const [k, v] = mp.fields;
    const table = { name, hidden: true, columns: [
      { name: k.name, dataType: 'string', sourceColumn: k.column || k.name, summarizeBy: 'none' },
      { name: v.name, dataType: this.typeOf(v.name), sourceColumn: v.column || v.name, summarizeBy: 'none' },
    ], measures: [], partitionSource: { sources: [mp.source], name } };
    this.tables.set(name, table);
    this.mappings.set(mp.name.toUpperCase(), { table: name, key: k.name, value: v.name });
  }

  register(field, table, column) {
    const k = field.toUpperCase();
    if (!this.registry.has(k)) this.registry.set(k, []);
    const list = this.registry.get(k);
    if (!list.some((x) => x.table === table)) list.push({ table, column });
  }

  // ------------------------------------------------------------------ associations -> relationships
  rowsOf(table) {
    const r = this.ir.tableRows || {};
    const qn = table.qlik?.name ?? table.name;
    if (r[qn] != null) return r[qn];
    const sig = table.columns.map((c) => c.name.toUpperCase());
    for (const [n, fields] of Object.entries(this.ir.tableFields || {})) {
      const up = fields.map((f) => f.toUpperCase());
      if (sig.length && sig.every((f) => up.includes(f)) && r[n] != null) return r[n];
    }
    return null;
  }

  addRelationships() {
    const keys = [...this.registry.entries()].filter(([, occ]) => occ.length > 1);
    const keyCount = new Map();
    for (const [, occ] of keys) for (const o of occ) keyCount.set(o.table, (keyCount.get(o.table) || 0) + 1);
    const order = [...this.tables.keys()];
    const manyScore = (t) => {
      const rows = this.rowsOf(this.tables.get(t));
      return [rows ?? -1, keyCount.get(t) || 0, /fact|sales|orders?|transactions?/i.test(t) ? 1 : /dim|calendar|master|lookup|map/i.test(t) ? -1 : 0, -order.indexOf(t)];
    };
    const cmp = (a, b) => { const x = manyScore(a); const y = manyScore(b); for (let k = 0; k < x.length; k++) if (x[k] !== y[k]) return y[k] - x[k]; return 0; };
    const pairs = new Map();
    for (const [field, occ] of keys) {
      for (let i = 0; i < occ.length; i++) for (let j = i + 1; j < occ.length; j++) {
        const [many, one] = [occ[i], occ[j]].sort((a, b) => cmp(a.table, b.table));
        const pk = [many.table, one.table].sort().join('|');
        if (!pairs.has(pk)) pairs.set(pk, []);
        pairs.get(pk).push({ field, many, one });
      }
    }
    const adj = new Map();
    const link = (a, b) => { for (const [x, y] of [[a, b], [b, a]]) { if (!adj.has(x)) adj.set(x, new Set()); adj.get(x).add(y); } };
    const connected = (a, b) => { const seen = new Set([a]); const q = [a]; while (q.length) { const x = q.shift(); if (x === b) return true; for (const y of adj.get(x) || []) if (!seen.has(y)) { seen.add(y); q.push(y); } } return false; };
    for (const [, list] of pairs) {
      const { field, many, one } = list[0];
      if (list.length > 1) this.gaps.push({ kind: 'model', detail: `tables ${many.table} and ${one.table} share ${list.length} fields (${list.map((x) => x.field).join(', ')}) — a Qlik synthetic key; related on ${field} only. Build a composite key column for an exact match` });
      const rel = { name: randomUUID(), fromTable: many.table, fromColumn: many.column, toTable: one.table, toColumn: one.column };
      if (connected(many.table, one.table)) {
        rel.isActive = false;
        this.warnings.push(`association ${many.table}.${field} -> ${one.table} added INACTIVE (circular reference; Qlik would loosely couple it)`);
      }
      this.relationships.push(rel);
      link(many.table, one.table);
      const unify = this.typeOf(field);
      for (const o of this.registry.get(field)) { const c = this.tables.get(o.table).columns.find((x) => x.name === o.column); if (c) c.dataType = unify; }
    }
    if (this.relationships.length) this.warnings.push(`relationship direction (many -> one) inferred from ${Object.keys(this.ir.tableRows || {}).length ? 'table row counts' : 'key counts and table names'}: ${this.relationships.map((r) => `${r.fromTable} -> ${r.toTable}`).join(', ')}; verify in the model view`);
  }

  // ------------------------------------------------------------------ resolution
  resolve(name, use = 'dim', home) {
    const raw = String(name);
    let occ = this.registry.get(raw.toUpperCase());
    if (!occ && this.derivedColumn(raw)) occ = this.registry.get(raw.toUpperCase());
    if (!occ) {
      const m = this.masterByTitle.get(raw.toLowerCase()) || this.measureLabel?.(raw);
      return m ? { kind: 'measure', name: m } : null;
    }
    const col = (o) => ({ kind: 'column', table: o.table, column: o.column, type: this.typeOf(raw) });
    if (occ.length === 1) return col(occ[0]);
    if (home) { const h = occ.find((o) => o.table === home); if (h) return col(h); }
    const isOne = (o) => this.relationships.some((r) => r.toTable === o.table && r.toColumn === o.column && r.isActive !== false);
    const isMany = (o) => this.relationships.some((r) => r.fromTable === o.table && r.fromColumn === o.column && r.isActive !== false);
    if (use === 'dim') return col(occ.find(isOne) || occ[0]);
    return col(occ.find(isMany) || occ[0]);
  }

  // Qlik derived calendar fields (DERIVE FIELDS FROM FIELDS [d] USING [cal]) are named
  // "<field>.<calendar>.<part>". Each one asked for becomes a calculated column on the
  // date's table, translated from the app's own DECLARE FIELD DEFINITION (so custom and
  // fiscal calendars work too); a Dual(text, number) part gets a hidden sort column.
  // Standard autoCalendar parts are the fallback when a definition can't be translated.
  derivedColumn(raw) {
    const m = /^(.+)\.([^.]+)\.([^.]+)$/.exec(raw);
    if (!m) return false;
    const [, field, cal, part] = m;
    if ((this.derived.get(field.toUpperCase()) || '').toUpperCase() !== cal.toUpperCase()) return false;
    const base = this.registry.get(field.toUpperCase())?.[0];
    if (!base) return false;
    const table = this.tables.get(base.table);
    const d = daxCol(base.table, base.column);
    const def = this.calendars.get(cal.toUpperCase())?.get(part.toUpperCase());
    let spec = null; let why = '';
    if (def) { try { spec = this.calendarSpec(def, base); } catch (e) { if (!(e instanceof TranslationGap)) throw e; why = e.message; } }
    if (!spec) {
      const std = CAL_PARTS[part.replace(/^_/, '').toUpperCase()];
      if (std) spec = { type: std.type, dax: std.dax(d), sort: std.sort?.(d), fmt: std.fmt };
    }
    if (!spec) { this.gaps.push({ kind: 'calc', table: table.name, field: raw, formula: def, detail: `derived calendar field not translated${why ? `: ${why}` : ''}` }); return false; }
    if (def && why) this.warnings.push(`${raw}: calendar definition not translated (${why}); used the standard autoCalendar ${part}`);
    const name = this.uniqueCol(table, `${field} ${part.replace(/^_/, '')}`);
    const col = { type: 'calculated', name, dataType: spec.type, expression: `IF(ISBLANK(${d}), BLANK(), ${spec.dax})`, isDataTypeInferred: false, summarizeBy: 'none', description: `Qlik derived field ${raw}${def ? `: ${def}` : ''}` };
    if (spec.fmt) col.formatString = spec.fmt;
    if (spec.sort) {
      const sc = { type: 'calculated', name: this.uniqueCol(table, `${name} (sort)`), dataType: spec.sortType || 'int64', expression: `IF(ISBLANK(${d}), BLANK(), ${spec.sort})`, isDataTypeInferred: false, isHidden: true, summarizeBy: 'none' };
      table.columns.push(sc);
      col.sortByColumn = sc.name;
    }
    table.columns.push(col);
    this.types.set(raw.toUpperCase(), spec.type);
    this.register(raw, table.name, name);
    return true;
  }

  // one calendar field definition ($1 = the date) -> { type, dax, sort?, sortType?, fmt? }
  calendarSpec(def, base) {
    const DATE = '__qlik_cal_date__';
    const ast = parseExpr(this.expand(def).replace(/\$1\b/g, `[${DATE}]`));
    const ctx = this.ctx({ resolve: (n, use) => (String(n) === DATE ? { kind: 'column', table: base.table, column: base.column, type: 'dateTime' } : this.resolve(n, use)) });
    const tr = (x) => translate(x, ctx, { kind: 'column', home: base.table }).dax;
    const text = (x) => tr({ t: 'bin', op: '&', l: x, r: { t: 'str', v: '' } }).replace(/ & ""$/, ''); // Month()/WeekDay() as names
    const hasYear = (x) => { let y = false; walk(x, (n) => { if (n.t === 'call' && ['YEAR', 'YEARSTART', 'YEAREND'].includes(n.fn)) y = true; }); return y; };
    const dateFmt = (x) => (x.t === 'call' && ['DATE', 'TIMESTAMP'].includes(x.fn) && x.args[1]?.t === 'str' ? qlikDateFormat(x.args[1].v) : undefined);
    if (ast.t === 'call' && ast.fn === 'DUAL' && ast.args.length === 2) {
      const [t, n] = ast.args;
      const tt = exprType(t, 'string');
      if (['int64', 'double'].includes(tt)) return { type: tt === 'double' ? 'double' : 'int64', dax: tr(t), fmt: tt === 'int64' ? '0' : undefined };
      const nt = exprType(n, 'double');
      // a cyclic label (no year in it, e.g. "Nov") can't sort by a dated number (many dates per
      // label): Power BI rejects that, so sort it by its position in the year instead
      if (nt === 'dateTime' && !hasYear(t)) {
        const unit = (x) => { let u = null; walk(x, (k) => { if (k.t === 'call' && ['MONTHSTART', 'MONTH'].includes(k.fn)) u ||= 'MONTH'; if (k.t === 'call' && ['QUARTERSTART'].includes(k.fn)) u ||= 'QUARTER'; if (k.t === 'call' && ['WEEKSTART', 'WEEK'].includes(k.fn)) u ||= 'WEEK'; }); return u; };
        const u = unit(n) || unit(t);
        const dd = daxCol(base.table, base.column);
        const sort = u === 'MONTH' ? `MONTH(${dd})` : u === 'QUARTER' ? `QUARTER(${dd})` : u === 'WEEK' ? `WEEKNUM(${dd}, 21)` : null;
        return { type: 'string', dax: text(t), sort };
      }
      return { type: 'string', dax: text(t), sort: tr(n), sortType: nt === 'dateTime' ? 'dateTime' : 'double' };
    }
    if (ast.t === 'call' && ['MONTH', 'WEEKDAY'].includes(ast.fn) && ast.args.length === 1) {
      return { type: 'string', dax: text(ast), sort: tr(ast) };
    }
    const ty = exprType(ast, 'string');
    return { type: ty === 'boolean' ? 'boolean' : ty, dax: tr(ast), fmt: dateFmt(ast) || (ty === 'dateTime' ? 'Short Date' : undefined) };
  }

  pickHome(tables) {
    if (!tables.length) return null;
    if (tables.length === 1) return tables[0];
    const oneSide = (t) => this.relationships.some((r) => r.toTable === t && tables.includes(r.fromTable));
    return tables.find((t) => !oneSide(t)) || tables[0];
  }

  ctx(extra = {}) {
    return {
      resolve: (n, use, home) => this.resolve(n, use, home),
      pickHome: (ts) => this.pickHome(ts),
      mapping: (n) => this.mappings.get(String(n).toUpperCase()),
      ...extra,
    };
  }

  // ------------------------------------------------------------------ LOAD expressions -> calculated columns
  addLoadExpressions(t) {
    const table = [...this.tables.values()].find((x) => x.qlik === t);
    if (!table) return;
    for (const f of table.fields.filter((x) => x.expr)) {
      const label = f.name;
      let ast;
      try {
        ast = parseExpr(this.expand(f.expr));
        if (isAggregate(ast)) throw new TranslationGap('aggregation in a LOAD expression (GROUP BY load)');
        // a LOAD expression names SOURCE columns (or fields of the preceding/RESIDENT load)
        const ctx = this.ctx({
          resolve: (n, use) => {
            const inner = f.inner?.get(String(n).toUpperCase());
            if (inner?.expr) throw new TranslationGap(`nested preceding-load expression ${n}`);
            const physical = inner?.column || n;
            let c = table.columns.find((x) => !x.type && String(x.sourceColumn).toUpperCase() === String(physical).toUpperCase());
            if (!c) {
              c = { name: this.uniqueCol(table, `${physical} (source)`), dataType: this.typeOf(physical), sourceColumn: physical, isHidden: true, summarizeBy: 'none' };
              table.columns.push(c);
            }
            return { kind: 'column', table: table.name, column: c.name, type: c.dataType };
          },
        });
        // Month()/WeekDay() are duals in Qlik: text that sorts by number
        const dual = ast.t === 'call' && ['MONTH', 'WEEKDAY'].includes(ast.fn) && ast.args.length === 1;
        const { dax, warnings } = translate(dual ? ast.args[0] : ast, ctx, { kind: 'column', home: table.name });
        const col = { type: 'calculated', name: label, isDataTypeInferred: false, summarizeBy: 'none', description: `Qlik LOAD: ${f.expr}` };
        if (dual) {
          const sortCol = { type: 'calculated', name: this.uniqueCol(table, `${label} (sort)`), dataType: 'int64', expression: ast.fn === 'MONTH' ? `MONTH(${dax})` : `WEEKDAY(${dax}, 3)`, isDataTypeInferred: false, isHidden: true, summarizeBy: 'none' };
          table.columns.push(sortCol);
          Object.assign(col, { dataType: 'string', expression: `FORMAT(${dax}, "${ast.fn === 'MONTH' ? 'MMM' : 'ddd'}")`, sortByColumn: sortCol.name });
        } else {
          Object.assign(col, { dataType: exprType(ast, this.typeOf(label)), expression: dax });
          const df = ast.t === 'call' && ['DATE', 'TIMESTAMP'].includes(ast.fn) && ast.args[1]?.t === 'str' ? qlikDateFormat(ast.args[1].v) : null;
          if (df) col.formatString = df;
          warnings.forEach((w) => this.warnings.push(`[${table.name}.${label}] ${w}`));
        }
        table.columns.push(col);
      } catch (e) {
        if (!(e instanceof TranslationGap)) throw e;
        this.gaps.push({ kind: 'calc', table: table.name, field: label, formula: f.expr, detail: e.message });
        table.columns.push({ type: 'calculated', name: label, dataType: 'string', expression: 'BLANK()', isDataTypeInferred: false, summarizeBy: 'none', description: `UNTRANSLATED Qlik LOAD expression — ${e.message}. Original: ${f.expr}` });
      }
      this.register(label, table.name, label);
    }
  }

  uniqueCol(table, base) { let n = base; let k = 2; while (table.columns.some((c) => c.name.toLowerCase() === n.toLowerCase())) n = `${base} ${k++}`; return n; }

  // ------------------------------------------------------------------ measures
  // measure names are model-wide and may not equal a column of their home table (case-insensitive)
  uniqueMeasure(base, home) {
    const taken = (x) => this.measureNames.has(x.toLowerCase()) || (home && home.columns.some((c) => c.name.toLowerCase() === x.toLowerCase()));
    let n = base;
    if (taken(n)) n = `${base} (measure)`;
    let k = 2;
    while (taken(n)) n = `${base} (measure ${k++})`;
    this.measureNames.add(n.toLowerCase());
    return n;
  }

  sortOf(table, column) { return this.tables.get(table)?.columns.find((c) => c.name === column)?.sortByColumn; }

  addMasterMeasure(m) {
    const b = this.measure(m.expr, m.title, m.fmt, null, { master: true });
    if (b?.measure) { this.masterByExpr.set(normExpr(this.expand(m.expr)), b); this.masterByTitle.set(String(m.title).toLowerCase(), b.measure); }
  }

  // expr -> measure binding (dedupe by expression; chart-dependent ones are per chart)
  measure(expr, label, fmt, chart, { master = false } = {}) {
    const expanded = this.expand(expr || '');
    const key = normExpr(expanded);
    if (!key) return { gap: `measure '${label}' has no expression` };
    let ast;
    let chartDependent = false;
    try {
      ast = parseExpr(expanded);
      walk(ast, (x) => { if (x.t === 'call' && CHART_FNS.has(x.fn)) chartDependent = true; });
    } catch { /* reported below */ }
    const cacheKey = chartDependent && chart ? `${key}@${chart.id}` : key;
    if (!master && this.masterByExpr.has(key)) return this.masterByExpr.get(key);
    if (this.measures.has(cacheKey)) return this.measures.get(cacheKey);

    let dax; let warnings = []; let gap = null;
    try {
      if (!ast) ast = parseExpr(expanded);
      ({ dax, warnings } = translate(ast, this.ctx({ chart }), { kind: 'measure' }));
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      gap = e.message;
    }
    const tablesIn = new Set();
    if (ast) walk(ast, (x) => { if (x.t === 'field') { const r = this.resolve(x.name, 'agg'); if (r?.kind === 'column') tablesIn.add(r.table); } });
    const homeName = this.pickHome([...tablesIn]) || [...this.tables.values()].find((t) => !t.hidden)?.name;
    const home = this.tables.get(homeName);
    if (!home) return { gap: 'no table to host measures' };
    const name = this.uniqueMeasure(label || expr, home);
    const m = { name, expression: gap ? 'BLANK()' : dax, description: gap ? `UNTRANSLATED Qlik expression — ${gap}. Original: ${expr}` : `Qlik: ${expr}` };
    const f = qlikFormat(fmt);
    if (f) m.formatString = f;
    home.measures.push(m);
    if (gap) this.gaps.push({ kind: 'calc', field: label, formula: expr, detail: gap, chart: chart?.title });
    warnings.forEach((w) => this.warnings.push(`[${name}] ${w}`));
    const binding = { kind: 'measure', table: home.name, measure: name, untranslated: !!gap, expr };
    this.measures.set(cacheKey, binding);
    return binding;
  }

  // calculated dimension (=expr in a chart) -> calculated column
  calcDimension(expr, label) {
    const expanded = this.expand(expr);
    const key = `dim:${normExpr(expanded)}`;
    if (this.measures.has(key)) return this.measures.get(key);
    let out;
    try {
      const ast = parseExpr(expanded);
      if (isAggregate(ast)) throw new TranslationGap('calculated dimension with Aggr()/aggregation');
      const tables = new Set();
      walk(ast, (x) => { if (x.t === 'field') { const r = this.resolve(x.name, 'agg'); if (r?.kind === 'column') tables.add(r.table); } });
      const home = this.pickHome([...tables]);
      if (!home) throw new TranslationGap('calculated dimension references no field');
      const { dax, warnings } = translate(ast, this.ctx(), { kind: 'column', home });
      const table = this.tables.get(home);
      const name = this.uniqueCol(table, label);
      table.columns.push({ type: 'calculated', name, dataType: exprType(ast, 'string'), expression: dax, isDataTypeInferred: false, summarizeBy: 'none', description: `Qlik calculated dimension: ${expr}` });
      warnings.forEach((w) => this.warnings.push(`[${name}] ${w}`));
      out = { kind: 'column', table: home, column: name, role: 'dimension', label };
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      this.gaps.push({ kind: 'calc', field: label, formula: expr, detail: e.message });
      out = { gap: `calculated dimension '${label}': ${e.message}` };
    }
    this.measures.set(key, out);
    return out;
  }

  // ------------------------------------------------------------------ TMSL
  toTmsl(name) {
    const tables = [];
    for (const t of this.tables.values()) {
      const columns = t.columns;
      const expression = this.mExpression(t.partitionSource || t.qlik, columns); // also reports source gaps
      if (!columns.length) { this.gaps.push({ kind: 'script', table: t.name, detail: 'no known fields — table left out of the model' }); continue; }
      const out = { name: t.name, columns, partitions: [{ name: t.name, mode: 'import', source: { type: 'm', expression } }] };
      if (t.hidden) out.isHidden = true;
      if (t.description) out.description = t.description;
      if (t.measures.length) out.measures = t.measures;
      tables.push(out);
    }
    return {
      name,
      compatibilityLevel: 1567,
      model: {
        culture: 'en-US',
        dataAccessOptions: { legacyRedirects: true, returnErrorValuesAsNull: true },
        defaultPowerBIDataSourceVersion: 'powerBI_V3',
        sourceQueryCulture: 'en-US',
        tables,
        relationships: this.relationships,
        annotations: [{ name: 'qlik-to-powerbi', value: 'generated' }],
      },
    };
  }
}

function exprType(ast, fallback) {
  if (ast.t === 'num') return 'double';
  if (ast.t === 'str') return 'string';
  if (ast.t === 'bin') {
    if (['+', '-', '*', '/'].includes(ast.op)) return 'double';
    if (ast.op === '&') return 'string';
    return 'boolean';
  }
  if (ast.t === 'call') {
    if (['YEAR', 'MONTH', 'DAY', 'WEEK', 'WEEKDAY', 'LEN', 'INDEX', 'ORD', 'HOUR', 'MINUTE', 'SECOND'].includes(ast.fn)) return 'int64';
    if (['MONTHSTART', 'MONTHEND', 'YEARSTART', 'YEAREND', 'QUARTERSTART', 'WEEKSTART', 'DAYSTART', 'ADDMONTHS', 'ADDYEARS', 'MAKEDATE', 'TODAY', 'NOW', 'DATE#', 'TIMESTAMP#'].includes(ast.fn)) return 'dateTime';
    if (['ROUND', 'FLOOR', 'CEIL', 'FABS', 'ABS', 'SQRT', 'NUM#', 'MOD', 'DIV', 'RANGESUM', 'RANGEMAX', 'RANGEMIN'].includes(ast.fn)) return 'double';
    if (['IF', 'ALT', 'PICK'].includes(ast.fn)) {
      const vals = ast.fn === 'IF' ? ast.args.slice(1) : ast.fn === 'PICK' ? ast.args.slice(1) : ast.args;
      const ts = vals.filter(Boolean).map((v) => exprType(v, fallback));
      return ts.includes('string') ? 'string' : ts[0] || fallback;
    }
    if (['MATCH', 'MIXMATCH', 'WILDMATCH'].includes(ast.fn)) return 'int64';
    if (['DATE', 'TIMESTAMP'].includes(ast.fn)) return 'dateTime';
    if (['NUM', 'TIME', 'MONEY'].includes(ast.fn)) return exprType(ast.args[0], fallback);
  }
  return fallback;
}

export function qlikFormat(f) {
  if (!f) return undefined;
  let s = String(f).trim();
  if (!s || /^(##?|0)$/.test(s)) return s === '0' ? '0' : undefined;
  s = s.replace(/\$/g, '\\$');
  return s;
}

function inlineM(data) {
  if (!data) return ['let', '    Data = error "qlik-to-powerbi: empty INLINE table"', 'in', '    Data'];
  const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const val = (v) => (/^-?\d+(\.\d+)?$/.test(String(v ?? '').trim()) ? String(v).trim() : q(v ?? ''));
  return ['let', `    Data = #table({${data.header.map(q).join(', ')}}, {${data.rows.map((r) => `{${data.header.map((_, k) => val(r[k])).join(', ')}}`).join(', ')}})`, 'in', '    Data'];
}

// Qlik's standard autoCalendar fields (the Data Manager's calendar), by part name
const CAL_PARTS = {
  YEAR: { type: 'int64', dax: (d) => `YEAR(${d})`, fmt: '0' },
  QUARTER: { type: 'string', dax: (d) => `"Q" & QUARTER(${d})`, sort: (d) => `QUARTER(${d})` },
  YEARQUARTER: { type: 'string', dax: (d) => `YEAR(${d}) & "-Q" & QUARTER(${d})`, sort: (d) => `YEAR(${d}) * 10 + QUARTER(${d})` },
  MONTH: { type: 'string', dax: (d) => `FORMAT(${d}, "MMM")`, sort: (d) => `MONTH(${d})` },
  YEARMONTH: { type: 'string', dax: (d) => `YEAR(${d}) & "-" & FORMAT(${d}, "MMM")`, sort: (d) => `YEAR(${d}) * 100 + MONTH(${d})` },
  WEEK: { type: 'string', dax: (d) => `"W" & FORMAT(WEEKNUM(${d}, 2), "00")`, sort: (d) => `WEEKNUM(${d}, 2)` },
  DATE: { type: 'dateTime', dax: (d) => `DATE(YEAR(${d}), MONTH(${d}), DAY(${d}))`, fmt: 'Short Date' },
};

// Set dataManagerTables = '','A','B';  ->  Set(A, B) (upper case): the tables Data Manager made
export function dataManagerTables(script) {
  const m = /\bSET\s+dataManagerTables\s*=\s*([^;]*);/i.exec(String(script));
  return new Set(m ? [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1].toUpperCase()).filter(Boolean) : []);
}

// DERIVE FIELDS FROM FIELDS [a], [b] USING [cal]  ->  Map(FIELD -> cal)
export function derivedFields(script) {
  const out = new Map();
  const re = /DERIVE\s+FIELDS\s+FROM\s+FIELDS\s+([\s\S]+?)\s+USING\s+\[?([^\];\s]+)\]?\s*;/gi;
  for (const m of String(script).matchAll(re)) {
    for (const f of m[1].split(',')) { const n = f.trim().replace(/^\[|\]$/g, ''); if (n) out.set(n.toUpperCase(), m[2]); }
  }
  return out;
}

// [cal]: DECLARE FIELD DEFINITION … FIELDS <expr> AS [Part] Tagged (…), … ;
//   -> Map(CAL -> Map(PART -> expr using $1))
export function calendarDefinitions(script) {
  const out = new Map();
  const re = /\[?([^\]\r\n:;]+?)\]?\s*:\s*DECLARE\s+FIELD\s+DEFINITION\b[\s\S]*?\bFIELDS\b([\s\S]*?);/gi;
  for (const m of String(script).matchAll(re)) {
    const parts = new Map();
    for (const def of splitTop(m[2], ',')) {
      const d = /^\s*([\s\S]+?)\s+AS\s+\[?([^\]\s,]+)\]?\s*(?:Tagged\s*\([\s\S]*\))?\s*$/i.exec(def);
      if (d) parts.set(d[2].toUpperCase(), d[1].trim());
    }
    if (parts.size) out.set(m[1].trim().toUpperCase(), parts);
  }
  return out;
}

// Qlik date format ('DD/MM/YYYY') -> Power BI format string ('dd/MM/yyyy')
export function qlikDateFormat(f) {
  if (!/^[DMYhmst\s/.:-]+$/.test(f)) return undefined;
  return f.replace(/YYYY/g, 'yyyy').replace(/YY/g, 'yy').replace(/DD/g, 'dd').replace(/(?<![dD])D(?![dD])/g, 'd');
}

export { daxStr };
