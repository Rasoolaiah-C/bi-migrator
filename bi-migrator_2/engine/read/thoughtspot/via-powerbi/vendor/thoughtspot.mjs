// ThoughtSpot TML (model / worksheet + tables + liveboards / answers) -> Power BI model + report.
//
// Model tables become import tables (navigation to db.schema.db_table + select / rename when
// table TMLs are present); joins become relationships; model columns keep their names;
// formulas go through the ThoughtSpot formula parser + the shared SQL -> DAX emitter
// (row-level formulas -> calculated columns aggregated with the column's aggregation,
// aggregate formulas -> measures); liveboard answers become visuals: each answer column
// resolves to a column, a measure ("Total X", "Unique Number of X" ...), or a date bucket.

import fs from 'node:fs';
import path from 'node:path';
import { parseYaml, parseYamlAll } from '../../../../lib/powerbi/yaml.mjs';
import { PbiKit, daxCol, hid } from '../../../../lib/powerbi/kit.mjs';
import { toDax, TranslationGap } from '../../../../lib/powerbi/sqlexpr.mjs';
import { parseTsFormula, TS_FNS } from './tsformula.mjs';

const AGG_PREFIX = [
  ['Unique Number of ', 'countd'], ['Unique Count of ', 'countd'], ['Unique Count ', 'countd'], ['Total ', 'sum'], ['Sum of ', 'sum'], ['Average ', 'avg'], ['Avg ', 'avg'],
  ['Number of ', 'count'], ['Count of ', 'count'], ['Count ', 'count'], ['Minimum ', 'min'], ['Min ', 'min'], ['Maximum ', 'max'], ['Max ', 'max'],
  ['Median ', 'median'], ['Std Deviation ', 'stdev'], ['Standard Deviation ', 'stdev'], ['Variance ', 'var'],
];
const AGG_OF = { SUM: 'sum', AVERAGE: 'avg', COUNT: 'count', COUNT_DISTINCT: 'countd', MIN: 'min', MAX: 'max', MEDIAN: 'median', STD_DEVIATION: 'stdev', VARIANCE: 'var' };
const AGG_LABEL = { sum: 'Total', avg: 'Average', count: 'Number of', countd: 'Unique Number of', min: 'Minimum', max: 'Maximum', median: 'Median', stdev: 'Std Deviation', var: 'Variance' };
const BUCKETS = {
  daily: ['Day', (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c}))`, 'dateTime', 'yyyy-mm-dd'],
  weekly: ['Week', (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c})) - WEEKDAY(${c}, 3)`, 'dateTime', 'yyyy-mm-dd'],
  monthly: ['Month', (c) => `DATE(YEAR(${c}), MONTH(${c}), 1)`, 'dateTime', 'mmm yyyy'],
  quarterly: ['Quarter', (c) => `DATE(YEAR(${c}), (QUARTER(${c}) - 1) * 3 + 1, 1)`, 'dateTime', 'yyyy-mm-dd'],
  yearly: ['Year', (c) => `YEAR(${c})`, 'int64', '0'],
};
const CHART = {
  KPI: 'card', COLUMN: 'column', STACKED_COLUMN: 'column', ADVANCED_COLUMN: 'column', BAR: 'bar', STACKED_BAR: 'bar', LINE: 'line', AREA: 'area', STACKED_AREA: 'area',
  PIE: 'pie', DONUT: 'donut', SCATTER: 'scatter', BUBBLE: 'scatter', PIVOT_TABLE: 'matrix', TABLE: 'table', LINE_COLUMN: 'combo', LINE_STACKED_COLUMN: 'combo',
  FUNNEL: 'funnel', WATERFALL: 'waterfall', TREEMAP: 'treemap', HEATMAP: 'matrix', GEO_AREA: 'filledMap', GEO_BUBBLE: 'map', GEO_HEATMAP: 'map', GEO_EARTH_BAR: 'map',
  GEO_EARTH_AREA: 'filledMap', SANKEY: 'table', SPIDER_WEB: 'table', CANDLESTICK: 'table', PARETO: 'combo',
};
const TYPE_OF = { VARCHAR: 'string', CHAR: 'string', STRING: 'string', BOOL: 'boolean', BOOLEAN: 'boolean', INT32: 'int64', INT64: 'int64', INTEGER: 'int64', BIGINT: 'int64', DOUBLE: 'double', FLOAT: 'double', DECIMAL: 'double', NUMBER: 'double', DATE: 'dateTime', DATE_TIME: 'dateTime', DATETIME: 'dateTime', TIMESTAMP: 'dateTime', TIME: 'string' };
const CONN_CLASS = { RDBMS_SNOWFLAKE: 'snowflake', SNOWFLAKE: 'snowflake', RDBMS_REDSHIFT: 'redshift', RDBMS_POSTGRES: 'postgres', RDBMS_GCP_BIGQUERY: 'bigquery', RDBMS_DATABRICKS: 'databricks', RDBMS_AZURE_SQL_DATAWAREHOUSE: 'sqlserver', RDBMS_SQL_SERVER: 'sqlserver', RDBMS_ORACLE: 'oracle', RDBMS_MYSQL: 'mysql', RDBMS_TERADATA: 'teradata' };

// ------------------------------------------------------------------ loading

function walk(p, out = []) {
  const st = fs.statSync(p);
  if (st.isFile()) { out.push(p); return out; }
  for (const f of fs.readdirSync(p)) if (!f.startsWith('.')) walk(path.join(p, f), out);
  return out;
}

export function loadTml(inputs) {
  const docs = [];
  const add = (d, file) => { if (d && typeof d === 'object') docs.push({ ...d, $file: file }); };
  for (const f of inputs.flatMap((p) => walk(path.resolve(p)))) {
    const base = path.basename(f);
    if (!/\.(tml|ya?ml|json)$/i.test(base)) continue;
    const text = fs.readFileSync(f, 'utf8');
    if (/\.json$/i.test(base)) {
      let j; try { j = JSON.parse(text); } catch { continue; }
      // REST /metadata/tml/export -> [{ edoc: "<yaml>" | {...} , info }]
      for (const x of Array.isArray(j) ? j : [j]) {
        if (typeof x?.edoc === 'string') add(parseYaml(x.edoc), base);
        else if (x?.edoc) add(x.edoc, base);
        else add(x, base);
      }
      continue;
    }
    for (const d of parseYamlAll(text)) add(d, base);
  }
  const out = { models: [], tables: new Map(), liveboards: [], answers: [] };
  for (const d of docs) {
    if (d.model) out.models.push({ guid: d.guid, kind: 'model', ...d.model });
    else if (d.worksheet) out.models.push({ guid: d.guid, kind: 'worksheet', ...d.worksheet });
    else if (d.table) out.tables.set(d.table.name, { guid: d.guid, ...d.table });
    else if (d.liveboard || d.pinboard) out.liveboards.push({ guid: d.guid, ...(d.liveboard || d.pinboard) });
    else if (d.answer) out.answers.push({ guid: d.guid, ...d.answer });
  }
  return out;
}

// ------------------------------------------------------------------ converter

export class TsConverter {
  constructor(tml, { sources = {}, dialect } = {}) {
    this.tml = tml;
    this.kit = new PbiKit('thoughtspot-to-powerbi');
    this.sources = sources;
    this.dialectOpt = dialect;
    this.cols = new Map();      // model column name (lower) -> { kind: 'column'|'formula', ... }
    this.alias = new Map();     // model table alias -> { table (pbi), physical cols map }
    this.measures = new Map();  // cache key -> measure name
    this.tsQueries = new Map();
  }
  warn(m) { this.kit.warn(m); }

  build() {
    const model = this.tml.models[0];
    if (!model) { this.kit.gap('model', 'no model / worksheet TML in the input'); return this; }
    if (this.tml.models.length > 1) this.warn(`${this.tml.models.length} models found; converted '${model.name}' only (pass one model per run)`);
    this.model = model;
    if (model.kind === 'worksheet') this.normalizeWorksheet(model);
    this.addTables(model);
    this.addJoins(model);
    this.addColumns(model);
    for (const lb of this.tml.liveboards) this.liveboard(lb);
    for (const a of this.tml.answers) this.answerPage(a);
    if (!this.tml.liveboards.length && !this.tml.answers.length) this.warn('no liveboards / answers in the input: only the semantic model was produced');
    return this;
  }

  // worksheet TML -> model shape (tables + table_paths + worksheet_columns)
  normalizeWorksheet(ws) {
    const paths = new Map((ws.table_paths || []).map((tp) => [tp.id, tp]));
    ws.model_tables = (ws.tables || []).map((t) => ({ name: t.name, fqn: t.fqn, joins: [] }));
    for (const j of ws.joins || []) {
      const src = j.source || j.$source; const dst = j.destination;
      const on = j.on || j['on'];
      const tbl = ws.model_tables.find((x) => x.name === src) || ws.model_tables[0];
      tbl?.joins.push({ with: dst, on, type: j.type, cardinality: j.is_one_to_one ? 'ONE_TO_ONE' : 'MANY_TO_ONE' });
    }
    ws.columns = (ws.worksheet_columns || []).map((c) => {
      const [pathId, col] = String(c.column_id || '').split('::');
      const tp = paths.get(pathId);
      if (c.column_id && col === undefined) return { name: c.name, column_id: undefined, formula_id: c.formula_id || c.column_id, properties: c.properties || {} };   // column_id naming a formula
      return { name: c.name, column_id: c.column_id ? `${tp?.table || pathId}::${col}` : undefined, formula_id: c.formula_id, properties: c.properties || {} };
    });
  }

  dialect(conn) { return this.dialectOpt || conn?.class || 'snowflake'; }

  connFor(t) {
    const name = t?.connection?.name || '*';
    const pick = this.sources[name] || this.sources['*'];
    const cls = pick?.class || CONN_CLASS[String(t?.connection?.type || '').toUpperCase()];
    if (!pick && !cls) {
      this.kit.gapOnce(`conn:${name}`, 'connection', `ThoughtSpot connection '${name}': pass --sources with { "${name}": { "class": "snowflake", "server": "...", "warehouse": "..." } }`);
      return null;
    }
    const conn = { class: cls || 'snowflake', ...(pick || {}) };
    if (!conn.server) { this.kit.gapOnce(`server:${name}`, 'connection', `connection '${name}': no server in --sources; set it in Power Query`); conn.server = '<server>'; }
    if (t?.db && !conn.dbname) conn.dbname = t.db;
    return conn;
  }

  addTables(model) {
    // physical columns each model table needs: from columns + joins + formulas
    const need = new Map();
    const use = (tbl, col) => { if (!need.has(tbl)) need.set(tbl, new Set()); need.get(tbl).add(col); };
    for (const c of model.columns || []) if (c.column_id && c.column_id.includes('::')) { const [t, col] = c.column_id.split('::'); use(t, col); }
    for (const mt of model.model_tables || []) for (const j of mt.joins || []) for (const m of String(j.on || '').matchAll(/\[([^\]:]+)::([^\]]+)\]/g)) use(m[1], m[2]);
    for (const f of model.formulas || []) for (const m of String(f.expr || '').matchAll(/\[([^\]:]+)::([^\]]+)\]/g)) use(m[1], m[2]);
    // the Power BI column takes its name from the model column that exposes the physical
    // column as an attribute (several MEASURE columns may aggregate the same physical
    // column — Net Revenue / Max Line — and must not rename it); first one wins otherwise
    const modelCol = new Map();
    const isAttr = (c) => String(c.properties?.column_type || '').toUpperCase() !== 'MEASURE';
    for (const c of model.columns || []) {
      if (!c.column_id) continue;
      const prev = modelCol.get(c.column_id);
      if (!prev || (isAttr(c) && !isAttr(prev))) modelCol.set(c.column_id, c);
    }
    for (const mt of model.model_tables || []) {
      const alias = mt.alias || mt.name;
      const tt = this.tml.tables.get(mt.name) || [...this.tml.tables.values()].find((x) => x.guid && x.guid === mt.fqn);
      if (!tt) (this.noTableTml ||= []).push(mt.name);
      const conn = this.connFor(tt);
      const dialect = this.dialect(conn);
      const phys = new Map((tt?.columns || []).map((c) => [c.name, c]));
      const cols = [...(need.get(alias) || [])];
      const spec = cols.map((c) => {
        const pc = phys.get(c);
        const dbName = pc?.db_column_name || c;
        const dt = pc ? TYPE_OF[String(pc.db_column_properties?.data_type || '').toUpperCase()] : undefined;
        return { col: c, dbName, dataType: dt || inferType(c, model, alias) };
      });
      if (tt?.rls_rules) this.kit.gap('security', `table ${mt.name}: row-level security rules — recreate as Power BI roles (Modeling -> Manage roles)`, { table: mt.name });
      const rel = { kind: 'table', database: tt?.db || conn?.dbname, schema: tt?.schema || conn?.schema, table: tt?.db_table || mt.name };
      if (tt?.sql_query || tt?.sql_view) Object.assign(rel, { kind: 'sql', sql: tt.sql_query || tt.sql_view });
      const table = this.kit.addTable({ name: alias, conn, rel });
      const a = { name: alias, table: table.name, cols: new Map(), dialect };
      const sel = [];
      for (const s of spec) {
        const mc = modelCol.get(`${alias}::${s.col}`);
        const name = this.kit.addColumn(table.name, { name: mc?.name || s.col, dataType: s.dataType, sourceColumn: s.col, hidden: !mc || !!mc.properties?.is_hidden, format: mc?.properties?.format_pattern });
        a.cols.set(s.col, { name, dataType: s.dataType });
        sel.push([s.dbName, s.col]);
      }
      if (conn && rel.kind === 'table') table.m = navM(this.pm, conn, rel, sel);
      this.alias.set(alias, a);
    }
    if (this.noTableTml) this.kit.gap('connection', `no table TML for ${this.noTableTml.join(', ')}: each was assumed to be a warehouse table of the same name in the --sources database / schema, with column types inferred from names — export the model with associated objects (tables) for exact names and types`);
  }

  addJoins(model) {
    for (const mt of model.model_tables || []) {
      const from = this.alias.get(mt.alias || mt.name);
      for (const j of mt.joins || []) {
        const to = this.alias.get(j.with);
        if (!from || !to) { this.kit.gap('model', `join ${mt.name} -> ${j.with}: table not in the model`); continue; }
        const pairs = [...String(j.on || '').matchAll(/\[([^\]:]+)::([^\]]+)\]\s*=\s*\[([^\]:]+)::([^\]]+)\]/g)];
        if (!pairs.length || String(j.on).replace(/\[[^\]]+\]\s*=\s*\[[^\]]+\]/g, '').replace(/\band\b|\s|\(|\)/gi, '') !== '') { this.kit.gap('model', `join ${mt.name} -> ${j.with}: condition '${j.on}' is not column equalities`, { formula: j.on }); continue; }
        const card = String(j.cardinality || 'MANY_TO_ONE').toUpperCase();
        if (card === 'MANY_TO_MANY') { this.kit.gap('model', `join ${mt.name} -> ${j.with} is many-to-many — no relationship made (use a bridge table)`); continue; }
        if (j.type && !/LEFT/i.test(j.type)) this.warn(`join ${mt.name} -> ${j.with} is ${j.type}: a Power BI relationship keeps unmatched rows like LEFT_OUTER`);
        const side = (p) => { const [, t1, c1, t2, c2] = p; return t1 === (mt.alias || mt.name) ? [c1, c2] : [c2, c1]; };
        let fc; let tc;
        if (pairs.length === 1) [fc, tc] = side(pairs[0]).map((c, k) => (k === 0 ? from : to).cols.get(c)?.name);
        else {
          const ks = pairs.map(side);
          fc = this.kit.addCalcColumn(from.table, { name: `${j.with} key`, dax: ks.map(([c]) => daxCol(from.table, from.cols.get(c).name)).join(' & "|" & '), hidden: true });
          tc = this.kit.addCalcColumn(to.table, { name: `${mt.name} key`, dax: ks.map(([, c]) => daxCol(to.table, to.cols.get(c).name)).join(' & "|" & '), hidden: true });
          this.warn(`join ${mt.name} -> ${j.with} on ${pairs.length} columns -> hidden composite key columns`);
        }
        if (card === 'ONE_TO_MANY') this.kit.addRelationship({ from: [to.table, tc], to: [from.table, fc] });
        else this.kit.addRelationship({ from: [from.table, fc], to: [to.table, tc], oneToOne: card === 'ONE_TO_ONE' });
      }
    }
  }

  // model columns: physical attributes / measures + formulas
  addColumns(model) {
    const formulas = new Map((model.formulas || []).map((f) => [f.id || f.name, f]));
    for (let c of model.columns || []) {
      const props = c.properties || {};
      const isMeasure = String(props.column_type || '').toUpperCase() === 'MEASURE';
      const agg = AGG_OF[String(props.aggregation || (isMeasure ? 'SUM' : '')).toUpperCase()];
      // some exports point a formula column through column_id (no table::column form)
      const viaColumnId = !c.formula_id && c.column_id && !c.column_id.includes('::') && formulas.has(c.column_id);
      if (viaColumnId) c = { ...c, formula_id: c.column_id, column_id: undefined };
      if (c.column_id) {
        const [t, col] = c.column_id.split('::');
        const a = this.alias.get(t);
        const pc = a?.cols.get(col);
        if (!pc) { this.kit.gap('model', `column ${c.name}: ${c.column_id} not found`); continue; }
        this.cols.set(c.name.toLowerCase(), { kind: 'column', table: a.table, column: pc.name, isMeasure, agg, dataType: pc.dataType, name: c.name });
        continue;
      }
      const f = formulas.get(c.formula_id) || [...formulas.values()].find((x) => x.name === c.name);
      if (!f) { this.kit.gap('model', `column ${c.name}: formula ${c.formula_id} not found`); continue; }
      this.cols.set(c.name.toLowerCase(), { kind: 'formula', f, isMeasure, agg: props.aggregation ? agg : null, name: c.name });
    }
    // translate formulas after every column is known
    for (const [k, c] of this.cols) if (c.kind === 'formula') this.formula(k);
  }

  ctx(mode, home) {
    return {
      mode, home, dialect: this.dialect(),
      fns: TS_FNS,
      warn: (w) => this.warn(w),
      reaches: (x, y) => this.kit.reaches(x, y),
      pickHome: (ts) => ts.find((t) => !ts.some((u) => u !== t && this.kit.reaches(u, t))) || ts[0],
      resolve: (n, sc) => this.resolve(n, sc, mode),
    };
  }

  resolve(n, sc) {
    if (n.t !== 'ref') return null;
    const name = n.name;
    if (name.includes('::')) {
      const [t, col] = name.split('::');
      const a = this.alias.get(t); const pc = a?.cols.get(col);
      return pc ? { kind: 'column', table: a.table, column: pc.name, type: pc.dataType === 'string' ? 'str' : pc.dataType === 'dateTime' ? 'date' : 'num' } : null;
    }
    const c = this.cols.get(name.toLowerCase());
    if (!c) return null;
    if (c.kind === 'column') return { kind: 'column', table: c.table, column: c.column, type: c.dataType === 'string' ? 'str' : c.dataType === 'dateTime' ? 'date' : 'num' };
    if (sc?.probe) return c.out?.kind === 'column' ? { kind: 'column', table: c.out.table, column: c.out.column } : { kind: 'measure', measure: '?' };
    const out = this.formula(name.toLowerCase());
    if (!out) throw new TranslationGap(`formula ${c.name} did not convert`);
    return out.kind === 'measure' ? { kind: 'measure', measure: out.measure } : { kind: 'column', table: out.table, column: out.column, type: out.type };
  }

  // formula -> { kind: 'column', table, column } (row level) | { kind: 'measure', measure }
  formula(key) {
    const c = this.cols.get(key);
    if (c.out !== undefined) return c.out;
    c.out = null;
    const f = c.f;
    try {
      const ast = parseTsFormula(f.expr);
      if (hasAgg(ast)) {
        const tables = refTables(ast, this);
        const home = tables.length ? this.ctx('measure').pickHome(tables) : [...this.alias.values()][0]?.table;
        const { dax } = toDax(ast, this.ctx('measure', home));
        c.out = { kind: 'measure', measure: this.kit.addMeasure(home, { name: f.name, dax, source: f.expr }) };
      } else {
        const tables = refTables(ast, this);
        const home = tables.length ? this.ctx('row').pickHome(tables) : [...this.alias.values()][0]?.table;
        const r = toDax(ast, this.ctx('row', home));
        const dataType = r.type === 'str' ? 'string' : r.type === 'date' ? 'dateTime' : r.type === 'bool' ? 'boolean' : 'double';
        const col = this.kit.addCalcColumn(home, { name: c.isMeasure ? `${f.name} (row)` : f.name, dax: r.dax, dataType, hidden: c.isMeasure });
        c.out = { kind: 'column', table: home, column: col, type: r.type };
        if (c.isMeasure) {
          // row-level formula marked MEASURE: ThoughtSpot aggregates it (default SUM) — the bare name is that measure
          const agg = c.agg || 'sum';
          c.aggMeasure = this.kit.aggMeasure(home, col, agg, { name: `${AGG_LABEL[agg]} ${f.name}` });
          this.kit.measureLog.find((m) => m.name === c.aggMeasure).source = `${agg}(${f.expr})`;
        }
      }
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      const home = [...this.alias.values()][0]?.table;
      if (home) c.out = { kind: 'measure', measure: this.kit.addPlaceholder(home, { name: f.name, source: f.expr, reason: `formula ${f.name}: ${e.message}` }) };
    }
    return c.out;
  }

  // answer column name -> binding
  binding(name, bucket) {
    const lower = String(name).toLowerCase();
    const direct = this.cols.get(lower);
    const bucketMatch = /^(Day|Week|Month|Quarter|Year)\s*\((.+)\)$/i.exec(name);
    if (bucketMatch) return this.bucketCol(bucketMatch[2], { day: 'daily', week: 'weekly', month: 'monthly', quarter: 'quarterly', year: 'yearly' }[bucketMatch[1].toLowerCase()], name);
    if (direct) {
      if (direct.kind === 'column') {
        if (bucket[lower]) return this.bucketCol(direct.name, bucket[lower], name);
        if (direct.isMeasure) return this.aggOf(direct, direct.agg || 'sum', name);
        return { kind: 'column', table: direct.table, column: direct.column, label: name };
      }
      const out = this.formula(lower);
      if (!out) throw new TranslationGap(`formula ${direct.name} did not convert`);
      if (out.kind === 'measure') return { kind: 'measure', table: '', measure: out.measure, label: name };
      if (direct.isMeasure) return { kind: 'measure', table: out.table, measure: direct.aggMeasure, label: name };
      return { kind: 'column', table: out.table, column: out.column, label: name };
    }
    for (const [pre, agg] of AGG_PREFIX) {
      if (!name.startsWith(pre)) continue;
      const base = this.cols.get(name.slice(pre.length).toLowerCase());
      if (!base) continue;
      if (base.kind === 'formula') {
        const out = this.formula(name.slice(pre.length).toLowerCase());
        if (out?.kind !== 'column') throw new TranslationGap(`${name}: aggregate of an aggregate formula`);
        return { kind: 'measure', table: out.table, measure: this.kit.aggMeasure(out.table, out.column, agg, { name }), label: name };
      }
      return this.aggOf(base, agg, name);
    }
    throw new TranslationGap(`answer column '${name}' does not match a model column`);
  }

  aggOf(col, agg, label) {
    return { kind: 'measure', table: col.table, measure: this.kit.aggMeasure(col.table, col.column, agg, { name: label || `${AGG_LABEL[agg]} ${col.name}`, format: undefined }), label };
  }

  bucketCol(colName, bucket, label) {
    const c = this.cols.get(String(colName).toLowerCase());
    if (!c || c.kind !== 'column' || !BUCKETS[bucket]) throw new TranslationGap(`date bucket ${bucket} of ${colName}`);
    const key = `bucket|${c.table}|${c.column}|${bucket}`;
    if (!this.measures.has(key)) {
      const [lbl, fx, dt, fmt] = BUCKETS[bucket];
      const src = daxCol(c.table, c.column);
      this.measures.set(key, this.kit.addCalcColumn(c.table, { name: `${c.name} (${lbl})`, dax: `IF(ISBLANK(${src}), BLANK(), ${fx(src)})`, dataType: dt, format: fmt }));
    }
    return { kind: 'column', table: c.table, column: this.measures.get(key), label, derivation: bucket };
  }

  // ---------------------------------------------------------------- report
  liveboard(lb) {
    const page = this.kit.page(lb.name || 'Liveboard', { id: hid('page', lb.guid || lb.name) });
    const tiles = new Map(((lb.layout?.tiles) || []).map((t) => [t.visualization_id, t]));
    // liveboard filters -> slicers (+ parity defaults)
    const lbFilters = [];
    for (const f of lb.filters || []) {
      const colName = [].concat(f.column || [])[0];
      let b;
      try { b = this.binding(colName, {}); } catch (e) { this.kit.gap('visual', `liveboard filter ${colName}: ${e.message}`, { page: page.name }); continue; }
      if (b.kind !== 'column') { this.kit.gap('visual', `liveboard filter on measure ${colName} not converted`, { page: page.name }); continue; }
      lbFilters.push({ b, f });
    }
    const sh = lbFilters.length ? 70 : 0;
    lbFilters.forEach(({ b }, k) => this.kit.visual(page, { kind: 'slicer', title: b.label, category: [b], dropdown: true, position: { x: 4 + (k % 4) * 318, y: 4 + Math.floor(k / 4) * sh, width: 310, height: sh - 8 } }));
    const defaults = lbFilters.map(({ b, f }) => filterOf(b, f.oper, f.values)).filter(Boolean);
    if (defaults.length) this.warn(`${page.name}: liveboard filters are slicers; their saved values are applied in parity — set the slicers to them after the first refresh`);
    const top = Math.ceil(lbFilters.length / 4) * sh;
    for (const v of lb.visualizations || []) {
      const t = tiles.get(v.id);
      const pos = t ? PbiKit.grid({ row: t.y || 0, col: t.x || 0, width: t.width || 6, height: t.height || 6 }, { cols: 12, rowH: 50 }) : null;
      if (pos) pos.y += top;
      if (v.note_tile || v.answer === undefined) {
        const text = String(v.note_tile?.html_parsed_string || v.note_tile?.html || '').replace(/<[^>]+>/g, '').trim();
        if (text) this.kit.visual(page, { kind: 'text', title: '', text, position: pos });
        continue;
      }
      this.answerVisual(page, v.answer, { pos, id: v.id, parityFilters: defaults });
    }
  }

  answerPage(a) {
    const page = this.kit.page(a.name || 'Answer', { id: hid('page', a.guid || a.name) });
    this.answerVisual(page, a, { pos: { x: 8, y: 8, width: 1264, height: 600 }, id: a.guid || a.name, parityFilters: [] });
  }

  answerVisual(page, ans, { pos, id, parityFilters }) {
    const title = ans.name || '';
    const q = parseSearch(ans.search_query || '');
    const bucket = Object.fromEntries(q.buckets.map((b) => [b.col.toLowerCase(), b.bucket]));
    const names = (ans.answer_columns || []).map((c) => c.name);
    if (!names.length) names.push(...q.columns);
    const byName = new Map();
    for (const n of names) {
      try { byName.set(n, this.binding(n, bucket)); } catch (e) {
        if (!(e instanceof TranslationGap)) throw e;
        this.kit.gap('visual', `${n}: ${e.message}`, { page: page.name, title });
      }
    }
    for (const g of q.gaps) this.kit.gap('visual', `search keyword ${g} not converted`, { page: page.name, title, formula: ans.search_query });
    const filters = [];
    for (const f of q.filters) {
      let b; try { b = this.binding(f.col, {}); } catch (e) { this.kit.gap('visual', `filter ${f.col}: ${e.message}`, { page: page.name, title }); continue; }
      if (b.kind !== 'column') { this.kit.gap('visual', `filter on measure ${f.col} ${f.op} ${f.values.join(',')} not converted (add a visual-level measure filter)`, { page: page.name, title }); continue; }
      const vf = filterOf(b, f.op, f.values, f.rel);
      if (vf?.relativeDate) this.warn(`${title}: [${f.col}].'${f.values[0]}' -> relative date filter (${vf.relativeDate.first}..${vf.relativeDate.last} ${vf.relativeDate.unit}s around today); parity compares the unfiltered query`);
      if (vf) filters.push(vf); else this.kit.gap('visual', `filter ${f.col} ${f.op} ${f.values.join(',')} not converted`, { page: page.name, title });
    }
    const chart = ans.chart || {};
    let kind = ans.display_mode === 'TABLE_MODE' ? 'table' : CHART[String(chart.type || 'TABLE').toUpperCase()] || 'table';
    if (!CHART[String(chart.type || 'TABLE').toUpperCase()] && chart.type) this.warn(`${page.name} / ${title}: chart type ${chart.type} -> table`);
    const ax = chart.axis_configs?.[0] || {};
    const pick = (list) => [].concat(list || []).map((n) => byName.get(n)).filter(Boolean);
    const all = [...byName.values()];
    const dims = all.filter((b) => b.kind === 'column'); const meas = all.filter((b) => b.kind === 'measure');
    let x = pick(ax.x); let y = pick(ax.y); const color = pick(ax.color);
    if (!x.length) x = dims.filter((d) => !color.includes(d));
    if (!y.length) y = meas;
    const spec = { title, filters, parityFilters, sourceId: id, position: pos, kind };
    if (kind === 'card') spec.values = meas.slice(0, 1);
    else if (kind === 'table') { spec.category = dims; spec.values = meas; }
    else if (kind === 'matrix') { spec.rows = x.filter((b) => b.kind === 'column'); spec.columns = color.length ? color : dims.filter((d) => !x.includes(d)); spec.values = meas; }
    else if (kind === 'scatter') { spec.details = dims; spec.x = x.filter((b) => b.kind === 'measure').slice(0, 1).concat(meas).slice(0, 1); spec.y = y.filter((b) => !spec.x.includes(b)).slice(0, 1); }
    else { spec.category = x.filter((b) => b.kind === 'column'); spec.series = color.filter((b) => b.kind === 'column'); spec.values = y.filter((b) => b.kind === 'measure'); spec.stacked = /STACKED/.test(chart.type || ''); }
    if (kind === 'card' && meas.length > 1) this.warn(`${page.name} / ${title}: KPI with ${meas.length} measures -> first measure only`);
    if (q.top) this.warn(`${page.name} / ${title}: ${q.top} not applied (add a Top N filter)`);
    const v = this.kit.visual(page, spec);
    if (v) this.tsQueries.set(v.id, { search_query: ans.search_query, model: (ans.tables || [])[0]?.fqn || this.model?.guid, columns: names });
  }

  result(name) {
    const res = this.kit.result(name, { modelColumns: this.cols.size, liveboards: this.tml.liveboards.length, answers: this.tml.answers.length });
    for (const v of res.parityPlan) v.thoughtspot = this.tsQueries.get(v.visualId);
    return res;
  }
}

// ------------------------------------------------------------------ helpers

function hasAgg(n) {
  if (!n || typeof n !== 'object') return false;
  if (n.t === 'call' && /^TS_((SUM|AVERAGE|AVG|MIN|MAX|COUNT|UNIQUE_COUNT)(_IF)?|STDDEV|VARIANCE|MEDIAN|GROUP_\w+|CUMULATIVE_\w+|MOVING_\w+)$/.test(n.fn)) return true;
  return Object.values(n).some((v) => (Array.isArray(v) ? v.some((x) => (Array.isArray(x) ? x.some(hasAgg) : hasAgg(x))) : v && typeof v === 'object' && hasAgg(v)));
}

function refTables(ast, conv) {
  const out = new Set();
  const visit = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.t === 'ref') {
      try { const b = conv.resolve(n, { probe: true }); if (b?.kind === 'column' && b.table) out.add(b.table); } catch { /* reported later */ }
      return;
    }
    for (const v of Object.values(n)) if (Array.isArray(v)) v.forEach((x) => (Array.isArray(x) ? x.forEach(visit) : visit(x))); else if (v && typeof v === 'object') visit(v);
  };
  visit(ast);
  return [...out];
}

function inferType(col, model, alias) {
  const mc = (model.columns || []).find((c) => c.column_id === `${alias}::${col}`);
  if (String(mc?.properties?.column_type || '').toUpperCase() === 'MEASURE') return 'double';
  if (/(^|_)(DATE|DT|TIMESTAMP|TS)$|_AT$|^DATE$/i.test(col)) return 'dateTime';
  if (/(AMOUNT|AMT|PRICE|COST|REVENUE|PROFIT|SALES|QTY|QUANTITY|PCT|PERCENT|RATE|MARGIN|DISCOUNT|TOTAL|COUNT)$/i.test(col)) return 'double';
  return 'string';
}

function navM(pm, conn, rel, sel) {
  const base = pm.partitionM(conn, rel);
  if (!base.ok) return undefined;
  const lines = [...base.expression];
  const inAt = lines.lastIndexOf('in');
  const body = lines.slice(1, inAt);
  body[body.length - 1] = body[body.length - 1].replace(/,?$/, ',');
  const q = (s) => `"${String(s).replace(/"/g, '""')}"`;
  const steps = [`Selected = Table.SelectColumns(Data, {${sel.map(([p]) => q(p)).join(', ')}})`];
  const ren = sel.filter(([p, n]) => p !== n);
  if (ren.length) steps.push(`Renamed = Table.RenameColumns(Selected, {${ren.map(([p, n]) => `{${q(p)}, ${q(n)}}`).join(', ')}})`);
  return ['let', ...body, ...steps.map((s, k) => `    ${s}${k < steps.length - 1 ? ',' : ''}`), 'in', `    ${ren.length ? 'Renamed' : 'Selected'}`];
}

// search_query -> columns, date buckets, filters, unsupported keywords
export function parseSearch(sq) {
  const out = { columns: [], buckets: [], filters: [], gaps: [], top: null };
  const s = String(sq);
  let m;
  const re = /\[([^\]]+)\](?:\.(daily|weekly|monthly|quarterly|yearly|'[^']*'|"[^"]*"|[A-Za-z0-9_ -]+))?(?:\s*(=|!=|<>|>=|<=|>|<)\s*('[^']*'|"[^"]*"|-?\d+(?:\.\d+)?))?/gi;
  while ((m = re.exec(s))) {
    const col = m[1]; const suffix = m[2];
    if (m[3]) { out.filters.push({ col, op: m[3], values: [unq(m[4])] }); continue; }
    if (suffix && /^(daily|weekly|monthly|quarterly|yearly)$/i.test(suffix)) { out.buckets.push({ col, bucket: suffix.toLowerCase() }); out.columns.push(col); continue; }
    if (suffix) {
      const v = unq(suffix);
      const rel = relativeKeyword(v);
      if (rel) { out.filters.push({ col, op: 'relative', values: [v], rel }); continue; }
      if (/^(last|next|this|today|yesterday|\d{4}$)/i.test(v)) { out.gaps.push(`[${col}].${suffix}`); continue; }
      const prev = out.filters.find((f) => f.col === col && f.op === '=');
      if (prev) prev.values.push(v); else out.filters.push({ col, op: '=', values: [v] });
      continue;
    }
    out.columns.push(col);
  }
  const top = /\b(top|bottom)\s+(\d+)/i.exec(s);
  if (top) out.top = `${top[1]} ${top[2]}`;
  return out;
}
const unq = (v) => String(v).replace(/^['"]|['"]$/g, '');

// ThoughtSpot date keywords -> Power BI relative-date window { unit, first, last }
// (calendar periods around today; ThoughtSpot's "last n <units>" are the n previous
// complete periods, "this <unit>" the current one). Quarter has no Power BI unit.
export function relativeKeyword(v) {
  const t = String(v).trim().toLowerCase();
  const UNIT = { day: 'day', days: 'day', week: 'week', weeks: 'week', month: 'month', months: 'month', year: 'year', years: 'year' };
  if (t === 'today') return { unit: 'day', first: 0, last: 0 };
  if (t === 'yesterday') return { unit: 'day', first: -1, last: -1 };
  if (t === 'tomorrow') return { unit: 'day', first: 1, last: 1 };
  let m = /^(this|last|next)\s+(day|week|month|year)$/.exec(t);
  if (m) { const k = { this: [0, 0], last: [-1, -1], next: [1, 1] }[m[1]]; return { unit: UNIT[m[2]], first: k[0], last: k[1] }; }
  m = /^(last|next)\s+(\d+)\s+(days?|weeks?|months?|years?)$/.exec(t);
  if (m) { const n = Number(m[2]); return m[1] === 'last' ? { unit: UNIT[m[3]], first: -n, last: -1 } : { unit: UNIT[m[3]], first: 1, last: n }; }
  return null;
}

function filterOf(b, op, values, rel) {
  const o = String(op || '=').toLowerCase();
  const vals = [].concat(values || []).map(String);
  if (o === 'relative' && rel) return { binding: b, relativeDate: rel, dataType: 'dateTime' };
  if (o === '=' || o === 'eq' || o === 'in') return { binding: b, include: vals, dataType: b.dataType || 'string' };
  if (o === '!=' || o === '<>' || o === 'ne' || o === 'not_in') return { binding: b, exclude: vals, dataType: b.dataType || 'string' };
  const num = vals[0];
  if (o === '>=' || o === 'ge') return { binding: b, range: { min: num }, dataType: 'double' };
  if (o === '<=' || o === 'le') return { binding: b, range: { max: num }, dataType: 'double' };
  if (o === '<' || o === 'lt') return { binding: b, range: { max: num, maxExclusive: true }, dataType: 'double' };
  if (o === 'between' && vals.length === 2) return { binding: b, range: { min: vals[0], max: vals[1] }, dataType: 'double' };
  return null;
}

export async function convertThoughtSpot(inputs, opts = {}) {
  const tml = loadTml(inputs);
  const conv = new TsConverter(tml, opts);
  conv.pm = await import('../../../../lib/powerbi/mquery.mjs');
  conv.build();
  const name = opts.name || tml.liveboards[0]?.name || tml.answers[0]?.name || tml.models[0]?.name || 'ThoughtSpot Migration';
  return { ...conv.result(name), tml, conv };
}
