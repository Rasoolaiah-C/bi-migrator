// Power BI report (pages + visuals) -> Tableau worksheets + dashboards + parity plan.
//
// Each data visual becomes a worksheet; each page becomes a fixed-size dashboard with every
// worksheet / text box / slicer as a floating zone at the visual's pixel position. Slicers
// become filter cards (a filter on every sheet of the page that reads the same datasource,
// like a Power BI slicer) or parameter controls (what-if parameters). Visual-level and
// page-level filters become categorical sheet filters.

import { el, br } from '../../../../skills/write/write-tableau/scripts/lib/xmlw.mjs';
import { columnEl, paramColumnEl } from './tds.mjs';
import { calcDatatype } from './calc.mjs';
import { daxCol, daxMeasure, daxStr } from '../../../lib/powerbi/daxfmt.mjs';

const AGG = { 0: ['sum', 'Sum', 'SUM', 'Sum of'], 1: ['avg', 'Avg', 'AVERAGE', 'Average of'], 2: ['ctd', 'CountD', 'DISTINCTCOUNT', 'Count of'], 3: ['min', 'Min', 'MIN', 'Min of'], 4: ['max', 'Max', 'MAX', 'Max of'], 5: ['cnt', 'Count', 'COUNTA', 'Count of'], 6: ['med', 'Median', 'MEDIAN', 'Median of'] };
const LEVEL = { year: ['yr', 'Year'], quarter: ['qr', 'Quarter'], month: ['mn', 'Month'], day: ['dy', 'Day'] };
const BAR_H = new Set(['clusteredBarChart', 'barChart', 'hundredPercentStackedBarChart']);
const BAR_V = new Set(['clusteredColumnChart', 'columnChart', 'hundredPercentStackedColumnChart', 'ribbonChart', 'waterfallChart', 'funnel']);
const LINE = new Set(['lineChart', 'areaChart', 'stackedAreaChart', 'hundredPercentStackedAreaChart', 'lineStackedColumnComboChart', 'lineClusteredColumnComboChart']);
const CARD = new Set(['card', 'cardVisual', 'kpi', 'gauge']);
const TABLE = new Set(['tableEx', 'table', 'multiRowCard']);
const GEO = new Set(['map', 'filledMap', 'azureMap', 'shapeMap', 'esriVisual']);
const DECOR = new Set(['shape', 'basicShape', 'actionButton', 'pageNavigator', 'bookmarkNavigator', 'image']);
const NO_DATA = new Set(['decompositionTreeVisual', 'keyDriversVisual', 'qnaVisual', 'scriptVisual', 'pythonVisual', 'rVisual', 'aiNarratives', 'paginator', 'powerApps']);

const lit = (v, dt) => {
  if (v === null || v === undefined || v === 'null') return '%null%';
  if (dt === 'integer' || dt === 'real') return String(v);
  if (dt === 'boolean') return String(v).toLowerCase();
  if (dt === 'date' || dt === 'datetime') return `#${String(v).slice(0, dt === 'date' ? 10 : 19).replace('T', ' ')}#`;
  return `"${String(v).replace(/"/g, '""')}"`;
};

export class SheetBuilder {
  constructor(tm, ct, opts = {}) {
    this.tm = tm; this.ct = ct; this.opts = opts;
    this.gaps = []; this.warnings = []; this.plan = [];
    this.worksheets = []; this.dashboards = []; this.names = new Set();
  }

  build() {
    for (const page of this.tm.pbi.report.pages) this.page(page);
    return this;
  }

  uniqueName(base) {
    let n = String(base || 'Sheet').replace(/[\r\n]+/g, ' ').trim().slice(0, 90) || 'Sheet';
    const b = n; let i = 2;
    while (this.names.has(n.toLowerCase())) n = `${b} (${i++})`;
    this.names.add(n.toLowerCase());
    return n;
  }

  // ------------------------------------------------------------------ fields

  // visual field -> shelf ref, or null (gap recorded)
  ref(f, ctx, as = 'dim') {
    const where = `${ctx.page.name} / ${ctx.title}`;
    if (f.kind === 'hierarchy') { this.gaps.push({ kind: 'visual', page: ctx.page.name, field: `${f.table}.${f.name}`, detail: `${where}: user hierarchy level '${f.level}' — add the level's column directly` }); return null; }
    if (f.kind === 'measure') {
      let m;
      try { m = this.ct.measure(f.name); } catch (e) { this.gaps.push({ kind: 'visual', page: ctx.page.name, field: f.name, detail: `${where}: measure [${f.name}] was not translated (${e.message}) — left off the sheet` }); return null; }
      if (m.param) { this.gaps.push({ kind: 'visual', page: ctx.page.name, field: f.name, detail: `${where}: what-if value measure [${f.name}] on a visual — show the parameter control instead` }); return null; }
      const def = this.ct.measures.get(f.name);
      const discrete = def.dt === 'string' || def.dt === 'bool';
      return { ds: m.ds, local: m.local, inst: `usr:${m.local}:${discrete ? 'nk' : 'qk'}`, deriv: 'User', type: discrete ? 'nominal' : 'quantitative', measure: true, caption: f.name, tableCalc: m.tableCalc, pbi: { measure: f.name, dax: daxMeasure(f.name) }, plan: { measure: f.name, sourceCaption: f.name, derivation: 'usr' } };
    }
    const fld = this.fieldOf(f, where, ctx);
    if (!fld) return null;
    if (f.kind === 'aggregation') {
      const a = AGG[f.func];
      if (!a) { this.gaps.push({ kind: 'visual', page: ctx.page.name, field: f.name, detail: `${where}: implicit aggregation #${f.func} on ${f.name}` }); return null; }
      const name = `${a[3]} ${f.name}`;
      return { ds: fld.ds, local: fld.local, inst: `${a[0]}:${fld.local}:qk`, deriv: a[1], type: 'quantitative', measure: true, caption: fld.caption, pbi: { measure: name, dax: `${a[2]}(${daxCol(f.table, f.name)})` }, plan: { measure: name, sourceCaption: fld.caption, derivation: a[0] } };
    }
    // column used as a dimension
    const lvl = f.level && LEVEL[String(f.level).toLowerCase()];
    if (fld.datatype === 'date' || fld.datatype === 'datetime') {
      if (lvl) return { ds: fld.ds, local: fld.local, inst: `${lvl[0]}:${fld.local}:ok`, deriv: lvl[1], type: 'ordinal', caption: fld.caption, level: lvl[1], pbi: null };
      if (f.level) { this.gaps.push({ kind: 'visual', page: ctx.page.name, field: f.name, detail: `${where}: date level '${f.level}'` }); return null; }
      return as === 'axis'
        ? { ds: fld.ds, local: fld.local, inst: `tdy:${fld.local}:qk`, deriv: 'Day-Trunc', type: 'quantitative', caption: fld.caption, pbi: { table: f.table, column: f.name }, plan: { table: f.table, column: f.name, sourceCaption: fld.caption, derivation: 'tdy' } }
        : { ds: fld.ds, local: fld.local, inst: `mdy:${fld.local}:ok`, deriv: 'MDY', type: 'ordinal', caption: fld.caption, pbi: { table: f.table, column: f.name }, plan: { table: f.table, column: f.name, sourceCaption: fld.caption, derivation: 'mdy' } };
    }
    if (lvl) { this.gaps.push({ kind: 'visual', page: ctx.page.name, field: f.name, detail: `${where}: date level on a non-date column ${f.name}` }); return null; }
    const nominal = fld.datatype === 'string' || fld.datatype === 'boolean';
    return { ds: fld.ds, local: fld.local, inst: `none:${fld.local}:${nominal ? 'nk' : 'ok'}`, deriv: 'None', type: nominal ? 'nominal' : 'ordinal', caption: fld.caption, datatype: fld.datatype, pbi: { table: f.table, column: f.name }, plan: { table: f.table, column: f.name, sourceCaption: fld.caption, derivation: 'none' } };
  }

  // physical column or translated calculated column
  fieldOf(f, where, ctx) {
    const p = this.tm.field(f.table, f.name);
    if (p) return p;
    if (this.ct.columns.has(this.tm.key(f.table, f.name))) {
      try {
        const c = this.ct.column(f.table, f.name);
        return { ds: c.ds, local: c.local, caption: f.name, datatype: calcDatatype(c.dt) };
      } catch (e) { this.gaps.push({ kind: 'visual', page: ctx.page.name, field: f.name, detail: `${where}: calculated column ${f.table}[${f.name}] was not translated (${e.message})` }); return null; }
    }
    const why = this.tm.skippedTables.has(f.table) ? `table '${f.table}' was not converted` : this.tm.paramByColumn.has(this.tm.key(f.table, f.name)) ? 'what-if parameter column' : 'unknown column';
    this.gaps.push({ kind: 'visual', page: ctx.page.name, field: `${f.table}[${f.name}]`, detail: `${where}: ${why}` });
    return null;
  }

  // ------------------------------------------------------------------ visuals

  page(page) {
    const ctxPage = { page, sheets: [], zones: [] };
    const slicers = [];
    for (const v of [...page.visuals].sort((a, b) => a.y - b.y || a.x - b.x)) {
      if (v.w <= 0 || v.h <= 0) continue;
      if (v.type === 'textbox') { if (v.text?.trim()) ctxPage.zones.push({ kind: 'text', text: v.text, v }); continue; }
      if (v.type === 'slicer' || v.type === 'advancedSlicerVisual') { slicers.push(v); continue; }
      if (DECOR.has(v.type)) { if (v.type === 'image') this.gaps.push({ kind: 'visual', page: page.name, detail: `${page.name}: image — add it as an Image object on the dashboard` }); continue; }
      if (NO_DATA.has(v.type)) { this.gaps.push({ kind: 'visual', page: page.name, detail: `${page.name}: ${v.type} has no Tableau equivalent — rebuild by hand` }); continue; }
      const ws = this.visual(v, page);
      if (ws) { ctxPage.sheets.push(ws); ctxPage.zones.push({ kind: 'sheet', ws, v }); }
    }
    for (const f of page.filters || []) for (const ws of ctxPage.sheets) this.addFilter(ws, f, { page, title: ws.name }, 'page filter');
    for (const s of slicers) this.slicer(s, ctxPage);
    if (!ctxPage.zones.length) return;
    this.dashboards.push(this.dashboard(page, ctxPage));
  }

  visual(v, page) {
    const fields = (roles) => roles.flatMap((r) => v.roles[r] || []);
    const allFields = Object.values(v.roles).flat();
    const isM = (f) => f.kind === 'measure' || f.kind === 'aggregation';
    const autoTitle = () => {
      const ms = allFields.filter(isM).map((f) => (f.kind === 'aggregation' ? `${AGG[f.func]?.[3] || ''} ${f.name}` : f.name));
      const ds = allFields.filter((f) => !isM(f)).map((f) => (f.level ? `${f.name} ${f.level}` : f.name));
      return [ms.join(', '), ds.length ? `by ${ds.join(', ')}` : ''].filter(Boolean).join(' ') || v.type;
    };
    const title = v.title || autoTitle();
    const ctx = { page, title };
    const R = (f, as) => this.ref(f, ctx, as);
    const dimsOf = (list, as) => list.filter((f) => !isM(f)).map((f) => R(f, as)).filter(Boolean);
    const measOf = (list) => list.filter(isM).map((f) => R(f)).filter(Boolean);
    const spec = { mark: 'Automatic', rows: [], cols: [], enc: {}, filters: [] };
    const type = v.type;
    let mn = false;
    const valueShelf = (meas, horizontal, line) => {
      if (meas.length <= 1) return meas;
      mn = true; spec.mnMeasures = meas;
      return [{ special: 'mv' }];
    };

    if (BAR_H.has(type) || BAR_V.has(type) || LINE.has(type)) {
      const line = LINE.has(type) && !/Combo/.test(type);
      const cat = dimsOf(fields(['Category', 'Axis', 'Group']), line ? 'axis' : 'dim');
      const series = dimsOf(fields(['Series', 'Legend', 'ColumnSeries']), 'dim');
      const meas = measOf(fields(['Y', 'Values', 'Y2', 'ColumnY', 'LineY']));
      if (!meas.length) { this.gaps.push({ kind: 'visual', page: page.name, detail: `${page.name} / ${title}: no converted measure — sheet skipped` }); return null; }
      spec.mark = line ? (/area/i.test(type) ? 'Area' : 'Line') : 'Bar';
      const vals = valueShelf(meas);
      const clustered = /clustered/i.test(type) && series.length && !mn;
      const catShelf = [...cat, ...(clustered ? series : []), ...(mn && !line ? [{ special: 'mn' }] : [])];
      if (BAR_H.has(type)) { spec.rows = catShelf; spec.cols = vals; } else { spec.cols = catShelf; spec.rows = vals; }
      if (series.length) spec.enc.color = [series[0]];
      else if (mn) spec.enc.color = [{ special: 'mn' }];
      if (/hundredPercent/.test(type)) this.warnings.push(`${page.name} / ${title}: 100% stacked → stacked values; add a Percent of Total quick table calc (compute using the series)`);
      if (/Combo/.test(type)) this.warnings.push(`${page.name} / ${title}: combo chart → one mark type; make it dual-axis in Tableau`);
      if (type === 'waterfallChart' || type === 'ribbonChart' || type === 'funnel') this.warnings.push(`${page.name} / ${title}: ${type} rebuilt as a bar chart`);
      if (fields(['SmallMultiples']).length) this.gaps.push({ kind: 'visual', page: page.name, detail: `${page.name} / ${title}: small multiples — put the field on Rows/Columns by hand` });
    } else if (type === 'pieChart' || type === 'donutChart') {
      const cat = dimsOf(fields(['Category', 'Legend', 'Series', 'Details']));
      const meas = measOf(fields(['Y', 'Values']));
      if (!meas.length) { this.gaps.push({ kind: 'visual', page: page.name, detail: `${page.name} / ${title}: no converted measure — sheet skipped` }); return null; }
      spec.mark = 'Pie';
      if (cat.length) spec.enc.color = [cat[0]];
      spec.enc['wedge-size'] = [meas[0]];
      if (type === 'donutChart') this.warnings.push(`${page.name} / ${title}: donut → pie (Tableau has no donut mark; use a dual-axis pie with a blank circle if needed)`);
    } else if (type === 'scatterChart') {
      const x = measOf(fields(['X'])); const y = measOf(fields(['Y'])); const size = measOf(fields(['Size']));
      if (!x.length || !y.length) { this.gaps.push({ kind: 'visual', page: page.name, detail: `${page.name} / ${title}: scatter without converted X and Y measures — sheet skipped` }); return null; }
      spec.mark = 'Circle'; spec.cols = [x[0]]; spec.rows = [y[0]];
      const det = dimsOf(fields(['Category', 'Details'])); const ser = dimsOf(fields(['Series', 'Legend']));
      if (det.length) spec.enc.lod = det;
      if (ser.length) spec.enc.color = [ser[0]];
      if (size.length) spec.enc.size = [size[0]];
    } else if (type === 'treemap') {
      const grp = dimsOf(fields(['Group', 'Category'])); const det = dimsOf(fields(['Details'])); const meas = measOf(fields(['Values', 'Y']));
      if (!meas.length) { this.gaps.push({ kind: 'visual', page: page.name, detail: `${page.name} / ${title}: no converted measure — sheet skipped` }); return null; }
      spec.mark = 'Square'; spec.enc.size = [meas[0]];
      if (grp.length) { spec.enc.color = [grp[0]]; spec.enc.text = [grp[0]]; }
      if (det.length) spec.enc.lod = det;
    } else if (CARD.has(type) && !(type === 'cardVisual' && measOf(allFields).length > 1)) {
      const meas = measOf(allFields.filter(isM));
      if (!meas.length) { this.gaps.push({ kind: 'visual', page: page.name, detail: `${page.name} / ${title}: no converted measure — sheet skipped` }); return null; }
      spec.mark = 'Text'; spec.enc.text = [meas[0]];
      if (meas.length > 1 || type === 'kpi' || type === 'gauge') this.warnings.push(`${page.name} / ${title}: ${type} → a single-number text sheet (${meas[0].caption}); targets / trend axes are not carried`);
      const dims = dimsOf(allFields);
      if (dims.length) this.warnings.push(`${page.name} / ${title}: ${type} trend/axis fields dropped`);
    } else if (TABLE.has(type) || type === 'cardVisual' || type === 'pivotTable' || GEO.has(type) || true) {
      if (GEO.has(type)) this.warnings.push(`${page.name} / ${title}: ${type} rebuilt as a text table — assign a geographic role to the location field and switch the mark to Map`);
      else if (!TABLE.has(type) && type !== 'pivotTable' && type !== 'cardVisual') this.warnings.push(`${page.name} / ${title}: ${type} rebuilt as a text table`);
      const pivot = type === 'pivotTable';
      const rowsF = pivot ? fields(['Rows']) : allFields.filter((f) => !isM(f));
      const colsF = pivot ? fields(['Columns']) : [];
      const meas = measOf(pivot ? fields(['Values']) : allFields.filter(isM));
      spec.mark = 'Text';
      spec.rows = dimsOf(rowsF); spec.cols = dimsOf(colsF);
      if (meas.length === 1) spec.enc.text = meas;
      else if (meas.length > 1) {
        mn = true; spec.mnMeasures = meas;
        if (type === 'multiRowCard' && !spec.rows.length) spec.rows.push({ special: 'mn' }); else spec.cols.push({ special: 'mn' });
        spec.enc.text = [{ special: 'mv' }];
      }
      if (!spec.rows.length && !spec.cols.length && !meas.length) { this.gaps.push({ kind: 'visual', page: page.name, detail: `${page.name} / ${title}: nothing converted — sheet skipped` }); return null; }
    }
    const tips = measOf(fields(['Tooltips']));
    if (tips.length) spec.enc.tooltip = tips;
    if (v.sort?.length) this.warnings.push(`${page.name} / ${title}: visual sort (${v.sort.map((s) => `${s.field?.name} ${s.desc ? 'desc' : 'asc'}`).join(', ')}) not carried — set it on the sheet`);

    const refs = [...spec.rows, ...spec.cols, ...Object.values(spec.enc).flat(), ...(spec.mnMeasures || [])].filter((r) => !r.special);
    const dss = [...new Set(refs.map((r) => r.ds))];
    if (dss.length > 1) { this.gaps.push({ kind: 'visual', page: page.name, detail: `${page.name} / ${title}: fields from unrelated tables (${dss.map((d) => d.caption).join(', ')}) — needs data blending; sheet skipped` }); return null; }
    if (!dss.length) { this.gaps.push({ kind: 'visual', page: page.name, detail: `${page.name} / ${title}: no fields converted — sheet skipped` }); return null; }
    const ws = { name: this.uniqueName(title), ds: dss[0], spec, filters: [], page: page.name, visualId: v.id, visualType: type };
    for (const f of v.filters || []) this.addFilter(ws, f, ctx, 'visual filter');
    this.worksheets.push(ws);
    this.planFor(ws, v);
    return ws;
  }

  addFilter(ws, f, ctx, kind) {
    if (!f?.field) return;
    if (f.unsupported) { this.gaps.push({ kind: 'filter', page: ctx.page.name, field: f.field.name, detail: `${ctx.page.name} / ${ctx.title}: ${kind} on ${f.field.name} (${f.unsupported}) — Top N / advanced / relative-date filters are added by hand` }); return; }
    if (f.field.kind !== 'column') { this.gaps.push({ kind: 'filter', page: ctx.page.name, field: f.field.name, detail: `${ctx.page.name} / ${ctx.title}: ${kind} on a measure — add it as a measure filter by hand` }); return; }
    const r = this.ref(f.field, ctx);
    if (!r) return;
    if (r.ds !== ws.ds) { this.warnings.push(`${ctx.page.name} / ${ws.name}: ${kind} on ${f.field.name} is on another datasource — not applied`); return; }
    if (f.topN) {
      // Top N by a measure -> Tableau's Top N condition on the dimension
      const by = f.topN.by && this.ref(f.topN.by, ctx);
      if (!by?.measure) { this.gaps.push({ kind: 'filter', page: ctx.page.name, field: f.field.name, detail: `${ctx.page.name} / ${ctx.title}: Top ${f.topN.n} filter on ${f.field.name} by [${f.topN.by?.name}] — the ranking measure did not convert; add the Top N filter by hand` }); return; }
      ws.filters.push({ ref: r, topN: { n: f.topN.n, desc: f.topN.desc !== false, by } });
      return;
    }
    if (f.relativeDate) {
      const rd = f.relativeDate;
      if (!['day', 'week', 'month', 'year'].includes(rd.unit) || rd.first === null || rd.first === undefined) { this.gaps.push({ kind: 'filter', page: ctx.page.name, field: f.field.name, detail: `${ctx.page.name} / ${ctx.title}: relative-date filter on ${f.field.name} (${rd.unit}) — add it by hand` }); return; }
      ws.filters.push({ ref: r, relativeDate: { unit: rd.unit, first: rd.first, last: rd.last ?? 0 } });
      return;
    }
    if (f.range) { ws.filters.push({ ref: r, quantitative: true, range: f.range }); return; }
    if (f.notBlank) { ws.filters.push({ ref: r, exclude: [null] }); return; }
    ws.filters.push({ ref: r, include: f.include, exclude: f.exclude, all: !f.include && !f.exclude });
  }

  slicer(s, ctxPage) {
    const page = ctxPage.page;
    const f = Object.values(s.roles).flat()[0];
    if (!f) return;
    const p = this.tm.paramByColumn.get(this.tm.key(f.table, f.name));
    if (p) { ctxPage.zones.push({ kind: 'param', param: p, v: s }); return; }
    const ctx = { page, title: s.title || `slicer ${f.name}` };
    if (f.kind !== 'column') { this.gaps.push({ kind: 'slicer', page: page.name, field: f.name, detail: `${page.name}: slicer on a ${f.kind} field ${f.name}` }); return; }
    const r = this.ref(f, ctx);
    if (!r) return;
    const targets = ctxPage.sheets.filter((ws) => ws.ds === r.ds);
    if (!targets.length) { this.gaps.push({ kind: 'slicer', page: page.name, field: f.name, detail: `${page.name}: slicer on ${f.name} filters no converted sheet` }); return; }
    const quant = r.deriv === 'MDY' || r.datatype === 'integer' || r.datatype === 'real';
    const fr = quant ? { ...r, inst: `none:${r.local}:qk`, deriv: 'None', type: 'quantitative' } : r;
    for (const ws of targets) {
      if (!ws.filters.some((x) => x.ref.inst === fr.inst)) ws.filters.push({ ref: fr, all: true, quantitative: quant });
    }
    // slicer selections saved in the report are carried as the initial filter state
    for (const vf of s.filters || []) if (vf.include || vf.exclude) for (const ws of targets) { const x = ws.filters.find((y) => y.ref.inst === fr.inst); if (x && !quant) Object.assign(x, { include: vf.include, exclude: vf.exclude, all: false }); }
    if (targets.length < ctxPage.sheets.length) this.warnings.push(`${page.name}: slicer ${f.name} filters ${targets.length} of ${ctxPage.sheets.length} sheets (the others read another datasource)`);
    this.warnings.push(`${page.name}: slicer ${f.name} → a filter card; set "Apply to Worksheets → All using this data source" if other dashboards should follow it`);
    ctxPage.zones.push({ kind: 'filter', ws: targets[0], ref: fr, quant, v: s });
  }

  // ------------------------------------------------------------------ parity plan

  planFor(ws, v) {
    const s = ws.spec;
    const refs = [...s.rows, ...s.cols, ...Object.values(s.enc).flat(), ...(s.mnMeasures || [])].filter((r) => !r.special);
    const uniq = (xs) => [...new Map(xs.map((r) => [r.inst, r])).values()];
    const dims = uniq(refs.filter((r) => !r.measure));
    const meas = uniq(refs.filter((r) => r.measure));
    if (!meas.length) return;
    if (dims.some((d) => !d.pbi) || meas.some((m) => m.tableCalc)) {
      this.plan.push({ page: ws.page, worksheet: ws.name, visualId: ws.visualId, visualType: ws.visualType, skip: dims.some((d) => !d.pbi) ? 'date-hierarchy level on the sheet (compare by hand)' : 'table calc on the sheet (compare by hand)' });
      return;
    }
    const filters = [];
    for (const f of ws.filters) {
      // Top N and relative dates are left to the visual on both sides
      if (f.all || !f.ref.pbi?.column || f.topN || f.relativeDate) continue;
      const col = daxCol(f.ref.pbi.table, f.ref.pbi.column);
      const L = (x) => (f.ref.datatype === 'integer' || f.ref.datatype === 'real' ? String(Number(x)) : daxStr(x));
      if (f.range) {
        const parts = [];
        if (f.range.min !== undefined && f.range.min !== null) parts.push(`${col} ${f.range.minExclusive ? '>' : '>='} ${L(f.range.min)}`);
        if (f.range.max !== undefined && f.range.max !== null) parts.push(`${col} ${f.range.maxExclusive ? '<' : '<='} ${L(f.range.max)}`);
        if (parts.length) filters.push(`FILTER(ALL(${col}), ${parts.join(' && ')})`);
        continue;
      }
      if (f.exclude && f.exclude.length === 1 && f.exclude[0] === null) { filters.push(`FILTER(ALL(${col}), NOT ISBLANK(${col}))`); continue; }
      const vals = (f.include || f.exclude || []).filter((x) => x !== null).map(L).join(', ');
      if (!vals) continue;
      filters.push(f.include ? `TREATAS({${vals}}, ${col})` : `FILTER(ALL(${col}), NOT ${col} IN {${vals}})`);
    }
    const mexpr = meas.map((m) => `${daxStr(m.pbi.measure)}, ${m.pbi.dax}`);
    const dax = dims.length || filters.length
      ? `EVALUATE SUMMARIZECOLUMNS(${[...dims.map((d) => daxCol(d.pbi.table, d.pbi.column)), ...filters, ...mexpr].join(', ')})`
      : `EVALUATE ROW(${mexpr.join(', ')})`;
    this.plan.push({ page: ws.page, worksheet: ws.name, visualId: ws.visualId, visualType: ws.visualType, dax, dimensions: dims.map((d) => d.plan), measures: meas.map((m) => m.plan) });
  }

  // ------------------------------------------------------------------ XML

  worksheetEl(ws) {
    const ds = ws.ds; const s = ws.spec;
    const sh = (r) => (r.special === 'mn' ? `${br(ds.name)}.[:Measure Names]` : r.special === 'mv' ? `${br(ds.name)}.[Multiple Values]` : `${br(ds.name)}.${br(r.inst)}`);
    const all = [...s.rows, ...s.cols, ...Object.values(s.enc).flat(), ...(s.mnMeasures || []), ...ws.filters.map((f) => f.ref)].filter((r) => !r.special);
    const insts = [...new Map(all.map((r) => [r.inst, r])).values()];
    // datasource-dependencies: every column the sheet uses, plus everything their formulas read
    const locals = new Set(); const params = new Set();
    const visit = (local) => {
      if (locals.has(local)) return;
      const d = ds.byLocal.get(local);
      if (!d) return;
      locals.add(local);
      for (const m of String(d.formula || '').matchAll(/\[Parameters\]\.\[((?:[^\]]|\]\])+)\]/g)) params.add(m[1].replace(/\]\]/g, ']'));
      for (const m of String(d.formula || '').replace(/\[Parameters\]\.\[(?:[^\]]|\]\])+\]/g, '').matchAll(/\[((?:[^\]]|\]\])+)\]/g)) visit(m[1].replace(/\]\]/g, ']'));
    };
    for (const r of insts) visit(r.local);
    const onSheet = new Map(all.filter((r) => !r.measure).map((r) => [r.local, r]));
    const instanceEl = (r) => {
      let tc = null;
      if (r.tableCalc?.addressing?.length) {
        const addr = r.tableCalc.addressing.map((a) => this.tm.field(a.table, a.column) || this.ct.columns.get(this.tm.key(a.table, a.column))).map((f) => f && onSheet.get(f.local)).filter(Boolean);
        if (addr.length) tc = el('table-calc', { 'ordering-field': `${br(ds.name)}.${br(addr[0].inst)}`, 'ordering-type': 'Field' });
      }
      return el('column-instance', { column: br(r.local), derivation: r.deriv, name: br(r.inst), pivot: 'key', type: r.type }, tc ? [tc] : []);
    };
    const deps = [el('datasource-dependencies', { datasource: ds.name }, [
      s.mnMeasures ? el('column', { datatype: 'string', name: '[:Measure Names]', role: 'dimension', type: 'nominal' }) : null,
      ...[...locals].sort().map((l) => columnEl(ds.byLocal.get(l))),
      ...insts.sort((a, b) => a.inst.localeCompare(b.inst)).map(instanceEl),
    ])];
    const paramList = this.tm.params.filter((p) => params.has(p.name));
    if (paramList.length) {
      deps.unshift(el('datasource-dependencies', { datasource: 'Parameters' }, paramList.map(paramColumnEl)));
    }
    const filters = ws.filters.map((f) => this.filterEl(ds, f));
    if (s.mnMeasures) {
      filters.push(el('filter', { class: 'categorical', column: `${br(ds.name)}.[:Measure Names]` }, [
        el('groupfilter', { function: 'union', 'user:op': 'manual' }, s.mnMeasures.map((m) => el('groupfilter', { function: 'member', level: '[:Measure Names]', member: `"${br(ds.name)}.${br(m.inst)}"` }))),
      ]));
    }
    const enc = Object.entries(s.enc).flatMap(([k, rs]) => rs.map((r) => el(k, { column: sh(r) })));
    const shelf = (rs) => (rs.length ? [{ text: rs.length === 1 ? sh(rs[0]) : `(${rs.map(sh).join(' / ')})` }] : []);
    return el('worksheet', { name: ws.name }, [
      el('table', {}, [
        el('view', {}, [
          el('datasources', {}, [
            ...(paramList.length ? [el('datasource', { name: 'Parameters' })] : []),
            el('datasource', { caption: ds.caption, name: ds.name }),
          ]),
          ...deps,
          ...filters,
          filters.length ? el('slices', {}, [...ws.filters.map((f) => el('column', {}, [{ text: `${br(ds.name)}.${br(f.ref.inst)}` }])), ...(s.mnMeasures ? [el('column', {}, [{ text: `${br(ds.name)}.[:Measure Names]` }])] : [])]) : null,
          el('aggregation', { value: 'true' }),
        ]),
        el('style'),
        el('panes', {}, [el('pane', { 'selection-relaxation-option': 'selection-relaxation-allow' }, [
          el('view', {}, [el('breakdown', { value: 'auto' })]),
          el('mark', { class: s.mark }),
          enc.length ? el('encodings', {}, enc) : null,
        ])]),
        el('rows', {}, shelf(s.rows)),
        el('cols', {}, shelf(s.cols)),
      ]),
    ]);
  }

  filterEl(ds, f) {
    const col = `${br(ds.name)}.${br(f.ref.inst)}`;
    const level = br(f.ref.inst);
    const raw = `${br(ds.name)}.${br(`none:${f.ref.local}:qk`)}`; // the continuous column itself (ranges, relative dates)
    if (f.relativeDate) return el('filter', { class: 'relative-date', column: raw, 'first-period': String(f.relativeDate.first), 'include-future': 'false', 'last-period': String(f.relativeDate.last), 'period-type': f.relativeDate.unit });
    if (f.quantitative) {
      const kids = [];
      if (f.range?.min !== undefined && f.range?.min !== null) kids.push(el('min', {}, [{ text: String(f.range.min) }]));
      if (f.range?.max !== undefined && f.range?.max !== null) kids.push(el('max', {}, [{ text: String(f.range.max) }]));
      return el('filter', { class: 'quantitative', column: f.range ? raw : col, 'included-values': 'in-range' }, kids);
    }
    if (f.topN) {
      // the ranking expression: an implicit aggregation (SUM([col])) or the aggregate calc itself
      const by = f.topN.by;
      const expr = by.deriv && by.deriv !== 'User' && /^(sum|avg|min|max|cnt|cntd)$/i.test(by.inst.split(':')[0]) ? `${by.inst.split(':')[0].toUpperCase().replace('CNTD', 'COUNTD').replace('CNT', 'COUNT')}([${by.local}])` : `[${by.local}]`;
      return el('filter', { class: 'categorical', column: col }, [el('groupfilter', { count: String(f.topN.n), direction: f.topN.desc ? 'DESC' : 'ASC', end: 'top', expression: expr, function: 'end', 'user:ui-marker': 'top' })]);
    }
    const dt = f.ref.datatype || 'string';
    const ui = (e) => ({ 'user:ui-domain': 'database', 'user:ui-enumeration': e, 'user:ui-marker': 'enumerate' });
    const members = (vals) => vals.map((x) => el('groupfilter', { function: 'member', level, member: lit(x, dt) }));
    let gf;
    if (f.all) gf = el('groupfilter', { function: 'level-members', level, ...ui('all') });
    else if (f.include) gf = f.include.length === 1 ? el('groupfilter', { function: 'member', level, member: lit(f.include[0], dt), ...ui('inclusive') }) : el('groupfilter', { function: 'union', ...ui('inclusive') }, members(f.include));
    else gf = el('groupfilter', { function: 'except', ...ui('exclusive') }, [el('groupfilter', { function: 'level-members', level }), f.exclude.length === 1 ? members(f.exclude)[0] : el('groupfilter', { function: 'union' }, members(f.exclude))]);
    return el('filter', { class: 'categorical', column: col }, [gf]);
  }

  dashboard(page, cp) {
    const W = Math.max(Math.round(page.width || 1280), 100); const H = Math.max(Math.round(page.height || 720), 100);
    const sx = (x) => Math.max(0, Math.round((x / W) * 100000)); const sy = (y) => Math.max(0, Math.round((y / H) * 100000));
    let id = 2;
    const box = (v) => ({ x: sx(v.x), y: sy(v.y), w: Math.min(sx(v.w), 100000), h: Math.min(sy(v.h), 100000) });
    const zones = cp.zones.map((z) => {
      const b = box(z.v);
      const a = { h: b.h, id: id++, w: b.w, x: b.x, y: b.y };
      if (z.kind === 'sheet') return el('zone', { ...a, name: z.ws.name });
      if (z.kind === 'text') return el('zone', { ...a, 'type-v2': 'text' }, [el('formatted-text', {}, z.text.split('\n').flatMap((line, i) => [i ? el('run', {}, [{ text: '\n' }]) : null, el('run', {}, [{ text: line }])]).filter(Boolean))]);
      if (z.kind === 'filter') return el('zone', { ...a, mode: z.quant ? undefined : 'checkdropdown', name: z.ws.name, param: `${br(z.ws.ds.name)}.${br(z.ref.inst)}`, 'type-v2': 'filter', values: 'relevant' });
      if (z.kind === 'param') return el('zone', { ...a, mode: z.param.domain === 'list' ? 'compact' : 'slider', param: `[Parameters].${br(z.param.name)}`, 'type-v2': 'paramctrl' });
      return null;
    }).filter(Boolean);
    const name = this.uniqueName(page.name);
    const node = el('dashboard', { name }, [
      el('style'),
      el('size', { maxheight: H, maxwidth: W, minheight: H, minwidth: W, 'sizing-mode': 'fixed' }),
      el('zones', {}, [el('zone', { h: 100000, id: 1, 'type-v2': 'layout-basic', w: 100000, x: 0, y: 0 }, zones)]),
    ]);
    return { name, node, page: page.name };
  }
}
