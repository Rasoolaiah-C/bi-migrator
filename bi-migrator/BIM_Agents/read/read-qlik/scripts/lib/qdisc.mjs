// Read a Qlik app export into a neutral IR. Two input shapes:
//   unbuild    `qlik app unbuild` / `corectl unbuild` folder: corectl.yml, script.qvs,
//              measures.json, dimensions.json, variables.json, objects/*.json, connections.yml
//   discovery  qlik-to-sigma Phase-1 output (scripts/qlik-discover.py): script.qvs,
//              measures.json, charts.json, layout.json, app-meta.json, snapshot.json,
//              converter-input.json

import fs from 'node:fs';
import path from 'node:path';

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };

export function detectFormat(dir) {
  if (fs.existsSync(path.join(dir, 'corectl.yml')) || fs.existsSync(path.join(dir, 'objects'))) return 'unbuild';
  if (fs.existsSync(path.join(dir, 'charts.json')) || fs.existsSync(path.join(dir, 'layout.json'))) return 'discovery';
  throw new Error(`${dir} is neither a qlik/corectl unbuild folder nor a qlik-to-sigma discovery folder`);
}

// minimal YAML for connections.yml: { connections: { Name: { type, connectionstring } } }
function parseConnectionsYml(text) {
  const out = {}; let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const top = /^ {2}([^\s:][^:]*):\s*$/.exec(line);
    const kv = /^ {4}(\w+):\s*(.*)$/.exec(line);
    if (top) { cur = top[1].trim().replace(/^['"]|['"]$/g, ''); out[cur] = {}; }
    else if (kv && cur) out[cur][kv[1]] = kv[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return out;
}

const dimOf = (fields, labels, grouping) => {
  const f = (fields || [])[0];
  if (!f) return null;
  if (f.startsWith('=')) return { expr: f, label: labels?.[0] || f, labelGiven: !!labels?.[0] };
  // an explicit label is shown as the field's name in the visual; Qlik's default labels for
  // derived fields ("Order Date.Month") are not real captions
  const given = !!labels?.[0] && !/^[^.]+\.[A-Za-z_]+$/.test(labels[0]);
  const out = { field: f.replace(/^\[|\]$/g, ''), label: labels?.[0] || f, labelGiven: given };
  // a drill-down group (qGrouping 'H') lists its levels top-down
  if (grouping === 'H' && fields.length > 1) out.drill = fields.slice(1).filter((x) => !x.startsWith('=')).map((x) => x.replace(/^\[|\]$/g, ''));
  return out;
};

// chart options the report needs: sorting, "Others"/top-N limits, labels, layout
function chartOptions(p, hc) {
  const props = { orientation: p.orientation, grouping: p.barGrouping?.grouping, lineType: p.lineType };
  const dp = p.dataPoint || {};
  if (dp.showLabels === true || dp.showLabels === 'all' || dp.showBarLabels === true) props.labels = true;
  if (Number.isInteger(hc.qNoOfLeftDims) && hc.qNoOfLeftDims >= 0) props.leftDims = hc.qNoOfLeftDims;
  if (Array.isArray(hc.qInterColumnSortOrder)) props.sortOrder = hc.qInterColumnSortOrder;
  if (p.donut?.showAsDonut) props.donut = true;
  // axes: 'all' (labels and title), 'labels', 'title' or 'none'; Qlik's default is 'all'
  if (typeof p.dimensionAxis?.show === 'string') props.dimAxis = p.dimensionAxis.show;
  if (typeof p.measureAxis?.show === 'string') props.measAxis = p.measureAxis.show;
  if (p.legend?.show === false) props.legend = false;
  // colour by measure: the measure (expression or master item) the colours follow
  const c = p.color;
  if (c && c.auto === false && c.mode === 'byMeasure' && c.byMeasureDef?.key) {
    props.colorBy = { type: c.byMeasureDef.type === 'libraryItem' ? 'master' : 'expr', key: c.byMeasureDef.key, label: c.byMeasureDef.label || c.altLabel || '', reverse: !!c.reverseScheme };
  }
  return props;
}

// Qlik settings that change what a chart shows but have no mapping yet. Each one found is
// reported (warning), so a conversion never drops visible behaviour silently. When one of
// these gets a mapping, remove it here and consume it in qreport.mjs.
export function unmappedSettings(p, hc) {
  const out = [];
  const add = (what) => out.push(what);
  if (hc.qCalcCondition?.qCond?.qv || hc.qCalcCond?.qv) add('calculation condition (the chart shows a message until the condition is met)');
  if (p.showCondition && String(p.showCondition).trim() && !/^(-?1|true)$/i.test(String(p.showCondition).trim())) add('show condition (the object hides when the condition is false)');
  if (hc.qLayoutExclude?.qHyperCubeDef?.qDimensions?.length || hc.qLayoutExclude?.qHyperCubeDef?.qMeasures?.length) add('alternative dimensions/measures (Qlik lets the viewer swap them; Power BI shows only the first)');
  if (p.refLine?.refLines?.length || p.refLines?.length) add('reference lines');
  if (p.trendLines?.length) add('trend lines');
  const mode = p.color?.mode;
  const byMeasureMapped = mode === 'byMeasure' && p.color?.byMeasureDef?.key; // -> a gradient (qreport.mjs)
  if (p.color && p.color.auto === false && ['byDimension', 'byMeasure', 'byExpression', 'byMultiple'].includes(mode) && !byMeasureMapped) add(`colour ${mode.replace(/^by/, 'by ').toLowerCase()} (Power BI uses the theme colours)`);
  for (const m of hc.qMeasures || []) if (m.qAttributeExpressions?.some((a) => a.qExpression)) { add('colour/attribute expressions on a measure'); break; }
  if (p.measureAxis && p.measureAxis.autoMinMax === false) add('fixed measure-axis range');
  if (p.measureAxis?.logarithmic) add('logarithmic measure axis');
  for (const d of hc.qDimensions || []) {
    const mode2 = d.qOtherTotalSpec?.qOtherMode;
    if (mode2 && !['OTHER_OFF', 'OTHER_COUNTED'].includes(mode2)) { add(`dimension limit ${mode2} (only "fixed number" limits are converted)`); break; }
  }
  if (typeof p.subtitle === 'string' && p.subtitle.trim()) add(`subtitle "${p.subtitle.trim().slice(0, 40)}"`);
  if (typeof p.footnote === 'string' && p.footnote.trim()) add(`footnote "${p.footnote.trim().slice(0, 40)}"`);
  return out;
}

const sortDir = (crit) => {
  if (!crit) return undefined;
  const v = crit.qSortByNumeric || crit.qSortByAscii || crit.qSortByExpression || 0;
  return v < 0 ? 'Descending' : v > 0 ? 'Ascending' : undefined;
};

function dimExtras(d) {
  const x = {};
  const o = d.qOtherTotalSpec;
  const n = Number(o?.qOtherCounted?.qv);
  if (o?.qOtherMode === 'OTHER_COUNTED' && n > 0) x.top = { n, others: !d.qOtherTotalSpec?.qSuppressOther };
  const dir = sortDir(d.qDef?.qSortCriterias?.[0]);
  if (dir) x.sort = dir;
  return x;
}

// ------------------------------------------------------------------ unbuild

function fromUnbuild(dir) {
  const cfg = readText(path.join(dir, 'corectl.yml'));
  const cfgPath = (k, d) => { const m = new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(cfg); return path.join(dir, m ? m[1].trim() : d); };
  const ir = base();
  ir.format = 'unbuild';
  ir.script = readText(cfgPath('script', 'script.qvs'));
  const props = readJson(cfgPath('app-properties', 'app-properties.json'), {});
  ir.appName = props.qTitle || props.title || path.basename(dir);
  ir.connections = parseConnectionsYml(readText(cfgPath('connections', 'connections.yml')));
  for (const v of readJson(path.join(dir, 'variables.json'), [])) if (v.qName) ir.variables[v.qName] = { value: v.qDefinition ?? '' };
  for (const m of readJson(cfgPath('measures', 'measures.json'), [])) {
    const b = m.qMeasure || {};
    ir.masterMeasures.push({ id: m.qInfo?.qId, title: m.qMetaDef?.title || b.qLabel || m.qInfo?.qId, expr: b.qDef || '', fmt: b.qNumFormat?.qFmt });
  }
  for (const d of readJson(cfgPath('dimensions', 'dimensions.json'), [])) {
    const b = d.qDim || {};
    ir.masterDims.push({ id: d.qInfo?.qId, title: d.qMetaDef?.title || d.qInfo?.qId, ...dimOf(b.qFieldDefs, b.qFieldLabels, b.qGrouping) });
  }
  const objDir = path.join(dir, 'objects');
  const files = fs.existsSync(objDir) ? fs.readdirSync(objDir).filter((f) => f.endsWith('.json')) : [];
  const visit = (node, sheetId) => {
    const p = node.qProperty || node;
    const id = p.qInfo?.qId; const type = p.qInfo?.qType;
    if (type === 'sheet') {
      ir.sheets.push({ id, title: p.qMetaDef?.title || id, rank: p.rank ?? 0, columns: p.columns || 24, rows: p.rows || 12, cells: (p.cells || []).map((c) => ({ objectId: c.name, col: c.col, row: c.row, colspan: c.colspan, rowspan: c.rowspan })) });
    } else if (id) ir.objects[id] = objectFromProps(p, ir, node.qChildren);
    for (const ch of node.qChildren || []) visit(ch, type === 'sheet' ? id : sheetId);
  };
  for (const f of files) visit(readJson(path.join(objDir, f), {}));
  return ir;
}

function objectFromProps(p, ir, children) {
  const hc = p.qHyperCubeDef || {};
  const title = typeof p.title === 'string' ? p.title : '';
  const o = { id: p.qInfo.qId, vizType: p.visualization || p.qInfo.qType, title: p.qMetaDef?.title || title, dims: [], measures: [], props: chartOptions(p, hc) };
  for (const d of hc.qDimensions || []) {
    if (d.qLibraryId) { const md = ir.masterDims.find((x) => x.id === d.qLibraryId); if (md) o.dims.push({ field: md.field, expr: md.expr, drill: md.drill, label: md.title, ...dimExtras(d) }); continue; }
    const x = dimOf(d.qDef?.qFieldDefs, d.qDef?.qFieldLabels, d.qDef?.qGrouping); if (x) o.dims.push({ ...x, ...dimExtras(d) });
  }
  for (const m of hc.qMeasures || []) {
    const sort = sortDir(m.qSortBy);
    const series = m.qDef?.series?.type ? { type: m.qDef.series.type, axis: m.qDef.series.axis } : undefined;
    if (m.qLibraryId) { const mm = ir.masterMeasures.find((x) => x.id === m.qLibraryId); if (mm) o.measures.push({ expr: mm.expr, label: mm.title, fmt: mm.fmt, master: mm.title, sort, series }); continue; }
    o.measures.push({ expr: m.qDef?.qDef || '', label: m.qDef?.qLabel || m.qDef?.qDef || '', labelGiven: !!m.qDef?.qLabel, fmt: m.qDef?.qNumFormat?.qFmt, sort, series });
  }
  if (hc.qDimensions || hc.qMeasures) o.unmapped = unmappedSettings(p, hc);
  // Qlik Cloud chart-level filters ("Filters applied" in the footnote): value lists only
  for (const f of Array.isArray(p.filters) ? p.filters : []) {
    if (f?.type === 'values' && Array.isArray(f.options?.values) && !f.options.values.length) continue; // added but nothing picked: inactive
    if (f?.type === 'values' && f.field && Array.isArray(f.options?.values)) (o.filters ||= []).push({ field: f.field, values: f.options.values.map(String), exclude: !!f.exclude });
    else if (f) (o.unsupportedFilters ||= []).push(f.field || f.type || '?');
  }
  const lo = p.qListObjectDef;
  if (lo) {
    const md = lo.qLibraryId && ir.masterDims.find((x) => x.id === lo.qLibraryId);
    const field = md ? md.field : (lo.qDef?.qFieldDefs || [])[0];
    o.listbox = { field: field && field.replace(/^\[|\]$/g, ''), label: (typeof p.title === 'string' && p.title.trim()) || md?.title || lo.qDef?.qFieldLabels?.[0] || field };
    o.vizType = 'listbox';
  }
  if (o.vizType === 'filterpane') o.children = (children || []).map((c) => (c.qProperty || c).qInfo?.qId).filter(Boolean);
  if (o.vizType === 'text-image') o.text = p.markdown || p.title || '';
  return o;
}

// ------------------------------------------------------------------ discovery

function fromDiscovery(dir) {
  const ir = base();
  ir.format = 'discovery';
  ir.script = readText(path.join(dir, 'script.qvs'));
  const meta = readJson(path.join(dir, 'app-meta.json'), {});
  ir.appName = meta.name || path.basename(dir);
  ir.sectionAccess = !!meta.hasSectionAccess;
  for (const m of readJson(path.join(dir, 'measures.json'), [])) ir.masterMeasures.push({ id: m.id || m.title, title: m.title, expr: m.expr || '', fmt: m.fmt });
  for (const d of readJson(path.join(dir, 'dimensions.json'), [])) if (d.expr || d.field) ir.masterDims.push({ id: d.id || d.title, title: d.title, ...(d.field ? { field: d.field } : dimOf([d.expr], [d.title])) });
  for (const c of readJson(path.join(dir, 'charts.json'), [])) {
    const o = { id: c.id, vizType: c.vizType, title: c.title || '', dims: [], measures: [], props: { orientation: c.orientation, grouping: c.grouping } };
    (c.dimensions || []).forEach((defs, k) => { const x = dimOf(defs, [c.dimLabels?.[k]]); if (x) o.dims.push(x); });
    (c.measures || []).forEach((e, k) => o.measures.push({ expr: e, label: c.measureLabels?.[k] || e, labelGiven: !!c.measureLabels?.[k], fmt: c.measureFmts?.[k] || undefined }));
    if (c.listbox) o.listbox = { field: c.listbox.field, label: c.listbox.label || c.title };
    if (c.children) o.children = c.children;
    ir.objects[c.id] = o;
  }
  for (const s of readJson(path.join(dir, 'layout.json'), [])) {
    ir.sheets.push({ id: s.sheetId, title: s.title, rank: s.rank ?? 0, columns: s.columns || 24, rows: s.rows || 12, cells: (s.cells || []).map((c) => ({ objectId: c.objectId, col: c.col, row: c.row, colspan: c.colspan, rowspan: c.rowspan })) });
  }
  for (const t of readJson(path.join(dir, 'converter-input.json'), {}).tables || []) {
    ir.tableRows[t.name] = t.noOfRows;
    ir.tableFields[t.name] = (t.fields || []).map((f) => f.name);
  }
  ir.snapshot = readJson(path.join(dir, 'snapshot.json'), null);
  return ir;
}

function base() {
  return { appName: '', format: '', script: '', variables: {}, connections: {}, masterMeasures: [], masterDims: [], sheets: [], objects: {}, tableRows: {}, tableFields: {}, snapshot: null, sectionAccess: false };
}

export function readQlikApp(dir) {
  const ir = detectFormat(dir) === 'unbuild' ? fromUnbuild(dir) : fromDiscovery(dir);
  ir.sheets.sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));
  return ir;
}
