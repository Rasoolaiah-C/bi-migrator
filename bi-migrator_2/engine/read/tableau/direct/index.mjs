// Tableau (.twb / .twbx) -> bi-summary.json, read directly: no Power BI model, no DAX in between.
//
//   const { summary, residue } = await tableauDirectToSummary(input, { name, extract, workbook, sources, dataFolder });
//
//   parser   ATA's workbook parser (read/tableau/via-powerbi/vendor/twb.mjs, unchanged): data sources, columns,
//            calculations, parameters, worksheets (shelves, marks, filters), dashboards (zones)
//   model    model.mjs: tables, columns, connections, relationships, parameters, the [field] index
//   lowering lower.mjs: each Tableau calculation's syntax tree (calc.mjs) -> neutral formula + grain /
//            filters / window; shelves -> fields and implicit metrics
//   report   here: worksheets -> visuals, dashboards -> pages on the 12-column grid, filters, actions
//
// residue[] lists what has no faithful neutral form; each is already in the summary as an `unresolved`
// item with a gap, for summary/fallback.mjs. `input`: a .twb / .twbx file or a folder holding one.

import fs from 'node:fs';
import path from 'node:path';
import { workbookXmlFromBuffer } from '../../../lib/powerbi/zip.mjs';
import { parseWorkbook, parseShelf } from '../../../../skills/read/read-tableau/scripts/lib/twb.mjs';
import { parseXml, kids, kid, findAll } from '../../../../skills/read/read-tableau/scripts/lib/xml.mjs';
import { pretty, render, tidy } from '../../../summary/neutral.mjs';
import { TableauModel, hash, slug } from './model.mjs';
import { TableauLowering, SHELF_AGG, DATE_DERIV } from './lower.mjs';
import { parseCalc } from './calc.mjs';
import { Residue } from '../../../summary/neutral.mjs';

const WORKBOOK = /\.twbx?$/i;
const QUICK_TC = new Set(['pcto', 'pctd', 'rsum', 'ravg', 'rmin', 'rmax', 'rank', 'diff', 'pdiff', 'mavg', 'msum', 'cume', 'pctr']);
const DIM_DERIVS = /^(none|attr|yr|qr|mn|dy|wk|wd|hr|tyr|tqr|tmn|twk|tdy|mdy|my|qy)$/;
const isGeo = (r) => /^(Latitude|Longitude) \(generated\)$/.test(r?.field || '');
const FILTER_MODE = { checkdropdown: 'multi_select', checklist: 'multi_select', dropdown: 'single_select', radiolist: 'single_select', slider: 'range', typeinlist: 'search', 'typein': 'search', pattern: 'search' };

function filesUnder(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p)); else out.push(path.resolve(p));
  }
  return out;
}

export function findWorkbook(input, pick) {
  if (!fs.existsSync(input)) throw new Error(`tableau: ${input} not found`);
  if (!fs.statSync(input).isDirectory()) {
    if (!WORKBOOK.test(input)) throw new Error(`tableau: ${input} is not a .twb or .twbx workbook`);
    return path.resolve(input);
  }
  let found = filesUnder(input).filter((f) => WORKBOOK.test(f));
  if (pick) found = found.filter((f) => f === path.resolve(pick) || path.basename(f) === pick || path.basename(f).replace(WORKBOOK, '') === pick);
  if (!found.length) throw new Error(`tableau: no ${pick ? `workbook matching "${pick}"` : '.twb or .twbx workbook'} under ${input}`);
  if (found.length > 1) throw new Error(`tableau: ${found.length} workbooks under ${input} (${found.map((f) => path.basename(f)).join(', ')}); choose one with the workbook option`);
  return found[0];
}

export async function tableauDirectToSummary(input, { name: forcedName, extract, workbook, sources, dataFolder } = {}) {
  const file = findWorkbook(input, workbook);
  const xml = workbookXmlFromBuffer(fs.readFileSync(file));
  const ir = parseWorkbook(xml);
  const name = forcedName || path.basename(file).replace(WORKBOOK, '');
  const gaps = [];
  const gap = (item, english, severity = 'degraded', suggestion) => gaps.push({ item, english, severity, ...(suggestion ? { suggestion } : {}) });

  const model = new TableauModel(ir, { sources }).build();
  const addressing = new Map();
  const shelfAggs = new Map();
  const L = new TableauLowering(model, { addressing, shelfAggs, gap });
  const calcKey = (ref) => { const r = model.resolve(ref.ds, ref.field); return r?.kind === 'calc' ? L.key(r.ds, r.name) : null; };
  const shelfRefs = (ws) => [...ws.rows, ...ws.cols, ...Object.values(ws.encodings).flat()].filter((r) => r && !r.special);

  // ------------------------------------------------------------------ how calcs are used on shelves (before lowering them)
  for (const ws of ir.worksheets) {
    for (const r of shelfRefs(ws)) {
      const k = calcKey(r);
      if (!k) continue;
      if (!shelfAggs.has(k)) shelfAggs.set(k, new Set());
      for (const d of r.derivations || []) if (SHELF_AGG[d] || d === 'usr') shelfAggs.get(k).add(d);
    }
  }
  // table calculations: "Compute Using" = the fields they are computed along, from the views that show them
  const dimsOf = (shelf) => shelf.filter((r) => r && !r.special && !isGeo(r) && (r.derivations || ['none']).every((d) => DIM_DERIVS.test(d)))
    .map((r) => L.dimension(r)).filter((b) => b?.ref).map((b) => b.ref);
  for (const ws of ir.worksheets) {
    for (const r of shelfRefs(ws)) {
      const res = model.resolve(r.ds, r.field);
      if (res?.kind !== 'calc' || !L.isTableCalc(res.ds, res.name)) continue;
      const k = L.key(res.ds, res.name);
      const inst = ws.dependencies[r.ds]?.instances.find((i) => i.column === r.field && i.tableCalc);
      const tc = inst?.tableCalc || {};
      const type = tc['ordering-type'] || model.calc(res.ds, res.name)?.tableCalcOrdering;
      let dims = null;
      if (tc['ordering-field']) { const of = parseShelf(tc['ordering-field'])[0]; dims = of ? dimsOf([of]) : null; }
      if (!dims?.length) {
        if (type === 'Rows') dims = dimsOf(ws.rows);
        else if (type === 'Columns') dims = dimsOf(ws.cols);
        else { dims = dimsOf(ws.cols); if (!dims.length) dims = dimsOf(ws.rows); } // Tableau's default: Table (across), else down
      }
      if (!dims.length) continue;
      const prev = addressing.get(k);
      if (!prev) addressing.set(k, { order_by: dims });
      else if (JSON.stringify(prev.order_by) !== JSON.stringify(dims)) prev.note = `computed along ${prev.order_by.join(', ')} as in its first view; another view computes it along ${dims.join(', ')}`;
      // calcs it reads that are table calculations too, and shown in no view of their own, follow it
      const c = model.calc(res.ds, res.name);
      const ast = c && L.ast(c);
      if (ast) {
        const stack = [ast];
        while (stack.length) {
          const n = stack.pop();
          if (!n || typeof n !== 'object') continue;
          if (n.t === 'field') { const rr = model.resolve(res.ds, n.name, n.ds); if (rr?.kind === 'calc' && L.isTableCalc(rr.ds, rr.name) && !addressing.has(L.key(rr.ds, rr.name))) addressing.set(L.key(rr.ds, rr.name), { order_by: dims, inherited: true }); continue; }
          for (const v of Object.values(n)) { if (Array.isArray(v)) stack.push(...v.flat(2)); else if (v && typeof v === 'object') stack.push(v); }
        }
      }
    }
  }
  // a calc first reached through another one may have been lowered before its own view was read: views win
  for (const [k, a] of addressing) if (a.inherited) delete a.inherited;

  // ------------------------------------------------------------------ every calculation of the workbook
  for (const [dsName, info] of model.dsInfo) for (const [cname, c] of info.calcs) if (!c.auto) L.lowerCalc(dsName, cname);

  // ------------------------------------------------------------------ worksheets -> visuals
  const filters = []; const parity = []; const covers = new Set();
  const visualByWs = new Map();

  function worksheetVisual(ws) {
    const note = (text, sev = 'cosmetic') => gap(`visual:${ws.name}`, `${ws.name}: ${text}`, sev);
    const mnFilter = ws.filters.find((f) => f.ref?.special === 'measure-names');
    const mvRefs = mnFilter?.include ? mnFilter.include.flatMap((m) => parseShelf(m)) : [];
    const bind = (refs) => {
      const out = [];
      for (const r of refs) {
        if (!r) continue;
        if (r.special === 'measure-values') { out.push(...bind(mvRefs.map((x) => ({ ...x, mv: true })))); continue; }
        if (r.special || isGeo(r)) continue;
        if (r.ds === 'Parameters') { note(`parameter [${r.field}] shown in the view is not migrated.`); continue; }
        const derivs = r.derivations || ['none'];
        const quick = derivs.find((d) => QUICK_TC.has(d));
        const res = model.resolve(r.ds, r.field);
        const aggCalc = res?.kind === 'calc' && L.isAgg(res.ds, res.name);
        const measure = aggCalc || /^__tableau_internal_object_id__/.test(r.field) || derivs.some((d) => SHELF_AGG[d] || d === 'usr') || (res?.kind === 'calc' && model.calc(res.ds, res.name)?.auto);
        if (measure) {
          const b = L.measure(r);
          if (b.gap) { note(`${b.gap}.`, 'degraded'); continue; }
          if (b.unresolved) note(`${b.metric} is not converted (placeholder until it is).`);
          let m = b.metric;
          if (quick === 'pcto') m = percentOfTotal(m);
          else if (quick) note(`quick table calculation "${quick}" on ${b.metric} not converted; the visual shows the underlying value.`, 'degraded');
          out.push({ role: 'meas', ref: `metric:${m}`, src: r });
        } else {
          const b = L.dimension(r);
          if (b.gap) { note(`${b.gap}.`, 'degraded'); continue; }
          if (b.metric) { out.push({ role: 'meas', ref: `metric:${b.metric}`, src: r }); continue; }
          if (b.unresolved) note(`${b.ref.split('.').slice(1).join('.')} is not converted (placeholder until it is).`);
          out.push({ role: 'dim', ref: b.ref, src: r });
        }
      }
      return out;
    };
    const split = (bs) => ({ dims: uniq(bs.filter((b) => b.role === 'dim')), meas: uniq(bs.filter((b) => b.role === 'meas')) });
    const rows = split(bind(ws.rows)); const cols = split(bind(ws.cols));
    const enc = Object.fromEntries(Object.entries(ws.encodings).map(([k, v]) => [k, split(bind(v))]));
    const E = (k) => enc[k] || { dims: [], meas: [] };
    const geo = [...ws.rows, ...ws.cols].some(isGeo);
    const allDims = uniq([...rows.dims, ...cols.dims, ...E('color').dims, ...E('lod').dims, ...E('detail').dims, ...E('geometry').dims, ...E('text').dims, ...E('label').dims]);
    const allMeas = uniq([...rows.meas, ...cols.meas, ...E('text').meas, ...E('label').meas, ...E('size').meas, ...E('color').meas, ...E('wedge-size').meas]);
    const isDateDim = (b) => (b.src?.derivations || []).some((d) => DATE_DERIV[d]);
    let mark = ws.mark;
    if (mark === 'Automatic') {
      if (geo) mark = 'Map';
      else if (rows.meas.length && cols.meas.length) mark = 'Circle';
      else if ((rows.meas.length || cols.meas.length) && [...rows.dims, ...cols.dims].some(isDateDim)) mark = 'Line';
      else if (rows.meas.length || cols.meas.length) mark = 'Bar';
      else mark = 'Text';
    }
    const measOnRows = rows.meas.length > 0;
    const catDims = measOnRows ? cols.dims : rows.dims;
    const paneDims = measOnRows ? rows.dims : cols.dims;
    const colorDim = E('color').dims[0];
    const series = colorDim && !catDims.some((d) => d.ref === colorDim.ref) ? [colorDim] : [];
    const valueMeas = measOnRows ? rows.meas : cols.meas;
    const R = (bs) => bs.map((b) => b.ref);
    const fields = {}; const format = {};
    let kind;
    switch (mark) {
      case 'Pie':
        kind = 'pie'; fields.x = R(colorDim ? [colorDim] : allDims.slice(0, 1)); fields.y = R((E('wedge-size').meas.length ? E('wedge-size').meas : allMeas).slice(0, 1));
        break;
      case 'Line': case 'Area': {
        kind = mark === 'Line' ? 'line' : 'area';
        fields.x = R(catDims); fields.y = R(valueMeas);
        const marks = ws.marks || [mark];
        if (valueMeas.length >= 2 && marks.length >= 2 && marks.some((m) => m === 'Bar')) {
          kind = 'combo';
          format.measure_series = valueMeas.map((_, i) => (marks[Math.min(i, marks.length - 1)] === 'Bar' ? 'bar' : 'line'));
        } else if (series.length && valueMeas.length === 1) fields.color = R(series);
        if (paneDims.length) note(`small multiples on ${paneDims.map((d) => d.ref).join(', ')} not converted.`);
        break;
      }
      case 'Bar': case 'GanttBar': {
        if (mark === 'GanttBar') note('Gantt bars shown as bars.');
        const horizontal = cols.meas.length > 0 && rows.dims.length > 0;
        const stacked = series.length && valueMeas.length === 1;
        kind = horizontal ? (stacked ? 'stacked_bar' : 'bar') : (stacked ? 'stacked_column' : 'column');
        fields.x = R(catDims); fields.y = R(valueMeas.length ? valueMeas : allMeas.slice(0, 1));
        if (stacked) fields.color = R(series);
        if (paneDims.length) note(`small multiples on ${paneDims.map((d) => d.ref).join(', ')} not converted.`);
        break;
      }
      case 'Circle': case 'Shape': case 'Square': {
        if (rows.meas.length && cols.meas.length) {
          kind = 'scatter';
          fields.detail = R(uniq([...E('lod').dims, ...E('detail').dims, ...E('color').dims, ...rows.dims, ...cols.dims]));
          fields.x = R(cols.meas.slice(0, 1)); fields.y = R(rows.meas.slice(0, 1));
          if (E('size').meas.length) fields.size = R(E('size').meas.slice(0, 1));
          if (colorDim) fields.color = R([colorDim]);
          break;
        }
        if (mark === 'Square' && rows.dims.length && cols.dims.length) { kind = 'heatmap'; fields.x = R(cols.dims); fields.y = R(rows.dims); fields.color = R(E('color').meas.length ? E('color').meas : allMeas.slice(0, 1)); break; }
        if (mark === 'Square' && !rows.dims.length && !cols.dims.length && !rows.meas.length && !cols.meas.length && allDims.length) {
          kind = 'treemap'; fields.x = R(allDims.slice(0, 1)); if (allDims[1]) fields.detail = R(allDims.slice(1)); fields.y = R((E('size').meas.length ? E('size').meas : allMeas).slice(0, 1));
          break;
        }
        kind = 'column'; fields.x = R(catDims); fields.y = R(valueMeas.length ? valueMeas : allMeas.slice(0, 1));
        note(`${mark} marks shown as a column chart.`);
        break;
      }
      case 'Map': case 'Multipolygon': case 'Polygon': {
        kind = mark === 'Map' ? 'map_point' : 'map_filled';
        fields.x = R(uniq([...E('geometry').dims, ...E('lod').dims, ...E('detail').dims, ...E('color').dims, ...allDims]).slice(0, 1));
        const m = E('size').meas[0] || E('color').meas[0] || allMeas[0];
        if (m) fields[kind === 'map_point' ? 'size' : 'y'] = [m.ref];
        note('map: set the location field\'s geographic role in the target.');
        break;
      }
      case 'Text': default: {
        if (mark !== 'Text') note(`${mark} marks shown as a table.`);
        if (!allDims.length) kind = 'kpi', fields.values = R(allMeas);
        else if (rows.dims.length && cols.dims.length) { kind = 'pivot'; fields.rows = R(rows.dims); fields.columns = R(cols.dims); fields.values = R(allMeas); }
        else { kind = 'table'; fields.values = R([...allDims, ...allMeas]); }
      }
    }
    const tip = [...E('tooltip').dims, ...E('tooltip').meas].map((b) => b.ref);
    if (tip.length) fields.tooltip = [...new Set(tip)];
    for (const k of Object.keys(fields)) if (!fields[k]?.length) delete fields[k];
    if (!Object.keys(fields).length || (!fields.y && !fields.values && !fields.x && !fields.size && !fields.color)) { note('no fields could be bound; not migrated.', 'degraded'); return null; }
    if (['column', 'bar', 'stacked_column', 'stacked_bar', 'line', 'area', 'pie', 'treemap', 'combo'].includes(kind) && !fields.y) {
      const all = [...(fields.x || []), ...(fields.color || []), ...(fields.detail || [])];
      for (const k of Object.keys(fields)) delete fields[k];
      fields.values = all; kind = 'table'; note('chart has no measure; shown as a table.');
    }
    const v = { title: ws.title || ws.name, kind, fields, english: visualEnglish(kind, fields), source_ref: ws.name, ws: ws.name, wsFilters: [] };
    if (Object.keys(format).length) v.format = format;
    // worksheet filters, sort and top N
    for (const f of ws.filters) {
      if (!f.ref || f.ref.special || f.all) continue;
      try { visualFilter(v, f, note); } catch (e) { if (!(e instanceof Residue)) throw e; note(`filter on ${f.ref.field} not converted: ${e.message}.`, 'degraded'); }
    }
    return v;
  }

  function percentOfTotal(base) {
    const total = L.uniqueMetric(`${base} (total)`);
    L.metrics.push({ id: L.metricId(total), name: total, hidden: true, english: `"${base}" for everything in the view.`, formula: `\${metric:${base}}`, grain: { type: 'fixed', dimensions: [], keep_selections: true }, confidence: 'exact', source_expression: `TOTAL(${base})`, source_language: 'tableau', source_ref: base, notes: `part of % of Total ${base}` });
    const name = L.uniqueMetric(`% of Total ${base}`);
    L.metrics.push({ id: L.metricId(name), name, english: `"${base}" as a share of the whole view.`, formula: `\${metric:${base}} / \${metric:${total}}`, format: '0.0%', confidence: 'interpreted', notes: 'Tableau\'s quick "percent of total" is computed across the table by default; this is the share of everything in the view', source_expression: `pcto:${base}`, source_language: 'tableau', source_ref: base });
    return name;
  }

  const fieldOf = (ref) => {
    const derivs = ref.derivations || ['none'];
    const res = model.resolve(ref.ds, ref.field);
    if (res?.kind === 'calc' && L.isAgg(res.ds, res.name) || derivs.some((d) => SHELF_AGG[d] || d === 'usr')) { const b = L.measure(ref); return b.metric ? { ref: `metric:${b.metric}`, metric: true } : { gap: b.gap }; }
    const b = L.dimension(ref);
    return b.ref ? { ref: b.ref, type: refType(b.ref) } : b.metric ? { ref: `metric:${b.metric}`, metric: true } : { gap: b.gap };
  };
  const refType = (ref) => {
    const [t, ...c] = ref.split('.'); const col = c.join('.');
    const tbl = model.tables.get(t);
    const hit = tbl?.columns.find((x) => x.name === col) || L.calcFields.find((x) => x.table === t && x.name === col);
    return hit?.type;
  };
  const litOf = (v, type) => {
    const s = String(v);
    if (s === '%null%' || s === 'NULL') return null;
    if (['integer', 'number'].includes(type) && /^-?\d+(\.\d+)?$/.test(s)) return { t: 'num', s };
    if ((type === 'date' || type === 'timestamp') && /^\d{4}-\d{2}-\d{2}/.test(s)) return { t: 'date', s: s.slice(0, 10) };
    if (type === 'boolean' && /^(true|false)$/i.test(s)) return { t: 'bool', s: s.toUpperCase() };
    return { t: 'str', s };
  };
  const litSql = (l) => (l.t === 'num' ? l.s : l.t === 'bool' ? l.s : l.t === 'date' ? `CAST('${l.s}' AS DATE)` : `'${l.s.replace(/'/g, "''")}'`);

  function visualFilter(v, f, note) {
    const fid = () => `f-${slug(v.ws)}-${slug(f.ref.field)}-${hash(v.ws, f.ref.field, JSON.stringify(f.ref.derivations || []), filters.length)}`;
    if (f.sort) return; // the view's sort: carried by the visual's sort below where it is explicit
    if (f.topN) {
      const dim = fieldOf(f.ref);
      let n = Number(f.topN.count);
      const pm = /^\[Parameters\]\.\[([^\]]+)\]$/.exec(String(f.topN.count || ''));
      if (pm) { const p = model.resolve(null, pm[1], 'Parameters'); n = Number(p?.param?.default); if (Number.isFinite(n)) note(`top N takes N from parameter ${p.param.name}; the target keeps its current value (${n}).`); }
      const by = /^\s*([A-Z]+)\s*\(\s*\[([^\]]+)\]\s*\)\s*$/i.exec(String(f.topN.by || ''));
      const byRef = by ? fieldOf({ ds: f.ref.ds, field: by[2], derivations: [Object.entries(SHELF_AGG).find(([, a]) => a === ({ COUNTD: 'COUNT_DISTINCT' }[by[1].toUpperCase()] || by[1].toUpperCase()))?.[0] || 'sum'] })
        : /^\s*\[([^\]]+)\]\s*$/.test(String(f.topN.by || '')) ? fieldOf({ ds: f.ref.ds, field: /^\s*\[([^\]]+)\]\s*$/.exec(f.topN.by)[1], derivations: ['usr'] }) : null;
      if (!dim.ref || !byRef?.metric || !Number.isInteger(n) || n <= 0) { note(`top ${f.topN.count} on ${f.ref.field} (by ${f.topN.by}) not converted.`, 'degraded'); return; }
      v.top_n = { n, by: byRef.ref, field: dim.ref };
      v.sort = [{ by: byRef.ref, direction: f.topN.end === 'bottom' ? 'asc' : 'desc' }];
      return;
    }
    const fld = fieldOf(f.ref);
    if (!fld.ref) throw new Residue(fld.gap || 'field not found');
    const base = { id: fid(), scope: 'visual', applies_to: [], field: fld.ref, control: { kind: 'none' }, source_ref: `${v.ws}:${f.ref.field}` };
    if (f.include || f.exclude) {
      const vals = (f.include || f.exclude).map((x) => litOf(x, fld.type));
      const nonNull = vals.filter(Boolean);
      const neg = !!f.exclude;
      const parts = [];
      if (nonNull.length) parts.push(`\${${fld.ref}} ${neg ? 'NOT IN' : 'IN'} (${nonNull.map(litSql).join(', ')})`);
      if (nonNull.length < vals.length) parts.push(`\${${fld.ref}} IS${neg ? ' NOT' : ''} NULL`);
      if (!parts.length) return;
      const values = (f.include || f.exclude).map(String);
      v.wsFilters.push({ ...base, english: `${pretty(fld.ref.split(/[.:]/).pop())} ${neg ? 'is not' : 'is'} one of ${values.slice(0, 8).join(', ')}${values.length > 8 ? ', …' : ''}.`, condition: parts.join(neg ? ' AND ' : ' OR '), values, exclude: neg });
      return;
    }
    if (f.range) {
      const { min, max } = f.range;
      const val = (x) => { const s = String(x ?? '').replace(/^#|#$/g, '').trim(); if (s === '') return null; if (/^-?\d+(\.\d+)?$/.test(s)) return s; if (/^\d{4}-\d{2}-\d{2}/.test(s)) return `CAST('${s.slice(0, 10)}' AS DATE)`; return null; };
      const lo = val(min); const hi = val(max);
      if (lo === null && hi === null) throw new Residue(`range ${min ?? ''}..${max ?? ''}`);
      const parts = [...(lo !== null ? [`\${${fld.ref}} >= ${lo}`] : []), ...(hi !== null ? [`\${${fld.ref}} <= ${hi}`] : [])];
      v.wsFilters.push({ ...base, english: `${pretty(fld.ref.split(/[.:]/).pop())} between ${min ?? '…'} and ${max ?? '…'}.`, condition: parts.join(' AND '), control: { kind: 'range' } });
      return;
    }
    if (f.relativeDate) {
      const rd = f.relativeDate; const unit = String(rd['period-type'] || '').toLowerCase();
      const first = Number(rd['first-period']); const last = Number(rd['last-period']);
      if (!['day', 'week', 'month', 'quarter', 'year'].includes(unit) || !Number.isInteger(first) || !Number.isInteger(last)) throw new Residue(`relative date ${rd['period-type'] || '?'} ${rd['first-period'] ?? ''}..${rd['last-period'] ?? ''}`);
      const start = (k) => `DATEADD('${unit}', ${k}, DATE_TRUNC('${unit}', CURRENT_DATE))`;
      if (rd.anchor || rd['anchor-date']) note(`relative-date filter on ${f.ref.field} is anchored to ${rd.anchor || rd['anchor-date']} in Tableau; here it is relative to today.`);
      v.wsFilters.push({ ...base, english: `${pretty(fld.ref.split(/[.:]/).pop())} in the ${unit}s ${first} to ${last} from this one.`, condition: `\${${fld.ref}} >= ${start(first)} AND \${${fld.ref}} < ${start(last + 1)}`, control: { kind: 'relative_date' } });
      return;
    }
    if (f.condition) {
      const ast = parseCalc(f.condition);
      L.begin(`filter:${v.ws}`, `${v.title} filter`, f.ref.ds);
      const n = L.L(ast, { ds: f.ref.ds, mode: L.readsAgg(ast, { ds: f.ref.ds }) ? 'agg' : 'row' });
      v.wsFilters.push({ ...base, english: `Only where ${f.condition}.`, condition: tidy(render(n)) });
      return;
    }
    throw new Residue(f.unsupported || f.cls || 'filter');
  }

  for (const ws of ir.worksheets) {
    try { const v = worksheetVisual(ws); if (v) visualByWs.set(ws.name, v); } catch (e) { if (!(e instanceof Residue)) throw e; gap(`visual:${ws.name}`, `${ws.name}: ${e.message}.`, 'degraded'); }
  }

  // ------------------------------------------------------------------ dashboards -> pages
  const pages = [];
  const placed = new Set();
  const pageOf = (db) => `p-${slug(db)}-${hash(db)}`;
  const grid = (z, W, H) => {
    const col = Math.max(0, Math.min(11, Math.round((z.x / W) * 12)));
    const width = Math.max(1, Math.min(12 - col, Math.round((z.w / W) * 12)));
    return { col, row: Math.max(0, Math.round(z.y / 40)), width, height: Math.max(1, Math.round(z.h / 40)) };
  };
  const addVisual = (page, v, position, key) => {
    const id = `v-${slug(v.ws)}-${hash(page.id, v.ws, key)}`;
    const own = v.wsFilters.map((f) => ({ ...f, id: `${f.id}-${hash(id)}`, applies_to: [id] }));
    filters.push(...own);
    const { ws, wsFilters, ...rest } = v;
    const out = { id, ...rest, ...(own.length ? { filters: own.map((f) => f.id) } : {}), ...(position ? { position } : {}) };
    page.visuals.push(out);
    const ms = Object.values(out.fields).flat().filter((r) => r.startsWith('metric:'));
    const ds = [...new Set(['x', 'rows', 'columns', 'color', 'detail'].flatMap((k) => out.fields[k] || []).filter((r) => !r.startsWith('metric:')))];
    if (ms.length && out.kind !== 'filter_control') parity.push({ id: `pc-${slug(id)}`, english: `${out.title || out.kind}: ${ms.map((r) => r.slice(7)).join(', ')}${ds.length ? ` by ${ds.map((d) => pretty(d.split('.').slice(1).join('.'))).join(', ')}` : ''}.`, metric: ms[0].slice(7), by: ds, ...(own.some((f) => f.condition) ? { filters: own.filter((f) => f.condition).map((f) => f.condition) } : {}), source_ref: id });
  };
  for (const db of ir.dashboards) {
    const page = { id: pageOf(db.name), name: db.name, english: '', visuals: [], source_ref: db.name };
    const unsized = db.zones.filter((z) => z.sized === false && z.kind !== 'title').length > 1;
    let nextRow = 0;
    const posOf = (z) => {
      if (unsized && z.sized === false) { const p = { col: 0, row: nextRow, width: 12, height: 8 }; nextRow += 8; return p; }
      const p = grid(z, db.width, db.height); nextRow = Math.max(nextRow, p.row + p.height); return p;
    };
    for (const z of db.zones) {
      if (z.kind === 'worksheet') {
        placed.add(z.worksheet);
        const v = visualByWs.get(z.worksheet);
        if (v) addVisual(page, v, posOf(z), `${z.x},${z.y}`);
        else if (!ir.worksheets.some((w) => w.name === z.worksheet)) gap(`visual:${db.name}/${z.worksheet}`, `${db.name}: sheet ${z.worksheet} is on the dashboard but not in the workbook.`, 'cosmetic');
      } else if (z.kind === 'filter' && z.ref) {
        const fld = fieldOf(z.ref);
        if (!fld.ref || fld.metric) { gap(`filter:${db.name}/${z.ref.field}`, `${db.name}: filter card on ${z.ref.field} not converted${fld.metric ? ' (a filter on an aggregate)' : ''}.`, 'cosmetic'); continue; }
        const fidn = `f-${slug(db.name)}-${slug(z.ref.field)}-${hash(db.name, z.ref.field, `${z.x},${z.y}`)}`;
        const label = pretty(fld.ref.split('.').slice(1).join('.'));
        filters.push({ id: fidn, scope: 'page', applies_to: [page.id], field: fld.ref, english: `People can pick ${label} values.`, condition: null, control: { kind: FILTER_MODE[String(z.mode || '').toLowerCase()] || 'multi_select' }, source_ref: `${db.name}:${z.ref.field}` });
        page.visuals.push({ id: `v-${fidn.slice(2)}`, title: label, kind: 'filter_control', english: `Filter control on ${label}.`, fields: { values: [fld.ref] }, filters: [fidn], position: posOf(z), source_ref: `${db.name}:${z.ref.field}` });
      } else if (z.kind === 'parameter') {
        const p = model.resolve(null, z.param, 'Parameters')?.param;
        gap(`parameter:${db.name}/${z.param}`, `${db.name}: the control for parameter ${p?.name || z.param} is not drawn on the page; the parameter itself is migrated${p?.used_by?.length ? ` (used by ${p.used_by.slice(0, 4).join(', ')})` : ''}.`, 'cosmetic', 'Add the target\'s parameter control where the dashboard had it.');
      } else if (z.kind === 'text' && z.text.trim()) {
        page.visuals.push({ id: `v-text-${hash(db.name, z.x, z.y)}`, title: '', kind: 'text', english: 'Text block.', fields: {}, text: z.text.trim(), position: posOf(z), source_ref: `${db.name}:text` });
      } else if (z.kind === 'title') {
        page.visuals.push({ id: `v-title-${hash(db.name)}`, title: '', kind: 'text', english: 'Dashboard title.', fields: {}, text: db.name, position: posOf(z), source_ref: `${db.name}:title` });
      } else if (z.kind === 'other' && z.zoneType === 'bitmap') {
        page.visuals.push({ id: `v-image-${hash(db.name, z.x, z.y)}`, title: '', kind: 'image', english: 'Image.', fields: {}, position: posOf(z), source_ref: `${db.name}:image` });
      } else if (z.kind === 'other' && !['color', 'legend', 'empty', 'size', 'shape', 'map'].includes(z.zoneType)) {
        gap(`dashboard-object:${db.name}/${z.zoneType}`, `${db.name}: ${z.zoneType} object not migrated.`, 'cosmetic');
      }
    }
    const titled = page.visuals.filter((v) => v.title).map((v) => v.title);
    page.english = `${page.visuals.length} visual(s)${titled.length ? `: ${titled.slice(0, 6).join(', ')}${titled.length > 6 ? ', …' : ''}` : ''}.`;
    pages.push(page);
  }
  for (const ws of ir.worksheets) {
    if (placed.has(ws.name)) continue;
    const v = visualByWs.get(ws.name);
    if (!v) continue;
    const page = { id: pageOf(`sheet:${ws.name}`), name: ws.name, english: '', visuals: [], source_ref: ws.name };
    addVisual(page, v, { col: 0, row: 1, width: 12, height: 17 }, 'sheet');
    page.english = `Sheet ${ws.name} (not on a dashboard): ${page.visuals[0].english}`;
    pages.push(page);
  }
  if (!pages.length) gap('report', 'The workbook has no worksheets or dashboards; only the data model is migrated.', 'cosmetic');

  // ------------------------------------------------------------------ dashboard actions
  const interactions = [];
  try {
    const root = parseXml(xml).children.find((c) => c.name === 'workbook');
    for (const a of kids(kid(root, 'actions'), 'action')) {
      const src = kid(a, 'source'); const cmd = kid(a, 'command')?.attrs.command || '';
      const from = src?.attrs.dashboard ? pageOf(src.attrs.dashboard) : '*';
      const label = a.attrs.caption || a.attrs.name || 'action';
      if (/filter/.test(cmd)) interactions.push({ kind: 'cross_filter', from, english: `${label}: selecting marks${src?.attrs.worksheet ? ` in ${src.attrs.worksheet}` : ''} filters the other sheets${src?.attrs.dashboard ? ` on ${src.attrs.dashboard}` : ''}.` });
      else if (/brush/.test(cmd)) interactions.push({ kind: 'highlight', from, english: `${label}: selecting marks highlights related marks.` });
      else if (/url|link/i.test(cmd)) interactions.push({ kind: 'url', from, english: `${label}: opens a web address.` });
      else if (/goto|sheet|navigate/i.test(cmd)) interactions.push({ kind: 'navigate', from, english: `${label}: goes to another sheet.` });
      else gap(`action:${label}`, `Dashboard action "${label}" (${cmd || 'unknown'}) not migrated.`, 'cosmetic');
    }
  } catch { /* actions are optional */ }

  // ------------------------------------------------------------------ tables, sources, relationships
  const tables = [];
  for (const t of model.tables.values()) {
    const c = t.conn; const rel = t.rel;
    const dsId = model.dataSourceId(c);
    const cols = t.columns.map((x) => ({ name: x.name, ...(x.physical && x.physical !== x.name ? { physical_name: x.physical } : {}), type: x.type, role: x.role, ...(x.hidden ? { hidden: true } : {}), ...(x.format ? { format: x.format } : {}) }));
    if (!cols.length) { gap(`table:${t.name}`, `Table ${t.name} has no known columns; left out.`, 'degraded'); continue; }
    let physical; let english;
    const file = dsId && model.dataSources.find((d) => d.id === dsId)?.path !== undefined;
    if (dsId && rel.kind === 'sql') {
      physical = { sql: rel.sql, load: [{ kind: 'warehouse', data_source: dsId, relation: { kind: 'sql', sql: rel.sql } }] };
      english = `Custom SQL ${t.name} on ${c.class}`;
    } else if (dsId && rel.kind === 'table' && file) {
      physical = { table: rel.table, load: [{ kind: 'file', data_source: dsId, relation: { kind: 'table', table: rel.table } }] };
      english = `Sheet ${rel.table} of file ${c.filename}`;
    } else if (dsId && rel.kind === 'table') {
      const database = rel.database || c.dbname; const schema = rel.schema || c.schema;
      physical = { ...(database ? { database } : {}), ...(schema ? { schema } : {}), table: rel.table, load: [{ kind: 'warehouse', data_source: dsId, relation: { kind: 'table', ...(database ? { database } : {}), ...(schema ? { schema } : {}), table: rel.table } }] };
      english = `${[database, schema, rel.table].filter(Boolean).join('.')} on ${c.class}`;
    } else {
      physical = { table: rel.table || t.name };
      english = 'a source the workbook does not describe';
      gap(`table:${t.name}`, `Table ${t.name} has no warehouse source in the workbook (${!c ? 'no connection' : rel.kind === 'unsupported' ? 'a union' : c.class}); point it at the real table.`, 'degraded', 'Pick the connection at Pre-check.');
    }
    tables.push({ id: `t-${slug(t.name)}-${hash(t.name)}`, name: t.name, english: `Table ${t.name}: ${english}.`, ...(dsId ? { data_source: dsId } : {}), physical, columns: cols, source_ref: t.source_ref });
  }
  // packaged files (a .twbx's Excel / CSV), copied next to the run by BI Migrator: read them there
  if (dataFolder) for (const d of model.dataSources) {
    if (!d.connection.filename) continue;
    const local = path.join(dataFolder, path.basename(String(d.connection.filename).replace(/\\/g, '/')));
    if (fs.existsSync(local)) { d.path = local; d.connection = { ...d.connection, filename: local }; d.english += ` (read from ${local})`; }
  }
  const kept = new Set(tables.map((t) => t.name));
  const relationships = model.relationships.filter((r) => kept.has(r.fromTable) && kept.has(r.toTable)).map((r) => ({
    from: r.from.length === 1 ? r.from[0] : r.from, to: r.to.length === 1 ? r.to[0] : r.to, cardinality: r.cardinality, active: r.active, ...(r.join ? { join: r.join } : {}),
    english: `Each ${r.fromTable} row belongs to one ${r.toTable} (by ${r.from.map((x) => x.slice(r.fromTable.length + 1)).join(' and ')})${r.join === 'inner' ? '; rows with no match are dropped (inner join)' : ''}${r.active ? '' : '; inactive (the tables are already related another way)'}.`,
  }));

  // ------------------------------------------------------------------ summary
  for (const g of model.gaps) gaps.push(g);
  const metrics = L.metrics; const calcFields = L.calcFields;
  const sec = [];
  const summary = {
    summary_version: '1.0',
    source: { tool: 'tableau', object_type: 'workbook', object_name: name, extract: file },
    purpose: { english: `Tableau workbook "${name}": ${pages.length} page(s)${pages.length ? ` (${pages.map((p) => p.name).slice(0, 8).join(', ')})` : ''} over ${tables.length} table(s), with ${metrics.filter((m) => !m.hidden).length} metric(s).`, audience: '' },
    data_sources: model.dataSources,
    tables, relationships,
    calculated_fields: calcFields,
    metrics,
    parameters: model.paramList,
    filters, pages,
    interactions,
    security: sec,
    parity_checks: parity,
    gaps,
    open_questions: model.dataSources.filter((d) => !d.host && !d.path).map((d) => ({ question: `Which server should the ${d.type} connection${d.database ? ` (${d.database})` : ''} use? It isn't in the workbook.`, blocking: false, answer: null })),
    review_notes: [...new Set(model.notes)],
  };
  if (extract) reconcile(summary, extract);
  return { summary, residue: L.residue };
}

const uniq = (bs) => { const out = []; for (const b of bs) if (!out.some((x) => x.ref === b.ref)) out.push(b); return out; };
const KIND_EN = { kpi: 'KPI', column: 'Column chart', bar: 'Bar chart', stacked_column: 'Stacked column chart', stacked_bar: 'Stacked bar chart', line: 'Line chart', area: 'Area chart', combo: 'Combo chart', pie: 'Pie chart', table: 'Table', pivot: 'Pivot table', scatter: 'Scatter plot', treemap: 'Treemap', heatmap: 'Heatmap', map_point: 'Map', map_filled: 'Filled map', filter_control: 'Filter control' };
function visualEnglish(kind, fields) {
  const all = Object.entries(fields).filter(([r]) => r !== 'tooltip').flatMap(([, l]) => l);
  const ms = [...new Set(all.filter((r) => r.startsWith('metric:')))].map((m) => `"${m.slice(7)}"`);
  const ds = [...new Set(all.filter((r) => !r.startsWith('metric:')))].map((d) => pretty(d.split('.').slice(1).join('.')));
  return `${KIND_EN[kind] || kind}${ms.length ? ` of ${ms.join(', ')}` : ''}${ds.length ? ` by ${ds.join(' and ')}` : ''}.`;
}

// every item a Read agent's 01-read/source-extract.json lists is accounted for in the summary
function reconcile(s, ex) {
  const text = JSON.stringify(s);
  const seen = (id) => text.includes(JSON.stringify(String(id)).slice(1, -1));
  const tag = (item, id) => { if (item) { (item.source_refs ||= []).push(String(id)); return true; } return false; };
  const lc = (x) => String(x ?? '').toLowerCase();
  const byName = (list, n, key = 'name') => list.find((x) => lc(x[key]) === lc(n));
  const lost = (id, what) => s.gaps.push({ item: String(id), english: `Source ${what} has no counterpart in this summary.`, severity: 'degraded', suggestion: 'Rebuild it by hand if it matters, or sign the gap off.' });
  const visuals = s.pages.flatMap((p) => p.visuals);
  for (const t of ex.tables || []) if (!seen(t.id) && !tag(byName(s.tables, t.name), t.id)) lost(t.id, `table ${t.name}`);
  for (const c of ex.calculations || []) if (!seen(c.id) && !tag(byName(s.metrics, c.name) || byName(s.calculated_fields, c.name), c.id)) lost(c.id, `calculation ${c.name}`);
  for (const p of ex.parameters || []) if (!seen(p.id) && !tag(byName(s.parameters || [], p.name), p.id)) lost(p.id, `parameter ${p.name}`);
  for (const f of ex.filters || []) if (!seen(f.id)) lost(f.id, `filter ${f.name || f.id}`);
  for (const pg of ex.pages || []) {
    if (!seen(pg.id) && !tag(byName(s.pages, pg.name || pg.title), pg.id)) lost(pg.id, `page ${pg.name || pg.title || pg.id}`);
    for (const v of pg.visuals || []) if (!seen(v.id) && !tag(byName(visuals, v.title || v.name, 'title'), v.id)) lost(v.id, `visual ${v.title || v.name || v.id}`);
  }
}

export { findAll };
