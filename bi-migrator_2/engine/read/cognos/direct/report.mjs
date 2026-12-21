// A Cognos report specification (report XML) -> pages, visuals, filters and parameters in the Reader (core.mjs).
//
//   queries     each data item is lowered once, against the model the Reader holds (a data module / FM package
//               read from the same upload); with no model, the tables and columns are inferred from the item
//               paths [namespace].[query subject].[item] and that is reported as a gap
//   data items  aggregate total|average|... -> a metric; none -> a dimension (column or calculated field);
//               automatic / calculated -> the operands are summarised first (Cognos auto-aggregation)
//   layout      list -> table, crosstab -> pivot, singleton -> KPI, vizControl / v2_* charts -> charts,
//               prompts -> parameters, detail / summary filters -> visual filters (Rank(..) <= N -> top N)
//   print       page headers / footers, rows per page and pixel layout have no neutral form -> gaps

import path from 'node:path';
import { N, Residue, english, pretty, refsIn, walkN } from '../../../summary/neutral.mjs';
import { parseCognos, ParseError } from './expr.mjs';
import { lowerCognos, fmt, REG_AGG } from './lower.mjs';
import { kids, kid, txt, findAll } from './xml.mjs';
import { lc, hash, slug, capital } from './core.mjs';

const PROMPT = /^(select\w*|textBox|\w+Prompt)$/;
const LEGACY_CHART = /^(v2_\w*[cC]hart|v2_gauge|v2_treemap|v2_map\w*|chart|pieChart|combinationChart|scatterChart|bubbleChart|gaugeChart|mapChart)$/;
const VIS = { line: 'line', area: 'area', clusteredBar: 'bar', bar: 'bar', stackedBar: 'stacked_bar', clusteredColumn: 'column', column: 'column', stackedColumn: 'stacked_column',
  pie: 'pie', donut: 'donut', treemap: 'treemap', tiledmap: 'map_filled', map: 'map_filled', clusteredCombination: 'combo', combination: 'combo', stackedCombination: 'combo',
  scatter: 'scatter', bubble: 'bubble', heatmap: 'heatmap', waterfall: 'waterfall', gauge: 'gauge' };
const DEFAULT_NAME = /^(list|crosstab|singleton|line|pie|map|tree ?map|clustered .*|stacked .*|bar|column|area|combination|chart|repeater|repeater table|scatter|bubble|gauge|donut|heat ?map)\s*\d*$/i;
const KIND_EN = { kpi: 'KPI', column: 'Column chart', bar: 'Bar chart', stacked_column: 'Stacked column chart', stacked_bar: 'Stacked bar chart', line: 'Line chart', area: 'Area chart', combo: 'Combo chart', pie: 'Pie chart', donut: 'Donut chart', table: 'Table', pivot: 'Pivot table', scatter: 'Scatter plot', bubble: 'Bubble chart', treemap: 'Treemap', heatmap: 'Heatmap', map_point: 'Map', map_filled: 'Filled map', gauge: 'Gauge', waterfall: 'Waterfall chart' };
const DATA_TYPE = { 1: 'integer', 2: 'number', 3: 'text' };

export const isReport = (root) => root.children.some((c) => c.name === 'report');

export function readReport(R, root, file) {
  const rep = kid(root, 'report');
  const name = txt(kid(rep, 'reportName')) || path.basename(file).replace(/\.report\.xml$|\.xml$/i, '');
  const report = { name, pages: [] };
  R.reports.push(report);
  const where = `report ${name}`;

  // ------------------------------------------------------------------ queries
  const queries = new Map();
  for (const q of findAll(kid(rep, 'queries'), 'query')) {
    const Q = { name: q.attrs.name, items: new Map(), edges: new Set(), filters: [], memo: new Map(), el: q };
    for (const el of kid(q, 'selection')?.children || []) {
      if (el.name === 'dataItem') {
        const xa = Object.fromEntries(findAll(el, 'XMLAttribute').map((a) => [a.attrs.name, a.attrs.value]));
        Q.items.set(el.attrs.name, { name: el.attrs.name, aggregate: el.attrs.aggregate, label: el.attrs.label, expr: txt(kid(el, 'expression')), usage: xa.RS_dataUsage, dtype: DATA_TYPE[xa.RS_dataType], sort: el.attrs.sort });
      } else if (el.attrs.name) Q.edges.add(el.attrs.name);
    }
    const src = kid(q, 'source');
    const kind = src?.children[0]?.name;
    if (kind && kind !== 'model') Q.unsupported = kind;
    for (const [tag, post] of [['detailFilters', false], ['summaryFilters', true]]) {
      for (const f of kids(kid(q, tag))) {
        const text = filterText(f);
        Q.filters.push({ text, use: f.attrs.use || 'required', post: post || f.attrs.postAutoAggregation === 'true' });
      }
    }
    if (kid(q, 'slicer')) R.gap(`query:${name}/${Q.name}`, `${where}: query ${Q.name} has a dimensional slicer; not converted.`, 'degraded');
    queries.set(Q.name, Q);
  }
  const stores = new Map(findAll(kid(rep, 'reportDataStores'), 'reportDataStore').map((s) => {
    const lq = findAll(s, 'dsV5ListQuery')[0];
    return [s.attrs.name, { query: lq?.attrs.refQuery, items: findAll(s, 'dsV5DataItem').map((d) => d.attrs.refDataItem) }];
  }));

  // ------------------------------------------------------------------ model references
  const lookupModel = (parts, hint) => {
    if (parts.length < 2) throw new Residue(`[${parts[0]}] is not a data item of the query`);
    const leaf = parts[parts.length - 1];
    const s = R.findSubject(parts[parts.length - 2], parts[parts.length - 3]);
    if (s?.table) {
      const e = s.items.get(lc(leaf)) || s.phys?.get(lc(leaf));
      if (e) return R.res(e);
      if (!s.inferred) throw new Residue(`${parts.map((p) => `[${p}]`).join('.')} is not in the model`);
    }
    const mi = R.moduleItems?.get(lc(leaf));
    if (mi && R.models.some((m) => lc(m.id) === lc(parts[parts.length - 2]))) return R.res(mi);
    if (R.fmItem) { try { return R.res(R.fmItem(parts)); } catch (e) { if (!(e instanceof Residue)) throw e; } }
    if (R.models.length && !s) R.note(`${where}: ${parts.map((p) => `[${p}]`).join('.')} is not in the model that came with the report; its table is inferred from the path.`);
    return R.res(R.inferColumn(parts[parts.length - 2], leaf, hint));
  };
  const resolveRef = (Q, n, hint) => {
    if (n.t === 'item') {
      if (Q.items.has(n.name)) return resolveItem(Q, n.name);
      if (Q.edges.has(n.name)) throw new Residue(`[${n.name}] is a crosstab / list total`);
      throw new Residue(`[${n.name}] is not a data item of query ${Q.name}`);
    }
    if (n.t === 'path' && !n.bare) return lookupModel(n.parts, hint);
    throw new Residue(`${n.name || n.parts.join('.')} is not a qualified reference`);
  };
  const queryDims = (Q, except) => {
    const out = [];
    for (const it of Q.items.values()) {
      if (it.name === except || lc(it.aggregate) !== 'none' || it.busy || (Q.shown?.size && !Q.shown.has(it.name))) continue;
      try { const r = resolveItem(Q, it.name); if (r.kind === 'col' && !out.includes(r.ref)) out.push(r.ref); } catch (e) { if (!(e instanceof Residue)) throw e; }
    }
    return out;
  };
  function resolveItem(Q, itemName) {
    if (Q.memo.has(itemName)) return Q.memo.get(itemName);
    const it = Q.items.get(itemName);
    if (!it) throw new Residue(`no data item ${itemName} in query ${Q.name}`);
    if (it.busy) throw new Residue(`data item ${itemName} refers to itself`);
    it.busy = true;
    let res;
    const source = it.expr;
    const sref = `${name}/${Q.name}.${it.name}`;
    try {
      const agg = lc(it.aggregate || 'automatic');
      const explicit = REG_AGG[it.aggregate] || REG_AGG[agg];
      const hint = explicit ? { fact: true, agg: explicit, type: it.dtype } : agg === 'none' ? { fact: false, type: it.dtype } : { fact: it.usage !== '1', agg: null, type: it.dtype };
      const cx = R.context({ label: it.name, resolve: (n) => resolveRef(Q, n, hint), auto: !explicit && agg !== 'none', dims: () => queryDims(Q, it.name), source });
      if (explicit) cx.forceAgg = explicit;
      try {
        if (Q.unsupported) throw new Residue(`query ${Q.name} is built from ${Q.unsupported}, not from the model`);
        const low = R.lowerText(it.expr, cx);
        if (low.measure) {
          const f = low.formula;
          if (!low.formulaText && f.t === 'ref' && f.name.startsWith('metric:') && !cx.created.length) res = { kind: 'metric', name: f.name.slice(7) };
          else res = { kind: 'metric', name: R.addMetric({ name: it.name, low, cx, source, source_ref: sref }) };
        } else {
          const f = low.formula;
          if (f.t === 'ref' && !f.name.includes(':')) res = { kind: 'col', ref: f.name, type: low.type || 'text', table: f.name.split('.')[0] };
          else {
            const tables = [...new Set(refsIn(f).filter((r) => !r.includes(':')).map((r) => R.tableOfRef(r)?.name).filter(Boolean))];
            if (tables.length !== 1) throw new Residue(tables.length ? 'a row-level expression across several tables' : 'an expression that reads no table');
            const fname = R.addField({ table: tables[0], name: it.name, low, cx, source, source_ref: sref });
            res = { kind: 'col', ref: `${tables[0]}.${fname}`, type: low.type || 'text', table: tables[0] };
          }
        }
      } catch (e) {
        if (!(e instanceof Residue)) throw e;
        for (const h of cx.created) { const i = R.metrics.findIndex((m) => m.name === h); if (i >= 0) R.metrics.splice(i, 1); }
        res = R.unresolved({ kind: 'metric', name: it.name, source, source_ref: sref, reason: e.message });
        for (const p of cx.params) { const x = R.params.get(lc(p)); if (x && !x.used_by.includes(res.name)) x.used_by.push(res.name); }
      }
    } finally { it.busy = false; }
    Q.memo.set(itemName, res);
    return res;
  }

  // ------------------------------------------------------------------ prompts -> parameters
  const layouts = kid(rep, 'layouts');
  // the items each query shows somewhere (a running total / rank runs along the shown dimensions only)
  for (const el of allElements(layouts)) {
    const Q = queries.get(el.attrs.refQuery);
    if (Q && !PROMPT.test(el.name)) for (const x of allElements(el)) if (x.attrs.refDataItem) (Q.shown ||= new Set()).add(x.attrs.refDataItem);
    if (el.name === 'vcDataSet' && stores.has(el.attrs.refDataStore)) { const st = stores.get(el.attrs.refDataStore); const SQ = queries.get(st.query); if (SQ) for (const i of st.items) (SQ.shown ||= new Set()).add(i); }
  }
  for (const el of allElements(layouts)) {
    if (!PROMPT.test(el.name) || !el.attrs.parameter) continue;
    const p = R.param(el.attrs.parameter);
    const options = findAll(el, 'selectOption').map((o) => o.attrs.useValue).filter((v) => v !== undefined);
    const def = txt(findAll(el, 'defaultSimpleSelection')[0]);
    if (options.length) p.allowed = { kind: 'list', values: options };
    if (def !== '' && p.default === undefined) p.default = def;
    if (/date/i.test(el.name)) p.type ||= 'date';
    if (options.length && options.every((o) => /^-?\d+(\.\d+)?$/.test(o))) p.type ||= 'number';
    p.prompt = el.name;
    p.multi = el.attrs.multiSelect === 'true';
    p.english = `Prompt ${el.attrs.name || el.attrs.parameter} (${el.name}${p.multi ? ', several values' : ''})${options.length ? `: one of ${options.slice(0, 8).join(', ')}` : el.attrs.refQuery ? `: values from query ${el.attrs.refQuery}` : ''}${def ? `; ${def} by default` : ''}${el.attrs.required === 'false' ? '; optional' : ''}.`;
  }
  for (const pp of kids(kid(layouts && kid(layouts, 'layout'), 'promptPages'), 'page')) R.gap(`page:${name}/${pp.attrs.name}`, `${where}: prompt page ${pp.attrs.name} is not a page of its own here; its prompts are parameters.`, 'cosmetic');

  // ------------------------------------------------------------------ filters of a query
  const rowItem = (Q, n, hint) => {
    if (n.t !== 'item') return resolveRef(Q, n, hint);
    const r = resolveItem(Q, n.name);
    if (r.kind === 'col') return r;
    // a detail filter on a summarised item filters the rows it summarises
    const it = Q.items.get(n.name);
    let ast; try { ast = parseCognos(it.expr); } catch { ast = null; }
    if (ast?.t === 'path' && !ast.bare) { const c = lookupModel(ast.parts, {}); if (c.kind === 'col') return { ...c, fact: false }; }
    throw new Residue(`a detail filter on the summary [${n.name}]`);
  };
  const rankArg = (Q, n) => {
    if (n.t !== 'item' || !Q.items.has(n.name)) return null;
    let a; try { a = parseCognos(Q.items.get(n.name).expr); } catch { return null; }
    while (a.t === 'paren') a = a.e;
    return a.t === 'call' && a.name === 'rank' && !a.scope && a.dir !== 'asc' && a.args.length === 1 ? a.args[0] : null;
  };
  function queryFilters(Q) {
    if (Q.lowered) return Q.lowered;
    Q.lowered = [];
    for (const f of Q.filters) {
      if (f.use === 'prohibited' || !f.text) continue;
      try {
        let ast;
        try { ast = parseCognos(f.text); } catch (e) { if (e instanceof ParseError) throw new Residue(`it doesn't parse (${e.message})`); throw e; }
        while (ast.t === 'paren') ast = ast.e;
        // Rank(x) <= N: the top N
        if (ast.t === 'bin' && ['<', '<='].includes(ast.op) && ast.r.t === 'num') {
          const arg = rankArg(Q, ast.l);
          if (arg) {
            const by = arg.t === 'item' ? resolveItem(Q, arg.name) : null;
            if (by?.kind !== 'metric' || by.unresolved) throw new Residue(`a rank on ${arg.name || 'an expression'}`);
            Q.lowered.push({ topN: { n: ast.op === '<' ? ast.r.v - 1 : ast.r.v, by: `metric:${by.name}` }, text: f.text });
            continue;
          }
        }
        const cx = R.context({ label: `filter of ${Q.name}`, resolve: (n) => (f.post ? resolveRef(Q, n, {}) : rowItem(Q, n, {})), auto: f.post, dims: () => queryDims(Q), source: f.text });
        const low = lowerCognos(ast, cx);
        if (!f.post && low.measure) throw new Residue('a detail filter on a summary');
        let node = low.node;
        const params = [...cx.params];
        for (const p of params) inferParamType(R, p, node);
        if (f.use === 'optional' && params.length) node = N.bin('OR', params.map((p) => N.isnull(N.ref(`param:${p}`))).reduce((a, b) => N.bin('OR', a, b)), node);
        const refs = refsIn(low.node).filter((r) => !r.startsWith('param:'));
        const field = refs.find((r) => !r.includes(':')) || refs[0];
        if (!field) throw new Residue('a filter that reads no field');
        Q.lowered.push({ condition: fmt(node), field, params, english: `Only where ${english(low.node)}${f.use === 'optional' && params.length ? ` (when ${params.join(', ')} ${params.length > 1 ? 'are' : 'is'} answered)` : ''}${f.post ? ', after summarising' : ''}.`, text: f.text });
      } catch (e) {
        if (!(e instanceof Residue)) throw e;
        Q.lowered.push({ gap: `filter ${f.text} of query ${Q.name} not converted: ${e.message}` });
      }
    }
    return Q.lowered;
  }

  // ------------------------------------------------------------------ layout
  const decoGaps = new Set();
  let printNoted = false;
  const pages = kids(kid(kid(layouts, 'layout'), 'reportPages'), 'page');
  for (const pg of pages) {
    const pname = pg.attrs.name || `Page ${pages.indexOf(pg) + 1}`;
    const page = { id: `p-${slug(name)}-${slug(pname)}-${hash(name, pname)}`, name: pname, english: '', visuals: [], source_ref: `${name}/${pname}` };
    const deco = { html: 0, custom: 0, footers: 0 };
    const found = [];
    const walk = (el) => {
      for (const c of el.children) {
        if (c.name === 'noDataHandler' || c.name === 'style') continue;
        if (['list', 'crosstab', 'singleton', 'vizControl', 'repeater', 'repeaterTable'].includes(c.name) || LEGACY_CHART.test(c.name)) { found.push(c); continue; }
        if (c.name === 'HTMLItem') deco.html++;
        else if (c.name === 'customControl') deco.custom++;
        else if (c.name === 'reportDrill') {
          const target = findAll(c, 'reportPath')[0]?.attrs.path || '';
          const to = /@name='([^']+)'\]$/.exec(target)?.[1] || target;
          R.interactions.push({ kind: 'drill_through', from: page.id, to, english: `${c.attrs.name || 'Drill-through'}: opens the report "${to}"${findAll(c, 'parameterContext').length ? ` passing ${[...new Set(findAll(c, 'parameterContext').map((x) => x.attrs.parameter))].join(', ')}` : ''}.` });
        } else if (c.name === 'hyperlink') {
          const url = txt(findAll(c, 'staticValue')[0]);
          if (url) R.interactions.push({ kind: 'url', from: page.id, english: `Link to ${url}.` });
          continue;
        }
        walk(c);
      }
    };
    walk(pg);
    if ((kid(pg, 'pageHeader') || kid(pg, 'pageFooter') || findAll(pg, 'list').some((l) => l.attrs.rowsPerPage)) && !printNoted) {
      printNoted = true;
      R.gap(`print:${name}`, `${where}: page headers / footers and rows per page are print layout; they have no neutral form and are not carried.`, 'cosmetic', 'Recreate the header / footer text in the target if the report is printed.');
    }
    let idx = 0;
    for (const el of found) {
      const v = visualOf(el, page, idx++);
      if (v) page.visuals.push(v);
    }
    if (deco.html || deco.custom) decoGaps.add(`${pname}: ${[deco.html ? `${deco.html} HTML item(s)` : '', deco.custom ? `${deco.custom} custom JavaScript control(s)` : ''].filter(Boolean).join(' and ')}`);
    if (!page.visuals.length) { R.gap(`page:${name}/${pname}`, `${where}: page ${pname} shows no data (text, images, links only); not migrated.`, 'cosmetic'); continue; }
    place(page.visuals);
    const titled = page.visuals.map((v) => v.title).filter(Boolean);
    page.english = `${page.visuals.length} visual(s): ${titled.slice(0, 6).join(', ')}${titled.length > 6 ? ', …' : ''}.`;
    report.pages.push(page);
    R.pages.push(page);
  }
  if (decoGaps.size) R.gap(`decoration:${name}`, `${where}: ${[...decoGaps].join('; ')} are not migrated (HTML / JavaScript has no neutral form).`, 'cosmetic');
  if (findAll(rep, 'namedConditionalStyles').length || findAll(layouts, 'conditionalStyles').length) R.gap(`styles:${name}`, `${where}: conditional styles (colouring cells by value) are not carried.`, 'cosmetic', 'Recreate them as conditional formatting in the target.');
  if (findAll(layouts, 'conditionalRender').length) R.gap(`render:${name}`, `${where}: conditional rendering (showing a block only when a variable holds) is not carried.`, 'cosmetic');

  // ------------------------------------------------------------------ one data container -> a visual
  function visualOf(el, page, idx) {
    const label = el.attrs.name || el.name;
    const notes = [];
    const note = (t, sev = 'cosmetic') => notes.push([t, sev]);
    const flush = (vid) => { for (const [t, sev] of notes) R.gap(`visual:${vid}`, `${page.name} / ${label}: ${t}`, sev); };
    const bindIn = (Q, itemName) => {
      if (!Q.items.has(itemName)) { if (Q.edges.has(itemName) || /^(total|summary|average|count|minimum|maximum)\(/i.test(itemName)) note('totals / summary rows are not carried as separate items.'); else note(`data item ${itemName} is not in query ${Q.name}.`, 'degraded'); return null; }
      const r = resolveItem(Q, itemName);
      if (r.unresolved) note(`${itemName} is not converted (placeholder until it is).`, 'degraded');
      return r.kind === 'metric' ? { role: 'meas', ref: `metric:${r.name}`, item: itemName } : { role: 'dim', ref: r.ref, item: itemName };
    };
    const uniq = (bs) => { const out = []; for (const b of bs) if (b && !out.some((x) => x.ref === b.ref)) out.push(b); return out; };
    const R_ = (bs) => bs.map((b) => b.ref);
    let Q = queries.get(el.attrs.refQuery);
    const fields = {}; const format = {}; let kind; let sort = [];
    if (el.name === 'list' || el.name === 'repeater' || el.name === 'repeaterTable') {
      if (!Q) { note(`it reads query ${el.attrs.refQuery || '(none)'}, which isn't in the report; not migrated.`, 'degraded'); flush(`${page.id}/${label}`); return null; }
      const cols = el.name === 'list' ? kids(kid(el, 'listColumns'), 'listColumn').map((c) => findAll(kid(c, 'listColumnBody') || c, 'dataItemValue')[0]?.attrs.refDataItem).filter(Boolean) : findAll(el, 'dataItemValue').map((d) => d.attrs.refDataItem);
      const bs = uniq(cols.map((c) => bindIn(Q, c)));
      kind = 'table'; fields.values = R_(bs);
      if (el.name !== 'list') note('a repeater is shown as a table.');
      if (findAll(el, 'listGroup').length) note('grouped rows (list groups / section headers) are shown as a flat table.');
      sort = findAll(el, 'sortItem').map((s) => ({ b: bs.find((b) => b.item === s.attrs.refDataItem), dir: s.attrs.sortOrder })).filter((x) => x.b).map((x) => ({ by: x.b.ref, direction: x.dir === 'descending' ? 'desc' : 'asc' }));
    } else if (el.name === 'crosstab') {
      if (!Q) { note(`it reads query ${el.attrs.refQuery || '(none)'}, which isn't in the report; not migrated.`, 'degraded'); flush(`${page.id}/${label}`); return null; }
      const members = (edge) => findAll(kid(el, edge), 'crosstabNodeMember').map((m) => m.attrs.refDataItem).filter((x) => { if (Q.edges.has(x)) { note('row / column totals are not carried (most targets add them by default).'); return false; } return true; });
      const rows = uniq(members('crosstabRows').map((x) => bindIn(Q, x))); const cols = uniq(members('crosstabColumns').map((x) => bindIn(Q, x)));
      let values = [...rows, ...cols].filter((b) => b.role === 'meas');
      if (el.attrs.defaultMeasure) values.push(bindIn(Q, el.attrs.defaultMeasure));
      if (!values.length) values = [...Q.items.keys()].filter((k) => !rows.concat(cols).some((b) => b.item === k) && lc(Q.items.get(k).aggregate) !== 'none').map((k) => { try { return resolveItem(Q, k).kind === 'metric' ? bindIn(Q, k) : null; } catch (e) { if (e instanceof Residue) return null; throw e; } });
      kind = 'pivot'; fields.rows = R_(rows.filter((b) => b.role === 'dim')); fields.columns = R_(cols.filter((b) => b.role === 'dim')); fields.values = R_(uniq(values));
    } else if (el.name === 'singleton') {
      if (!Q) { note(`it reads query ${el.attrs.refQuery || '(none)'}, which isn't in the report; not migrated.`, 'degraded'); flush(`${page.id}/${label}`); return null; }
      const bs = uniq(findAll(el, 'dataItemValue').map((d) => bindIn(Q, d.attrs.refDataItem)));
      kind = bs.some((b) => b.role === 'meas') && bs.every((b) => b.role === 'meas') ? 'kpi' : 'table'; fields.values = R_(bs);
    } else if (el.name === 'vizControl') {
      const type = String(el.attrs.type || '').replace(/^com\.ibm\.vis\./, '');
      kind = VIS[type];
      if (!kind) { kind = 'table'; note(`a ${type} visualization is shown as a table.`, 'degraded'); }
      const sets = findAll(el, 'vcDataSet').filter((d) => d.attrs.refDataStore && stores.has(d.attrs.refDataStore));
      if (!sets.length) { note('it has no data set; not migrated.', 'degraded'); flush(`${page.id}/${label}`); return null; }
      const slots = new Map(); const sorts = [];
      for (const ds of sets) {
        const st = stores.get(ds.attrs.refDataStore);
        const SQ = queries.get(st.query);
        if (!SQ) continue;
        Q ||= SQ;
        if (SQ !== Q) note(`its data sets read two queries (${Q.name}, ${SQ.name}); the filters of ${Q.name} are used.`);
        if (kind === 'map_filled' && /point|latlong/.test(ds.attrs.idDataSet)) { note('the map\'s point layer is not carried (the region layer is).'); continue; }
        for (const sd of kids(kid(ds, 'vcSlots'), 'vcSlotData')) {
          for (const c of findAll(sd, 'vcSlotDsColumn')) {
            const b = bindIn(SQ, c.attrs.refDsColumn);
            if (!b) continue;
            const key = sd.attrs.idSlot;
            if (!slots.has(key)) slots.set(key, []);
            slots.get(key).push(b);
            if (c.attrs.dsSort) sorts.push({ by: b.ref, direction: c.attrs.dsSort === 'descending' ? 'desc' : 'asc' });
          }
        }
      }
      const S = (re) => uniq([...slots.entries()].filter(([k]) => re.test(k)).flatMap(([, v]) => v));
      const cats = S(/^(categories|locations|x)$/).filter((b) => b.role === 'dim');
      const series = S(/^(series|color|columnColor|lineColor|pointColor)$/).filter((b) => b.role === 'dim');
      const meas = (re) => S(re).filter((b) => b.role === 'meas');
      if (kind === 'combo') {
        const colM = meas(/^columnValue$/); const lineM = meas(/^lineValue$/);
        fields.x = R_(cats); fields.y = R_([...colM, ...lineM]); format.measure_series = [...colM.map(() => 'bar'), ...lineM.map(() => 'line')];
      } else if (kind === 'treemap') {
        fields.x = R_(cats.slice(0, 1)); if (cats.length > 1) fields.detail = R_(cats.slice(1)); fields.y = R_(meas(/^(size|values)$/).slice(0, 1));
        const cm = meas(/^color$/); if (cm.length) fields.color = R_(cm.slice(0, 1));
      } else if (kind === 'map_filled') {
        fields.x = R_(cats.slice(0, 1)); fields.y = R_(meas(/^(locationColor|locationHeight|values)$/).slice(0, 1));
      } else if (kind === 'scatter' || kind === 'bubble') {
        const m = meas(/.*/); fields.x = R_(m.slice(0, 1)); fields.y = R_(m.slice(1, 2)); if (kind === 'bubble' && m[2]) fields.size = R_([m[2]]);
        fields.detail = R_(uniq([...cats, ...series]));
      } else if (kind === 'table') {
        fields.values = R_(uniq([...slots.values()].flat()));
      } else {
        fields.x = R_(cats); fields.y = R_(meas(/^(values|size|y|value)$/));
        if (['pie', 'donut', 'gauge'].includes(kind)) fields.y = fields.y.slice(0, 1);
        else if (series.length) fields.color = R_(series.slice(0, 1));
      }
      sort = sorts;
    } else {
      // a legacy (v2_ / pre-11) chart: dimensions on the category axis, measures as values
      kind = /pie/i.test(el.name) ? 'pie' : /scatter/i.test(el.name) ? 'scatter' : /bubble/i.test(el.name) ? 'bubble' : /gauge/i.test(el.name) ? 'gauge' : /map/i.test(el.name) ? 'map_filled' : /treemap/i.test(el.name) ? 'treemap' : null;
      if (!kind) {
        const bars = findAll(el, 'v2_bar').length + findAll(el, 'bar').length; const lines = findAll(el, 'v2_line').length + findAll(el, 'line').length; const areas = findAll(el, 'v2_area').length + findAll(el, 'area').length;
        kind = (bars ? 1 : 0) + (lines ? 1 : 0) + (areas ? 1 : 0) > 1 ? 'combo' : lines ? 'line' : areas ? 'area' : 'column';
      }
      if (!Q) { note(`it reads query ${el.attrs.refQuery || '(none)'}, which isn't in the report; not migrated.`, 'degraded'); flush(`${page.id}/${label}`); return null; }
      const bs = uniq([...findAll(el, 'chartNodeMember'), ...findAll(el, 'defaultChartMeasure'), ...findAll(el, 'defaultMeasure')].map((m) => m.attrs.refDataItem).filter(Boolean).map((x) => bindIn(Q, x)));
      const dims = bs.filter((b) => b.role === 'dim'); const ms = bs.filter((b) => b.role === 'meas');
      if (kind === 'scatter' || kind === 'bubble') { fields.x = R_(ms.slice(0, 1)); fields.y = R_(ms.slice(1, 2)); fields.detail = R_(dims); }
      else { fields.x = R_(dims.slice(0, 1)); fields.y = R_(['pie', 'gauge', 'treemap', 'map_filled'].includes(kind) ? ms.slice(0, 1) : ms); if (dims[1] && !['pie', 'map_filled'].includes(kind)) fields.color = R_(dims.slice(1, 2)); }
      if (kind === 'combo') { format.measure_series = ms.map((_, i) => (i === 0 ? 'bar' : 'line')); note('a legacy combination chart: the first measure is drawn as bars, the others as lines.'); }
      note(`a legacy ${el.name} chart, read from its chart nodes.`);
    }
    for (const k of Object.keys(fields)) if (!fields[k]?.length) delete fields[k];
    if (['column', 'bar', 'stacked_column', 'stacked_bar', 'line', 'area', 'pie', 'donut', 'treemap', 'combo', 'map_filled', 'gauge', 'waterfall', 'heatmap'].includes(kind) && !fields.y) {
      const all = [...(fields.x || []), ...(fields.color || []), ...(fields.detail || [])];
      for (const k of Object.keys(fields)) delete fields[k];
      if (all.length) { fields.values = all; kind = 'table'; note('the chart has no converted measure; shown as a table.', 'degraded'); }
    }
    if (!Object.keys(fields).length) { note('no field could be bound; not migrated.', 'degraded'); flush(`${page.id}/${label}`); return null; }
    const all = Object.values(fields).flat();
    const ms = [...new Set(all.filter((r) => r.startsWith('metric:')))].map((r) => `"${r.slice(7)}"`);
    const ds = [...new Set(all.filter((r) => !r.startsWith('metric:')))].map((r) => pretty(r.split('.').slice(1).join('.')));
    const english_ = `${KIND_EN[kind] || kind}${ms.length ? ` of ${ms.join(', ')}` : ''}${ds.length ? ` by ${ds.join(' and ')}` : ''}.`;
    const title = DEFAULT_NAME.test(label) || label === el.name ? `${ms.map((m) => m.slice(1, -1)).join(', ') || ds.join(', ')}${ms.length && ds.length ? ` by ${ds.join(', ')}` : ''}` : label;
    const id = `v-${slug(page.name)}-${slug(label)}-${hash(page.id, label, idx)}`;
    const v = { id, title, kind, english: english_, fields, source_ref: `${name}/${page.name}/${label}` };
    if (Object.keys(format).length) v.format = format;
    if (sort.length) v.sort = sort;
    // the query's filters
    const own = [];
    if (Q) {
      if (Q.unsupported) note(`query ${Q.name} is built from ${Q.unsupported} (not from the model); not converted.`, 'degraded');
      for (const f of queryFilters(Q)) {
        if (f.gap) { note(`${f.gap}.`, 'degraded'); continue; }
        if (f.topN) {
          const dim = (fields.x || fields.rows || fields.values || []).find((r) => !r.startsWith('metric:'));
          if (!dim) { note(`top ${f.topN.n} (${f.text}) has no dimension to rank; not converted.`, 'degraded'); continue; }
          v.top_n = { n: f.topN.n, by: f.topN.by, field: dim };
          v.sort ||= [{ by: f.topN.by, direction: 'desc' }];
          R.note(`${page.name} / ${v.title}: Cognos's ${f.text} is a top ${f.topN.n} by ${f.topN.by.slice(7)}; ties at the cut-off may be counted differently by the target.`);
          continue;
        }
        const fid = `f-${slug(label)}-${hash(id, f.text)}`;
        own.push({ id: fid, scope: 'visual', applies_to: [id], field: f.field, english: f.english, condition: f.condition, control: { kind: 'none' }, source_ref: `${name}/${Q.name}:${f.text}` });
        for (const p of f.params) { const x = R.params.get(lc(p)); if (x && !x.used_by.includes(fid)) x.used_by.push(fid); }
      }
    }
    if (own.length) { v.filters = own.map((f) => f.id); R.filters.push(...own); }
    flush(id);
    const mets = all.filter((r) => r.startsWith('metric:')).map((r) => r.slice(7)).filter((m) => R.metrics.find((x) => x.name === m)?.formula);
    const by = [...new Set(['x', 'rows', 'columns', 'color', 'detail'].flatMap((k) => fields[k] || []).filter((r) => !r.startsWith('metric:')))];
    const conds = own.map((f) => f.condition).filter((c) => !c.includes('${param:'));
    if (mets.length) R.parity.push({ id: `pc-${slug(id)}`, english: `${v.title}: ${mets.join(', ')}${by.length ? ` by ${by.map((d) => pretty(d.split('.').slice(1).join('.'))).join(', ')}` : ''}.`, metric: mets[0], by, ...(conds.length ? { filters: conds } : {}), source_ref: id });
    return v;
  }
}

// a filterDefinition (filterInValues / filterRange / filterExpression) -> expression text
function filterText(f) {
  const ex = findAll(f, 'filterExpression')[0];
  if (ex) return txt(ex);
  const q = (v, dt) => (dt === 'string' || !/^-?\d+(\.\d+)?$/.test(v) ? `'${String(v).replace(/'/g, "''")}'` : v);
  const iv = findAll(f, 'filterInValues')[0];
  if (iv) { const vals = findAll(iv, 'filterValue').map((x) => q(txt(x), iv.attrs.dataType)); return `[${iv.attrs.refDataItem}] ${iv.attrs.exclude === 'true' ? 'not in' : 'in'} (${vals.join(', ')})`; }
  const rg = findAll(f, 'filterRange')[0];
  if (rg) {
    const from = txt(findAll(rg, 'filterFrom')[0]); const to = txt(findAll(rg, 'filterTo')[0]);
    const parts = [from && `[${rg.attrs.refDataItem}] >= ${q(from, rg.attrs.dataType)}`, to && `[${rg.attrs.refDataItem}] <= ${q(to, rg.attrs.dataType)}`].filter(Boolean);
    return parts.join(' and ');
  }
  return '';
}

function allElements(n, out = []) { if (!n) return out; for (const c of n.children) { out.push(c); allElements(c, out); } return out; }

// ?p? compared with a column: the parameter takes that column's type
function inferParamType(R, pname, node) {
  const p = R.params.get(lc(pname));
  if (!p || p.typeFromField) return;
  walkN(node, (x) => {
    if (x.t !== 'bin' || p.typeFromField) return;
    const [a, b] = [x.l, x.r];
    const other = a.t === 'ref' && a.name === `param:${p.name}` ? b : b.t === 'ref' && b.name === `param:${p.name}` ? a : null;
    if (other?.t !== 'ref' || other.name.includes(':')) return;
    const t = R.tableOfRef(other.name);
    const col = t && (t.columns.find((c) => `${t.name}.${c.name}` === other.name) || R.calcFields.find((c) => `${c.table}.${c.name}` === other.name));
    if (col?.type) { p.type = col.type; p.typeFromField = other.name; }
  });
}

// flow layout on the 12-column grid: KPIs four to a row, charts two to a row, tables full width
function place(visuals) {
  let col = 0; let row = 0; let h = 0;
  for (const v of visuals) {
    const [w, hh] = v.kind === 'kpi' ? [3, 3] : ['table', 'pivot'].includes(v.kind) ? [12, 8] : [6, 8];
    if (col + w > 12) { col = 0; row += h; h = 0; }
    v.position = { col, row, width: w, height: hh };
    col += w; h = Math.max(h, hh);
  }
}

export { capital };
