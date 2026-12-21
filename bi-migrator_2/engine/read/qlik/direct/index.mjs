// Qlik app export -> bi-summary.json (contracts/bi-summary.md), with no model call.
//
//   const { summary, residue } = qlikToSummary(exportDir, { sources, dataFolder });
//
// residue[] lists the expressions the frontend could not lower; each one is already in the
// summary as an `unresolved` item (formula null) with a gap. summary/fallback.mjs may fill them.

import path from 'node:path';
import { createHash } from 'node:crypto';
import { readQlikApp } from '../../../../skills/read/read-qlik/scripts/lib/qdisc.mjs';
import { walk } from './vendor/qexpr.mjs';
import { normExpr } from './vendor/qmodel.mjs';
import { QlikStructure } from './structure.mjs';
import { QlikLowering, refName } from './lower.mjs';
import { Residue, render, tidy, pretty, english, structureEnglish } from '../../../summary/neutral.mjs';

const TYPE = { string: 'text', int64: 'integer', double: 'number', decimal: 'number', dateTime: 'date', boolean: 'boolean' };
const KEYISH = /(_KEY|_ID|^ID|^KEY|_CODE)$/i;
const CHART_FN = /\b(Above|Below|Before|After|Top|Bottom|First|Last|RowNo|NoOfRows|Rank|HRank|Column|ColumnNo|NoOfColumns|Dimensionality)\s*\(/i;
const SKIP = new Set(['container', 'action-button', 'sn-nav-menu', 'sn-video', 'sn-layout-container', 'sn-tabbed-container', 'sn-shape', 'sn-video-player']);
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';
const hash = (...p) => createHash('sha1').update(p.join('|')).digest('hex').slice(0, 8);
const DIR = { Ascending: 'asc', Descending: 'desc', asc: 'asc', desc: 'desc' };

export function qlikToSummary(dir, { sources, dataFolder, name: forcedName, extract } = {}) {
  const ir = readQlikApp(dir);
  const name = forcedName || ir.appName || path.basename(dir);
  const model = new QlikStructure(ir, { sources, dataFolder }).build();
  const L = new QlikLowering(model);
  const residue = [];
  const gaps = [];
  const metrics = []; const calcFields = []; const pages = []; const filters = []; const parity = [];
  const metricByKey = new Map(); // normExpr (+@chart) -> metric name
  const names = new Set();
  const uniqueMetric = (base) => { let n = String(base || 'Metric').replace(/[[\]]/g, '').trim() || 'Metric'; const b = n; let k = 2; while (names.has(n.toLowerCase())) n = `${b} (${k++})`; names.add(n.toLowerCase()); return n; };
  const gap = (item, text, severity = 'degraded', suggestion) => gaps.push({ item, english: text, severity, ...(suggestion ? { suggestion } : {}) });
  // source item -> summary item, in read-qlik's extract id scheme (<object>.m<k>, <object>.d<k>, <object>.<field>)
  const covers = new Map();

  // ------------------------------------------------------------------ metrics
  const addMetric = (expr, label, { fmt, chart, sourceRef, reserved } = {}) => {
    const mname = reserved || uniqueMetric(label);
    const base = { id: `m-${slug(mname)}-${hash(mname)}`, name: mname, source_expression: expr, source_language: 'qlik', source_ref: sourceRef || mname };
    if (fmt) base.format = fmt;
    try {
      const r = L.metric(expr, { name: mname, chart });
      for (const h of r.helpers) {
        names.add(h.name.toLowerCase());
        metrics.push({ id: `m-${slug(h.name)}-${hash(h.name)}`, name: h.name, hidden: true, english: metricEnglish(h), formula: h.formula, ...pick(h), confidence: 'exact', source_expression: expr, source_language: 'qlik', source_ref: base.source_ref, notes: `part of ${mname}` });
      }
      metrics.push({ ...base, english: metricEnglish(r), formula: r.formula, ...pick(r), confidence: r.notes.length ? 'interpreted' : 'exact', ...(r.notes.length ? { notes: r.notes.join('; ') } : {}) });
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      metrics.push({ ...base, english: `Not converted automatically: ${e.message}.`, formula: null, confidence: 'unresolved' });
      residue.push({ id: base.id, kind: 'metric', name: mname, source_expression: expr, reason: e.message, chart: chart && { dims: chart.dims } });
      gap(base.id, `Metric "${mname}" (${expr}) has no automatic translation: ${e.message}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one; the target gets a named placeholder until then.');
    }
    return mname;
  };

  for (const m of ir.masterMeasures) {
    const n = addMetric(m.expr, m.title, { fmt: m.fmt, sourceRef: m.id || m.title, reserved: uniqueMetric(m.title) });
    metricByKey.set(normExpr(model.expand(m.expr)), n);
  }

  // ------------------------------------------------------------------ calculated fields
  const addCalc = (table, fname, r, { expr, sourceRef, hidden }) => {
    const id = `cf-${slug(table)}-${slug(fname)}-${hash(table, fname)}`;
    const entry = { id, name: fname, table, type: r.type, english: `${pretty(fname)}: ${english(r.formula)}.`, formula: tidy(render(r.formula)), confidence: L.notes.length ? 'interpreted' : 'exact', source_expression: expr, source_language: 'qlik', source_ref: sourceRef, ...(L.notes.length ? { notes: L.notes.join('; ') } : {}), ...(hidden ? { hidden: true } : {}) };
    if (r.sort) {
      const sname = `${fname} (sort)`;
      calcFields.push({ id: `${id}-sort`, name: sname, table, type: r.sort.type, english: `Sort order for ${pretty(fname)}.`, formula: tidy(render(r.sort.formula)), confidence: 'exact', source_expression: expr, source_language: 'qlik', source_ref: sourceRef, hidden: true });
      entry.sort_by = sname;
    }
    calcFields.push(entry);
    return entry;
  };
  const unresolvedCalc = (table, fname, expr, reason, sourceRef) => {
    const id = `cf-${slug(table)}-${slug(fname)}-${hash(table, fname)}`;
    calcFields.push({ id, name: fname, table, type: 'text', english: `Not converted automatically: ${reason}.`, formula: null, confidence: 'unresolved', source_expression: expr, source_language: 'qlik', source_ref: sourceRef });
    residue.push({ id, kind: 'calculated_field', name: fname, table, source_expression: expr, reason });
    gap(id, `Calculated field ${table}.${fname} (${expr}) has no automatic translation: ${reason}.`, 'degraded');
  };

  for (const t of model.tables.values()) {
    for (const f of t.loadExprs || []) {
      try { addCalc(t.name, f.name, L.loadField(t, f), { expr: f.expr, sourceRef: `${t.qlik?.name || t.name}.${f.name}` }); }
      catch (e) { if (!(e instanceof Residue)) throw e; unresolvedCalc(t.name, f.name, f.expr, e.message, `${t.qlik?.name || t.name}.${f.name}`); }
    }
  }

  const calcDims = new Map();
  const calcDimension = (expr, label, oid) => {
    const key = normExpr(model.expand(expr));
    if (calcDims.has(key)) return calcDims.get(key);
    let ref = null;
    try {
      const r = L.calcDimension(expr);
      const t = model.tables.get(r.home);
      const fname = model.uniqueCol(t, label);
      t.columns.push({ name: fname, calc: true });
      addCalc(r.home, fname, r, { expr, sourceRef: oid });
      ref = refName(r.home, fname);
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      gap(`visual:${oid}`, `Calculated dimension "${label}" (${expr}) not converted: ${e.message}.`, 'degraded');
    }
    calcDims.set(key, ref);
    return ref;
  };

  // ------------------------------------------------------------------ pages + visuals
  const placed = new Set();
  for (const s of ir.sheets) {
    const cols = s.columns || 24;
    const rowPx = (s.rows || 12) <= 12 ? 720 / (s.rows || 12) : 60;
    const grid = (c) => {
      const col = Math.min(11, Math.round((c.col * 12) / cols));
      const width = Math.max(1, Math.min(12 - col, Math.round((c.colspan * 12) / cols)));
      return { col, row: Math.round((c.row * rowPx) / 40), width, height: Math.max(1, Math.round((c.rowspan * rowPx) / 40)) };
    };
    const page = { id: `p-${slug(s.title || s.id)}-${hash(s.id)}`, name: s.title || s.id, english: '', visuals: [], source_ref: s.id };
    for (const c of s.cells) {
      const o = ir.objects[c.objectId];
      placed.add(c.objectId);
      if (!o) { gap(`visual:${c.objectId}`, `Object ${c.objectId} is on sheet "${page.name}" but not in the export.`, 'cosmetic'); continue; }
      const pos = grid(c);
      if (o.vizType === 'filterpane') {
        const kids = (o.children || []).map((id) => ir.objects[id]).filter(Boolean);
        const across = pos.width * 40 > pos.height * 40 * 2;
        kids.forEach((k, i) => {
          placed.add(k.id);
          const w = across ? Math.max(1, Math.floor(pos.width / kids.length)) : pos.width;
          const h = across ? pos.height : Math.max(1, Math.floor(pos.height / kids.length));
          const v = visualOf(k, across ? { col: Math.min(11, pos.col + i * w), row: pos.row, width: w, height: h } : { col: pos.col, row: pos.row + i * h, width: w, height: h }, page);
          if (v) page.visuals.push({ ...v, source_refs: [o.id] }); // the pane is split into one filter control per field
        });
        continue;
      }
      const v = visualOf(o, pos, page);
      if (v) page.visuals.push(v);
    }
    const titled = page.visuals.filter((v) => v.title).map((v) => v.title);
    page.english = `${page.visuals.length} visual(s)${titled.length ? `: ${titled.slice(0, 6).join(', ')}${titled.length > 6 ? ', …' : ''}` : ''}.`;
    pages.push(page);
  }
  const unplaced = Object.values(ir.objects).filter((o) => !placed.has(o.id) && !Object.values(ir.objects).some((p) => p.children?.includes(o.id)));
  for (const o of unplaced) covers.set(o.id, { unplaced: true });
  if (unplaced.length) gap('visuals', `${unplaced.length} object(s) not on any sheet (master visualizations / unused) were not migrated: ${unplaced.map((o) => o.title || o.id).slice(0, 8).join(', ')}.`, 'cosmetic');
  if (!pages.length) gap('report', 'The export has no sheets; only the semantic model is migrated.', 'cosmetic');

  function visualOf(o, position, page) {
    const vid = `v-${slug(o.id)}`;
    const note = (text, sev = 'cosmetic') => gap(`visual:${o.id}`, `${o.title || o.id}: ${text}`, sev);
    if (o.vizType === 'listbox') {
      const ref = o.listbox?.field && safeCol(o.listbox.field);
      if (!ref) { note(`filter on ${o.listbox?.field || '?'} not converted (field not in the model).`); return null; }
      const fid = `f-${slug(o.id)}`;
      filters.push({ id: fid, scope: 'page', applies_to: [page.id], field: ref, english: `People can pick ${pretty(o.listbox.label || o.listbox.field)} values.`, condition: null, control: { kind: 'multi_select' }, source_ref: o.id });
      return { id: vid, title: o.listbox.label || o.title || '', kind: 'filter_control', english: `Filter control on ${pretty(o.listbox.label || o.listbox.field)}.`, fields: { values: [ref] }, filters: [fid], position, source_ref: o.id };
    }
    if (o.vizType === 'text-image') return { id: vid, title: o.title || '', kind: 'text', english: 'Text / image block.', fields: {}, text: o.text || o.title || '', position, source_ref: o.id };
    if (SKIP.has(o.vizType)) { note(`${o.vizType} object not migrated.`); return null; }

    const dims = []; const dimAt = [];
    for (const [dk, d] of o.dims.entries()) {
      let ref = null;
      if (d.expr) { ref = calcDimension(d.expr, d.label, o.id); if (ref) covers.set(`${o.id}.d${dk + 1}`, { ref }); }
      else {
        ref = safeCol(d.field);
        if (!ref) note(`dimension ${d.field} not found in the model.`, 'degraded');
      }
      dimAt.push(ref);
      if (!ref) continue;
      const levels = (d.drill || []).map((f) => safeCol(f) || (note(`drill-down level ${f} not found.`), null)).filter(Boolean);
      dims.push({ ref, label: d.label || d.field, levels, top: d.top, sort: d.sort });
    }
    const chart = { id: o.id, dims: dims.map((d) => d.ref), metricNames: [] };
    const meas = []; const measAt = [];
    for (const [mk, m] of o.measures.entries()) {
      let mname;
      if (m.master) mname = m.master;
      else {
        const key = normExpr(model.expand(m.expr || ''));
        const dep = CHART_FN.test(m.expr || '');
        const k = dep ? `${key}@${o.id}` : key;
        mname = metricByKey.get(k);
        if (!mname && key) {
          mname = addMetric(m.expr, m.labelGiven !== false ? m.label : model.measureTitle(m.expr), { fmt: m.fmt, chart, sourceRef: `${o.id}:${m.label}` });
          metricByKey.set(k, mname);
        }
      }
      chart.metricNames.push(mname);
      if (mname) covers.set(`${o.id}.m${mk + 1}`, { metric: mname });
      measAt.push(mname ? `metric:${mname}` : null);
      if (mname) meas.push({ ref: `metric:${mname}`, label: m.label, series: m.series?.type });
    }

    let type = o.vizType;
    if (type === 'auto-chart') type = !meas.length ? 'table' : !dims.length ? 'kpi' : dims.length > 2 ? 'table' : /(DATE|MONTH|YEAR|WEEK|QUARTER|DAY|PERIOD|TIME)/i.test(dims[0].ref) ? 'linechart' : 'barchart';
    const axis = (d) => (d ? [d.ref, ...d.levels] : []);
    const M = meas.map((m) => m.ref);
    const D = dims.map((d) => d.ref);
    const fields = {}; const format = {};
    let kind;
    const series = dims[1] && meas.length === 1 ? [dims[1].ref] : [];
    switch (type) {
      case 'kpi': case 'sn-kpi': kind = 'kpi'; fields.values = M; break;
      case 'barchart': {
        const h = o.props?.orientation === 'horizontal'; const st = series.length && o.props?.grouping === 'stacked';
        kind = st ? (h ? 'stacked_bar' : 'stacked_column') : (h ? 'bar' : 'column');
        fields.x = axis(dims[0]); fields.y = M; if (series.length) fields.color = series; break;
      }
      case 'linechart': kind = o.props?.lineType === 'area' ? 'area' : 'line'; fields.x = axis(dims[0]); fields.y = M; if (series.length) fields.color = series; break;
      case 'combochart': kind = 'combo'; fields.x = axis(dims[0]); fields.y = M; format.measure_series = meas.map((m) => m.series || null); break;
      case 'piechart': kind = o.props?.donut ? 'donut' : 'pie'; fields.x = axis(dims[0]); fields.y = M.slice(0, 1); break;
      case 'waterfallchart': case 'sn-waterfall': kind = 'waterfall'; fields.x = axis(dims[0]); fields.y = M.slice(0, 1); break;
      case 'funnelchart': case 'qlik-funnel-chart-ext': case 'sn-funnel-chart': kind = 'funnel'; fields.x = axis(dims[0]); fields.y = M.slice(0, 1); break;
      case 'histogram':
        if (!meas.length) { note('histogram (Qlik bins and counts a field itself) not converted; add a bin field and a count metric.', 'degraded'); return null; }
        kind = 'column'; fields.x = axis(dims[0]); fields.y = M.slice(0, 1); note('histogram shown as a column chart; add a bin field to match the bins.'); break;
      case 'scatterplot': kind = 'scatter'; fields.detail = axis(dims[0]); fields.x = M.slice(0, 1); fields.y = M.slice(1, 2); if (M[2]) fields.size = [M[2]]; break;
      case 'treemap': kind = 'treemap'; fields.x = axis(dims[0]); if (dims[1]) fields.detail = [dims[1].ref]; fields.y = M.slice(0, 1); break;
      case 'mekkochart': kind = 'stacked_column'; format.percent = true; fields.x = axis(dims[0]); if (dims[1]) fields.color = [dims[1].ref]; fields.y = M.slice(0, 1); note('Mekko chart shown as a 100% stacked column chart (equal column widths).'); break;
      case 'gauge': kind = 'gauge'; fields.y = M.slice(0, 1); break;
      case 'map': kind = 'map_point'; fields.x = axis(dims[0]); if (M[0]) fields.size = [M[0]]; note('map: set the location field\'s geographic category in the target.'); break;
      case 'pivot-table': case 'sn-pivot-table': {
        kind = 'pivot'; fields.values = M;
        const left = o.props?.leftDims;
        if (Number.isInteger(left) && left >= 1 && left < D.length) { fields.rows = D.slice(0, left); fields.columns = D.slice(left); } else fields.rows = D;
        break;
      }
      case 'table': case 'sn-table': case 'straight-table': kind = 'table'; fields.values = [...D, ...M]; break;
      default:
        if (!D.length && !M.length) { note(`object type '${o.vizType}' not migrated.`); return null; }
        note(`object type '${o.vizType}' shown as a table.`); kind = 'table'; fields.values = [...D, ...M];
    }
    for (const k of Object.keys(fields)) if (!fields[k]?.length) delete fields[k];
    if (!Object.keys(fields).length) { note('no fields could be bound.'); return null; }
    const v = { id: vid, title: o.title || meas[0]?.label || '', kind, english: visualEnglish(kind, M, D), fields, position, source_ref: o.id };
    if (Object.keys(format).length) v.format = format;
    if (o.props?.labels) (v.format ||= {}).show_labels = true;
    if (o.props?.legend === false) (v.format ||= {}).legend = false;
    if (o.props?.dimAxis || o.props?.measAxis) (v.format ||= {}).axis = { x: o.props.dimAxis, y: o.props.measAxis };
    // chart value filters
    for (const f of o.filters || []) {
      const ref = safeCol(f.field);
      if (!ref) { note(`chart filter on ${f.field} not converted (field not in the model).`, 'degraded'); continue; }
      const fid = `f-${slug(o.id)}-${slug(f.field)}`;
      const list = f.values.map((x) => `'${String(x).replace(/'/g, "''")}'`).join(', ');
      filters.push({ id: fid, scope: 'visual', applies_to: [vid], field: ref, english: `${pretty(f.field)} ${f.exclude ? 'is not' : 'is'} one of ${f.values.join(', ')}.`, condition: `\${${ref}} ${f.exclude ? 'NOT IN' : 'IN'} (${list})`, control: { kind: 'none' }, values: f.values, exclude: !!f.exclude, source_ref: `${o.id}.${f.field}` });
      (v.filters ||= []).push(fid);
    }
    for (const f of o.unsupportedFilters || []) note(`chart filter on ${f} not converted (only value-list filters are).`, 'degraded');
    for (const u of o.unmapped || []) note(`not converted — ${u}.`);
    if (o.props?.colorBy) note('colour by measure not converted (theme colours used).');
    // sort + top N
    if (!['table', 'pivot', 'kpi', 'filter_control', 'scatter', 'gauge'].includes(kind)) {
      const first = o.props?.sortOrder?.[0];
      const nd = o.dims.length;
      if (first !== undefined) {
        const by = first < nd ? dimAt[first] : measAt[first - nd];
        const dir = first < nd ? DIR[o.dims[first]?.sort] || 'asc' : DIR[o.measures[first - nd]?.sort] || 'desc';
        if (by) v.sort = [{ by, direction: dir }];
      }
      const top = dims[0]?.top;
      if (top && M[0]) {
        v.top_n = { n: top.n, by: M[0], field: dims[0].ref };
        if (top.others) note(`top ${top.n} ${dims[0].label} kept; Qlik's "Others" bar has no equivalent and is left out.`);
      }
    }
    // parity: every visual with a metric
    if (M.length && kind !== 'filter_control') parity.push({ id: `pc-${slug(o.id)}`, english: `${v.title || kind}: ${M.map((r) => r.slice(7)).join(', ')}${D.length ? ` by ${D.map((d) => pretty(d.split('.').slice(1).join('.'))).join(', ')}` : ''}.`, metric: M[0].slice(7), by: D, source_ref: vid });
    return v;
  }

  function safeCol(field) {
    const r = model.resolve(field, 'dim');
    return r?.kind === 'column' ? refName(r.table, r.column) : null;
  }

  // master dimensions -> the field they show (looked up, not created: an unused one adds nothing)
  for (const md of ir.masterDims || []) {
    const f = md.field || md.drill?.[0];
    const hit = f && model.registry.get(String(f).toUpperCase())?.[0];
    if (hit) covers.set(md.id, { ref: refName(hit.table, hit.column) });
  }

  // ------------------------------------------------------------------ derived calendar fields
  for (const req of model.derivedReq) {
    try { addCalc(req.table, req.column, L.derivedField(req), { expr: req.def || `${req.raw} (standard calendar part)`, sourceRef: req.raw }); }
    catch (e) { if (!(e instanceof Residue)) throw e; unresolvedCalc(req.table, req.column, req.def || req.raw, e.message, req.raw); }
  }

  // ------------------------------------------------------------------ tables, sources, relationships
  const dataSources = []; const dsKey = new Map();
  const dsId = (conn) => {
    if (!conn) return null;
    const k = JSON.stringify(conn);
    if (!dsKey.has(k)) {
      const id = `ds-${dataSources.length + 1}`;
      dsKey.set(k, id);
      dataSources.push({ id, type: conn.class || 'unknown', ...(conn.server && conn.server !== '<server>' ? { host: conn.server } : {}), ...(conn.filename ? { path: conn.filename } : {}), ...(conn.dbname ? { database: conn.dbname } : {}), ...(conn.schema ? { schema: conn.schema } : {}), english: `${conn.class || 'unknown'} connection${conn.server && conn.server !== '<server>' ? ` to ${conn.server}` : ' (server not in the export)'}`, connection: conn });
    }
    return dsKey.get(k);
  };
  const tables = [];
  for (const t of model.tables.values()) {
    const load = model.loadRecipe(t).map((s) => (s.connection !== undefined ? { ...s, data_source: dsId(s.connection), connection: undefined } : s));
    const physCols = t.columns.filter((c) => !c.derived && !c.calc && !c.type);
    if (!physCols.length) { gap(`table:${t.name}`, `Table ${t.name} has no known fields; left out of the model.`, 'degraded', 'Add its field list (LOAD */SELECT * hides it).'); continue; }
    const first = load.find((s) => s.relation);
    const physical = first?.relation?.kind === 'sql' ? { sql: first.relation.sql } : first?.relation ? { ...(first.relation.database ? { database: first.relation.database } : {}), ...(first.relation.schema ? { schema: first.relation.schema } : {}), table: first.relation.table } : load[0]?.kind === 'inline' ? { inline: true } : {};
    tables.push({
      id: `t-${slug(t.name)}-${hash(t.name)}`, name: t.name,
      english: `${t.hidden ? 'Lookup (mapping) table' : 'Table'} ${t.name}, loaded from ${describeLoad(load)}.`,
      data_source: load.find((s) => s.data_source)?.data_source,
      physical: { ...physical, load },
      columns: physCols.map((c) => ({ name: c.name, physical_name: c.sourceColumn, type: TYPE[c.dataType] || 'text', role: KEYISH.test(c.name) ? 'key' : c.dataType === 'dateTime' ? 'date' : ['double', 'int64'].includes(c.dataType) ? 'measure_base' : 'dimension', ...(c.isHidden ? { hidden: true } : {}) })),
      ...(t.hidden ? { hidden: true } : {}),
      source_ref: t.qlik?.name || t.name,
    });
  }
  const relationships = model.relationships.map((r) => ({ from: refName(r.fromTable, r.fromColumn), to: refName(r.toTable, r.toColumn), cardinality: 'many_to_one', active: r.isActive !== false, english: `Each ${r.fromTable} row belongs to one ${r.toTable} (by ${r.fromColumn}).` }));

  for (const g of model.gaps) {
    const where = [g.table, g.field].filter(Boolean).join('.');
    gap(`${g.kind}${where ? `:${where}` : ''}`, g.detail, g.kind === 'security' ? 'blocker' : g.kind === 'calc' ? 'degraded' : 'degraded');
  }
  const openQuestions = [];
  for (const d of dataSources) if (!d.connection.server || d.connection.server === '<server>') openQuestions.push({ question: `Which server should the ${d.type} connection${d.database ? ` (${d.database})` : ''} use? The Qlik export redacts connection strings.`, blocking: false, answer: null });

  // KPI snapshot -> expected values
  for (const k of ir.snapshot?.kpis || []) {
    const n = metricByKey.get(normExpr(model.expand(k.expr)));
    if (n) parity.push({ id: `pc-kpi-${slug(k.title)}`, english: `KPI ${k.title} as Qlik showed it.`, metric: n, by: [], expected: [{ value: k.value }], source_ref: `snapshot:${k.title}` });
  }

  const summary = {
    summary_version: '1.0',
    source: { tool: 'qlik', object_type: 'app', object_name: name, extract: dir },
    purpose: { english: `Qlik app "${name}": ${pages.length} sheet(s)${pages.length ? ` (${pages.map((p) => p.name).join(', ')})` : ''} over ${tables.length} table(s), with ${metrics.filter((m) => !m.hidden).length} metric(s).`, audience: '' },
    data_sources: dataSources,
    tables, relationships,
    calculated_fields: calcFields,
    metrics, parameters: [], filters, pages,
    interactions: [{ kind: 'cross_filter', from: '*', english: 'Selecting a value in any chart or filter filters the whole app (Qlik associative selections).' }],
    security: model.script?.sectionAccess || ir.sectionAccess ? [{ kind: 'row_level', english: 'Section Access restricts rows per user in Qlik; rebuild it as row-level security.', rule: null }] : [],
    parity_checks: parity,
    gaps,
    open_questions: openQuestions,
    review_notes: [...new Set(model.warnings)],
  };
  if (extract) reconcile(summary, extract, covers);
  return { summary, residue, model };
}

// Every item read-qlik put in 01-read/source-extract.json is accounted for in the summary: tied to
// the item built from it (source_refs), explained in a review note, or listed as a gap. Nothing is
// dropped silently (bim-verify's summary gate checks exactly this).
function reconcile(s, ex, covers) {
  const text = JSON.stringify(s);
  const seen = (id) => text.includes(JSON.stringify(String(id)).slice(1, -1));
  const tag = (item, id) => { if (item) { (item.source_refs ||= []).push(String(id)); return true; } return false; };
  const byRef = (ref) => {
    const t = s.tables.filter((x) => ref.startsWith(`${x.name}.`)).sort((a, b) => b.name.length - a.name.length)[0];
    if (!t) return null;
    const col = ref.slice(t.name.length + 1);
    return t.columns.find((c) => c.name === col) || s.calculated_fields.find((c) => c.table === t.name && c.name === col) || null;
  };
  const variables = []; const formats = [];
  const leftover = [];
  for (const t of ex.tables || []) if (!seen(t.id)) tag(s.tables.find((x) => x.source_ref === t.name || x.name === t.name), t.id) || leftover.push({ id: t.id, what: `table ${t.name}` });
  for (const c of ex.calculations || []) {
    if (seen(c.id)) continue;
    const cv = covers.get(c.id);
    const ok = cv?.metric ? tag(s.metrics.find((m) => m.name === cv.metric), c.id) : cv?.ref ? tag(byRef(cv.ref), c.id) : false;
    if (!ok) leftover.push({ id: c.id, what: `${c.kind || 'calculation'} ${c.name} (${c.expression || ''})` });
  }
  for (const p of ex.parameters || []) {
    if (seen(p.id)) continue;
    if (/format/i.test(p.type || '')) formats.push(p.id); else variables.push(p.id);
  }
  for (const f of ex.filters || []) if (!seen(f.id)) leftover.push({ id: f.id, what: `filter ${f.id}` });
  for (const pg of ex.pages || []) for (const x of [pg, ...(pg.visuals || [])]) if (!seen(x.id)) leftover.push({ id: x.id, what: `${x === pg ? 'sheet' : 'object'} ${x.title || x.name || x.id}` });
  if (variables.length) s.review_notes.push(`Qlik variables ${variables.join(', ')}: expanded into any formula that uses them (no parameter needed in the target).`);
  if (formats.length) s.review_notes.push(`Qlik format settings ${formats.join(', ')}: number/date formats are set on each field and metric instead.`);
  for (const l of leftover) {
    const owner = covers.get(String(l.id).split('.')[0]);
    s.gaps.push(owner?.unplaced
      ? { item: l.id, english: `Source ${l.what} belongs to a chart that is on no sheet (a master visualization or unused), so it isn't migrated.`, severity: 'cosmetic' }
      : { item: l.id, english: `Source ${l.what} has no counterpart in this summary: the compiler doesn't migrate it yet.`, severity: 'degraded', suggestion: 'Rebuild it by hand if it matters, or sign the gap off.' });
  }
}

function pick(r) {
  const o = {};
  if (r.filters?.length) o.filters = r.filters;
  if (r.grain) o.grain = r.grain;
  if (r.window) o.window = r.window;
  return o;
}

function metricEnglish(r) {
  const s = structureEnglish(r, r.filterAsts || []);
  const e = english(r.ast);
  return `${e[0].toUpperCase()}${e.slice(1)}${s ? `, ${s}` : ''}.`;
}

const KIND_EN = { kpi: 'KPI', column: 'Column chart', bar: 'Bar chart', stacked_column: 'Stacked column chart', stacked_bar: 'Stacked bar chart', line: 'Line chart', area: 'Area chart', combo: 'Combo chart', pie: 'Pie chart', donut: 'Donut chart', table: 'Table', pivot: 'Pivot table', scatter: 'Scatter plot', treemap: 'Treemap', gauge: 'Gauge', map_point: 'Map', waterfall: 'Waterfall', funnel: 'Funnel' };
function visualEnglish(kind, M, D) {
  const ms = M.map((m) => `"${m.slice(7)}"`).join(', ');
  const ds = D.map((d) => pretty(d.split('.').slice(1).join('.'))).join(' and ');
  return `${KIND_EN[kind] || kind}${ms ? ` of ${ms}` : ''}${ds ? ` by ${ds}` : ''}.`;
}

function describeLoad(load) {
  if (!load.length) return 'no readable source';
  return load.map((s) => s.kind === 'inline' ? 'inline data in the script' : s.kind === 'unreadable' ? `${s.path} (QVD, must be landed first)` : s.relation?.kind === 'sql' ? 'a SQL query' : s.relation?.table ? [s.relation.database, s.relation.schema, s.relation.table].filter(Boolean).join('.') : 'a file').join(' + ');
}

// formulas that walk Qlik ASTs elsewhere use this re-export
export { walk };
