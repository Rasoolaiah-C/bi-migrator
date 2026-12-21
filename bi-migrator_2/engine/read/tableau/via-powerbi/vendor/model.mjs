// IR -> Power BI semantic model (TMSL model.bim) + field bindings for the report.

import { randomUUID } from 'node:crypto';
import { parseFormula, translate, isAggregate, TranslationGap, TABLE_CALC_FNS, walk, daxCol, daxTable, daxMeasure, daxStr } from './dax.mjs';
import { partitionM, M_TYPE } from '../../../../lib/powerbi/mquery.mjs';
import { stripBrackets } from '../../../../../skills/read/read-tableau/scripts/lib/twb.mjs';

const DT = { string: 'string', integer: 'int64', real: 'double', date: 'dateTime', datetime: 'dateTime', boolean: 'boolean' };
const norm = (s) => String(s || '').toLowerCase().replace(/[\s_]+/g, '');

const AGG_OF_DERIV = { sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX', cnt: 'COUNT', ctd: 'COUNTD', cntd: 'COUNTD', med: 'MEDIAN', std: 'STDEV', stp: 'STDEVP', var: 'VAR', vrp: 'VARP' };
const AGG_LABEL = { SUM: 'Sum', AVG: 'Average', MIN: 'Min', MAX: 'Max', COUNT: 'Count', COUNTD: 'Distinct Count', MEDIAN: 'Median', STDEV: 'StdDev', STDEVP: 'StdDevP', VAR: 'Var', VARP: 'VarP' };
const AGG_DAX = { SUM: 'SUM', AVG: 'AVERAGE', MIN: 'MIN', MAX: 'MAX', COUNT: 'COUNTA', COUNTD: 'DISTINCTCOUNT', MEDIAN: 'MEDIAN', STDEV: 'STDEV.S', STDEVP: 'STDEV.P', VAR: 'VAR.S', VARP: 'VAR.P' };
const AGG_DAXX = { SUM: 'SUMX', AVG: 'AVERAGEX', MIN: 'MINX', MAX: 'MAXX', COUNT: 'COUNTX', MEDIAN: 'MEDIANX', STDEV: 'STDEVX.S', STDEVP: 'STDEVX.P', VAR: 'VARX.S', VARP: 'VARX.P' };

const DATE_DERIV = {
  yr: { suffix: 'Year', dax: (c) => `YEAR(${c})`, type: 'int64', fmt: '0' },
  qr: { suffix: 'Quarter', dax: (c) => `"Q" & QUARTER(${c})`, type: 'string' },
  mn: { suffix: 'Month', dax: (c) => `FORMAT(${c}, "MMMM")`, type: 'string', sort: { suffix: 'Month Number', dax: (c) => `MONTH(${c})` } },
  dy: { suffix: 'Day', dax: (c) => `DAY(${c})`, type: 'int64' },
  wk: { suffix: 'Week', dax: (c) => `WEEKNUM(${c}, 1)`, type: 'int64' },
  wd: { suffix: 'Weekday', dax: (c) => `FORMAT(${c}, "dddd")`, type: 'string', sort: { suffix: 'Weekday Number', dax: (c) => `WEEKDAY(${c}, 1)` } },
  hr: { suffix: 'Hour', dax: (c) => `HOUR(${c})`, type: 'int64' },
  tyr: { suffix: 'Year Start', dax: (c) => `DATE(YEAR(${c}), 1, 1)`, type: 'dateTime', fmt: 'yyyy' },
  tqr: { suffix: 'Quarter Start', dax: (c) => `DATE(YEAR(${c}), (QUARTER(${c}) - 1) * 3 + 1, 1)`, type: 'dateTime', fmt: 'mmm yyyy' },
  tmn: { suffix: 'Month Start', dax: (c) => `DATE(YEAR(${c}), MONTH(${c}), 1)`, type: 'dateTime', fmt: 'mmm yyyy' },
  twk: { suffix: 'Week Start', dax: (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c})) - WEEKDAY(${c}, 1) + 1`, type: 'dateTime', fmt: 'yyyy-mm-dd' },
  tdy: { suffix: 'Date', dax: (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c}))`, type: 'dateTime', fmt: 'yyyy-mm-dd' },
  mdy: { suffix: 'Date', dax: (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c}))`, type: 'dateTime', fmt: 'yyyy-mm-dd' },
};
DATE_DERIV.my = DATE_DERIV.tmn;
DATE_DERIV.qy = DATE_DERIV.tqr;

const QUICK_TC = new Set(['pcto', 'pctd', 'rsum', 'ravg', 'rmin', 'rmax', 'rank', 'diff', 'pdiff', 'mavg', 'msum', 'cume', 'pctr']);

function formatFor(col) {
  const f = col.defaultFormat;
  if (!f) return undefined;
  if (/^p/i.test(f)) return '0.0%';
  if (/^c/i.test(f)) return '\\$#,0.00;(\\$#,0.00);\\$#,0.00';
  if (/^n/i.test(f)) return '#,0.##';
  return undefined;
}

export class ModelBuilder {
  constructor(ir, opts = {}) {
    this.ir = ir;
    this.opts = opts;
    this.tables = new Map(); // pbi name -> table
    this.tableKeys = new Map(); // dedupe key -> pbi name
    this.relationships = [];
    this.gaps = [...(ir.gaps || [])];
    this.warnings = [];
    this.ds = new Map(); // ds name -> { caption, index, calcs, primary, relTables }
    this.calcMemo = new Map();
    this.inProgress = new Set();
    this.measureNames = new Set();
    this.addressingByCalc = new Map();
    this.params = new Map();
  }

  // ------------------------------------------------------------ naming
  uniqueTableName(base) {
    let n = base; let k = 2;
    while (this.tables.has(n)) n = `${base} (${k++})`;
    return n;
  }
  uniqueInTable(t, base) {
    const taken = (x) => t.columns.some((c) => c.name.toLowerCase() === x.toLowerCase()) || t.measures.some((m) => m.name.toLowerCase() === x.toLowerCase()) || this.measureNames.has(x.toLowerCase());
    let n = base; let k = 2;
    while (taken(n)) n = `${base} (${k++})`;
    return n;
  }
  uniqueMeasure(t, base) {
    const n = this.uniqueInTable(t, base);
    this.measureNames.add(n.toLowerCase());
    return n;
  }

  // ------------------------------------------------------------ tables
  addPhysicalTables(ds) {
    const info = { caption: ds.caption, index: new Map(), byCaption: new Map(), byNorm: new Map(), calcs: new Map(), relTables: new Map(), primary: null };
    this.ds.set(ds.name, info);
    const connByName = new Map(ds.connections.map((c) => [c.name, c]));
    const defaultConn = ds.connections[0];
    if (!ds.tables.length && ds.columns.some((c) => !c.calc && !c.group && !c.bin)) {
      // no physical relation (e.g. a stripped or embedded-only datasource): keep the fields + calcs on a
      // placeholder table whose Power Query step errors until it is pointed at real data
      ds.tables = [{ id: '__datasource__', kind: 'unknown', table: ds.caption, caption: ds.caption, columns: [] }];
      this.gaps.push({ kind: 'connection', datasource: ds.caption, detail: 'datasource has no connection/relation in the workbook — created a placeholder table; point its Power Query at the real source' });
    }

    const physKey = (t) => {
      const conn = connByName.get(t.connection) || defaultConn;
      return t.kind === 'sql'
        ? `sql|${conn?.server}|${conn?.dbname}|${t.sql}`
        : `tbl|${conn?.class}|${conn?.server}|${t.database || conn?.dbname}|${t.schema || conn?.schema}|${t.table}`;
    };
    const perDs = new Map();
    for (const t of ds.tables) perDs.set(physKey(t), (perDs.get(physKey(t)) || 0) + 1);
    for (const t of ds.tables) {
      const conn = connByName.get(t.connection) || defaultConn;
      // the same physical table twice in ONE datasource is a role-playing dimension (e.g. Ship Date /
      // Return Date over one date table): keep each logical table separate so each gets its own
      // active relationship. Across datasources the same table is still shared.
      const key = perDs.get(physKey(t)) > 1 ? `${physKey(t)}|${ds.name}|${t.id}` : physKey(t);
      let name = this.tableKeys.get(key);
      if (!name) {
        name = this.uniqueTableName(t.caption || (t.kind === 'sql' ? t.id : t.table) || t.id || 'Table');
        this.tableKeys.set(key, name);
        this.tables.set(name, { name, conn, rel: t, columns: [], measures: [], source: t.kind, ds: ds.caption });
      }
      info.relTables.set(t.id, name);
      if (!info.primary) info.primary = name;
    }
    if (!info.primary) {
      this.gaps.push({ kind: 'datasource', datasource: ds.caption, detail: 'no physical table found — datasource skipped' });
      return info;
    }

    // physical columns
    const dsCols = new Map(ds.columns.map((c) => [c.name, c]));
    const addCol = (tableName, local, remote, datatype) => {
      const t = this.tables.get(tableName);
      if (!t) return;
      const meta = dsCols.get(local);
      if (meta && (meta.calc || meta.group || meta.bin || meta.unsupportedCalc)) return;
      let col = t.columns.find((c) => c.sourceColumn === remote && !c.expression);
      if (!col) {
        const display = meta?.caption || (remote && local !== remote && local.startsWith(remote) ? remote : local) || remote;
        col = {
          name: this.uniqueInTable(t, display),
          dataType: DT[datatype || meta?.datatype] || 'string',
          sourceColumn: remote,
          tableauRole: meta?.role,
        };
        const fmt = meta && formatFor(meta);
        if (fmt) col.formatString = fmt;
        if (col.dataType === 'double' || col.dataType === 'int64') col.summarizeBy = meta?.role === 'dimension' ? 'none' : 'sum';
        else col.summarizeBy = 'none';
        t.columns.push(col);
      }
      const ref = { kind: 'column', table: tableName, column: col.name, datatype: datatype || meta?.datatype, role: meta?.role };
      this.indexField(info, local, meta?.caption, ref);
    };

    if (ds.metadata.length) {
      for (const m of ds.metadata) {
        const tn = info.relTables.get(m.parent) || (ds.tables.length === 1 ? info.primary : null);
        if (!tn) { this.warnings.push(`column ${m.localName}: owning table '${m.parent}' not found in ${ds.caption}`); continue; }
        addCol(tn, m.localName, m.remoteName || m.localName, m.localType);
      }
    }
    for (const t of ds.tables) {
      const tn = info.relTables.get(t.id);
      for (const c of t.columns) {
        const taken = info.index.get(c.name);
        if (taken && taken.table === tn) continue;
        // a name already owned by another table is disambiguated as Tableau does: "COL (TABLE)"
        addCol(tn, taken ? `${c.name} (${t.table || t.id})` : c.name, c.name, c.datatype);
      }
    }
    // fallback: plain <column> elements (no calc) not yet placed
    const multi = ds.tables.length > 1;
    for (const c of ds.columns) {
      if (c.calc || c.group || c.bin || c.unsupportedCalc || info.index.has(c.name)) continue;
      if (c.name.startsWith('__tableau_internal_object_id__') || c.name === 'Number of Records') continue;
      if (multi) this.warnings.push(`column [${c.name}] in ${ds.caption} has no metadata-record; assigned to '${info.primary}' — verify`);
      addCol(info.primary, c.name, c.name, c.datatype);
    }
    // calcs / groups / bins (translated later)
    for (const c of ds.columns) {
      if (c.calc || c.group || c.bin || c.unsupportedCalc) {
        const id = `${ds.name}::${c.name}`;
        info.calcs.set(id, { ...c, id, dsName: ds.name });
        this.indexField(info, c.name, c.caption, { kind: 'calc', id });
      }
      if (c.name === 'Number of Records' && !c.calc) {
        // legacy auto field
        info.calcs.set(`${ds.name}::Number of Records`, { name: 'Number of Records', caption: 'Number of Records', datatype: 'integer', calc: { formula: '1' }, id: `${ds.name}::Number of Records`, dsName: ds.name });
        this.indexField(info, 'Number of Records', null, { kind: 'calc', id: `${ds.name}::Number of Records` });
      }
    }
    return info;
  }

  indexField(info, local, caption, ref) {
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
    const hit = t.columns.find((c) => c.sourceColumn === ref || c.sourceColumn === bare || c.name === ref || c.name === bare)
      || t.columns.find((c) => norm(c.sourceColumn) === norm(bare));
    return hit?.name || null;
  }

  addRelationships(ds, info) {
    const adj = new Map();
    const connected = (a, b) => {
      const seen = new Set([a]); const q = [a];
      while (q.length) { const x = q.shift(); if (x === b) return true; for (const y of adj.get(x) || []) if (!seen.has(y)) { seen.add(y); q.push(y); } }
      return false;
    };
    for (const r of this.relationships) {
      if (!adj.has(r.fromTable)) adj.set(r.fromTable, new Set());
      if (!adj.has(r.toTable)) adj.set(r.toTable, new Set());
      adj.get(r.fromTable).add(r.toTable); adj.get(r.toTable).add(r.fromTable);
    }
    for (const j of ds.joins) {
      const from = info.relTables.get(j.leftTable) || info.primary;
      const to = info.relTables.get(j.rightTable);
      if (!to || from === to) { this.gaps.push({ kind: 'join', datasource: ds.caption, detail: `join ${j.leftTable}.${j.leftColumn} = ${j.rightTable}.${j.rightColumn}: table not resolved (self-join or alias) — rebuild by hand` }); continue; }
      const fc = this.findColumn(from, j.leftColumn, info);
      const tc = this.findColumn(to, j.rightColumn, info);
      if (!fc || !tc) { this.gaps.push({ kind: 'join', datasource: ds.caption, detail: `join column not found: ${from}.${j.leftColumn} = ${to}.${j.rightColumn}` }); continue; }
      if (this.relationships.some((r) => (r.fromTable === from && r.toTable === to && r.fromColumn === fc && r.toColumn === tc))) continue;
      const rel = { name: randomUUID(), fromTable: from, fromColumn: fc, toTable: to, toColumn: tc };
      if (connected(from, to)) {
        rel.isActive = false;
        this.warnings.push(`relationship ${from}[${fc}] -> ${to}[${tc}] added INACTIVE: the tables are already connected (Power BI allows one active path); a multi-column join needs a composite key column`);
      }
      if (j.joinType === 'inner') this.warnings.push(`${ds.caption}: inner join ${from} -> ${to} became a relationship; Power BI keeps ${from} rows with no match (Tableau dropped them) — check parity`);
      if (j.joinType === 'right' || j.joinType === 'full') this.warnings.push(`${ds.caption}: ${j.joinType} join ${from} -> ${to} is not representable as a relationship; verify totals`);
      this.relationships.push(rel);
      if (!adj.has(from)) adj.set(from, new Set());
      if (!adj.has(to)) adj.set(to, new Set());
      adj.get(from).add(to); adj.get(to).add(from);
    }
  }

  // the many side among candidate tables: a table that is never a `toTable` toward the others
  pickHome(tables, info) {
    if (!tables.length) return info?.primary || [...this.tables.keys()][0] || null;
    if (tables.length === 1) return tables[0];
    const isOneSide = (t) => this.relationships.some((r) => r.toTable === t && tables.includes(r.fromTable));
    return tables.find((t) => !isOneSide(t)) || tables[0];
  }

  // ------------------------------------------------------------ parameters
  addParameters() {
    for (const p of this.ir.parameters) {
      const type = DT[p.datatype] || 'string';
      const lit = (v) => {
        if (v == null || v === '') return type === 'string' ? '""' : 'BLANK()';
        if (type === 'string') return daxStr(v);
        if (type === 'boolean') return String(v).toLowerCase() === 'true' ? 'TRUE()' : 'FALSE()';
        if (type === 'dateTime') { const m = /(\d{4})-(\d{2})-(\d{2})/.exec(v); return m ? `DATE(${+m[1]}, ${+m[2]}, ${+m[3]})` : 'BLANK()'; }
        return String(Number(v));
      };
      const caption = p.caption;
      let tableName;
      if ((p.domain === 'list' && p.members.length) || (p.domain === 'range' && p.range?.min != null && p.range?.max != null)) {
        tableName = this.uniqueTableName(`Param - ${caption}`);
        let expr;
        if (p.domain === 'list') {
          const dtype = { string: 'STRING', int64: 'INTEGER', double: 'DOUBLE', dateTime: 'DATETIME', boolean: 'BOOLEAN' }[type];
          const rows = p.members.map((m) => (type === 'string' ? daxStr(m.value) : type === 'dateTime' ? daxStr(m.value) : m.value));
          expr = `DATATABLE("Value", ${dtype}, {${rows.map((r) => `{${r}}`).join(', ')}})`;
        } else {
          expr = `GENERATESERIES(${lit(p.range.min)}, ${lit(p.range.max)}, ${p.range.step ? lit(p.range.step) : 1})`;
        }
        this.tables.set(tableName, {
          name: tableName, calculated: expr, measures: [], parameter: true,
          columns: [{ type: 'calculatedTableColumn', name: 'Value', dataType: type, isNameInferred: true, isDataTypeInferred: true, sourceColumn: '[Value]' }],
        });
      } else {
        this.gaps.push({ kind: 'parameter', detail: `parameter '${caption}' allows free entry: converted to a fixed measure with its current value (${p.value ?? 'blank'}). Make it a Power BI what-if or field parameter if users change it.` });
      }
      const home = this.tables.get(tableName) || this.tables.get([...this.tables.keys()].find((k) => !this.tables.get(k).parameter));
      if (!home) continue;
      const mname = this.uniqueMeasure(home, `${caption} Value`);
      home.measures.push({
        name: mname,
        expression: tableName ? `SELECTEDVALUE(${daxCol(tableName, 'Value')}, ${lit(p.value)})` : lit(p.value),
        description: `Tableau parameter [${caption}]`,
      });
      this.params.set(p.name, { kind: 'param', measure: mname, datatype: p.datatype, table: tableName, home: home.name, value: p.value });
      this.params.set(p.caption.toLowerCase(), this.params.get(p.name));
    }
  }

  // a parameter's current value (by name or caption), or undefined
  paramValue(name) { return (this.params.get(name) || this.params.get(String(name).toLowerCase()))?.value; }

  // ------------------------------------------------------------ field resolution
  resolveIn(dsName, name, dsQual) {
    if (dsQual === 'Parameters') return this.params.get(name) || this.params.get(String(name).toLowerCase()) || null;
    const info = this.ds.get(dsQual && this.ds.has(dsQual) ? dsQual : dsName);
    if (!info) return null;
    return info.index.get(name) || info.byCaption.get(String(name).toLowerCase()) || info.byNorm.get(norm(name))
      || this.params.get(name) || null;
  }

  ctxFor(dsName, calcId) {
    const info = this.ds.get(dsName);
    return {
      resolve: (name, ds) => this.resolveIn(dsName, name, ds),
      calc: (id) => this.translateCalc(id),
      addressing: () => this.addressingByCalc.get(calcId) || null,
      pickHome: (tables) => this.pickHome(tables, info),
    };
  }

  calcIsAgg(dsName, name, dsQual) {
    const r = this.resolveIn(dsName, name, dsQual);
    if (r?.kind !== 'calc') return false;
    const c = this.calcById(r.id);
    if (!c?.calc) return false;
    if (c._isAgg !== undefined) return c._isAgg;
    c._isAgg = false; // cycle guard
    try {
      c._ast = c._ast || parseFormula(c.calc.formula);
      c._isAgg = isAggregate(c._ast, (n, d) => this.calcIsAgg(c.dsName, n, d));
    } catch { c._isAgg = false; }
    return c._isAgg;
  }

  calcById(id) {
    for (const info of this.ds.values()) if (info.calcs.has(id)) return info.calcs.get(id);
    return null;
  }

  // translate a calc field (memoized). Returns the calc binding or null.
  translateCalc(id) {
    if (this.calcMemo.has(id)) return this.calcMemo.get(id);
    const c = this.calcById(id);
    if (!c) return null;
    if (this.inProgress.has(id)) throw new TranslationGap(`circular calc reference through [${c.caption || c.name}]`);
    this.inProgress.add(id);
    const info = this.ds.get(c.dsName);
    let result;
    try {
      result = c.group ? this.translateGroup(c, info) : c.bin ? this.translateBin(c, info) : this.translateFormula(c, info);
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      result = this.placeholder(c, info, e.message);
    } finally {
      this.inProgress.delete(id);
    }
    this.calcMemo.set(id, result);
    return result;
  }

  placeholder(c, info, reason) {
    const label = c.caption || c.name;
    const isAgg = c._isAgg ?? (c.role === 'measure');
    const t = this.tables.get(info.primary);
    this.gaps.push({ kind: 'calc', datasource: info.caption, field: label, formula: c.calc?.formula ?? null, detail: reason });
    if (isAgg || c.role === 'measure') {
      const name = this.uniqueMeasure(t, label);
      t.measures.push({ name, expression: 'BLANK()', description: `UNTRANSLATED Tableau calc — ${reason}. Original: ${c.calc?.formula ?? c.unsupportedCalc ?? ''}` });
      return { kind: 'measure', ref: name, table: t.name, datatype: c.datatype, untranslated: true };
    }
    const name = this.uniqueInTable(t, label);
    t.columns.push({ type: 'calculated', name, dataType: DT[c.datatype] || 'string', expression: 'BLANK()', isDataTypeInferred: false, description: `UNTRANSLATED Tableau calc — ${reason}. Original: ${c.calc?.formula ?? ''}`, summarizeBy: 'none' });
    return { kind: 'column', table: t.name, column: name, datatype: c.datatype, untranslated: true };
  }

  translateFormula(c, info) {
    if (c.unsupportedCalc) throw new TranslationGap(`calculation class '${c.unsupportedCalc}'`);
    const ast = c._ast || parseFormula(c.calc.formula);
    c._ast = ast;
    const agg = this.calcIsAgg(c.dsName, c.name);
    const ctx = this.ctxFor(c.dsName, c.id);
    const label = c.caption || c.name;
    let paramDependent = false;
    walk(ast, (n) => { if (n.t === 'field' && ctx.resolve(n.name, n.ds)?.kind === 'param') paramDependent = true; });

    if (agg) {
      // home the measure on the (fact-side) table its fields live on
      const refTables = new Set();
      walk(ast, (n) => { if (n.t === 'field') { const r = ctx.resolve(n.name, n.ds); if (r?.kind === 'column') refTables.add(r.table); } });
      const home = this.tables.get(this.pickHome([...refTables], info));
      const { dax, warnings } = translate(ast, ctx, { kind: 'measure' });
      const name = this.uniqueMeasure(home, label);
      const m = { name, expression: dax, description: `Tableau: ${c.calc.formula}` };
      const fmt = formatFor(c);
      if (fmt) m.formatString = fmt;
      home.measures.push(m);
      for (const w of warnings) this.warnings.push(`[${label}] ${w}`);
      return { kind: 'measure', ref: name, table: home.name, datatype: c.datatype, ast, dsName: c.dsName };
    }
    // row-level -> calculated column on the table its fields live on
    const tables = new Set();
    walk(ast, (n) => {
      if (n.t !== 'field') return;
      const r = ctx.resolve(n.name, n.ds);
      if (r?.kind === 'column') tables.add(r.table);
      if (r?.kind === 'calc') { const cc = this.translateCalc(r.id); if (cc?.kind === 'column') tables.add(cc.table); }
    });
    const homeName = this.pickHome([...tables], info);
    const t = this.tables.get(homeName);
    const { dax, warnings } = translate(ast, ctx, { kind: 'column', home: homeName });
    const name = this.uniqueInTable(t, label);
    const col = { type: 'calculated', name, dataType: DT[c.datatype] || 'string', expression: dax, isDataTypeInferred: false, description: `Tableau: ${c.calc.formula}` };
    col.summarizeBy = (col.dataType === 'double' || col.dataType === 'int64') && c.role === 'measure' ? 'sum' : 'none';
    const fmt = formatFor(c);
    if (fmt) col.formatString = fmt;
    t.columns.push(col);
    for (const w of warnings) this.warnings.push(`[${label}] ${w}`);
    if (paramDependent) this.warnings.push(`[${label}] is a row-level calc driven by a parameter: as a calculated column it is fixed at refresh; visual measures built on it re-evaluate it live, but using it as a dimension/axis will NOT follow the parameter`);
    return { kind: 'column', table: homeName, column: name, datatype: c.datatype, ast, paramDependent, dsName: c.dsName };
  }

  translateGroup(c, info) {
    const src = this.resolveIn(c.dsName, c.group.source);
    let colRef;
    if (src?.kind === 'column') colRef = src;
    else if (src?.kind === 'calc') { const s = this.translateCalc(src.id); if (s?.kind === 'column') colRef = s; }
    if (!colRef) throw new TranslationGap(`group source [${c.group.source}] not found`);
    const col = daxCol(colRef.table, colRef.column);
    const lit = (v) => (/^-?\d+(\.\d+)?$/.test(v) && colRef.datatype !== 'string' ? v : daxStr(v));
    const parts = [];
    let fallback = c.group.default != null ? daxStr(c.group.default) : col;
    for (const b of c.group.bins) {
      if (b.others) { fallback = daxStr(b.value); continue; }
      if (!b.members.length) continue;
      parts.push(`${col} IN {${b.members.map(lit).join(', ')}}`, daxStr(b.value));
    }
    const dax = parts.length ? `SWITCH(TRUE(), ${parts.join(', ')}, ${fallback})` : fallback;
    const t = this.tables.get(colRef.table);
    const name = this.uniqueInTable(t, c.caption || c.name);
    t.columns.push({ type: 'calculated', name, dataType: 'string', expression: dax, isDataTypeInferred: false, description: 'Tableau group', summarizeBy: 'none' });
    return { kind: 'column', table: t.name, column: name, datatype: 'string' };
  }

  translateBin(c, info) {
    const srcName = stripBrackets(c.bin.source);
    const src = this.resolveIn(c.dsName, srcName);
    const size = Number(c.bin.size);
    if (src?.kind !== 'column' || !Number.isFinite(size)) throw new TranslationGap('bin with a parameter-driven or unresolved size');
    const t = this.tables.get(src.table);
    const name = this.uniqueInTable(t, c.caption || c.name);
    t.columns.push({ type: 'calculated', name, dataType: 'double', expression: `FLOOR(${daxCol(src.table, src.column)}, ${size})`, isDataTypeInferred: false, description: 'Tableau bin', summarizeBy: 'none' });
    return { kind: 'column', table: t.name, column: name, datatype: 'real' };
  }

  // ------------------------------------------------------------ visual field bindings
  ensureDerivedDate(ref, deriv) {
    const spec = DATE_DERIV[deriv];
    const t = this.tables.get(ref.table);
    const base = `${ref.column} (${spec.suffix})`;
    let col = t.columns.find((c) => c.name === base && c._derived === `${ref.column}|${deriv}`);
    if (!col) {
      const src = daxCol(ref.table, ref.column);
      col = { type: 'calculated', name: this.uniqueInTable(t, base), dataType: spec.type, expression: spec.dax(src), isDataTypeInferred: false, summarizeBy: 'none', _derived: `${ref.column}|${deriv}` };
      if (spec.fmt) col.formatString = spec.fmt;
      if (spec.sort) {
        const sortCol = { type: 'calculated', name: this.uniqueInTable(t, `${ref.column} (${spec.sort.suffix})`), dataType: 'int64', expression: spec.sort.dax(src), isDataTypeInferred: false, summarizeBy: 'none', isHidden: true };
        t.columns.push(sortCol);
        col.sortByColumn = sortCol.name;
      }
      t.columns.push(col);
    }
    return { kind: 'column', table: ref.table, column: col.name, datatype: spec.type === 'string' ? 'string' : 'integer' };
  }

  ensureAggMeasure(ref, agg, calcBinding) {
    const homeName = ref.table;
    const t = this.tables.get(homeName);
    const label = `${AGG_LABEL[agg]} of ${ref.column}`;
    const existing = t.measures.find((m) => m._key === `${agg}|${ref.table}|${ref.column}`);
    if (existing) return { kind: 'measure', table: homeName, measure: existing.name };
    let expr;
    if (calcBinding?.paramDependent && calcBinding.ast && AGG_DAXX[agg]) {
      const ctx = this.ctxFor(calcBinding.dsName);
      const { dax } = translate(calcBinding.ast, ctx, { kind: 'column', home: homeName });
      expr = `${AGG_DAXX[agg]}(${daxTable(homeName)}, ${dax})`;
    } else if (agg === 'COUNT' && ref.datatype && ref.datatype !== 'string') {
      expr = `COUNT(${daxCol(ref.table, ref.column)})`;
    } else {
      expr = `${AGG_DAX[agg]}(${daxCol(ref.table, ref.column)})`;
    }
    const name = this.uniqueMeasure(t, label);
    t.measures.push({ name, expression: expr, _key: `${agg}|${ref.table}|${ref.column}` });
    return { kind: 'measure', table: homeName, measure: name };
  }

  // Bind a parsed worksheet field ref to a model field. Returns
  // { role:'dimension'|'measure', kind:'column'|'measure', table, column|measure, label, gap? }
  bindRef(ref) {
    if (ref.special) return null;
    const info = this.ds.get(ref.ds);
    if (!info) return { gap: `datasource ${ref.ds} not converted` };
    const derivs = ref.derivations || ['none'];
    const quick = derivs.find((d) => QUICK_TC.has(d));
    const core = derivs.find((d) => !QUICK_TC.has(d)) || 'none';

    if (ref.field.startsWith('__tableau_internal_object_id__') || ref.field === 'Number of Records') {
      const tn = info.primary;
      const t = this.tables.get(tn);
      let meas = t.measures.find((x) => x._key === `COUNTROWS|${tn}`);
      if (!meas) { meas = { name: this.uniqueMeasure(t, `Count of ${tn}`), expression: `COUNTROWS(${daxTable(tn)})`, _key: `COUNTROWS|${tn}` }; t.measures.push(meas); }
      return { role: 'measure', kind: 'measure', table: tn, measure: meas.name, label: meas.name };
    }

    let r = this.resolveIn(ref.ds, ref.field);
    if (!r) return { gap: `field [${ref.field}] not found in ${info.caption}` };
    let calcB = null;
    if (r.kind === 'param') return { role: 'measure', kind: 'measure', table: r.home, measure: r.measure, label: r.measure };
    if (r.kind === 'calc') {
      calcB = this.translateCalc(r.id);
      if (!calcB) return { gap: `calc [${ref.field}] not translated` };
      if (calcB.kind === 'measure') {
        return this.applyQuick({ role: 'measure', kind: 'measure', table: calcB.table, measure: calcB.ref, label: calcB.ref, untranslated: calcB.untranslated }, quick, ref);
      }
      r = { kind: 'column', table: calcB.table, column: calcB.column, datatype: calcB.datatype };
    }
    if (DATE_DERIV[core]) {
      const d = this.ensureDerivedDate(r, core);
      return { role: 'dimension', kind: 'column', table: d.table, column: d.column, label: d.column };
    }
    const agg = AGG_OF_DERIV[core] || (core === 'usr' ? 'SUM' : null);
    if (agg) {
      const m = this.ensureAggMeasure(r, agg, calcB);
      return this.applyQuick({ role: 'measure', kind: 'measure', table: m.table, measure: m.measure, label: m.measure }, quick, ref);
    }
    // 'none' / 'attr' -> dimension (a continuous measure field used raw is still a column binding)
    return { role: 'dimension', kind: 'column', table: r.table, column: r.column, label: r.column };
  }

  applyQuick(binding, quick, ref) {
    if (!quick) return binding;
    const t = this.tables.get(binding.table);
    if (quick === 'pcto') {
      const key = `pcto|${binding.measure}`;
      let m = t.measures.find((x) => x._key === key);
      if (!m) {
        m = { name: this.uniqueMeasure(t, `% of Total ${binding.measure}`), expression: `DIVIDE(${daxMeasure(binding.measure)}, CALCULATE(${daxMeasure(binding.measure)}, ALLSELECTED()))`, formatString: '0.0%', _key: key };
        t.measures.push(m);
        this.warnings.push(`quick table calc "percent of total" on [${binding.measure}] -> share of ALLSELECTED() total (Tableau computes per table/pane); verify with parity`);
      }
      return { ...binding, measure: m.name, label: m.name };
    }
    this.gaps.push({ kind: 'quick-table-calc', field: ref.field, detail: `quick table calc '${quick}' on [${ref.field}] not converted — the visual shows the underlying aggregate` });
    return binding;
  }

  // ------------------------------------------------------------ build
  prepare() {
    for (const ds of this.ir.datasources) {
      const info = this.addPhysicalTables(ds);
      if (info.primary) this.addRelationships(ds, info);
    }
    this.addParameters();
  }

  // table-calc addressing hints, from worksheets (call after prepare, before translateAll)
  setAddressing(calcId, dims) {
    if (!this.addressingByCalc.has(calcId)) this.addressingByCalc.set(calcId, dims);
  }

  isTableCalc(calcId) {
    const c = this.calcById(calcId);
    if (!c?.calc) return false;
    try {
      c._ast = c._ast || parseFormula(c.calc.formula);
    } catch { return false; }
    let found = false;
    walk(c._ast, (n) => { if (n.t === 'call' && TABLE_CALC_FNS.has(n.fn)) found = true; });
    return found;
  }

  columnType(table, column) {
    return this.tables.get(table)?.columns.find((c) => c.name === column)?.dataType;
  }

  translateAll() {
    for (const info of this.ds.values()) for (const id of info.calcs.keys()) this.translateCalc(id);
  }

  toTmsl(name) {
    const tables = [];
    for (const t of this.tables.values()) {
      const cols = t.columns.map(({ tableauRole, _derived, ...c }) => c);
      const measures = t.measures.map(({ _key, ...m }) => m);
      let partitions;
      if (t.calculated) {
        partitions = [{ name: t.name, mode: 'import', source: { type: 'calculated', expression: t.calculated } }];
      } else {
        const fileSrc = ['textscan', 'excel-direct'].includes(t.conn?.class);
        const mTypes = fileSrc ? cols.filter((c) => !c.type).map((c) => [c.sourceColumn, M_TYPE[c.dataType] || 'type text']) : null;
        const pm = partitionM(t.conn, t.rel, null, mTypes);
        if (!pm.ok) this.gaps.push({ kind: 'connection', table: t.name, detail: pm.note });
        partitions = [{ name: t.name, mode: 'import', source: { type: 'm', expression: pm.expression } }];
      }
      const out = { name: t.name, columns: cols, partitions };
      if (measures.length) out.measures = measures;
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
        annotations: [{ name: 'tableau-to-powerbi', value: 'generated' }],
      },
    };
  }
}
