// MicroStrategy (bundle: schema objects + metrics + reports + dossier, or a data model definition) -> bi-summary.json,
// read directly: no Power BI model, no DAX in between.
//
//   const { summary, residue } = await microstrategyDirectToSummary(input, { sources, name, dialect, extract });
//
//   loading   ATA's loader (read/microstrategy/via-powerbi/vendor/mstr.mjs loadMstr, unchanged); filter and prompt objects
//             it doesn't keep are read from the same files here
//   parser    expr.mjs: metric / fact / attribute-form expression text (or the REST export's tokens) -> a tree
//   lowering  lower.mjs: tree -> neutral formula + grain (level / dimensionality) + filters (conditionality) + window
//             (OLAP functions); qualify.mjs: filter qualifications -> neutral conditions
//   model     here: logical tables -> tables (their physical columns; an attribute's display form is named after the
//             attribute), attribute ID forms over several tables -> many-to-one relationships to the lookup table,
//             facts -> columns (or row-level calculated fields), metrics -> metrics
//   report    here: dossier chapters / pages -> pages, visualizations -> visuals over their dataset's template,
//             chapter filters and selectors -> filters + filter controls, report filters -> visual filters,
//             value prompts -> parameters; without a dossier, each report -> a page
//
// `input`: an export file, a folder of export files, or an upload folder holding one (as ATA's converter, only the
// top level of a folder is read; the folders below `input` that hold export files are used). `sources` maps '*' to
// the warehouse (ATA's --sources). Whatever has no faithful neutral form is an unresolved item with a gap and a
// residue[] entry, for summary/fallback.mjs.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadMstr } from '../via-powerbi/vendor/mstr.mjs';
import { N, Residue, render, tidy, english, pretty, refsIn, structureEnglish } from '../../../summary/neutral.mjs';
import { parseExpr, tokensText, mstrText } from './expr.mjs';
import { Lower, lowerMetric } from './lower.mjs';
import { qualify, compare } from './qualify.mjs';

const SRC_LANG = 'microstrategy';
const EXPORT = /\.json$/i;
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';
const hash = (...p) => createHash('sha1').update(p.join('|')).digest('hex').slice(0, 8);
const nameOf = (o) => o?.information?.name ?? o?.name;
const idOf = (o) => o?.information?.objectId ?? o?.objectId ?? o?.id;
const vals = (o) => (Array.isArray(o) ? o : Object.values(o || {}));
const lc = (s) => String(s ?? '').toLowerCase();
const norm = (f) => lc(f).replace(/[\s-]+/g, '_');
const PLAIN = /^\s*(?:\[([^\]]+)\]|([A-Za-z_][\w$#]*))\s*$/;

// MicroStrategy data type -> summary column type
function typeOf(dt) {
  const t = lc(dt?.type ?? dt);
  if (/bool/.test(t)) return 'boolean';
  if (/time_?stamp|datetime/.test(t)) return 'timestamp';
  if (/^date$|^date_/.test(t) || t === 'date') return 'date';
  if (/int|long|short|serial/.test(t)) return 'integer';
  if (/decimal|numeric|big_decimal/.test(t)) return Number(dt?.scale) === 0 ? 'integer' : 'number';
  if (/double|float|real|number|money/.test(t)) return 'number';
  return 'text';
}

const VIS = {
  grid: 'table', compound_grid: 'table', vertical_bar: 'column', vertical_bar_chart: 'column', clustered_vertical_bar: 'column', horizontal_bar: 'bar', clustered_horizontal_bar: 'bar',
  stacked_vertical_bar: 'stacked_column', stacked_horizontal_bar: 'stacked_bar', line: 'line', line_chart: 'line', area: 'area', stacked_area: 'area', pie: 'pie', ring: 'donut', donut: 'donut',
  kpi: 'kpi', multi_metric_kpi: 'kpi', heat_map: 'treemap', bubble: 'bubble', scatter: 'scatter', map: 'map_point', geospatial: 'map_point', esri_map: 'map_point',
  combo: 'combo', dual_axis: 'combo', waterfall: 'waterfall', funnel: 'funnel', gauge: 'gauge',
};
const KIND_EN = { kpi: 'KPI', gauge: 'Gauge', column: 'Column chart', bar: 'Bar chart', stacked_column: 'Stacked column chart', stacked_bar: 'Stacked bar chart', line: 'Line chart', area: 'Area chart', combo: 'Combo chart', pie: 'Pie chart', donut: 'Donut chart', table: 'Table', pivot: 'Pivot table', scatter: 'Scatter plot', bubble: 'Bubble chart', treemap: 'Treemap', map_point: 'Map', funnel: 'Funnel', waterfall: 'Waterfall', filter_control: 'Filter control' };

// ------------------------------------------------------------------ input

// the export paths under `input`: itself when it is a file or holds export files, else every folder below it that does
export function exportInputs(input) {
  if (!fs.existsSync(input)) throw new Error(`microstrategy: ${input} not found`);
  if (!fs.statSync(input).isDirectory()) return [input];
  const has = (d) => fs.readdirSync(d).some((f) => EXPORT.test(f) && fs.statSync(path.join(d, f)).isFile());
  if (has(input)) return [input];
  const dirs = [];
  const walk = (d, depth) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (!e.isDirectory() || /^(node_modules|\.git)$/.test(e.name)) continue; const p = path.join(d, e.name); if (has(p)) dirs.push(p); else if (depth > 0) walk(p, depth - 1); } };
  walk(input, 6);
  if (!dirs.length) throw new Error(`microstrategy: no export files (${EXPORT}) under ${input}`);
  return dirs;
}

// filter and prompt objects in the same files (loadMstr keeps neither)
function readExtras(inputs) {
  const files = inputs.flatMap((p) => (fs.statSync(p).isDirectory() ? fs.readdirSync(p).map((f) => path.join(p, f)) : [p])).filter((f) => EXPORT.test(f) && fs.statSync(f).isFile());
  const out = { filters: [], prompts: [] };
  for (const f of files) {
    let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    if (!j || typeof j !== 'object') continue;
    if (j.filters && !Array.isArray(j.chapters)) out.filters.push(...vals(j.filters));
    if (j.prompts) out.prompts.push(...vals(j.prompts));
    if (lc(j.information?.subType) === 'filter' && j.qualification) out.filters.push(j);
  }
  return out;
}

export async function microstrategyDirectToSummary(input, { sources = {}, name, dialect, extract } = {}) {
  const at = path.resolve(input);
  const inputs = exportInputs(at);
  const b = loadMstr(inputs);
  const extras = readExtras(inputs);
  if (!b.tables.length && !b.metrics.length && !b.dossiers.length && !b.reports.length && !b.dataModels.length) throw new Error(`microstrategy: no MicroStrategy export (schema objects, reports, dossier or data model) under ${input}`);
  const r = new MstrReader(b, extras, { sources: sources || {}, dialect });
  r.build();
  const nm = name || b.dossiers[0]?.name || nameOf(b.reports[0]) || b.dataModels[0]?.dataModel?.name || 'MicroStrategy Migration';
  return r.summary(nm, at, extract);
}

// ------------------------------------------------------------------ the reader

export class MstrReader {
  constructor(b, extras, { sources, dialect }) {
    this.b = b; this.extras = extras; this.sources = sources; this.dialect = dialect;
    this.gaps = []; this.notes = []; this.residue = []; this.openQuestions = [];
    this.dataSources = []; this.relationships = []; this.calcFields = []; this.metrics = []; this.parameters = []; this.filters = []; this.pages = []; this.parity = [];
    this.tabs = new Map();      // logical table name (lower) -> table record
    this.attrs = new Map();     // attribute id / name (lower) -> attribute record
    this.facts = new Map();     // fact name (lower) -> { name, ref, type, table } | { unresolved }
    this.metricObjs = new Map(); this.metricOut = new Map(); this.metricNames = new Set();
    this.filterObjs = new Map();
    this.dsFilters = new Map(); // dataset id -> [filter entry]
  }

  gap(item, text, severity = 'degraded', suggestion) { if (!this.gaps.some((g) => g.item === item && g.english === text)) this.gaps.push({ item, english: text, severity, ...(suggestion ? { suggestion } : {}) }); }
  note(t) { if (!this.notes.includes(t)) this.notes.push(t); }

  build() {
    this.connection();
    const dm = this.b.dataModels;
    for (const t of [...this.b.tables, ...dm.flatMap((m) => m.tables?.tables || [])]) this.addTable(t);
    const attrs = [...this.b.attributes, ...dm.flatMap((m) => vals(m.attributes?.attributes || m.attributes))].filter((a) => a && a.forms);
    this.addAttributes(attrs);
    this.addJoins();
    this.addFacts([...this.b.facts, ...dm.flatMap((m) => (m.factMetrics?.factMetrics || []).map((fm) => ({ ...fm.fact, information: { ...(fm.fact?.information || {}), name: nameOf(fm) } })))]);
    for (const f of this.extras.filters) { const id = idOf(f); if (id) this.filterObjs.set(lc(id), f); if (nameOf(f)) this.filterObjs.set(lc(nameOf(f)), f); }
    for (const m of [...this.b.metrics, ...dm.flatMap((d) => d.metrics?.metrics || [])]) { if (nameOf(m)) this.metricObjs.set(lc(nameOf(m)), m); if (idOf(m)) this.metricObjs.set(lc(idOf(m)), m); }
    for (const m of new Set(this.metricObjs.values())) this.metric(nameOf(m));
    this.addPrompts();
    for (const d of this.b.dossiers) this.dossier(d);
    if (!this.b.dossiers.length) for (const r of this.b.reports) this.reportPage(r);
    if (!this.b.dossiers.length && !this.b.reports.length) this.gap('report', 'No dossier or report in the input: only the schema and its metrics are migrated.', 'cosmetic');
    for (const t of new Set(this.tabs.values())) this.finalizeTable(t);
    if (this.relationships.length) this.note('MicroStrategy joins fact and lookup tables with inner joins by default: the relationships are marked inner; a target that relates tables with outer joins shows fact rows with no lookup row under a blank member.');
  }

  // ---------------------------------------------------------------- connection
  connection() {
    const pick = this.sources['*'] || Object.values(this.sources)[0];
    if (!pick) {
      this.gap('connection', 'The MicroStrategy schema objects do not say which warehouse the tables live in. Pick the database connection in BI Migrator (Connect tab), or pass sources ({ "*": { "class": …, "server": …, "dbname": … } }).', 'degraded', 'Add the warehouse details so the tables can be read.');
      return;
    }
    const conn = { ...pick, class: pick.class || this.dialect || 'snowflake' };
    if (!conn.server) this.openQuestions.push({ question: `Which server should the ${conn.class} connection use? It isn't in the sources.`, blocking: false, answer: null });
    const c = { class: conn.class, ...(conn.server ? { server: conn.server } : {}), ...(conn.warehouse ? { warehouse: conn.warehouse } : {}), ...(conn.dbname ? { dbname: conn.dbname } : {}), ...(conn.httpPath ? { httpPath: conn.httpPath } : {}), ...(conn.port ? { port: conn.port } : {}) };
    this.conn = conn;
    this.dataSources.push({ id: 'ds-1', type: conn.class, ...(conn.server ? { host: conn.server } : {}), ...(conn.dbname ? { database: conn.dbname } : {}), ...(conn.schema ? { schema: conn.schema } : {}), ...(conn.warehouse ? { warehouse: conn.warehouse } : {}), english: `${conn.class} connection${conn.server ? ` to ${conn.server}` : ''}${conn.dbname ? `, database ${conn.dbname}` : ''}`, connection: c });
  }

  // ---------------------------------------------------------------- tables
  uniqueTable(label) { this.tableNames ||= new Set(); let n = label; let k = 2; while (this.tableNames.has(lc(n))) n = `${label} (${k++})`; this.tableNames.add(lc(n)); return n; }

  addTable(t) {
    const logical = nameOf(t);
    if (!logical || this.tabs.has(lc(logical))) return;
    const pt = t.physicalTable || {};
    const rec = { name: this.uniqueTable(logical), logical, pt, columns: [], cols: new Map(), listed: Array.isArray(pt.columns) && pt.columns.length > 0, inferred: [], skipped: [], facts: new Set(), source_ref: idOf(t) || logical };
    for (const c of pt.columns || []) {
      const cn = c.columnName || nameOf(c);
      if (!cn) continue;
      if (!/^[A-Za-z_][\w$#]*$/.test(cn)) { rec.skipped.push({ cn, type: typeOf(c.dataType) }); continue; }
      this.newCol(rec, cn, typeOf(c.dataType));
    }
    this.tabs.set(lc(logical), rec);
  }

  newCol(rec, cn, type) {
    const c = { name: cn, physical_name: cn, type, role: /(_KEY|_ID)$|^ID$/i.test(cn) ? 'key' : type === 'date' || type === 'timestamp' ? 'date' : 'dimension', hidden: true };
    rec.columns.push(c); rec.cols.set(lc(cn), c);
    return c;
  }

  table(name) { return this.tabs.get(lc(name)); }

  // physical column `cn` of a table (made when the export lists no columns for the table, or lists it under an odd name)
  physCol(rec, cn, type) {
    const c = rec.cols.get(lc(cn));
    if (c) return c;
    const odd = rec.skipped.find((x) => lc(x.cn) === lc(cn));
    if (odd) return this.newCol(rec, odd.cn, odd.type);
    if (rec.listed) throw new Residue(`${cn} isn't a column of ${rec.logical}`);
    rec.inferred.push(cn);
    return this.newCol(rec, cn, type || 'text');
  }

  colRef(rec, c) { return `${rec.name}.${c.name}`; }

  // a schema expression (fact / attribute form) on table `rec` -> { ref, type } (a column, or a calculated field)
  schemaExpr(rec, text, { name, hidden, type: hint, sourceRef, kind }) {
    const m = PLAIN.exec(String(text ?? ''));
    if (m) { const c = this.physCol(rec, m[1] || m[2], hint); return { ref: this.colRef(rec, c), type: c.type, col: c }; }
    const env = {
      ref: (nm) => { const c = this.physCol(rec, nm); return { kind: 'col', ref: this.colRef(rec, c), type: c.type }; },
    };
    try {
      const lo = new Lower(env, 'row');
      const ast = lo.L(parseExpr(text));
      const type = hint || this.typeOfAst(ast) || 'text';
      const it = this.calcField(rec.name, { name, type, ast, source: text, hidden, sourceRef, notes: lo.notes });
      return { ref: it.ref, type };
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      const it = this.unresolvedField(rec.name, { name, type: hint || 'text', source: text, hidden, sourceRef, reason: e.message, kind });
      return { ref: it.ref, type: it.item.type, unresolved: e.message };
    }
  }

  // ---------------------------------------------------------------- attributes
  addAttributes(list) {
    // pass 1: the display form's column is named after the attribute (bound before any other reference is taken)
    const plan = [];
    for (const a of list) {
      const nm = nameOf(a);
      if (!nm || this.attrs.has(lc(idOf(a))) || this.attrs.has(lc(nm))) continue;
      const forms = a.forms || [];
      const lookupName = a.attributeLookupTable?.name;
      const shown = new Set((a.displays?.reportDisplays || []).map((d) => d.id));
      const display = forms.find((f) => shown.has(f.id)) || forms.find((f) => f.category === 'DESC') || forms.find((f) => f.category === 'ID') || forms[0];
      if (shown.size > 1) this.note(`Attribute ${nm} shows ${shown.size} forms on reports; the summary shows its ${display?.category || 'first'} form as the attribute and keeps the others as columns.`);
      const rec = { name: nm, id: idOf(a), forms: [], idCols: [], lookup: null };
      plan.push({ a, rec, forms, lookupName, display });
      this.attrs.set(lc(nm), rec); if (rec.id) this.attrs.set(lc(rec.id), rec);
    }
    const where = (f, lookupName) => {
      const lk = lookupName || f.lookupTable?.name || f.expressions?.[0]?.tables?.[0]?.name;
      const e = (f.expressions || []).find((x) => (x.tables || []).some((t) => t.name === lk)) || (f.expressions || [])[0];
      const tname = (e?.tables || []).find((t) => t.name === lk)?.name || e?.tables?.[0]?.name;
      return { e, tname };
    };
    for (const p of plan) {
      const { e, tname } = p.display ? where(p.display, p.lookupName) : {};
      const tr = tname && this.table(tname);
      const m = e && PLAIN.exec(String(e.expression?.text ?? ''));
      if (!tr || !m) continue;
      let c;
      try { c = this.physCol(tr, m[1] || m[2], typeOf(p.display.dataType)); } catch (err) { if (!(err instanceof Residue)) throw err; continue; }
      if (c.attr) continue; // already another attribute's column: bound in pass 2 as a field equal to it
      c.attr = p.rec.name;
      c.name = this.uniqueCol(tr, p.rec.name, c);
      delete c.hidden;
      c.role = c.type === 'date' || c.type === 'timestamp' ? 'date' : 'dimension';
    }
    // pass 2: every form -> a column ref (or a calculated field)
    for (const { rec, forms, lookupName, display } of plan) {
      for (const f of forms) {
        const { e, tname } = where(f, lookupName);
        const tr = tname && this.table(tname);
        const isDisplay = f === display;
        const label = isDisplay ? rec.name : `${rec.name} (${f.name || pretty(f.category || 'form')})`;
        if (!tr) { if (isDisplay) this.gap(`attribute:${rec.name}`, `Attribute ${rec.name}: its lookup table ${tname || '?'} isn't in the export, so it isn't migrated.`, 'degraded', 'Export the logical table with the schema objects.'); continue; }
        rec.lookup ||= tr.name; rec.lookupLogical ||= tr.logical;
        let bound;
        const m = PLAIN.exec(String(e?.expression?.text ?? ''));
        if (m) {
          let c;
          try { c = this.physCol(tr, m[1] || m[2], typeOf(f.dataType)); } catch (err) {
            if (!(err instanceof Residue)) throw err;
            if (isDisplay) this.gap(`attribute:${rec.name}`, `Attribute ${rec.name}: ${err.message}, so it isn't migrated.`, 'degraded');
            continue;
          }
          if (isDisplay && c.attr && c.attr !== rec.name) {
            // a second attribute over the same column: a field equal to it
            const it = this.calcField(tr.name, { name: rec.name, type: c.type, ast: N.ref(this.colRef(tr, c)), source: e.expression.text, sourceRef: rec.id || rec.name });
            bound = { ref: it.ref, type: c.type };
          } else bound = { ref: this.colRef(tr, c), type: c.type };
        } else {
          bound = this.schemaExpr(tr, e?.expression?.text, { name: label, hidden: !isDisplay, type: typeOf(f.dataType) === 'text' ? undefined : typeOf(f.dataType), sourceRef: `${rec.id || rec.name}.${f.category || f.name}`, kind: 'attribute form' });
        }
        const form = { category: f.category, name: f.name, id: f.id, ...bound, display: isDisplay, table: tr.name };
        rec.forms.push(form);
        if (isDisplay) rec.display = form;
        if (f.category === 'ID') {
          rec.idForm = form;
          for (const x of f.expressions || []) for (const t of x.tables || []) rec.idCols.push({ table: t.name, text: x.expression?.text });
        }
      }
      rec.idForm ||= rec.display;
      if (!rec.display && rec.forms.length) rec.display = rec.forms[0];
      if (!rec.display) { this.attrs.delete(lc(rec.name)); if (rec.id) this.attrs.delete(lc(rec.id)); if (!this.gaps.some((g) => g.item === `attribute:${rec.name}`)) this.gap(`attribute:${rec.name}`, `Attribute ${rec.name} has no form the summary can read, so it isn't migrated.`, 'degraded'); }
      else if (rec.display.unresolved) this.note(`Attribute ${rec.name}: its display form isn't converted (see its gap); visuals that show it read the unresolved field.`);
    }
    // the hierarchy: parent / child relationships between attributes
    this.links = new Map();
    const link = (x, y) => { if (!x || !y) return; for (const [p, q] of [[x, y], [y, x]]) { if (!this.links.has(p)) this.links.set(p, new Set()); this.links.get(p).add(q); } };
    for (const r of [...this.b.relationships, ...list.flatMap((a) => a.relationships || [])]) link(this.attr(r.parent), this.attr(r.child));
  }

  uniqueCol(tr, base, self) {
    const taken = (n) => tr.columns.some((c) => c !== self && lc(c.name) === lc(n)) || this.calcFields.some((f) => f.table === tr.name && lc(f.name) === lc(n));
    let n = base; let k = 2; while (taken(n)) n = `${base} (${k++})`;
    return n;
  }

  attr(x) {
    if (!x) return null;
    if (typeof x === 'object') return this.attrs.get(lc(x.objectId || x.id)) || this.attrs.get(lc(x.name)) || null;
    return this.attrs.get(lc(x)) || null;
  }

  hierarchy(a) {
    const seen = new Set([a]); const todo = [a];
    while (todo.length) for (const y of this.links?.get(todo.pop()) || []) if (!seen.has(y)) { seen.add(y); todo.push(y); }
    return [...seen].filter((x) => x.display && !x.display.unresolved);
  }

  // the column an attribute is read from: a form by name / category, its ID (counts read it on the fact table), or its display form
  attrCol(a, form, purpose = 'visual') {
    if (form) {
      const f = a.forms.find((x) => lc(x.category) === lc(form) || lc(x.name) === lc(form) || lc(x.id) === lc(form));
      if (!f) throw new Residue(`${a.name} has no form ${form} in the export`);
      if (f.unresolved) throw new Residue(`${a.name}'s ${form} form isn't converted`);
      return f;
    }
    if (purpose === 'count' || purpose === 'row' || purpose === 'lookup') {
      const id = a.idForm;
      if (!id || id.unresolved) throw new Residue(`${a.name}'s ID form isn't converted`);
      if (purpose === 'count') {
        // the ID column on a fact table (MicroStrategy counts the attribute's elements in the fact rows of the metric)
        for (const x of a.idCols) {
          const tr = this.table(x.table);
          const m = PLAIN.exec(String(x.text ?? ''));
          if (!tr || !m || tr.name === a.lookup || !tr.facts.size) continue;
          const c = tr.cols.get(lc(m[1] || m[2]));
          if (c) return { ref: this.colRef(tr, c), type: c.type };
        }
        return { ...id, note: `${a.name} is counted on its lookup table ${a.lookup} (no fact table in the export carries its ID)` };
      }
      return id;
    }
    if (!a.display || a.display.unresolved) throw new Residue(`${a.name}'s display form isn't converted`);
    return a.display;
  }

  // ---------------------------------------------------------------- joins
  addJoins() {
    const pairs = new Set();
    const add = (from, fromCol, to, toCol, why) => {
      if (from === to) return;
      const key = `${from.name}|${to.name}|${fromCol.name}`;
      if (pairs.has(key)) return;
      pairs.add(key);
      const active = !this.relationships.some((r) => r.from.split('.')[0] === from.name && r.to.split('.')[0] === to.name);
      for (const c of [fromCol, toCol]) if (c.role !== 'date' && !c.attr) c.role = 'key';
      this.relationships.push({
        from: this.colRef(from, fromCol), to: this.colRef(to, toCol), cardinality: 'many_to_one', join: 'inner', active,
        english: `Each ${from.name} row belongs to one ${to.name} (by ${fromCol.physical_name})${active ? '' : '; inactive (a second path between the same tables)'}.`, source_ref: why,
      });
    };
    const col = (tr, text) => { const m = PLAIN.exec(String(text ?? '')); if (!m || !tr) return null; try { return this.physCol(tr, m[1] || m[2]); } catch (e) { if (e instanceof Residue) return null; throw e; } };
    // an attribute whose ID form is on several tables: each other table joins many-to-one to its lookup table
    const idJoins = (attrName, lookupName, idExprs) => {
      const one = this.table(lookupName);
      const oneCol = col(one, idExprs.find((x) => x.table === lookupName)?.text);
      if (!oneCol) return;
      for (const x of idExprs) {
        if (x.table === lookupName) continue;
        const many = this.table(x.table);
        const c = col(many, x.text);
        if (c) add(many, c, one, oneCol, `attribute:${attrName}`);
      }
    };
    for (const a of new Set(this.attrs.values())) if (a.lookupLogical) idJoins(a.name, a.lookupLogical, a.idCols);
    // the logical tables' own attribute lists (attributes that aren't exported as objects still say how tables join)
    const keyForms = new Map();
    for (const t of [...this.b.tables, ...this.b.dataModels.flatMap((m) => m.tables?.tables || [])]) {
      for (const a of t.attributes || []) for (const f of a.forms || []) {
        if (!(f.isKeyForm || lc(f.formCategory?.name) === 'id')) continue;
        const k = idOf(a) || nameOf(a);
        if (!keyForms.has(k)) keyForms.set(k, { name: nameOf(a), lookup: f.lookupTable?.name, exprs: [] });
        keyForms.get(k).exprs.push({ table: nameOf(t), text: f.expression?.text });
      }
    }
    for (const k of keyForms.values()) if (k.lookup) idJoins(k.name, k.lookup, k.exprs);
  }

  // ---------------------------------------------------------------- facts
  addFacts(list) {
    for (const f of list) {
      const nm = nameOf(f);
      if (!nm || this.facts.has(lc(nm))) continue;
      const exprs = (f.expressions || []).filter((e) => (e.tables || []).some((t) => this.table(t.name)));
      if (!exprs.length) { this.gap(`fact:${nm}`, `Fact ${nm}: none of its tables (${(f.expressions || []).flatMap((e) => (e.tables || []).map((t) => t.name)).join(', ') || 'none listed'}) is in the export, so metrics over it aren't converted.`, 'degraded'); this.facts.set(lc(nm), { name: nm, unresolved: 'its table isn\'t in the export' }); continue; }
      const e = exprs[0];
      const tr = this.table(e.tables.find((t) => this.table(t.name)).name);
      const all = exprs.flatMap((x) => x.tables.map((t) => t.name).filter((t) => this.table(t)));
      if (all.length > 1) this.note(`Fact ${nm} is in ${all.length} tables (${all.join(', ')}); the summary reads it from ${tr.logical} (MicroStrategy picks the table per report from the attributes on it).`);
      const b = this.schemaExpr(tr, e.expression?.text, { name: nm, hidden: true, type: f.dataType ? typeOf(f.dataType) : undefined, sourceRef: idOf(f) || nm, kind: 'fact' });
      if (b.col && !b.col.attr && b.col.role !== 'key') b.col.role = 'measure_base';
      tr.facts.add(nm);
      this.facts.set(lc(nm), b.unresolved ? { name: nm, unresolved: `the fact ${nm} isn't converted` } : { name: nm, ref: b.ref, type: b.type, table: tr.name });
    }
  }

  // ---------------------------------------------------------------- calculated fields
  calcField(table, { name, type, ast, source, hidden, sourceRef, notes = [], english: en }) {
    const tr = [...this.tabs.values()].find((t) => t.name === table);
    const n = tr ? this.uniqueCol(tr, name) : name;
    const id = `cf-${slug(table)}-${slug(n)}-${hash(table, n)}`;
    const item = {
      id, name: n, table, type, english: en || `${pretty(n)}: ${english(ast)}, per ${table} row.`, formula: tidy(render(ast)),
      confidence: notes.length ? 'interpreted' : 'exact', source_expression: String(source ?? ''), source_language: SRC_LANG, source_ref: String(sourceRef || name),
      ...(hidden ? { hidden: true } : {}), ...(notes.length ? { notes: [...new Set(notes)].join('; ') } : {}),
    };
    this.calcFields.push(item);
    return { ref: `${table}.${n}`, item };
  }

  unresolvedField(table, { name, type, source, hidden, sourceRef, reason, kind = 'field' }) {
    const tr = [...this.tabs.values()].find((t) => t.name === table);
    const n = tr ? this.uniqueCol(tr, name) : name;
    const item = { id: `cf-${slug(table)}-${slug(n)}-${hash(table, n)}`, name: n, table, type, english: `Not converted automatically: ${reason}.`, formula: null, confidence: 'unresolved', source_expression: String(source ?? ''), source_language: SRC_LANG, source_ref: String(sourceRef || name), ...(hidden ? { hidden: true } : {}) };
    this.calcFields.push(item);
    this.residue.push({ id: item.id, kind: 'calculated_field', name: n, table, source_expression: item.source_expression, reason });
    this.gap(item.id, `The ${kind} ${name} on ${table} (${item.source_expression.replace(/\s+/g, ' ').slice(0, 160)}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one.');
    return { ref: `${table}.${n}`, item };
  }

  typeOfAst(n) {
    if (!n) return undefined;
    switch (n.t) {
      case 'num': return Number.isInteger(n.v) ? 'integer' : 'number';
      case 'str': return 'text';
      case 'bool': return 'boolean';
      case 'ref': {
        if (n.name.startsWith('metric:')) return 'number';
        const [t, ...rest] = n.name.split('.'); const c = rest.join('.');
        const tr = [...this.tabs.values()].find((x) => x.name === t);
        return tr?.columns.find((x) => x.name === c)?.type || this.calcFields.find((x) => x.table === t && x.name === c)?.type;
      }
      case 'bin':
        if (['=', '<>', '<', '<=', '>', '>=', 'AND', 'OR'].includes(n.op)) return 'boolean';
        if (n.op === '||') return 'text';
        if (n.op === '/') return 'number';
        { const a = this.typeOfAst(n.l); const b = this.typeOfAst(n.r); if ((a === 'date' || a === 'timestamp') && b !== a) return a; return a === 'integer' && b === 'integer' ? 'integer' : 'number'; }
      case 'not': case 'isnull': case 'in': case 'like': return 'boolean';
      case 'neg': return this.typeOfAst(n.e);
      case 'case': return n.whens.map(([, v]) => this.typeOfAst(v)).find(Boolean) || this.typeOfAst(n.else);
      case 'call': {
        const f = n.fn;
        if (['DATE_TRUNC', 'DATEADD', 'CURRENT_DATE'].includes(f)) return 'date';
        if (f === 'CURRENT_TIMESTAMP') return 'timestamp';
        if (['YEAR', 'MONTH', 'QUARTER', 'DAY', 'HOUR', 'MINUTE', 'WEEK', 'DAYOFWEEK', 'DATEDIFF', 'LENGTH', 'POSITION', 'COUNT', 'COUNT_DISTINCT'].includes(f)) return 'integer';
        if (['UPPER', 'LOWER', 'TRIM', 'LEFT', 'RIGHT', 'SUBSTR'].includes(f)) return 'text';
        if (['COALESCE', 'GREATEST', 'LEAST', 'MIN', 'MAX', 'NULLIF'].includes(f)) return n.args.map((x) => this.typeOfAst(x)).find(Boolean);
        return 'number';
      }
      default: return undefined;
    }
  }

  // ---------------------------------------------------------------- metrics
  env() {
    return {
      ref: (nm, mode, form) => this.resolve(nm, mode, form),
      attrCol: (a, form, purpose) => this.attrCol(a, form, purpose),
      attr: (x) => this.attr(x),
      hierarchy: (a) => this.hierarchy(a),
      metricOut: (nm) => this.metricOut.get(lc(nm)),
      helper: (s, node) => this.helperMetric(s, node),
      filter: (nm, cd) => this.filterCond(cd?.id || nm, nm),
    };
  }

  resolve(nm, mode, form) {
    const key = lc(nm);
    const hint = this.cur?.hints?.get(key);
    const metricObj = this.metricObjs.get(key);
    const fact = this.facts.get(key);
    const attr = this.attr(nm);
    let pick;
    if (hint?.column) throw new Residue(`it reads the warehouse column ${nm} directly`);
    if (form) pick = attr ? 'attr' : null;
    else if (hint?.subType === 'metric' && metricObj) pick = 'metric';
    else if (hint?.subType === 'fact' && fact) pick = 'fact';
    else if (hint?.subType === 'attribute' && attr) pick = 'attr';
    else if (mode === 'agg') pick = metricObj ? 'metric' : fact ? 'fact' : attr ? 'attr' : null;
    else pick = fact ? 'fact' : attr ? 'attr' : metricObj ? 'metric' : null;
    if (pick === 'metric') {
      const out = this.metric(nameOf(metricObj));
      if (!out) throw new Residue(`it reads ${nm}, which depends on itself`);
      if (out.unresolved) throw new Residue(`it reads ${nm}, which isn't converted`);
      return { kind: 'metric', name: out.name };
    }
    if (pick === 'fact') { if (fact.unresolved) throw new Residue(`it reads the fact ${nm}: ${fact.unresolved}`); return { kind: 'col', ref: fact.ref, type: fact.type }; }
    if (pick === 'attr') return { kind: 'attr', attr };
    throw new Residue(`${nm}${form ? `@${form}` : ''} isn't a fact, attribute or metric of the export`);
  }

  uniqueMetric(base) { let n = base; let k = 2; while (this.metricNames.has(lc(n))) n = `${base} (${k++})`; this.metricNames.add(lc(n)); return n; }

  pickHome(tables) {
    const ts = [...new Set(tables.filter(Boolean))];
    if (ts.length <= 1) return ts[0];
    const reaches = (x, y, seen = new Set()) => {
      if (x === y) return true;
      if (seen.has(x)) return false; seen.add(x);
      return this.relationships.filter((r) => r.active !== false && r.from.split('.')[0] === x).some((r) => reaches(r.to.split('.')[0], y, seen));
    };
    return ts.find((t) => ts.every((u) => reaches(t, u))) || null;
  }

  metricHome(r) {
    const refs = [r.ast, ...(r.filters || [])].flatMap((x) => refsIn(x));
    const tables = refs.filter((x) => !x.includes(':')).map((x) => x.split('.')[0]);
    if (!tables.length) for (const m of refs.filter((x) => x.startsWith('metric:'))) { const h = this.metrics.find((y) => y.name === m.slice(7))?.home_table; if (h) tables.push(h); }
    return this.pickHome(tables) || tables[0] || [...this.tabs.values()][0]?.name;
  }

  metricItem(nm, r, { source, sourceRef, hidden, notes = [] }) {
    const filters = (r.filters || []).map((x) => tidy(render(x)));
    const st = structureEnglish({ filters, grain: r.grain, window: r.window }, r.filters || []);
    const e = english(r.ast);
    const g = r.grain;
    const extra = g?.type === 'exclude' ? `, ignoring the visual's split by ${g.dimensions.map((d) => pretty(d.split('.').slice(1).join('.'))).join(', ')}` : '';
    const win = r.window?.type === 'moving_average' ? `, averaged over the current and ${r.window.frame.preceding} previous rows` : '';
    const allNotes = [...new Set([...(r.notes || []), ...notes])];
    return {
      id: `m-${slug(nm)}-${hash(nm)}`, name: nm, english: `${e[0].toUpperCase()}${e.slice(1)}${st ? `, ${st}` : ''}${extra}${win}.`,
      formula: tidy(render(r.ast)), home_table: this.metricHome(r), ...(filters.length ? { filters } : {}),
      ...(g ? { grain: g } : {}), ...(r.window ? { window: r.window } : {}),
      confidence: allNotes.length ? 'interpreted' : 'exact', source_expression: String(source), source_language: SRC_LANG, source_ref: String(sourceRef || nm),
      ...(hidden ? { hidden: true } : {}), ...(allNotes.length ? { notes: allNotes.join('; ') } : {}),
    };
  }

  // a metric (by name) -> { name, ast, grain?, filters?, window? } | { name, unresolved } ; null while in progress
  metric(nm) {
    const key = lc(nm);
    if (this.metricOut.has(key)) return this.metricOut.get(key);
    const m = this.metricObjs.get(key);
    if (!m) return undefined;
    const mname = nameOf(m);
    this.metricOut.set(lc(mname), null);
    const tokens = m.expression?.tokens;
    const fromTokens = Array.isArray(tokens) && tokens.length > 1 && !tokens.some((t) => /error|unknown/i.test(String(t.level || '')) || /^(unknown|error)$/i.test(String(t.type || '')));
    const { text, hints } = fromTokens ? tokensText(tokens) : { text: String(m.expression?.text ?? ''), hints: new Map() };
    const source = String(m.expression?.text ?? text);
    const prev = this.cur;
    this.cur = { name: mname, k: 0, hints, helpers: [] };
    let out;
    try {
      const ast = parseExpr(text);
      const r = lowerMetric(ast, this.env(), { dimty: fromTokens ? null : dimtyLevel(m.dimty), conditionality: conditionalityOf(m.conditionality) });
      const name = this.uniqueMetric(mname);
      this.metrics.push(this.metricItem(name, r, { source, sourceRef: idOf(m) || mname }));
      out = { name, ast: r.ast, grain: r.grain, filters: r.filters, window: r.window };
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      for (const h of this.cur.helpers) { const i = this.metrics.findIndex((x) => x.name === h); if (i >= 0) this.metrics.splice(i, 1); this.metricNames.delete(lc(h)); }
      out = this.unresolvedMetric(m, mname, source, e.message);
    } finally { this.cur = prev; }
    this.metricOut.set(lc(mname), out);
    if (idOf(m)) this.metricOut.set(lc(idOf(m)), out);
    return out;
  }

  helperMetric(s, node) {
    const cur = this.cur || { name: 'Metric', k: 0, helpers: [] };
    const nm = this.uniqueMetric(`${cur.name} (part ${++cur.k})`);
    this.metrics.push(this.metricItem(nm, s, { source: mstrText(node), sourceRef: `${cur.name} part ${cur.k}`, hidden: true }));
    cur.helpers?.push(nm);
    return nm;
  }

  unresolvedMetric(m, mname, source, reason) {
    const nm = this.uniqueMetric(mname);
    const facts = [...String(source).matchAll(/\[([^\]]+)\]|\{([^}~]+)\}|\b([A-Za-z_]\w*)\b/g)].map((x) => this.facts.get(lc(x[1] || x[2] || x[3]))?.table).filter(Boolean);
    const item = { id: `m-${slug(nm)}-${hash(nm)}`, name: nm, english: `Not converted automatically: ${reason}.`, formula: null, home_table: facts[0] || [...this.tabs.values()][0]?.name, confidence: 'unresolved', source_expression: source, source_language: SRC_LANG, source_ref: String(idOf(m) || mname) };
    this.metrics.push(item);
    this.residue.push({ id: item.id, kind: 'metric', name: nm, source_expression: source, reason });
    this.gap(item.id, `Metric "${nm}" (${source.replace(/\s+/g, ' ').slice(0, 160)}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one; the target gets a named placeholder until then.');
    return { name: nm, unresolved: true };
  }

  // ---------------------------------------------------------------- filters (qualifications)
  qualEnv() {
    return {
      attr: (x) => this.attr(x),
      attrCol: (a, form, purpose) => this.attrCol(a, form, purpose),
      filterObject: (x) => (x ? this.filterObjs.get(lc(x.objectId || x.id)) || this.filterObjs.get(lc(x.name)) : null),
      rowExpr: (text, attrs) => {
        const env = { ...this.env(), ref: (nm, mode, form) => { const r = this.resolve(nm, 'row', form); if (r.kind === 'attr') attrs.push(r.attr); return r; } };
        return new Lower(env, 'row').L(parseExpr(text));
      },
    };
  }

  // a filter object (by id or name) -> { cond, attrs } (Residue when it has no neutral form)
  filterCond(idOrName, label) {
    const f = this.filterObjs.get(lc(idOrName)) || this.filterObjs.get(lc(label));
    if (!f) throw new Residue(`its condition reads the filter ${label || idOrName}, which isn't in the export`);
    const tree = f.qualification?.tree || f.qualification;
    if (!tree) throw new Residue(`the filter ${nameOf(f)} has no qualification in the export`);
    return qualify(tree, this.qualEnv());
  }

  // a report / dataset filter (dataSource.filter / viewFilter) -> { cond, attrs } | null (empty)
  qualOf(f) {
    if (!f || typeof f !== 'object' || !Object.keys(f).length) return null;
    const tree = f.qualification?.tree || f.qualification || f.tree;
    if (tree) return qualify(tree, this.qualEnv());
    if (idOf(f) || nameOf(f)) return this.filterCond(idOf(f) || nameOf(f), nameOf(f));
    throw new Residue('a filter with no qualification in the export');
  }

  // ---------------------------------------------------------------- prompts -> parameters
  addPrompts() {
    const all = [...this.extras.prompts, ...this.b.dossiers.flatMap((d) => d.prompts || []), ...this.b.reports.flatMap((r) => r.prompts || [])];
    const seen = new Set();
    for (const p of all) {
      const key = lc(p.key || p.id || nameOf(p));
      if (seen.has(key)) continue; seen.add(key);
      const nm = nameOf(p) || p.title || 'Prompt';
      const type = norm(p.type);
      if (type === 'value' || /^value/.test(type)) {
        const dt = lc(p.dataType || p.valueType || '');
        const ptype = /int|long|short/.test(dt) ? 'integer' : /num|double|float|dec|big/.test(dt) ? 'number' : /date|time/.test(dt) ? 'date' : /bool/.test(dt) ? 'boolean' : 'text';
        const raw = [].concat(p.defaultAnswer ?? p.default ?? p.answers ?? [])[0];
        const def = raw === undefined || raw === null ? null : ptype === 'integer' || ptype === 'number' ? Number(raw?.value ?? raw) : String(raw?.value ?? raw);
        const min = p.min ?? p.minValue; const max = p.max ?? p.maxValue;
        const allowed = min !== undefined || max !== undefined ? { kind: 'range', ...(min !== undefined ? { min: Number(min) } : {}), ...(max !== undefined ? { max: Number(max) } : {}) } : { kind: 'any' };
        this.parameters.push({ id: `prm-${slug(nm)}-${hash(key)}`, name: nm, english: `Value prompt ${nm}${def !== null ? ` (default ${def})` : ''}.`, type: ptype, default: def, allowed, used_by: [], source_ref: String(p.key || p.id || nm) });
        this.note(`Prompt ${nm} becomes a parameter; the export doesn't say which filter or metric reads its answer, so wire it up in the target.`);
      } else if ((type === 'elements' || type === 'element') && p.source) {
        const a = this.attr(p.source);
        if (!a) { this.gap(`prompt:${nm}`, `Prompt ${nm}: its attribute ${p.source.name || '?'} isn't in the export.`, 'degraded'); continue; }
        let col; try { col = this.attrCol(a); } catch (e) { if (!(e instanceof Residue)) throw e; this.gap(`prompt:${nm}`, `Prompt ${nm}: ${e.message}.`, 'degraded'); continue; }
        this.filters.push({ id: `f-prompt-${slug(nm)}-${hash(key)}`, scope: 'global', applies_to: [], field: col.ref, english: `People choose the ${a.name} values to show (prompt ${nm}).`, condition: null, control: { kind: 'multi_select' }, source_ref: String(p.key || p.id || nm) });
      } else this.gap(`prompt:${nm}`, `Prompt ${nm} (${p.type || 'unknown type'}) has no neutral form: object, level, hierarchy and expression prompts change the report's definition itself.`, 'degraded', 'Rebuild it as a parameter or filter control in the target.');
    }
  }

  // ---------------------------------------------------------------- dossiers
  template(ds, report) {
    const units = report?.dataSource?.dataTemplate?.units || ds?.dataSource?.dataTemplate?.units || [];
    const vt = report?.grid?.viewTemplate;
    const rows = ds?.rows || vt?.rows?.units?.filter((u) => u.type === 'attribute') || units.filter((u) => u.type === 'attribute');
    const cols = ds?.columns || vt?.columns?.units || [];
    const metricEls = [...cols, ...(ds?.rows ? [] : units)].filter((u) => ['templateMetrics', 'metrics'].includes(u.type)).flatMap((u) => u.elements || []);
    const colAttrs = cols.filter((u) => u.type === 'attribute');
    const seen = new Set();
    return { rows, colAttrs, metrics: metricEls.filter((e) => { const k = e.id || e.name; if (seen.has(k)) return false; seen.add(k); return true; }) };
  }

  bindAttr(u, where, vid) {
    const a = this.attr({ objectId: u.id, name: u.name });
    if (!a) { this.gap(`visual:${vid}`, `${where}: the attribute ${u.name} isn't in the schema export, so it isn't shown.`, 'degraded', 'Export the attribute with the schema objects.'); return null; }
    try { return this.attrCol(a).ref; } catch (e) { if (!(e instanceof Residue)) throw e; this.gap(`visual:${vid}`, `${where}: ${u.name} isn't shown (${e.message}).`, 'degraded'); return null; }
  }

  bindMetric(el, where, vid) {
    const out = this.metric(el.id) || this.metric(el.name);
    if (!out) { this.gap(`visual:${vid}`, `${where}: the metric ${el.name} isn't in the schema export, so it isn't shown.`, 'degraded', 'Export the metric with the schema objects.'); return null; }
    return `metric:${out.name}`;
  }

  // the filters of a report a dataset is built on (report filter, view filter) -> filter entries (made once per dataset)
  datasetFilters(dsId, dsName) {
    const key = dsId || dsName;
    if (this.dsFilters.has(key)) return this.dsFilters.get(key);
    const out = [];
    const r = this.b.reports.find((x) => idOf(x) === dsId) || this.b.reports.find((x) => nameOf(x) === dsName);
    for (const [what, f] of [['report filter', r?.dataSource?.filter], ['view filter', r?.grid?.viewFilter]]) {
      let q;
      try { q = this.qualOf(f); } catch (e) {
        if (!(e instanceof Residue)) throw e;
        out.push({ failed: `the ${what} of ${dsName} isn't applied (${e.message})` });
        continue;
      }
      if (!q) continue;
      const fid = `f-${slug(dsName || 'dataset')}-${slug(what)}-${hash(key, what)}`;
      const field = refsIn(q.cond).find((x) => !x.includes(':')) || (q.attrs[0] ? this.attrCol(q.attrs[0]).ref : null);
      if (!field) { out.push({ failed: `the ${what} of ${dsName} reads no column` }); continue; }
      const entry = { id: fid, scope: 'visual', applies_to: [], field, english: `Only rows where ${english(q.cond)} (the ${what} of ${dsName}).`, condition: tidy(render(q.cond)), control: { kind: 'none' }, source_ref: `${key}:${what}` };
      this.filters.push(entry);
      out.push(entry);
    }
    this.dsFilters.set(key, out);
    return out;
  }

  visual(page, vis, ds, { vid, where, report }) {
    const vt = lc(vis.visualizationType || 'grid');
    const title = /^Visualization \d+$/.test(vis.name || '') && ds ? ds.name : vis.name || ds?.name || '';
    const at = `${where} / ${title}`;
    const t = this.template(ds, report);
    const dims = t.rows.map((u) => this.bindAttr(u, at, vid)).filter(Boolean);
    const series = t.colAttrs.map((u) => this.bindAttr(u, at, vid)).filter(Boolean);
    const meas = t.metrics.map((e) => this.bindMetric(e, at, vid)).filter(Boolean);
    let kind = VIS[vt];
    const format = {};
    if (vt === 'stacked_area') format.stacked = true;
    if (!kind) { kind = 'table'; this.gap(`visual:${vid}`, `${at}: the ${vt.replace(/_/g, ' ')} visualization has no neutral kind; it is shown as a table.`, 'cosmetic', 'Pick the closest visual in the target.'); }
    const fields = {};
    switch (kind) {
      case 'table':
        if (series.length) { kind = 'pivot'; fields.rows = dims; fields.columns = series; fields.values = meas; } else fields.values = [...dims, ...meas];
        break;
      case 'kpi': case 'gauge':
        fields[kind === 'kpi' ? 'values' : 'y'] = meas.slice(0, 1);
        if (meas.length > 1) this.gap(`visual:${vid}`, `${at}: a ${kind === 'kpi' ? 'KPI' : 'gauge'} with ${meas.length} metrics shows the first (${meas[0].slice(7)}).`, 'cosmetic', 'Add one card per metric in the target.');
        break;
      case 'scatter': case 'bubble':
        fields.x = meas.slice(0, 1); fields.y = meas.slice(1, 2); if (kind === 'bubble') fields.size = meas.slice(2, 3); fields.detail = [...dims, ...series];
        break;
      case 'map_point': fields.x = dims; fields.size = meas.slice(0, 1); this.note(`${at}: set the location attribute's geographic role in the target.`); break;
      case 'pie': case 'donut': case 'funnel': case 'waterfall': case 'treemap':
        fields.x = [...dims, ...series].slice(0, 1); fields.y = meas.slice(0, 1);
        if ([...dims, ...series].length > 1 || meas.length > 1) this.gap(`visual:${vid}`, `${at}: the ${kind} shows ${[...dims, ...series][0] || '-'} and ${meas[0] || '-'} only (its dataset has more).`, 'cosmetic');
        break;
      default:
        fields.x = dims.slice(0, 1); fields.y = meas;
        { const color = [...series, ...dims.slice(1)].slice(0, 1); if (color.length) fields.color = color; }
        if (dims.length + series.length > 2) this.gap(`visual:${vid}`, `${at}: the chart shows two of its ${dims.length + series.length} attributes.`, 'cosmetic');
    }
    for (const k of Object.keys(fields)) if (!fields[k]?.length) delete fields[k];
    if (!Object.keys(fields).length) { this.gap(`visual:${vid}`, `${at}: nothing on it could be bound, so it isn't migrated.`, 'degraded'); return null; }
    const v = { id: vid, title, kind, english: visualEnglish(kind, fields), fields, ...(Object.keys(format).length ? { format } : {}), source_ref: String(vis.key || vis.id || title) };
    const own = [];
    for (const f of this.datasetFilters(ds?.id, ds?.name)) {
      if (f.failed) { this.gap(`visual:${vid}`, `${at}: ${f.failed}.`, 'degraded', 'Set the filter by hand in the target.'); continue; }
      f.applies_to.push(vid); (v.filters ||= []).push(f.id); own.push(f.condition);
    }
    page.visuals.push(v);
    if (meas.length) this.parity.push({ id: `pc-${slug(vid)}-${hash(page.id, vid)}`, english: `${title || kind}: ${meas.map((m) => m.slice(7)).join(', ')}${dims.length + series.length ? ` by ${[...dims, ...series].map((x) => pretty(x.split('.').slice(1).join('.'))).join(', ')}` : ''}.`, metric: meas[0].slice(7), by: [...dims, ...series], ...(own.length ? { filters: own } : {}), source_ref: vid });
    return v;
  }

  // chapter filter / selector -> a filter entry + its control
  control(f, { scopeIds, scope, where, defaultTarget }) {
    const nm = f.name || f.source?.name || 'Filter';
    const fid = `f-${slug(where)}-${slug(nm)}-${hash(where, f.key || nm)}`;
    if (f.source?.type === 'metric' || /metric/.test(lc(f.selectorType))) { this.gap(`filter:${fid}`, `${where}: the metric ${/metric/.test(lc(f.selectorType)) ? 'selector' : 'filter'} ${nm} isn't migrated (a filter on a metric's values or a metric swap has no neutral control).`, 'degraded', 'Add a visual-level metric filter or a field parameter in the target.'); return null; }
    const a = this.attr(f.source);
    if (!a) { this.gap(`filter:${fid}`, `${where}: the filter ${nm} reads ${f.source?.name || 'an attribute'}, which isn't in the schema export.`, 'degraded'); return null; }
    let col; try { col = this.attrCol(a); } catch (e) { if (!(e instanceof Residue)) throw e; this.gap(`filter:${fid}`, `${where}: the filter ${nm} isn't converted (${e.message}).`, 'degraded'); return null; }
    const isDate = col.type === 'date' || col.type === 'timestamp';
    const control = { kind: isDate ? 'date_range' : f.multiSelectionAllowed === false ? 'single_select' : 'multi_select' };
    const sel = f.currentSelection || f.selections;
    const els = sel?.elements || (Array.isArray(sel) ? sel : null);
    if (els?.length) {
      const names = els.map((e) => e.name ?? e.display).filter((x) => x !== undefined);
      if (/exclu/.test(lc(sel.selectionStatus))) this.gap(`filter:${fid}`, `${where}: the filter ${nm} starts excluding ${names.join(', ')} in MicroStrategy; set that default by hand.`, 'cosmetic');
      else if (names.length) control.default = names;
    }
    this.filters.push({ id: fid, scope, applies_to: scopeIds, field: col.ref, english: `People can filter ${a.name} on ${scope === 'page' ? 'every visual of the page' : 'the visuals it targets'}.`, condition: null, control, source_ref: String(f.key || nm) });
    return { fid, title: nm, field: col.ref, defaultTarget };
  }

  dossier(d) {
    const dsById = new Map((d.datasets || []).map((x) => [x.id, x]));
    const dsByName = new Map((d.datasets || []).map((x) => [x.name, x]));
    for (const ch of d.chapters || []) {
      const pages = (ch.pages || []).map((pg) => ({ pg, page: { id: `p-${slug(ch.name || 'chapter')}-${slug(pg.name || 'page')}-${hash(d.id, ch.key, pg.key)}`, name: (ch.pages || []).length > 1 ? `${ch.name} - ${pg.name}` : ch.name, english: '', visuals: [], source_ref: String(pg.key || ch.key) } }));
      // chapter filters: one filter on every page of the chapter
      const chControls = (ch.filters || []).map((f) => this.control(f, { scopeIds: pages.map((p) => p.page.id), scope: 'page', where: ch.name })).filter(Boolean);
      for (const { pg, page } of pages) {
        const controls = [...chControls];
        const vis = [];
        for (const v of pg.visualizations || []) {
          const vid = `v-${slug(page.id)}-${slug(v.key || v.name)}-${hash(page.id, v.key || v.name)}`;
          let ds = dsById.get(v.datasetId || v.dataset?.id) || dsByName.get(ch.name) || (d.datasets || [])[0];
          if (!v.datasetId && !v.dataset && (d.datasets || []).length > 1 && !dsByName.has(ch.name)) this.note(`${page.name} / ${v.name}: the dossier definition doesn't say which dataset the visualization reads; the summary binds it to ${ds?.name}.`);
          if (!ds) ds = null;
          vis.push({ v, vid, ds });
        }
        const byKey = new Map(vis.map((x) => [x.v.key, x.vid]));
        for (const s of pg.selectors || []) {
          if (!s.source && !/metric/.test(lc(s.selectorType))) { this.gap(`page:${page.id}`, `${page.name}: the ${lc(s.selectorType || 'panel selector').replace(/_/g, ' ')} ${s.name} switches panels; panels have no neutral form, so only the visuals are migrated.`, 'cosmetic', 'Use bookmarks or separate pages in the target.'); continue; }
          const targets = (s.targets || []).map((t) => byKey.get(t.key)).filter(Boolean);
          const c = this.control(s, { scopeIds: targets.length ? targets : [page.id], scope: targets.length ? 'visual' : 'page', where: page.name });
          if (c) controls.push(c);
        }
        for (const x of vis) this.visual(page, x.v, x.ds, { vid: x.vid, where: page.name });
        this.layout(page, controls);
        this.pages.push(page);
      }
    }
  }

  reportPage(r) {
    const nm = nameOf(r) || 'Report';
    const page = { id: `p-${slug(nm)}-${hash(idOf(r) || nm)}`, name: nm, english: '', visuals: [], source_ref: String(idOf(r) || nm) };
    this.visual(page, { key: idOf(r), name: nm, visualizationType: 'grid' }, { id: idOf(r), name: nm, dataSource: r.dataSource }, { vid: `v-${slug(page.id)}-grid-${hash(page.id)}`, where: nm, report: r });
    this.layout(page, []);
    this.pages.push(page);
  }

  // filter controls in a band on top (4 a row), then the visuals two a row
  layout(page, controls) {
    const per = 4; const band = Math.ceil(controls.length / per) * 2;
    page.visuals.forEach((v, k) => { v.position = { col: (k % 2) * 6, row: band + Math.floor(k / 2) * 7, width: 6, height: 7 }; });
    page.visuals.unshift(...controls.map((c, k) => ({ id: `v-${slug(page.id)}-control-${slug(c.title)}-${hash(page.id, c.fid)}`, title: c.title, kind: 'filter_control', english: `Filter control on ${pretty(c.field.split('.').slice(1).join('.'))}.`, fields: { values: [c.field] }, filters: [c.fid], position: { col: (k % per) * 3, row: Math.floor(k / per) * 2, width: 3, height: 2 }, source_ref: `filter:${c.title}` })));
    const titled = page.visuals.filter((x) => x.title).map((x) => x.title);
    page.english = `${page.visuals.length} visual(s)${titled.length ? `: ${titled.slice(0, 6).join(', ')}${titled.length > 6 ? ', …' : ''}` : ''}.`;
  }

  // ---------------------------------------------------------------- tables, summary
  finalizeTable(rec) {
    const conn = this.conn;
    const t = { id: `t-${slug(rec.name)}-${hash(rec.name)}`, name: rec.name, english: '', columns: rec.columns.map(({ attr, ...c }) => c), source_ref: String(rec.source_ref) };
    const load = (relation) => (conn ? { load: [{ kind: 'warehouse', data_source: 'ds-1', relation }] } : {});
    if (rec.pt.sqlStatement) t.physical = { sql: rec.pt.sqlStatement, ...load({ kind: 'sql', sql: rec.pt.sqlStatement }) };
    else {
      const database = conn?.dbname; const schema = rec.pt.namespace || conn?.schema; const table = rec.pt.tableName || rec.logical;
      t.physical = { ...(database ? { database } : {}), ...(schema ? { schema } : {}), table, ...load({ kind: 'table', ...(database ? { database } : {}), ...(schema ? { schema } : {}), table }) };
    }
    if (conn) t.data_source = 'ds-1';
    const from = rec.pt.sqlStatement ? 'a SQL query' : [t.physical.database, t.physical.schema, t.physical.table].filter(Boolean).join('.');
    t.english = `${rec.name}: the MicroStrategy logical table ${rec.logical}${rec.facts.size ? ` (facts: ${[...rec.facts].slice(0, 6).join(', ')})` : ''}, from ${from}.`;
    if (rec.inferred.length) this.gap(`table:${rec.name}`, `${rec.name}: the export lists no columns for it; the columns the attributes and facts read (${rec.inferred.join(', ')}) are used, with types taken from the attribute forms and facts (or text). Export the table with its physicalTable.columns for the exact list.`, 'degraded', 'Check the column types in the target.');
    if (!t.columns.length) { t.columns.push({ name: 'Row', type: 'integer', hidden: true, role: 'dimension', physical_name: '1' }); this.gap(`table:${rec.name}`, `${rec.name}: the export lists no columns for it and nothing reads it; export the table with its physicalTable.columns.`, 'cosmetic'); }
    if (rec.skipped.some((x) => !rec.cols.has(lc(x.cn)))) this.note(`${rec.name}: column(s) ${rec.skipped.filter((x) => !rec.cols.has(lc(x.cn))).map((x) => x.cn).join(', ')} have names that aren't plain identifiers and nothing reads them; they are left out.`);
    this.tables ||= [];
    this.tables.push(t);
  }

  summary(name, input, extract) {
    const visible = this.metrics.filter((m) => !m.hidden).length;
    const objectType = this.b.dossiers.length ? 'dossier' : this.b.reports.length ? 'report' : 'project';
    const s = {
      summary_version: '1.0',
      source: { tool: 'microstrategy', object_type: objectType, object_name: name, extract: input },
      purpose: { english: `MicroStrategy ${objectType} "${name}": ${this.pages.length} page(s)${this.pages.length ? ` (${this.pages.map((p) => p.name).slice(0, 8).join(', ')})` : ''} over ${(this.tables || []).length} table(s), with ${visible} metric(s).`, audience: '' },
      data_sources: this.dataSources,
      tables: this.tables || [], relationships: this.relationships,
      calculated_fields: this.calcFields,
      metrics: this.metrics, parameters: this.parameters, filters: this.filters, pages: this.pages,
      interactions: [],
      security: [],
      parity_checks: this.parity,
      gaps: this.gaps,
      open_questions: this.openQuestions,
      review_notes: this.notes,
    };
    if (extract) reconcile(s, extract);
    return { summary: s, residue: this.residue };
  }
}

// ------------------------------------------------------------------ helpers

// REST dimensionality (dimty) -> a level, as parseLevel gives it (null: report level only)
const GROUPING = { normal: 'standard', standard: 'standard', none: 'none', begin_lookup: 'beginning_lookup', end_lookup: 'ending_lookup', begin_fact: 'beginning_fact', end_fact: 'ending_fact', beginning_lookup: 'beginning_lookup', ending_lookup: 'ending_lookup', beginning_fact: 'beginning_fact', ending_fact: 'ending_fact' };
const FILTERING = { apply: 'standard', standard: 'standard', absolute: 'absolute', ignore: 'ignore', none: 'none' };
export function dimtyLevel(d) {
  const units = d?.dimtyUnits || [];
  if (!units.length) return null;
  const lv = { report: false, reportFilter: null, units: [], raw: '' };
  for (const u of units) {
    const t = norm(u.dimtyUnitType);
    if (t === 'report_base_level') { lv.report = true; const f = FILTERING[norm(u.filtering)]; lv.reportFilter = f === 'ignore' || f === 'absolute' ? f : 'standard'; continue; }
    if (t !== 'attribute') { lv.unsupported = `${t.replace(/_/g, ' ')} unit`; continue; }
    lv.units.push({ name: u.target?.name || u.attribute?.name, grouping: u.groupBy === false && norm(u.aggregation) === 'normal' ? 'none' : GROUPING[norm(u.aggregation)] || norm(u.aggregation) || 'standard', filtering: FILTERING[norm(u.filtering)] || norm(u.filtering) || 'none' });
  }
  if (d.excludeAttribute) lv.unsupported = 'excluding the attributes outside the level (excludeAttribute)';
  lv.raw = [lv.report ? '~' : null, ...lv.units.map((u) => u.name)].filter(Boolean).join(', ');
  if (lv.report && !lv.units.length && !lv.unsupported && lv.reportFilter === 'standard') return null;
  return lv;
}

function conditionalityOf(c) {
  if (!c?.filter) return null;
  return { name: c.filter.name, id: c.filter.objectId || c.filter.id, embed: norm(c.embedMethod), removeElements: c.removeElements };
}

function visualEnglish(kind, fields) {
  const all = Object.values(fields).flat();
  const ms = [...new Set(all.filter((r) => r.startsWith('metric:')))].map((m) => `"${m.slice(7)}"`);
  const ds = [...new Set(all.filter((r) => !r.startsWith('metric:')))].map((d) => pretty(d.split('.').slice(1).join('.')));
  return `${KIND_EN[kind] || kind}${ms.length ? ` of ${ms.join(', ')}` : ''}${ds.length ? ` by ${ds.join(' and ')}` : ''}.`;
}

// every item of 01-read/source-extract.json is tied to a summary item or listed as a gap (as the other direct readers do)
function reconcile(s, ex) {
  const text = JSON.stringify(s);
  const seen = (id) => text.includes(JSON.stringify(String(id)).slice(1, -1));
  const tag = (item, id) => { if (item) { (item.source_refs ||= []).push(String(id)); return true; } return false; };
  const byName = (list, n, key = 'name') => list.find((x) => lc(x[key]) === lc(n));
  const lost = (id, what) => ({ item: String(id), english: `Source ${what} has no counterpart in this summary: the compiler doesn't migrate it yet.`, severity: 'degraded', suggestion: 'Rebuild it by hand if it matters, or sign the gap off.' });
  const visuals = s.pages.flatMap((p) => p.visuals);
  for (const t of ex.tables || []) if (!seen(t.id) && !tag(byName(s.tables, t.name), t.id)) s.gaps.push(lost(t.id, `table ${t.name}`));
  for (const c of ex.calculations || []) if (!seen(c.id) && !tag(byName(s.metrics, c.name) || byName(s.calculated_fields, c.name), c.id)) s.gaps.push(lost(c.id, `${c.kind || 'calculation'} ${c.name}`));
  for (const p of ex.parameters || []) if (!seen(p.id) && !tag(byName(s.parameters || [], p.name), p.id)) s.gaps.push(lost(p.id, `parameter ${p.name}`));
  for (const f of ex.filters || []) if (!seen(f.id)) s.gaps.push(lost(f.id, `filter ${f.name || f.id}`));
  for (const pg of ex.pages || []) {
    if (!seen(pg.id) && !tag(byName(s.pages, pg.name || pg.title), pg.id)) s.gaps.push(lost(pg.id, `page ${pg.name || pg.title || pg.id}`));
    for (const v of pg.visuals || []) if (!seen(v.id) && !tag(byName(visuals, v.title || v.name, 'title'), v.id)) s.gaps.push(lost(v.id, `visual ${v.title || v.name || v.id}`));
  }
}

export { compare };
