// MicroStrategy (schema objects + reports / cubes + dossiers) -> Power BI model + report.
//
// Logical tables become import tables on their physical tables; attributes become columns
// of their lookup tables (DESC form shown when present); a table that carries an attribute's
// ID column joins many-to-one to the attribute's lookup table (MicroStrategy's join rule;
// shared *_KEY / *_ID columns as a fallback); facts are columns of their fact table; metrics
// become DAX through the shared emitter (Sum / Avg / Count<Distinct=True> / Min / Max over
// facts, metric arithmetic); dossier chapters become pages, visualizations visuals over their
// dataset's template, filters and selectors slicers.

import fs from 'node:fs';
import path from 'node:path';
import { PbiKit, daxCol, hid } from '../../../../lib/powerbi/kit.mjs';
import { parseSql, toDax, TranslationGap } from '../../../../lib/powerbi/sqlexpr.mjs';

const TYPE = (t) => { const s = String(t?.type || t || '').toLowerCase(); if (/int|long|short/.test(s)) return 'int64'; if (/double|float|decimal|numeric|real|big_decimal/.test(s)) return 'double'; if (/date|time/.test(s)) return 'dateTime'; if (/bool/.test(s)) return 'boolean'; return 'string'; };
const VIS = { grid: 'table', compound_grid: 'table', vertical_bar: 'column', vertical_bar_chart: 'column', horizontal_bar: 'bar', stacked_vertical_bar: 'column', stacked_horizontal_bar: 'bar', line: 'line', line_chart: 'line', area: 'area', pie: 'pie', ring: 'donut', kpi: 'card', multi_metric_kpi: 'card', heat_map: 'treemap', bubble: 'scatter', scatter: 'scatter', map: 'map', geospatial: 'map', combo: 'combo', dual_axis: 'combo', waterfall: 'waterfall', funnel: 'funnel', network: 'table', histogram: 'column', gauge: 'gauge' };
const name = (o) => o?.information?.name ?? o?.name;
const vals = (o) => (Array.isArray(o) ? o : Object.values(o || {}));

export function loadMstr(inputs) {
  const files = inputs.flatMap((p) => { const st = fs.statSync(p); return st.isDirectory() ? fs.readdirSync(p).map((f) => path.join(p, f)) : [p]; }).filter((f) => /\.json$/i.test(f));
  const b = { tables: [], attributes: [], facts: [], metrics: [], relationships: [], reports: [], dossiers: [], dataModels: [], parity: {} };
  for (const f of files) {
    let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    if (j.tables && j.attributes && j.metrics && j.dossier !== undefined) {
      b.tables.push(...vals(j.tables)); b.attributes.push(...vals(j.attributes)); b.facts.push(...vals(j.facts)); b.metrics.push(...vals(j.metrics));
      b.relationships.push(...vals(j.relationships).flat()); b.reports.push(...vals(j.reports)); if (j.dossier) b.dossiers.push(j.dossier);
    } else if (j.dataModelId && j.dataModel) b.dataModels.push(j);
    else if (j.chapters && j.datasets) b.dossiers.push(j);
    else if (path.basename(f) === 'expected_parity.json' || Object.values(j).every((v) => Array.isArray(v) && v.every((r) => r.keys && r.values))) Object.assign(b.parity, j);
  }
  return b;
}

export class MstrConverter {
  constructor(b, { sources = {}, dialect } = {}) {
    this.b = b;
    this.kit = new PbiKit('microstrategy-to-powerbi');
    this.sources = sources;
    this.dialect = dialect || 'snowflake';
    this.tables = new Map();   // logical table name -> { table, cols }
    this.attrs = new Map();    // attribute id / name -> binding
    this.factMap = new Map();  // fact name -> { table, column }
    this.metricMap = new Map();
    this.checks = new Map();
  }
  warn(m) { this.kit.warn(m); }

  build() {
    const pick = this.sources['*'] || Object.values(this.sources)[0];
    const conn = pick ? { ...pick } : null;
    if (!conn) this.kit.gap('connection', 'pass --sources with { "*": { "class": "snowflake", "server": "...", "warehouse": "...", "dbname": "..." } } (schema objects carry no warehouse connection)');
    else if (!conn.server) { this.kit.gap('connection', 'no server in --sources'); conn.server = '<server>'; }
    // tables: schema logical tables, or a data model's tables
    const tables = this.b.tables.length ? this.b.tables : this.b.dataModels.flatMap((m) => m.tables?.tables || []);
    for (const t of tables) {
      const pt = t.physicalTable || {};
      const cols = (pt.columns || []).filter((c) => /^[A-Za-z_][\w$]*$/.test(c.columnName || name(c)));
      const tname = name(t);
      if (!cols.length) {
        // a Power BI table needs at least one column; an export without the physical columns can't give one
        this.kit.gap('model', `table ${tname}: the export lists no columns for it (export the table with its physicalTable.columns, e.g. GET /api/model/tables/{id}?fields=physicalTable), so it was not created`, { table: tname });
        continue;
      }
      const rel = pt.sqlStatement ? { kind: 'sql', sql: pt.sqlStatement } : { kind: 'table', database: conn?.dbname, schema: pt.namespace || conn?.schema, table: pt.tableName || tname };
      const tb = this.kit.addTable({ name: tname, conn, rel });
      const rec = { table: tb.name, cols: new Map(), types: new Map() };
      for (const c of cols) { const cn = c.columnName || name(c); rec.cols.set(cn, this.kit.addColumn(tb.name, { name: cn, dataType: TYPE(c.dataType), sourceColumn: cn, hidden: true })); rec.types.set(cn, TYPE(c.dataType)); }
      if (conn && rel.kind === 'table' && cols.length) {
        const pm = this.pm.partitionM(conn, rel);
        if (pm.ok) { const lines = [...pm.expression]; const body = lines.slice(1, lines.lastIndexOf('in')); body[body.length - 1] = body[body.length - 1].replace(/,?$/, ','); tb.m = ['let', ...body, `    Selected = Table.SelectColumns(Data, {${cols.map((c) => `"${String(c.columnName || name(c)).replace(/"/g, '""')}"`).join(', ')}})`, 'in', '    Selected']; }
      }
      this.tables.set(tname, rec);
    }
    this.attributes();
    this.joins();
    this.facts();
    for (const m of this.b.metrics) this.metric(name(m));
    for (const d of this.b.dossiers) this.dossier(d);
    if (!this.b.dossiers.length) for (const r of this.b.reports) this.reportPage(r);
    return this;
  }

  attributes() {
    for (const a of this.b.attributes) {
      const forms = a.forms || [];
      const show = forms.find((f) => f.category === 'DESC') || forms.find((f) => f.category === 'ID') || forms[0];
      const lookup = a.attributeLookupTable?.name || show?.lookupTable?.name || show?.expressions?.[0]?.tables?.[0]?.name;
      const rec = this.tables.get(lookup);
      const expr = show?.expressions?.find((e) => (e.tables || []).some((t) => t.name === lookup)) || show?.expressions?.[0];
      const col = expr?.expression?.text;
      if (!rec || !rec.cols.has(col)) { this.kit.gap('model', `attribute ${name(a)}: form expression ${col} on ${lookup} is not a plain column`, { field: name(a), formula: col }); continue; }
      const tc = this.kit.table(rec.table).columns.find((c) => c.name === rec.cols.get(col));
      const display = tc.name.toLowerCase() === String(name(a)).toLowerCase() ? name(a) : this.kit.uniqueInTable(this.kit.table(rec.table), name(a));
      tc.name = display; delete tc.isHidden;
      rec.cols.set(col, display);
      const id = forms.find((f) => f.category === 'ID');
      const idExprs = (id?.expressions || []).flatMap((e) => (e.tables || []).map((t) => ({ table: t.name, col: e.expression?.text })));
      const b = { kind: 'column', table: rec.table, column: display, label: name(a), type: rec.types.get(col), idExprs, lookup };
      this.attrs.set(a.information?.objectId, b); this.attrs.set(name(a), b);
    }
  }

  // MicroStrategy joins: tables sharing an attribute's ID column join to its lookup table
  joins() {
    const done = new Set();
    for (const b of new Set(this.attrs.values())) {
      const one = this.tables.get(b.lookup);
      const oneCol = b.idExprs.find((x) => x.table === b.lookup)?.col;
      if (!one?.cols.has(oneCol)) continue;
      for (const x of b.idExprs) {
        if (x.table === b.lookup || done.has(`${x.table}|${b.lookup}`)) continue;
        const many = this.tables.get(x.table);
        if (!many?.cols.has(x.col)) continue;
        this.kit.addRelationship({ from: [many.table, many.cols.get(x.col)], to: [one.table, one.cols.get(oneCol)] });
        done.add(`${x.table}|${b.lookup}`);
      }
    }
    // fallback: shared key columns between fact tables and dimension tables
    const factTables = new Set(this.b.facts.flatMap((f) => (f.expressions || []).flatMap((e) => (e.tables || []).map((t) => t.name))));
    let inferred = 0;
    for (const ft of factTables) {
      const fr = this.tables.get(ft); if (!fr) continue;
      for (const [tn, tr] of this.tables) {
        if (tn === ft || factTables.has(tn) || done.has(`${ft}|${tn}`)) continue;
        const stem = tn.replace(/_DIM$|_LOOKUP$|^LU_|^DIM_/i, '');
        let dimKey; let factKey;
        for (const k of [...tr.cols.keys()].filter((c) => new RegExp(`^${stem}_(KEY|ID)$`, 'i').test(c)).sort((x) => (/_KEY$/i.test(x) ? -1 : 1))) {
          factKey = [...fr.cols.keys()].find((c) => c.toUpperCase() === k.toUpperCase() || c.toUpperCase().endsWith(`_${k.toUpperCase()}`));
          if (factKey) { dimKey = k; break; }
        }
        if (!factKey) continue;
        this.kit.addRelationship({ from: [fr.table, fr.cols.get(factKey)], to: [tr.table, tr.cols.get(dimKey)] });
        done.add(`${ft}|${tn}`); inferred++;
      }
    }
    if (this.kit.relationships.length) this.warn('MicroStrategy joins fact and lookup tables with inner joins by default: fact rows whose key has no lookup row are dropped there but appear under (Blank) in Power BI — parity shows them as extra blank members');
    if (inferred) this.warn(`${inferred} join(s) inferred from shared key columns (the attribute objects joining them were not in the export) — check the model view`);
  }

  facts() {
    for (const f of this.b.facts) {
      const e = (f.expressions || [])[0];
      const t = e?.tables?.[0]?.name; const col = e?.expression?.text;
      const rec = this.tables.get(t);
      if (!rec?.cols.has(col)) { this.kit.gap('model', `fact ${name(f)}: expression ${col} is not a plain column`, { field: name(f), formula: col }); continue; }
      this.factMap.set(name(f), { table: rec.table, column: rec.cols.get(col), type: rec.types.get(col) });
      if ((f.expressions || []).length > 1) this.warn(`fact ${name(f)} exists in ${(f.expressions || []).length} tables — the first (${t}) is used`);
    }
    // data-model fact metrics (Sum(NET_REVENUE))
    for (const m of this.b.dataModels) for (const fm of m.factMetrics?.factMetrics || []) {
      const e = fm.fact?.expressions?.[0]; const t = e?.tables?.[0]?.name; const col = e?.expression?.text;
      const rec = this.tables.get(t);
      if (rec?.cols.has(col)) this.factMap.set(name(fm), { table: rec.table, column: rec.cols.get(col), type: rec.types.get(col) });
    }
  }

  metric(mname) {
    if (this.metricMap.has(mname)) return this.metricMap.get(mname);
    const m = [...this.b.metrics, ...this.b.dataModels.flatMap((d) => d.metrics?.metrics || [])].find((x) => name(x) === mname);
    if (!m) return null;
    this.metricMap.set(mname, null);
    const text = m.expression?.text || '';
    let out = null;
    const refs = [...text.matchAll(/\{([^}~]+)\}|\b([A-Z_][A-Z0-9_]*)\b/g)].map((x) => this.factMap.get(x[1] || x[2])?.table).filter(Boolean);
    let home = refs[0];
    if (!home) { const mr = /\{([^}]+)\}/.exec(text); const mm = mr && this.metric(mr[1]); home = (mm && this.kit.measureLog.find((x) => x.name === mm)?.table) || [...this.tables.values()][0]?.table; }
    try {
      const stripped = text.replace(/<\s*Distinct\s*=\s*True\s*>/gi, '');
      if (/\{~|<|@|Apply|RunningSum|Rank\s*\(|Lag\s*\(|Lead\s*\(|OLAP/i.test(stripped)) throw new TranslationGap('level (dimensionality), conditionality, Apply* or OLAP functions');
      const distinct = /<Distinct\s*=\s*True>/i.test(text);
      const clean = text.replace(/<[^>]*>/g, '');
      const ast = parseSql(clean, { refs: [/^\{([^}]+)\}/] });
      const { dax } = toDax(ast, {
        mode: 'measure', home, dialect: this.dialect, warn: (w) => this.warn(w),
        reaches: (x, y) => this.kit.reaches(x, y),
        pickHome: (ts) => ts[0],
        resolve: (n) => {
          const nm = n.name;
          const f = this.factMap.get(nm);
          if (f) return { kind: 'column', table: f.table, column: f.column, type: f.type === 'string' ? 'str' : 'num' };
          const a = this.attrs.get(nm);
          if (a) return { kind: 'column', table: a.table, column: a.column, type: 'str' };
          if (n.probe) return null;
          const mm = this.metric(nm);
          if (mm) return { kind: 'measure', measure: mm };
          return null;
        },
        fns: {
          COUNT: (n, sc, E) => E.aggregate({ ...n, distinct: distinct || n.distinct }, 'COUNT', sc),
          STDEV: (n, sc, E) => E.aggregate(n, 'STDDEV', sc),
          GEOMEAN: () => { throw new TranslationGap('GeoMean'); },
        },
      });
      out = this.kit.addMeasure(home, { name: mname, dax, source: text });
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      out = this.kit.addPlaceholder(home, { name: mname, source: text, reason: `metric ${mname}: ${e.message}` });
    }
    this.metricMap.set(mname, out);
    return out;
  }

  // a dataset (report / cube) template -> { dims, metrics }
  template(ds) {
    const rows = ds.rows || ds.dataSource?.dataTemplate?.units?.filter((u) => u.type === 'attribute') || [];
    const cols = ds.columns || [];
    const metricEls = [...cols, ...(ds.dataSource?.dataTemplate?.units || [])].filter((u) => u.type === 'templateMetrics' || u.type === 'metrics').flatMap((u) => u.elements || []);
    const colAttrs = cols.filter((u) => u.type === 'attribute');
    return { rows, colAttrs, metrics: metricEls };
  }

  bindAttr(u, page, title) { const b = this.attrs.get(u.id) || this.attrs.get(u.name); if (!b) { this.kit.gap('visual', `attribute ${u.name} not in the schema export`, { page: page.name, title }); return null; } return { ...b, label: u.name }; }
  bindMetric(el, page, title) { const m = this.metric(el.name); if (!m) { this.kit.gap('visual', `metric ${el.name} not in the schema export`, { page: page.name, title }); return null; } return { kind: 'measure', table: '', measure: m, label: el.name }; }

  visual(page, vis, ds, filters) {
    const title = vis.name === 'Visualization 1' && ds ? ds.name : vis.name;
    const t = this.template(ds || {});
    const dims = t.rows.map((u) => this.bindAttr(u, page, title)).filter(Boolean);
    const series = t.colAttrs.map((u) => this.bindAttr(u, page, title)).filter(Boolean);
    const meas = t.metrics.map((e) => this.bindMetric(e, page, title)).filter(Boolean);
    const vt = String(vis.visualizationType || 'grid').toLowerCase();
    let kind = VIS[vt];
    if (!kind) { this.warn(`${title}: visualization ${vt} -> table`); kind = 'table'; }
    const spec = { title, kind, filters: [], parityFilters: filters, sourceId: vis.key };
    if (kind === 'card' || kind === 'gauge') spec.values = meas.slice(0, 1);
    else if (kind === 'table') { if (series.length) { spec.kind = 'matrix'; spec.rows = dims; spec.columns = series; } else spec.category = dims; spec.values = meas; }
    else if (kind === 'scatter') { spec.details = dims; spec.x = meas.slice(0, 1); spec.y = meas.slice(1, 2); }
    else if (kind === 'combo') { spec.category = dims.slice(0, 1); spec.y = meas.slice(0, 1); spec.y2 = meas.slice(1); spec.values = meas; }
    else { spec.category = dims.slice(0, 1); spec.series = [...series, ...dims.slice(1)].slice(0, 1); spec.values = meas; }
    if (kind === 'card' && meas.length > 1) this.warn(`${title}: multi-metric KPI -> first metric`);
    const v = this.kit.visual(page, spec);
    if (v) this.checks.set(v.id, { dataset: ds?.name, datasetId: ds?.id, dims: [...dims, ...series].map((d) => d.label), metrics: meas.map((m) => m.label) });
  }

  dossier(d) {
    const dsByName = new Map((d.datasets || []).map((x) => [x.name, x]));
    for (const ch of d.chapters || []) {
      for (const pg of ch.pages || []) {
        const page = this.kit.page((ch.pages || []).length > 1 ? `${ch.name} - ${pg.name}` : ch.name, { id: hid('page', d.id, ch.key, pg.key) });
        let k = 0;
        for (const f of [...(ch.filters || []), ...(pg.selectors || []).filter((s) => s.source)]) {
          const b = this.attrs.get(f.source?.id) || this.attrs.get(f.source?.name);
          if (!b) { if (f.source) this.kit.gap('visual', `filter / selector ${f.name}: attribute not in the schema export`, { page: page.name }); continue; }
          this.kit.visual(page, { kind: 'slicer', title: f.name, category: [{ ...b, label: f.name }], dropdown: true, position: { x: 4 + (k++) * 318, y: 4, width: 310, height: 62 } });
        }
        for (const s of (pg.selectors || []).filter((x) => !x.source)) this.warn(`${page.name}: ${s.selectorType} '${s.name}' (panel / metric selector) not converted`);
        const ds = dsByName.get(ch.name) || (d.datasets || [])[0];
        if ((d.datasets || []).length > 1 && !dsByName.has(ch.name)) this.warn(`${page.name}: several datasets — visualizations bound to '${ds?.name}' (dossier definitions do not record the binding)`);
        for (const vis of pg.visualizations || []) this.visual(page, vis, ds, []);
      }
    }
  }

  reportPage(r) {
    const page = this.kit.page(name(r), { id: hid('page', r.information?.objectId) });
    const units = r.dataSource?.dataTemplate?.units || [];
    const ds = { name: name(r), id: r.information?.objectId, rows: units.filter((u) => u.type === 'attribute'), columns: units.filter((u) => u.type === 'metrics').map((u) => ({ ...u, type: 'templateMetrics' })) };
    if (Object.keys(r.dataSource?.filter || {}).length) this.kit.gap('visual', `report filter not converted: ${JSON.stringify(r.dataSource.filter).slice(0, 120)}`, { page: page.name });
    this.visual(page, { key: r.information?.objectId, name: name(r), visualizationType: 'grid' }, ds, []);
  }

  result(nm) {
    const res = this.kit.result(nm, { attributes: this.b.attributes.length, facts: this.b.facts.length, metrics: this.b.metrics.length, dossiers: this.b.dossiers.length });
    for (const v of res.parityPlan) v.mstr = this.checks.get(v.visualId);
    return res;
  }
}

// expected_parity / report-instance rows -> flat rows keyed by attribute and metric names
export function parityRows(entries, check) {
  return (entries || []).map((e) => ({ ...Object.fromEntries(check.dims.map((d, k) => [d, e.keys?.[k]])), ...e.values }));
}

export async function convertMstr(inputs, opts = {}) {
  const b = loadMstr(inputs.map((p) => path.resolve(p)));
  const conv = new MstrConverter(b, opts);
  conv.pm = await import('../../../../lib/powerbi/mquery.mjs');
  conv.build();
  const nm = opts.name || b.dossiers[0]?.name || 'MicroStrategy Migration';
  return { ...conv.result(nm), b, conv };
}
