// IR worksheets/dashboards -> Power BI report spec (pages + visuals) + parity plan.

import { createHash } from 'node:crypto';
import { parseShelf } from '../../../../../skills/read/read-tableau/scripts/lib/twb.mjs';
import { daxCol, daxMeasure, daxStr } from './dax.mjs';

const vid = (...parts) => createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 20);

const DATE_DERIVS = new Set(['yr', 'qr', 'mn', 'dy', 'wk', 'wd', 'tyr', 'tqr', 'tmn', 'twk', 'tdy', 'mdy', 'my', 'qy', 'hr']);
const isGeo = (ref) => /^(Latitude|Longitude) \(generated\)$/.test(ref?.field || '');

// ------------------------------------------------------------------ worksheet -> visual

export function worksheetVisual(ws, model, gaps, warnings) {
  const note = (detail) => gaps.push({ kind: 'visual', worksheet: ws.name, detail });

  // Measure Values: the measures come from the [:Measure Names] filter members
  const measureNamesFilter = ws.filters.find((f) => f.ref?.special === 'measure-names');
  const mvRefs = measureNamesFilter?.include ? measureNamesFilter.include.flatMap((m) => parseShelf(m)) : [];

  const bindAll = (refs) => {
    const out = [];
    for (const r of refs) {
      if (!r) continue;
      if (r.special === 'measure-values') { out.push(...bindAll(mvRefs)); continue; }
      if (r.special || isGeo(r)) continue;
      const b = model.bindRef(r);
      if (!b) continue;
      if (b.gap) { note(b.gap); continue; }
      b.ref = r;
      if (b.untranslated) note(`field ${b.label} is an untranslated calc (BLANK placeholder)`);
      out.push(b);
    }
    return out;
  };
  const split = (bs) => ({ dims: bs.filter((b) => b.role === 'dimension'), meas: bs.filter((b) => b.role === 'measure') });
  const rows = split(bindAll(ws.rows));
  const cols = split(bindAll(ws.cols));
  const enc = Object.fromEntries(Object.entries(ws.encodings).map(([k, v]) => [k, split(bindAll(v))]));
  const E = (k) => enc[k] || { dims: [], meas: [] };
  const geo = [...ws.rows, ...ws.cols].some(isGeo);
  const hasMeasureNamesOnShelf = [...ws.rows, ...ws.cols].some((r) => r?.special === 'measure-names');

  const allDims = dedupe([...rows.dims, ...cols.dims, ...E('color').dims, ...E('lod').dims, ...E('detail').dims, ...E('geometry').dims, ...E('text').dims, ...E('label').dims]);
  const allMeas = dedupe([...rows.meas, ...cols.meas, ...E('text').meas, ...E('label').meas, ...E('size').meas, ...E('color').meas, ...E('wedge-size').meas]);
  const isDateDim = (b) => b.ref && (b.ref.derivations || []).some((d) => DATE_DERIVS.has(d));

  let mark = ws.mark;
  if (mark === 'Automatic') {
    if (geo) mark = 'Map';
    else if (rows.meas.length && cols.meas.length) mark = 'Circle';
    else if ((rows.meas.length || cols.meas.length) && [...rows.dims, ...cols.dims].some(isDateDim)) mark = 'Line';
    else if (rows.meas.length || cols.meas.length) mark = 'Bar';
    else mark = 'Text';
  }

  const q = {};
  let type;
  const measOnRows = rows.meas.length > 0;
  const catDims = measOnRows ? cols.dims : rows.dims;
  const paneDims = measOnRows ? rows.dims : cols.dims;
  const colorDim = E('color').dims[0];
  const series = colorDim && !catDims.some((d) => same(d, colorDim)) ? [colorDim] : [];
  const valueMeas = measOnRows ? rows.meas : cols.meas;

  switch (mark) {
    case 'Pie': {
      type = 'pieChart';
      q.Category = colorDim ? [colorDim] : allDims.slice(0, 1);
      q.Y = (E('wedge-size').meas.length ? E('wedge-size').meas : allMeas).slice(0, 1);
      break;
    }
    case 'Line': case 'Area': {
      type = mark === 'Line' ? 'lineChart' : 'areaChart';
      q.Category = catDims;
      q.Y = valueMeas;
      // a dual axis whose panes draw different marks (line + bar) is a combo chart: bars on the
      // column axis, the rest on the line axis
      const marks = ws.marks || [mark];
      if (valueMeas.length >= 2 && marks.length >= 2 && marks.some((m) => m === 'Bar')) {
        type = 'lineClusteredColumnComboChart';
        const bars = valueMeas.filter((m, i) => marks[Math.min(i, marks.length - 1)] === 'Bar');
        q.Y = bars; q.Y2 = valueMeas.filter((m) => !bars.includes(m));
        if (!q.Y.length) { q.Y = q.Y2; delete q.Y2; type = 'lineChart'; }
        break;
      }
      if (series.length && valueMeas.length === 1) q.Series = series;
      if (paneDims.length) note(`small multiples on ${paneDims.map((d) => d.label).join(', ')} not converted (Power BI small multiples must be set by hand)`);
      break;
    }
    case 'Bar': case 'GanttBar': {
      if (mark === 'GanttBar') note('Gantt bar rendered as a bar chart');
      const horizontal = cols.meas.length > 0 && rows.dims.length > 0;
      const stacked = series.length && valueMeas.length === 1;
      type = horizontal ? (stacked ? 'barChart' : 'clusteredBarChart') : (stacked ? 'columnChart' : 'clusteredColumnChart');
      q.Category = catDims;
      q.Y = valueMeas.length ? valueMeas : allMeas.slice(0, 1);
      if (stacked) q.Series = series;
      if (paneDims.length) note(`small multiples on ${paneDims.map((d) => d.label).join(', ')} not converted`);
      break;
    }
    case 'Circle': case 'Shape': case 'Square': {
      if (rows.meas.length && cols.meas.length) {
        type = 'scatterChart';
        q.Category = dedupe([...E('lod').dims, ...E('color').dims, ...rows.dims, ...cols.dims]);
        q.X = cols.meas.slice(0, 1);
        q.Y = rows.meas.slice(0, 1);
        if (E('size').meas.length) q.Size = E('size').meas.slice(0, 1);
        if (colorDim) q.Series = [colorDim];
        break;
      }
      if (mark === 'Square' && rows.dims.length && cols.dims.length) {
        type = 'pivotTable';
        q.Rows = rows.dims; q.Columns = cols.dims; q.Values = allMeas;
        warnings.push(`${ws.name}: heatmap -> matrix; add conditional formatting for the color scale`);
        break;
      }
      // squares sized by a measure with dimensions only on detail / text and no axes: a treemap
      if (mark === 'Square' && !rows.dims.length && !cols.dims.length && !rows.meas.length && !cols.meas.length && allDims.length && (E('size').meas.length || allMeas.length)) {
        type = 'treemap';
        q.Group = allDims;
        q.Values = (E('size').meas.length ? E('size').meas : allMeas).slice(0, 1);
        if (E('color').meas.length && !same(E('color').meas[0], q.Values[0])) warnings.push(`${ws.name}: treemap coloured by ${E('color').meas[0].label}; Power BI colours a treemap by its group, so set a conditional colour on that measure by hand`);
        break;
      }
      type = 'clusteredColumnChart';
      q.Category = catDims; q.Y = valueMeas.length ? valueMeas : allMeas.slice(0, 1);
      note(`${mark} marks rendered as a column chart`);
      break;
    }
    case 'Map': case 'Multipolygon': case 'Polygon': {
      type = mark === 'Map' ? 'map' : 'filledMap';
      // the location: the geometry / detail field first (what Tableau geocodes), then any dimension
      q.Category = dedupe([...E('geometry').dims, ...E('lod').dims, ...E('detail').dims, ...E('color').dims, ...allDims]).slice(0, 1);
      if (!q.Category.length) note('map has no location field (nothing on detail / geometry) — rendered without a location');
      const sz = E('size').meas[0] || E('color').meas[0] || allMeas[0];
      // a bubble map sizes by the measure; a filled map colours by it
      if (sz) { if (type === 'map') q.Size = [sz]; else q.Values = [sz]; }
      warnings.push(`${ws.name}: map visual — set the location field's Data Category (City/State/Country/Lat-Long) in the model for correct geocoding`);
      break;
    }
    case 'Text': default: {
      if (mark !== 'Text') note(`mark type ${mark} rendered as a table`);
      if (!allDims.length) {
        type = allMeas.length === 1 ? 'card' : 'multiRowCard';
        q.Values = allMeas;
      } else if (rows.dims.length && (cols.dims.length || hasMeasureNamesOnShelf && cols.dims.length)) {
        type = 'pivotTable';
        q.Rows = rows.dims; q.Columns = cols.dims; q.Values = allMeas;
      } else {
        type = 'tableEx';
        q.Values = [...allDims, ...allMeas];
      }
    }
  }
  for (const k of Object.keys(q)) if (!q[k] || !q[k].length) delete q[k];
  if (!Object.keys(q).length) { note('no bindable fields — visual skipped'); return null; }
  if (!q.Y && !q.Values && !q.X && !q.Size && type !== 'tableEx') {
    note('chart had no measure — rendered as a table');
    type = 'tableEx';
    const all = Object.values(q).flat();
    for (const k of Object.keys(q)) delete q[k];
    q.Values = all;
  }

  // visual-level filters
  const filters = [];
  let topN = null;
  for (const f of ws.filters) {
    if (!f.ref || f.ref.special) continue;
    if (f.all) continue;
    if (f.include || f.exclude) {
      const b = model.bindRef(f.ref);
      if (!b || b.gap || b.role !== 'dimension') { note(`filter on ${f.ref.field} not converted`); continue; }
      filters.push({ binding: b, include: f.include, exclude: f.exclude, dataType: model.columnType(b.table, b.column) });
    } else if (f.topN) {
      // Top N by an aggregate -> Power BI Top N visual filter. A parameter-driven N is frozen at
      // the parameter's current value (Power BI's Top N takes a literal).
      const b = model.bindRef(f.ref);
      const by = topNMeasure(model, f.ref.ds, f.topN.by);
      let n = Number(f.topN.count);
      const pm = /^\[Parameters\]\.\[([^\]]+)\]$/.exec(String(f.topN.count || ''));
      if (pm) { const p = model.paramValue(pm[1]); n = Number(p); if (Number.isFinite(n)) warnings.push(`${ws.name}: Top N filter on ${f.ref.field} takes its N from parameter [${pm[1]}]; Power BI's Top N is fixed at its current value (${n})`); }
      if (!b || b.gap || b.role !== 'dimension' || !by || !Number.isInteger(n) || n <= 0) { note(`Top ${f.topN.count} filter on ${f.ref.field} (by ${f.topN.by}) not converted — add a Top N visual filter`); continue; }
      topN = { binding: b, by, n, direction: f.topN.end === 'bottom' ? 'Ascending' : 'Descending' };
    } else if (f.sort) { /* sort order: Power BI sorts by the measure by default */ }
    else if (f.range) {
      // a range on a column, or on an aggregate (Tableau's measure filter): both are Advanced filters
      const b = model.bindRef(f.ref);
      const min = f.range.min === '' ? undefined : f.range.min; const max = f.range.max === '' ? undefined : f.range.max;
      if (!b || b.gap || (min === undefined && max === undefined)) { note(`range filter on ${f.ref.field} (${f.range.min ?? ''}..${f.range.max ?? ''}) not converted — add an Advanced visual filter`); continue; }
      filters.push({ binding: b, range: { min, max }, dataType: b.role === 'measure' ? 'double' : model.columnType(b.table, b.column) });
    } else if (f.relativeDate) {
      const b = model.bindRef(f.ref);
      const rd = f.relativeDate; const unit = String(rd['period-type'] || '').toLowerCase();
      const first = Number(rd['first-period']); const last = Number(rd['last-period']);
      if (!b || b.gap || b.role !== 'dimension' || !['day', 'week', 'month', 'year'].includes(unit) || !Number.isInteger(first) || !Number.isInteger(last)) {
        note(`relative-date filter on ${f.ref.field} (${rd['period-type'] || '?'} ${rd['first-period'] ?? ''}..${rd['last-period'] ?? ''}) not converted — add a relative date filter${unit === 'quarter' ? ' (Power BI has no quarter unit)' : ''}`);
        continue;
      }
      filters.push({ binding: b, relativeDate: { unit, first, last } });
      if (rd.anchor || rd['anchor-date']) warnings.push(`${ws.name}: relative-date filter on ${f.ref.field} is anchored to ${rd.anchor || rd['anchor-date']} in Tableau; Power BI's is relative to today`);
    }
    else note(`filter on ${f.ref.field} (${f.unsupported || f.condition || f.cls}) not converted`);
  }

  return { worksheet: ws.name, title: ws.title || ws.name, visualType: type, query: q, filters, ...(topN ? { topN } : {}) };
}

// "SUM([SALES])" (a Top N filter's ranking expression) -> the measure binding for it
const AGG_DERIV = { SUM: 'sum', AVG: 'avg', MIN: 'min', MAX: 'max', COUNT: 'cnt', COUNTD: 'cntd', MEDIAN: 'med' };
function topNMeasure(model, ds, by) {
  const m = /^\s*([A-Z]+)\s*\(\s*\[([^\]]+)\]\s*\)\s*$/i.exec(String(by || ''));
  const ref = m && AGG_DERIV[m[1].toUpperCase()] ? { ds, field: m[2], derivations: [AGG_DERIV[m[1].toUpperCase()]] } : /^\s*\[([^\]]+)\]\s*$/.exec(String(by || '')) ? { ds, field: RegExp.$1, derivations: ['usr'] } : null;
  if (!ref) return null;
  const b = model.bindRef(ref);
  return b && !b.gap && b.role === 'measure' ? b : null;
}

function same(a, b) { return a.kind === b.kind && a.table === b.table && (a.column || a.measure) === (b.column || b.measure); }
function dedupe(list) { const out = []; for (const x of list) if (!out.some((y) => same(x, y))) out.push(x); return out; }

// ------------------------------------------------------------------ dashboards -> pages

export function buildReport(ir, model, gaps, warnings) {
  const visualsByWs = new Map();
  for (const ws of ir.worksheets) {
    const v = worksheetVisual(ws, model, gaps, warnings);
    if (v) visualsByWs.set(ws.name, v);
  }
  const pages = [];
  const placed = new Set();
  const PAGE_MIN = 320;

  for (const db of ir.dashboards) {
    const page = { id: vid('page', db.name), name: db.name, width: Math.max(PAGE_MIN, db.width), height: Math.max(PAGE_MIN, db.height), visuals: [] };
    let z = 0;
    // zones without a size (hand-edited or minimal XML) would all fill the canvas and sit on top of
    // each other: when more than one is unsized, they are laid out in a grid below the sized ones
    const unsized = db.zones.filter((zn) => zn.sized === false && zn.kind !== 'title').length > 1;
    for (const zone of db.zones) {
      const pos = unsized && zone.sized === false ? null : { x: zone.x, y: zone.y, width: Math.max(40, zone.w), height: Math.max(30, zone.h), z: (z++) * 1000 };
      if (zone.kind === 'worksheet') {
        const v = visualsByWs.get(zone.worksheet);
        placed.add(zone.worksheet);
        if (!v) continue;
        page.visuals.push({ ...v, id: vid('v', db.name, zone.worksheet, zone.x, zone.y), position: pos });
      } else if (zone.kind === 'filter' && zone.ref) {
        const b = model.bindRef(zone.ref);
        if (!b || b.gap || b.role !== 'dimension') { gaps.push({ kind: 'slicer', dashboard: db.name, detail: `filter card on ${zone.ref.field} not converted` }); continue; }
        page.visuals.push({ id: vid('s', db.name, zone.ref.field, zone.x, zone.y), visualType: 'slicer', title: b.label, query: { Values: [b] }, filters: [], position: pos, dropdown: /dropdown/.test(zone.mode || '') });
      } else if (zone.kind === 'parameter') {
        const p = model.params.get(zone.param) || model.params.get(String(zone.param).toLowerCase());
        if (!p?.table) { gaps.push({ kind: 'slicer', dashboard: db.name, detail: `parameter control [${zone.param}] not converted (free-entry parameter)` }); continue; }
        page.visuals.push({ id: vid('p', db.name, zone.param, zone.x, zone.y), visualType: 'slicer', title: p.table.replace(/^Param - /, ''), query: { Values: [{ kind: 'column', table: p.table, column: 'Value', label: 'Value' }] }, filters: [], position: pos, dropdown: true });
      } else if (zone.kind === 'text' && zone.text.trim()) {
        page.visuals.push({ id: vid('t', db.name, zone.x, zone.y), visualType: 'textbox', text: zone.text.trim(), position: pos });
      } else if (zone.kind === 'title') {
        page.visuals.push({ id: vid('title', db.name), visualType: 'textbox', text: db.name, position: pos });
      } else if (zone.kind === 'other' && !['color', 'legend', 'empty'].includes(zone.zoneType)) {
        gaps.push({ kind: 'dashboard-object', dashboard: db.name, detail: `${zone.zoneType} object not converted` });
      }
    }
    gridLayout(page);
    pages.push(page);
  }
  // worksheets not on any dashboard -> one page each
  for (const ws of ir.worksheets) {
    if (placed.has(ws.name)) continue;
    const v = visualsByWs.get(ws.name);
    if (!v) continue;
    pages.push({ id: vid('page', 'ws', ws.name), name: ws.name, width: 1280, height: 720, visuals: [{ ...v, id: vid('v', 'ws', ws.name), position: { x: 20, y: 20, width: 1240, height: 680, z: 0 } }] });
  }
  return { pages, parityPlan: parityPlan(pages, ir) };
}

// visuals without a position: slicers in a row at the top, the rest two per row, all below
// whatever is already placed; the page grows to fit
function gridLayout(page) {
  const free = page.visuals.filter((v) => !v.position);
  if (!free.length) return;
  const placed = page.visuals.filter((v) => v.position);
  let y = placed.length ? Math.max(...placed.map((v) => v.position.y + v.position.height)) + 8 : 8;
  let z = placed.length * 1000;
  const W = page.width;
  const slicers = free.filter((v) => v.visualType === 'slicer');
  const others = free.filter((v) => v.visualType !== 'slicer');
  if (slicers.length) {
    const per = Math.min(4, slicers.length); const w = Math.floor((W - 16) / per);
    slicers.forEach((v, k) => { v.position = { x: 8 + (k % per) * w, y: y + Math.floor(k / per) * 70, width: w - 8, height: 62, z: (z += 1000) }; });
    y += Math.ceil(slicers.length / per) * 70;
  }
  const per = others.length === 1 ? 1 : 2; const w = Math.floor((W - 16) / per); const h = Math.max(200, Math.min(400, Math.round(page.height / 2)));
  others.forEach((v, k) => { v.position = { x: 8 + (k % per) * w, y: y + Math.floor(k / per) * h, width: w - 8, height: h - 8, z: (z += 1000) }; });
  const bottom = Math.max(...page.visuals.map((v) => v.position.y + v.position.height));
  page.height = Math.max(page.height, Math.ceil((bottom + 16) / 10) * 10);
}

// ------------------------------------------------------------------ parity plan

function lit(v, dataType) {
  if (['int64', 'double', 'decimal'].includes(dataType) && /^-?\d+(\.\d+)?$/.test(v)) return v;
  if (dataType === 'boolean') return /^true$/i.test(v) ? 'TRUE()' : 'FALSE()';
  return daxStr(v);
}

export function parityPlan(pages, ir) {
  const out = [];
  const captions = new Map();
  for (const ds of ir.datasources) for (const c of ds.columns) captions.set(`${ds.name}|${c.name}`, c.caption || c.name);
  const cap = (ref) => (ref ? captions.get(`${ref.ds}|${ref.field}`) || ref.field : undefined);
  for (const page of pages) {
    for (const v of page.visuals) {
      if (!v.worksheet || !v.query) continue;
      const fields = Object.values(v.query).flat();
      const dims = fields.filter((b) => b.role === 'dimension' || b.kind === 'column');
      const meas = fields.filter((b) => b.kind === 'measure');
      if (!meas.length) continue;
      const args = [...new Map(dims.map((d) => [daxCol(d.table, d.column), d])).keys()];
      for (const f of v.filters || []) {
        // value lists and column ranges are reproduced in the parity query; a relative-date
        // filter (relative to today) and a filter on a measure are left to the visual itself
        if (f.relativeDate || f.binding.kind === 'measure') continue;
        const col = daxCol(f.binding.table, f.binding.column);
        if (f.range) {
          const parts = [];
          if (f.range.min !== undefined && f.range.min !== null) parts.push(`${col} >= ${lit(String(f.range.min), f.dataType)}`);
          if (f.range.max !== undefined && f.range.max !== null) parts.push(`${col} <= ${lit(String(f.range.max), f.dataType)}`);
          if (parts.length) args.push(`FILTER(ALL(${col}), ${parts.join(' && ')})`);
          continue;
        }
        const vals = (f.include || f.exclude || []).map((x) => lit(x, f.dataType)).join(', ');
        if (!vals) continue;
        args.push(f.include ? `TREATAS({${vals}}, ${col})` : `FILTER(ALL(${col}), NOT ${col} IN {${vals}})`);
      }
      const measArgs = [...new Map(meas.map((m) => [m.measure, m])).values()].map((m) => `${daxStr(m.measure)}, ${daxMeasure(m.measure)}`);
      out.push({
        page: page.name,
        visualId: v.id,
        worksheet: v.worksheet,
        visualType: v.visualType,
        dimensions: dims.map((d) => ({ table: d.table, column: d.column, tableauField: d.ref?.field, sourceCaption: cap(d.ref), derivation: d.ref?.derivations?.join(':') })),
        measures: meas.map((m) => ({ measure: m.measure, tableauField: m.ref?.field, sourceCaption: cap(m.ref), derivation: m.ref?.derivations?.join(':') })),
        dax: `EVALUATE SUMMARIZECOLUMNS(${[...args, ...measArgs].join(', ')})`,
      });
    }
  }
  return out;
}
