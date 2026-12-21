// Read a Power BI semantic model + report from any of:
// Canonical copy: shared/lib/powerbi/ (vendored into every powerbi-to-* plugin).
//   PBIP folder (<Name>.SemanticModel with model.bim or TMDL definition/, <Name>.Report with PBIR or report.json)
//   a .SemanticModel / .Report folder on its own, model.bim, .pbit (DataModelSchema + Report/Layout),
//   .pbix (report only — the VertiPaq model is binary), a Power BI extraction folder (model.bim +
//   report-bundle.json), or Fabric getDefinition parts.
// -> { name, model: { tables, relationships, roles, expressions }, report: { pages }, notes }

import fs from 'node:fs';
import path from 'node:path';
import { parseTmdl } from './tmdl.mjs';
import { readZip, isZip } from './zip.mjs';

const txt = (e) => (Array.isArray(e) ? e.join('\n') : e ?? '');
const readUtf = (p) => fs.readFileSync(p, 'utf8').replace(/^﻿/, '');
const decode = (buf) => {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.toString('utf16le').slice(1);
  if (buf.length > 1 && buf[1] === 0 && buf[0] !== 0) return buf.toString('utf16le');
  return buf.toString('utf8').replace(/^﻿/, '');
};

function walkFiles(dir, base = dir, out = {}) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, base, out);
    else out[path.relative(base, p).split(path.sep).join('/')] = p;
  }
  return out;
}

// ------------------------------------------------------------------ model

// a calculated table's own columns are "[Name]" data columns of its result; read them as plain
// data columns named after the result, so a table a warehouse can generate (calctable.mjs) maps
export function calcTableColumns(t) {
  if (t.partitions?.[0]?.source?.type !== 'calculated') return t.columns;
  return (t.columns || []).map((c) => (c.type === 'calculatedTableColumn' || /^\[.*\]$/.test(String(c.sourceColumn || '')) ? { ...c, type: undefined, sourceColumn: String(c.sourceColumn || c.name).replace(/^\[(.*)\]$/, '$1') } : c));
}

export function normalizeTmsl(bim) {
  const m = bim.model || bim;
  return {
    name: bim.name || m.name,
    tables: (m.tables || []).map((t) => ({
      name: t.name,
      isHidden: !!t.isHidden,
      columns: calcTableColumns({ ...t, columns: (t.columns || []).filter((c) => c.type !== 'rowNumber').map((c) => ({ ...c, expression: c.expression !== undefined ? txt(c.expression) : undefined })) }),
      measures: (t.measures || []).map((x) => ({ ...x, expression: txt(x.expression) })),
      partitions: (t.partitions || []).map((p) => ({ ...p, source: { ...p.source, expression: txt(p.source?.expression) } })),
      hierarchies: (t.hierarchies || []).map((h) => ({ name: h.name, levels: (h.levels || []).map((l) => ({ name: l.name, column: l.column })) })),
    })),
    relationships: m.relationships || [],
    roles: (m.roles || []).map((r) => ({ name: r.name, tablePermissions: (r.tablePermissions || []).map((tp) => ({ name: tp.name, filterExpression: txt(tp.filterExpression) })) })),
    expressions: (m.expressions || []).map((e) => ({ name: e.name, expression: txt(e.expression) })),
  };
}

function readSemanticModelDir(dir) {
  if (fs.existsSync(path.join(dir, 'model.bim'))) return normalizeTmsl(JSON.parse(readUtf(path.join(dir, 'model.bim'))));
  const def = path.join(dir, 'definition');
  if (!fs.existsSync(def)) throw new Error(`${dir}: no model.bim and no TMDL definition/ folder`);
  const files = Object.fromEntries(Object.entries(walkFiles(def)).map(([rel, p]) => [rel, readUtf(p)]));
  const parsed = parseTmdl(files);
  for (const t of parsed.tables) t.columns = calcTableColumns(t);
  return { name: path.basename(dir).replace(/\.SemanticModel$/i, ''), ...parsed };
}

// ------------------------------------------------------------------ report fields

// SQExpr -> { kind, table, name, func?, level? }
export function fieldOf(expr, aliases = {}) {
  if (!expr) return null;
  const ent = (e) => {
    const s = e?.SourceRef || e?.Expression?.SourceRef;
    return s?.Entity || aliases[s?.Source] || s?.Source;
  };
  if (expr.Column) return { kind: 'column', table: ent(expr.Column.Expression), name: expr.Column.Property };
  if (expr.Measure) return { kind: 'measure', table: ent(expr.Measure.Expression), name: expr.Measure.Property };
  if (expr.Aggregation) {
    const inner = fieldOf(expr.Aggregation.Expression, aliases);
    return inner ? { ...inner, kind: 'aggregation', func: expr.Aggregation.Function } : null;
  }
  if (expr.HierarchyLevel) {
    const h = expr.HierarchyLevel.Expression?.Hierarchy;
    const pvs = h?.Expression?.PropertyVariationSource;
    if (pvs) return { kind: 'column', table: ent(pvs.Expression), name: pvs.Property, level: expr.HierarchyLevel.Level };
    return { kind: 'hierarchy', table: ent(h?.Expression), name: h?.Hierarchy, level: expr.HierarchyLevel.Level };
  }
  return null;
}

const literal = (v) => {
  const s = String(v ?? '');
  if (/^'.*'$/.test(s)) return s.slice(1, -1).replace(/''/g, "'");
  if (/^-?\d+(\.\d+)?[LDM]$/.test(s)) return s.slice(0, -1);
  if (/^datetime'/.test(s)) return s.slice(9, -1);
  return s;
};

// PBIR / legacy filter -> { field, include|exclude|range|notBlank|topN|relativeDate|unsupported }
//   range:        { min, max, minExclusive, maxExclusive }   (Advanced filter: >=, >, <=, <)
//   notBlank:     true                                        (Advanced: is not blank)
//   topN:         { n, by: field, desc }                      (Top N by a measure)
//   relativeDate: { unit: day|week|month|year, first, last }  (calendar units around today: last 2 years = { first: -2, last: 0 })
const TIME_UNITS = { 0: 'day', 1: 'week', 2: 'month', 3: 'year' };
function filterOf(f, aliases = {}) {
  const field = fieldOf(f.field || f.expression, aliases);
  const w = f.filter?.Where?.[0]?.Condition;
  if (!w) return field ? { field, unsupported: f.type || 'filter' } : null;
  const inn = w.In || w.Not?.Expression?.In;
  if (inn && inn.Values) return { field, [w.Not ? 'exclude' : 'include']: (inn.Values || []).map((v) => literal(v[0]?.Literal?.Value)) };
  // Top N: the values come from a subquery ordered by a measure
  if (inn && inn.Table && f.type === 'TopN') {
    const sub = (f.filter.From || []).find((x) => x.Expression?.Subquery)?.Expression.Subquery.Query;
    const ob = sub?.OrderBy?.[0];
    const by = ob && fieldOf(ob.Expression, Object.fromEntries((sub.From || []).map((x) => [x.Name, x.Entity])));
    if (sub?.Top && by) return { field, topN: { n: sub.Top, by, desc: ob.Direction !== 1 } };
  }
  // is not blank
  const isNull = (c) => c?.Comparison?.ComparisonKind === 0 && c.Comparison.Right?.Literal?.Value === 'null';
  if (w.Not && isNull(w.Not.Expression)) return { field, notBlank: true };
  // comparisons: a range (And of two) or one bound; relative dates carry DateSpan bounds
  const cmps = w.And ? [w.And.Left, w.And.Right] : w.Comparison ? [w] : [];
  if (cmps.length && cmps.every((c) => c?.Comparison)) {
    const span = (r) => {
      const d = r?.DateSpan; if (!d) return null;
      const add = d.Expression?.DateAdd;
      return { unit: TIME_UNITS[d.TimeUnit], amount: add ? Number(add.Amount) : 0 };
    };
    if (cmps.some((c) => c.Comparison.Right?.DateSpan)) {
      const lo = cmps.find((c) => c.Comparison.ComparisonKind === 2 || c.Comparison.ComparisonKind === 1); const hi = cmps.find((c) => c.Comparison.ComparisonKind === 3 || c.Comparison.ComparisonKind === 4);
      const a = span(lo?.Comparison.Right); const b = span(hi?.Comparison.Right);
      const unit = a?.unit || b?.unit;
      if (unit) return { field, relativeDate: { unit, first: a ? a.amount : null, last: b ? b.amount - (hi.Comparison.ComparisonKind === 3 ? 1 : 0) : null } };
      return { field, unsupported: 'relative date' };
    }
    const range = {};
    for (const c of cmps) {
      const k = c.Comparison.ComparisonKind; const v = literal(c.Comparison.Right?.Literal?.Value);
      if (c.Comparison.Right?.Literal === undefined) return { field, unsupported: 'comparison with an expression' };
      if (k === 1) { range.min = v; range.minExclusive = true; } else if (k === 2) range.min = v; else if (k === 3) { range.max = v; range.maxExclusive = true; } else if (k === 4) range.max = v; else if (k === 0) return { field, include: [v] }; else return { field, unsupported: `comparison ${k}` };
    }
    return { field, range };
  }
  // text filters: Contains / StartsWith (and Not of them)
  const txt = (c, not) => {
    const op = c.Contains ? 'contains' : c.StartsWith ? 'startsWith' : null;
    const v = op && c[c.Contains ? 'Contains' : 'StartsWith'].Right?.Literal?.Value;
    return op && v !== undefined ? { field, text: { op, value: literal(v), not: !!not } } : null;
  };
  const t = txt(w, false) || (w.Not?.Expression && txt(w.Not.Expression, true));
  if (t) return t;
  return { field, unsupported: Object.keys(w)[0] };
}

// A visual's hierarchy-level fields -> the level's column, from the model's hierarchies
// ({ kind: 'column', table, name, fromHierarchy: { name, level } }); unknown levels stay as they are.
export function resolveHierarchies(report, model) {
  const hier = new Map();
  for (const t of model?.tables || []) for (const h of t.hierarchies || []) for (const l of h.levels || []) hier.set(`${t.name}|${h.name}|${l.name}`, l.column);
  const fix = (f) => {
    if (!f || f.kind !== 'hierarchy') return f;
    const column = hier.get(`${f.table}|${f.name}|${f.level}`);
    return column ? { kind: 'column', table: f.table, name: column, fromHierarchy: { name: f.name, level: f.level } } : f;
  };
  for (const p of report?.pages || []) {
    for (const v of p.visuals || []) {
      for (const [role, fs] of Object.entries(v.roles || {})) v.roles[role] = fs.map(fix);
      v.sort = (v.sort || []).map((s) => ({ ...s, field: fix(s.field) }));
      v.filters = (v.filters || []).map((fl) => ({ ...fl, field: fix(fl.field) }));
    }
    p.filters = (p.filters || []).map((fl) => ({ ...fl, field: fix(fl.field) }));
  }
  return report;
}

const titleOf = (objs) => {
  const v = objs?.title?.[0]?.properties?.text?.expr?.Literal?.Value;
  return v ? literal(v) : undefined;
};

// PBIR parts map { 'definition/pages/...': text }
export function readPbirParts(parts) {
  const get = (k) => (parts[k] ? JSON.parse(parts[k]) : null);
  const meta = get('definition/pages/pages.json');
  const pageIds = meta?.pageOrder || [...new Set(Object.keys(parts).map((k) => /^definition\/pages\/([^/]+)\/page\.json$/.exec(k)?.[1]).filter(Boolean))];
  const pages = [];
  for (const id of pageIds) {
    const pg = get(`definition/pages/${id}/page.json`);
    if (!pg) continue;
    const visuals = [];
    for (const k of Object.keys(parts).filter((x) => x.startsWith(`definition/pages/${id}/visuals/`) && x.endsWith('/visual.json'))) {
      const v = JSON.parse(parts[k]);
      const vis = v.visual || {};
      const roles = {};
      for (const [role, st] of Object.entries(vis.query?.queryState || {})) roles[role] = (st.projections || []).map((p) => fieldOf(p.field)).filter(Boolean);
      const sort = (vis.query?.sortDefinition?.sort || []).map((s) => ({ field: fieldOf(s.field), desc: s.direction === 'Descending' })).filter((s) => s.field);
      visuals.push({
        id: v.name, type: vis.visualType, x: v.position?.x || 0, y: v.position?.y || 0, w: v.position?.width || 0, h: v.position?.height || 0,
        title: titleOf(vis.visualContainerObjects) || titleOf(vis.vcObjects), roles, sort,
        filters: (v.filterConfig?.filters || []).map((f) => filterOf(f)).filter(Boolean),
        text: vis.visualType === 'textbox' ? (vis.objects?.general?.[0]?.properties?.paragraphs || []).map((p) => (p.textRuns || []).map((r) => r.value).join('')).join('\n') : undefined,
      });
    }
    pages.push({ id, name: pg.displayName || id, width: pg.width || 1280, height: pg.height || 720, visuals, filters: (pg.filterConfig?.filters || []).map((f) => filterOf(f)).filter(Boolean) });
  }
  return { pages };
}

// legacy report.json / Report/Layout
export function readLegacyLayout(layout) {
  const L = typeof layout === 'string' ? JSON.parse(layout) : layout;
  const pages = [];
  for (const s of L.sections || []) {
    const visuals = [];
    for (const c of s.visualContainers || []) {
      let cfg; try { cfg = JSON.parse(c.config || '{}'); } catch { continue; }
      const sv = cfg.singleVisual;
      if (!sv) continue;
      const q = sv.prototypeQuery || {};
      const aliases = Object.fromEntries((q.From || []).map((f) => [f.Name, f.Entity]));
      const byName = Object.fromEntries((q.Select || []).map((sel) => [sel.Name, fieldOf(sel, aliases)]));
      const roles = {};
      for (const [role, ps] of Object.entries(sv.projections || {})) roles[role] = ps.map((p) => byName[p.queryRef]).filter(Boolean);
      let filters = [];
      try { filters = JSON.parse(c.filters || '[]').map((f) => filterOf(f, aliases)).filter(Boolean); } catch { /* ignore */ }
      visuals.push({
        id: cfg.name || `v${visuals.length}`, type: sv.visualType, x: c.x || 0, y: c.y || 0, w: c.width || 0, h: c.height || 0,
        title: titleOf(sv.vcObjects), roles, sort: [], filters,
        text: sv.visualType === 'textbox' ? (sv.objects?.general?.[0]?.properties?.paragraphs || []).map((p) => (p.textRuns || []).map((r) => r.value).join('')).join('\n') : undefined,
      });
    }
    pages.push({ id: s.name, name: s.displayName || s.name, width: s.width || 1280, height: s.height || 720, visuals, filters: [] });
  }
  return { pages };
}

function readReportDir(dir) {
  const def = path.join(dir, 'definition');
  if (fs.existsSync(path.join(def, 'pages'))) {
    const files = walkFiles(dir);
    return readPbirParts(Object.fromEntries(Object.entries(files).filter(([k]) => k.startsWith('definition/')).map(([k, p]) => [k, readUtf(p)])));
  }
  if (fs.existsSync(path.join(dir, 'report.json'))) return readLegacyLayout(readUtf(path.join(dir, 'report.json')));
  throw new Error(`${dir}: no PBIR definition/pages or report.json`);
}

function semanticModelOfReport(reportDir) {
  const pbir = path.join(reportDir, 'definition.pbir');
  if (!fs.existsSync(pbir)) return null;
  const ref = JSON.parse(readUtf(pbir)).datasetReference?.byPath?.path;
  return ref ? path.resolve(reportDir, ref) : null;
}

// ------------------------------------------------------------------ entry

export function readPowerBi(input, { model: modelPath, report: reportPath } = {}) {
  const notes = [];
  let model = null; let report = null; let name;
  const p = input && path.resolve(input);
  const stat = p && fs.existsSync(p) ? fs.statSync(p) : null;
  if (p && !stat) throw new Error(`${input} not found`);

  if (stat?.isDirectory()) {
    const kids = fs.readdirSync(p);
    const sm = kids.find((k) => /\.SemanticModel$/i.test(k));
    const rp = kids.find((k) => /\.Report$/i.test(k));
    if (/\.SemanticModel$/i.test(p)) model = readSemanticModelDir(p);
    else if (/\.Report$/i.test(p)) { report = readReportDir(p); const smp = semanticModelOfReport(p); if (smp && fs.existsSync(smp)) model = readSemanticModelDir(smp); }
    else if (sm || rp) {
      if (rp) { report = readReportDir(path.join(p, rp)); const smp = semanticModelOfReport(path.join(p, rp)); if (smp && fs.existsSync(smp)) model = readSemanticModelDir(smp); }
      if (!model && sm) model = readSemanticModelDir(path.join(p, sm));
      name = (rp || sm).replace(/\.(Report|SemanticModel)$/i, '');
    } else {
      // Power BI extraction folder (model.bim + report-bundle.json)
      const bim = kids.find((k) => /\.bim$/i.test(k)) || (kids.includes('model.json') ? 'model.json' : null);
      if (bim) model = normalizeTmsl(JSON.parse(readUtf(path.join(p, bim))));
      if (kids.includes('report-bundle.json')) report = readPbirParts(JSON.parse(readUtf(path.join(p, 'report-bundle.json'))));
      else if (kids.includes('report.json')) report = readLegacyLayout(readUtf(path.join(p, 'report.json')));
      if (!model && !report) throw new Error(`${input}: not a PBIP folder, .SemanticModel/.Report folder, or extraction folder (model.bim + report-bundle.json)`);
    }
  } else if (stat) {
    const buf = fs.readFileSync(p);
    if (/\.bim$/i.test(p) || (!isZip(buf) && /^\s*\{/.test(decode(buf)))) model = normalizeTmsl(JSON.parse(decode(buf)));
    else if (isZip(buf)) {
      const z = readZip(buf);
      if (z.has('DataModelSchema')) model = normalizeTmsl(JSON.parse(decode(z.get('DataModelSchema')())));
      else if (z.has('DataModel')) notes.push({ kind: 'input', detail: '.pbix model is binary (VertiPaq) — only the report was read. In Power BI Desktop use File -> Export -> Power BI template (.pbit), or save as a PBIP project, and convert that' });
      if (z.has('Report/Layout')) report = readLegacyLayout(decode(z.get('Report/Layout')()));
    } else throw new Error(`${input}: unrecognized file (expected .bim, .pbit, .pbix)`);
    name = path.basename(p).replace(/\.(bim|pbit|pbix|json)$/i, '');
  }
  if (modelPath) model = normalizeTmsl(JSON.parse(readUtf(modelPath)));
  if (reportPath) {
    const rs = fs.statSync(reportPath);
    report = rs.isDirectory() ? readReportDir(reportPath) : /report-bundle/i.test(reportPath) ? readPbirParts(JSON.parse(readUtf(reportPath))) : readLegacyLayout(readUtf(reportPath));
  }
  if (!model) throw new Error('no semantic model found (need model.bim, TMDL, .pbit or a PBIP folder)');
  return { name: name || model.name || 'Power BI Migration', model, report: resolveHierarchies(report || { pages: [] }, model), notes };
}

export function fromFabricParts({ modelParts, reportParts, name }) {
  const model = modelParts['model.bim'] ? normalizeTmsl(JSON.parse(modelParts['model.bim'])) : { name, ...parseTmdl(Object.fromEntries(Object.entries(modelParts).filter(([k]) => k.startsWith('definition/')).map(([k, v]) => [k.slice('definition/'.length), v]))) };
  const report = reportParts ? (reportParts['report.json'] ? readLegacyLayout(reportParts['report.json']) : readPbirParts(reportParts)) : { pages: [] };
  return { name, model, report, notes: [] };
}
