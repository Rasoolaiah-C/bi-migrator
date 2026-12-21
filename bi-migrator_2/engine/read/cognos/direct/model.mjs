// Cognos models -> tables, columns, relationships and model calculations in the Reader (core.mjs).
//
//   readDataModule(R, json, file)   a data module (.module.json): query subjects over uploaded files / data
//                                   sources, references (role-playing instances), views, calculations,
//                                   relationships, named filters, drill groups
//   readFrameworkManager(R, xml, file)   a Framework Manager model.xml (ported from read-cognos/converter/cognos-fm.ts):
//                                   the presentation layer's shortcuts -> logical query subjects -> their
//                                   Database Layer tables; folders are not part of a path; a refobjViaShortcut is
//                                   (role alias, physical item) and every alias is its own table

import path from 'node:path';
import { pretty, Residue } from '../../../summary/neutral.mjs';
import { parseCognos } from './expr.mjs';
import { REG_AGG, lowerCognos, fmt } from './lower.mjs';
import { kids, kid, txt, findAll } from './xml.mjs';
import { lc, typeOf, formatOf, hash, slug } from './core.mjs';

// ====================================================================== data modules

export function readDataModule(R, j, file) {
  const modId = j.identifier || path.basename(file).replace(/\.module\.json$|\.json$/i, '');
  const modLabel = j.label || pretty(modId);
  R.models.push({ kind: 'data_module', name: modLabel, id: modId });
  const uses = new Map((j.useSpec || []).map((u) => [u.identifier, u]));
  const qsList = j.querySubject || [];
  const byId = new Map(qsList.map((q) => [q.identifier, q]));
  const labelCount = new Map();
  for (const q of qsList) if (q.label) labelCount.set(lc(q.label), (labelCount.get(lc(q.label)) || 0) + 1);
  const nameOf = (q) => (q.label && labelCount.get(lc(q.label)) === 1 ? q.label : pretty(q.identifier));
  const subjOf = new Map(); // qs id -> subject
  const dsOf = new Map(); // useSpec id -> data source id
  const where = `data module ${modLabel}`;

  const flatItems = (items) => {
    const out = [];
    for (const it of items || []) {
      if (it.queryItem) out.push(it.queryItem);
      else for (const k of ['folder', 'queryItemFolder']) if (it[k]) out.push(...flatItems(it[k].item));
    }
    return out;
  };

  const dataSource = (u) => {
    if (dsOf.has(u.identifier)) return dsOf.get(u.identifier);
    const fname = /uploadedFile\[@name='([^']+)'\]/.exec(u.searchPath || '')?.[1] || /\[@name='([^']+)'\]$/.exec(u.searchPath || '')?.[1] || u.identifier;
    const pick = R.sources[u.identifier] || R.sources[fname] || R.sources['*'];
    const id = `ds-${R.dataSources.length + 1}`;
    if (pick?.class) {
      R.dataSources.push({ id, type: pick.class, ...(pick.server ? { host: pick.server } : {}), ...(pick.dbname ? { database: pick.dbname } : {}), ...(pick.schema ? { schema: pick.schema } : {}), ...(pick.warehouse ? { warehouse: pick.warehouse } : {}),
        english: `${pick.class} connection for Cognos source ${fname}`, connection: { ...pick } });
    } else if (u.type === 'file') {
      const ext = lc(path.extname(fname)).slice(1);
      R.dataSources.push({ id, type: /^xls/.test(ext) ? 'excel' : ext === 'csv' ? 'csv' : ext || 'file', path: fname, english: `File ${fname} uploaded to Cognos (${u.searchPath || ''})`, connection: { class: /^xls/.test(ext) ? 'excel-direct' : 'textscan', filename: fname } });
      R.gap(`source:${u.identifier}`, `${where}: ${fname} is a file uploaded to Cognos; the target needs that file (or the table it was exported from).`, 'degraded', 'Copy the file next to the run, or point the tables at the warehouse at Pre-check.');
    } else {
      R.dataSources.push({ id, type: R.dialect || 'unknown', english: `Cognos ${u.type || 'data source'} ${fname}`, connection: { class: R.dialect || 'unknown' } });
      R.openQuestions.push({ question: `Which warehouse is the Cognos ${u.type || 'data source'} "${fname}"? It isn't in the data module.`, blocking: false, answer: null });
    }
    dsOf.set(u.identifier, id);
    return id;
  };

  const resolver = (subj) => (n) => {
    if (n.t === 'ident' || n.t === 'item') {
      const e = subj?.items.get(lc(n.name));
      if (e) return R.res(e);
      throw new Residue(`${n.name} is not an item of ${subj ? subj.table.name : 'a query subject'}`);
    }
    const parts = n.parts;
    const s = R.findSubject(parts[parts.length - 2], modId);
    const e = s?.items.get(lc(parts[parts.length - 1]));
    if (!e) throw new Residue(`${parts.join('.')} is not in the data module`);
    return R.res(e);
  };

  const build = (q, depth = 0) => {
    if (subjOf.has(q.identifier)) return subjOf.get(q.identifier);
    if (depth > 10) return null;
    const ref0 = String(q.ref?.[0] || '');
    const m = /^([^.]+)\.(.+)$/.exec(ref0);
    let base = null; let physical; let dataSourceId; let english;
    if (m && uses.has(m[1])) {
      const u = uses.get(m[1]);
      if (u.type === 'module' && !flatItems(q.item).length) {
        R.gap(`table:${q.identifier}`, `${where}: ${q.label || q.identifier} comes from another module (${/@name='([^']+)'\]$/.exec(u.searchPath || '')?.[1] || u.identifier}) whose columns aren't in this export; left out.`, 'degraded', 'Export that module too and migrate it with this one.');
        subjOf.set(q.identifier, null);
        return null;
      }
      dataSourceId = dataSource(u);
      const ds = R.dataSources.find((d) => d.id === dataSourceId);
      const parts = m[2].split('.');
      const table = parts[parts.length - 1]; const schema = parts.length > 1 ? parts[parts.length - 2] : ds.schema;
      if (ds.path) { physical = { table, load: [{ kind: 'file', data_source: dataSourceId, relation: { kind: 'table', table } }] }; english = `sheet ${table} of ${ds.path}`; }
      else { physical = { ...(ds.database ? { database: ds.database } : {}), ...(schema ? { schema } : {}), table, load: [{ kind: 'warehouse', data_source: dataSourceId, relation: { kind: 'table', ...(ds.database ? { database: ds.database } : {}), ...(schema ? { schema } : {}), table } }] }; english = `${[ds.database, schema, table].filter(Boolean).join('.')}`; }
    } else if (byId.has(ref0)) {
      base = build(byId.get(ref0), depth + 1);
      if (!base) { subjOf.set(q.identifier, null); return null; }
      physical = base.table.physical; dataSourceId = base.table.data_source;
      english = q.instanceType === 'reference' || !flatItems(q.item).length ? `another instance of ${base.table.name} (a role it plays, joined on its own)` : `a view over ${base.table.name}`;
    } else {
      R.gap(`table:${q.identifier}`, `${where}: ${q.label || q.identifier} reads ${ref0 || 'nothing the export describes'}; left out.`, 'degraded');
      subjOf.set(q.identifier, null);
      return null;
    }
    const t = R.addTable({ name: nameOf(q), english: `${nameOf(q)}: ${english}.`, physical, data_source: dataSourceId, source_ref: q.identifier });
    const s = R.subject([q.identifier, q.label, t.name], t, modId);
    subjOf.set(q.identifier, s);
    if (q.querySubjectUsage === 'summaryQuery') R.gap(`table:${t.name}`, `${t.name} is a grouped view in Cognos (one row per distinct combination of its columns); it is built over the whole ${base?.table.name || 'source'} table, so make it distinct in the target before joining on it.`, 'degraded', 'Build it as a distinct / grouped table.');
    const own = flatItems(q.item);
    const items = own.length ? own : base ? base.src : [];
    s.src = items;
    const calcs = [];
    for (const it of items) {
      const expr = String(it.expression ?? it.identifier ?? '').trim();
      let ast = null; try { ast = parseCognos(expr); } catch { /* a calculation that doesn't parse */ }
      let col = null;
      if (ast?.t === 'ident' && !base) col = { physical: ast.name };
      else if (ast?.t === 'ident' && base) { const be = base.items.get(lc(ast.name)); if (be?.kind === 'col') col = { physical: be.physical }; }
      else if (ast?.t === 'path' && base && ast.parts.length === 2 && [ref0, q.identifier].includes(ast.parts[0])) {
        const be = base.items.get(lc(ast.parts[1]));
        if (be?.kind === 'col') col = { physical: be.physical };
      }
      if (col) {
        const e = R.addColumn(t, { name: it.label || pretty(it.identifier), physical_name: col.physical, type: typeOf(it.datatype), usage: it.usage, agg: REG_AGG[it.regularAggregate] || null, hidden: !!it.hidden, format: formatOf(it.format) });
        R.setItem(s, [it.identifier, it.label, e.name], e);
        R.factMetric(e, it.label || pretty(it.identifier), `${q.identifier}.${it.identifier}`);
      } else calcs.push(it);
    }
    for (const it of calcs) {
      const def = { name: it.label || pretty(it.identifier), expr: String(it.expression ?? ''), usage: it.usage, regAgg: it.regularAggregate, datatype: it.datatype, format: formatOf(it.format), table: t.name, hidden: !!it.hidden, source_ref: `${q.identifier}.${it.identifier}` };
      def.resolve = resolver(s);
      R.calcDefs.push(def);
      R.setItem(s, [it.identifier, it.label], { kind: 'calc', def });
    }
    return s;
  };
  for (const q of qsList) build(q);

  for (const c of j.calculation || []) {
    const def = { name: c.label || pretty(c.identifier), expr: String(c.expression ?? ''), usage: c.usage, regAgg: c.regularAggregate, datatype: c.datatype, format: formatOf(c.format), table: null, source_ref: `${modId}.${c.identifier}` };
    def.resolve = resolver(null);
    R.calcDefs.push(def);
    // module-level calculations are addressed as [module].[calc] / calc
    (R.moduleItems ||= new Map()).set(lc(c.identifier), { kind: 'calc', def });
    R.moduleItems.set(lc(c.label), { kind: 'calc', def });
  }

  for (const r of j.relationship || []) {
    const L = subjOf.get(r.left?.ref); const Rt = subjOf.get(r.right?.ref);
    const label = r.label || r.identifier;
    if (!L || !Rt) { R.gap(`relationship:${r.identifier}`, `${where}: relationship ${label} joins a table that was left out.`, 'cosmetic'); continue; }
    const links = r.link || [];
    if (!links.length || links.some((k) => k.comparisonOperator && k.comparisonOperator !== 'equalTo')) { R.gap(`relationship:${r.identifier}`, `${where}: relationship ${label} is not a plain equality join; add it by hand.`, 'degraded'); continue; }
    const cols = links.map((k) => [L.items.get(lc(k.leftRef)), Rt.items.get(lc(k.rightRef))]);
    if (cols.some(([a, b]) => a?.kind !== 'col' || b?.kind !== 'col')) { R.gap(`relationship:${r.identifier}`, `${where}: relationship ${label} joins on a calculation; add it by hand.`, 'degraded'); continue; }
    relate(R, { left: L.table.name, right: Rt.table.name, lcols: cols.map(([a]) => `${a.table}.${a.name}`), rcols: cols.map(([, b]) => `${b.table}.${b.name}`), lmax: r.left.maxcard, rmax: r.right.maxcard, lmin: r.left.mincard, rmin: r.right.mincard, src: label });
  }

  for (const f of j.filter || []) {
    let cond = null;
    try { const cx = R.context({ label: f.label || f.identifier, resolve: resolver(null), auto: false, dims: () => null, source: f.expression }); const low = lowerCognos(parseCognos(f.expression), cx); cond = fmt(low.node); } catch (e) { if (!(e instanceof Residue) && !/parse|expected|unexpected/i.test(e.message)) throw e; }
    R.note(`Data module ${modLabel} defines the named filter "${f.label || f.identifier}" (${f.expression})${cond ? ` = ${cond}` : ''}; reports apply it only when they pick it.`);
    R.gap(`filter:${f.identifier}`, `Named filter "${f.label || f.identifier}" of ${where} (${f.expression}) is a reusable definition, not applied by default; there is no neutral named-filter object.`, 'cosmetic', 'Recreate it as a saved filter in the target if people use it.');
  }
  for (const d of j.drillGroup || []) {
    const steps = (d.segment || []).map((sg) => sg.label || sg.identifier);
    R.interactions.push({ kind: 'drill_down', from: '*', english: `Drill path "${d.label || d.identifier}": ${steps.join(' > ')}.` });
  }
  for (const c of j.customSort || []) R.gap(`sort:${c.identifier}`, `${where}: custom sort order ${(c.valueList || []).slice(0, 4).join(', ')}… (for month names and the like) is not carried; sort by a number column in the target.`, 'cosmetic');
}

function relate(R, { left, right, lcols, rcols, lmax, rmax, lmin, rmin, src }) {
  const one = (x) => lc(x) !== 'many';
  let from; let to; let fcols; let tcols; let cardinality;
  if (one(lmax) && !one(rmax)) { from = right; to = left; fcols = rcols; tcols = lcols; cardinality = 'many_to_one'; }
  else if (!one(lmax) && one(rmax)) { from = left; to = right; fcols = lcols; tcols = rcols; cardinality = 'many_to_one'; }
  else if (one(lmax) && one(rmax)) { from = right; to = left; fcols = rcols; tcols = lcols; cardinality = 'one_to_one'; }
  else { from = left; to = right; fcols = lcols; tcols = rcols; cardinality = 'many_to_many'; }
  const inner = lc(lmin || 'one') === 'one' && lc(rmin || 'one') === 'one';
  R.addRelationship({ fromTable: from, toTable: to, from: fcols.length === 1 ? fcols[0] : fcols, to: tcols.length === 1 ? tcols[0] : tcols, cardinality, join: inner ? 'inner' : 'left',
    english: `${cardinality === 'many_to_one' ? `Each ${from} row belongs to one ${to}` : cardinality === 'one_to_one' ? `Each ${from} row matches one ${to} row` : `${from} and ${to} rows match many to many`} (by ${fcols.map((c) => c.slice(from.length + 1)).join(' and ')})${inner ? '; rows with no match are dropped (inner join)' : ''}. Cognos relationship ${src}.` });
}

// ====================================================================== Framework Manager

const FM_TAGS = ['namespace', 'folder', 'queryItemFolder', 'querySubject', 'shortcut', 'calculation', 'queryItem', 'dimension'];
const TRANSPARENT = new Set(['folder', 'queryItemFolder']);
const joinPath = (segs) => segs.map((s) => `[${s}]`).join('.');
const segsOf = (p) => (String(p || '').match(/\[([^\]]*)\]/g) || []).map((s) => s.slice(1, -1));
const leafOf = (p) => segsOf(p).pop() || '';
const parentOf = (p) => joinPath(segsOf(p).slice(0, -1));
const nameOf = (el) => txt(kid(el, 'name'));
const RE_SIMPLE = /^\s*select\s+(?:\*|[\w$]+\s*\.\s*\*)\s*from\s*\[([^\]]+)\]\s*\.\s*\[?([\w$]+)\]?(?:\s+(?:as\s+)?[\w$]+)?\s*$/i;
const RE_MACRO = /#[^#]{1,400}#/g;

export const isFrameworkManager = (root) => root.children.some((c) => c.name === 'project');

export function readFrameworkManager(R, root, file) {
  const project = kid(root, 'project');
  const top = kid(project, 'namespace');
  if (!top) throw new Error('cognos: Framework Manager model has no root namespace');
  const modelName = nameOf(top) || nameOf(project) || path.basename(file);
  R.models.push({ kind: 'framework_manager', name: modelName });
  const where = `Framework Manager model ${modelName}`;
  // path index (rule 1: folders add no path segment)
  const index = new Map();
  const walk = (node, segs) => {
    for (const el of node.children) {
      if (!FM_TAGS.includes(el.name)) continue;
      const n = nameOf(el);
      if (!n) continue;
      const tr = TRANSPARENT.has(el.name);
      const cs = tr ? segs : [...segs, n];
      if (!tr) { const p = joinPath(cs); if (!index.has(p)) index.set(p, { kind: el.name, el, path: p }); }
      walk(el, cs);
    }
  };
  walk(top, []);
  const resolveObj = (p, depth = 0) => {
    const o = index.get(p);
    if (!o || depth > 12) return null;
    if (o.kind === 'shortcut') { const tgt = txt(kid(o.el, 'refobj')); return tgt ? resolveObj(tgt, depth + 1) : null; }
    return o;
  };
  // data sources
  const fmSources = new Map();
  for (const ds of kids(kid(project, 'dataSources'), 'dataSource')) {
    const n = nameOf(ds);
    const cm = txt(kid(ds, 'cmDataSource'));
    const pick = R.sources[cm] || R.sources[n] || R.sources['*'];
    const id = `ds-${R.dataSources.length + 1}`;
    const database = pick?.dbname || txt(kid(ds, 'catalog')) || undefined; const schema = pick?.schema || txt(kid(ds, 'schema')) || undefined;
    const type = pick?.class || R.dialect || 'unknown';
    R.dataSources.push({ id, type, ...(pick?.server ? { host: pick.server } : {}), ...(database ? { database } : {}), ...(schema ? { schema } : {}), ...(pick?.warehouse ? { warehouse: pick.warehouse } : {}),
      english: `Cognos data source ${cm || n}${database ? `, catalog ${database}` : ''}${schema ? `, schema ${schema}` : ''}`, connection: { class: type, ...(pick?.server ? { server: pick.server } : {}), ...(database ? { dbname: database } : {}), ...(schema ? { schema } : {}), ...(pick?.warehouse ? { warehouse: pick.warehouse } : {}) } });
    if (!pick) R.openQuestions.push({ question: `Which warehouse is the Cognos data source "${cm || n}"${database ? ` (catalog ${database})` : ''}? The model names it only.`, blocking: false, answer: null });
    fmSources.set(n, { id, database, schema, name: cm || n });
  }

  // expression text with refobjViaShortcut written as [alias].[leaf] (the role it plays)
  const exprText = (el) => {
    if (!el) return '';
    return el.nodes.map((x) => {
      if (typeof x === 'string') return x;
      if (x.name === 'refobj') return txt(x);
      if (x.name === 'refobjViaShortcut') { const r = kids(x, 'refobj').map(txt); return r.length > 1 ? `${r[0]}.[${leafOf(r[r.length - 1])}]` : r[0] || ''; }
      return exprText(x);
    }).join('').replace(/\s+/g, ' ').trim();
  };
  const refsOfExpr = (el) => {
    const out = [];
    for (const x of el?.children || []) {
      if (x.name === 'refobj') out.push({ item: txt(x) });
      else if (x.name === 'refobjViaShortcut') { const r = kids(x, 'refobj').map(txt); out.push({ alias: r.length > 1 ? r[0] : null, item: r[r.length - 1] }); }
    }
    return out;
  };
  const passthrough = (el) => !!el && el.nodes.every((x) => (typeof x === 'string' ? !x.trim() : ['refobj', 'refobjViaShortcut'].includes(x.name))) && el.children.length > 0;
  // follow a passthrough down to the Database Layer item it reads
  const physicalOf = (p, alias, depth = 0) => {
    const o = resolveObj(p);
    if (!o || depth > 8) return null;
    const ex = kid(o.el, 'expression');
    if (o.kind === 'queryItem' && ex && passthrough(ex)) { const r = refsOfExpr(ex); const last = r[r.length - 1]; return physicalOf(last.item, alias || last.alias, depth + 1); }
    if (o.kind !== 'queryItem' || ex) return null;
    return { obj: o, owner: parentOf(o.path), name: txt(kid(o.el, 'externalName')) || nameOf(o.el), alias };
  };

  const anchors = new Map(); // DB-layer / alias path -> subject
  const byPath = new Map(); // logical / shortcut path -> subject
  const claim = (p, s) => { if (p && !anchors.has(p)) anchors.set(p, s); };
  const physicalTable = (owner, label) => {
    const q = kid(kid(owner.el, 'definition'), 'dbQuery');
    if (!q) return { physical: { table: leafOf(owner.path) } };
    const sql = kid(q, 'sql') ? exprTextPlain(kid(q, 'sql')) : '';
    const ds = fmSources.get(leafOf(txt(kid(kid(q, 'sources'), 'dataSourceRef'))));
    const m = RE_SIMPLE.exec(sql);
    if (m && ds) {
      const rel = { ...(ds.database ? { database: ds.database } : {}), ...(ds.schema ? { schema: ds.schema } : {}), table: m[2] };
      return { physical: { ...rel, load: [{ kind: 'warehouse', data_source: ds.id, relation: { kind: 'table', ...rel } }] }, data_source: ds.id, english: [ds.database, ds.schema, m[2]].filter(Boolean).join('.') };
    }
    const statement = sql.replace(/\[([^\]]+)\]\s*\.\s*\[?([\w$]+)\]?/g, (m0, dsn, tbl) => { const d = fmSources.get(dsn); return d ? [d.database, d.schema, tbl].filter(Boolean).join('.') : m0; });
    if (RE_MACRO.test(statement)) {
      RE_MACRO.lastIndex = 0;
      const macros = statement.match(RE_MACRO);
      R.security.push({ kind: 'row_level', english: `${label} is read through SQL that filters by the signed-in user with a Cognos macro (${macros.join(', ')}); the rule could not be carried and must be rebuilt.`, rule: null, applies_to: [label] });
      R.gap(`security:${label}`, `${label}: its SQL uses the Cognos runtime macro ${macros.join(', ')} (per-user row security). It is kept verbatim and won't run in the target until the macro is replaced by the target's user function.`, 'blocker', 'Rebuild it as the target\'s row-level security (e.g. a rule on the user\'s e-mail) and remove the macro from the SQL.');
    }
    RE_MACRO.lastIndex = 0;
    return { physical: { sql: statement, ...(ds ? { load: [{ kind: 'warehouse', data_source: ds.id, relation: { kind: 'sql', sql: statement } }] } : {}) }, data_source: ds?.id, english: 'custom SQL' };
  };

  const resolver = (subj) => (n) => {
    if (n.t !== 'path') { const e = subj?.items.get(lc(n.name)); if (e) return R.res(e); throw new Residue(`${n.name} is not an item of ${subj?.table?.name || 'the model'}`); }
    return R.res(fmItem(n.parts));
  };
  const fmItem = (parts) => {
    const p = joinPath(parts.slice(0, -1)); const leaf = lc(parts[parts.length - 1]);
    let s = byPath.get(p) || anchors.get(p);
    if (!s) { const o = resolveObj(p); if (o) s = byPath.get(o.path) || anchors.get(o.path); }
    if (!s) s = R.findSubject(parts[parts.length - 2]);
    const e = s?.items.get(leaf) || s?.phys?.get(leaf);
    if (!e) throw new Residue(`${joinPath(parts)} is not in the model's exposed query subjects`);
    return e;
  };
  R.fmItem = fmItem;

  // the subject areas: every shortcut of the presentation layer (the layer namespace with the most shortcuts)
  const shortcutsUnder = (el, out = []) => { for (const c of el.children) { if (c.name === 'shortcut') out.push(c); else if (['namespace', 'folder', 'queryItemFolder'].includes(c.name)) shortcutsUnder(c, out); } return out; };
  let layer = null; let best = 0;
  for (const ns of kids(top, 'namespace')) { const k = shortcutsUnder(ns).length; if (k > best) { best = k; layer = ns; } }
  const exposed = [];
  if (layer) {
    for (const sc of shortcutsUnder(layer)) {
      const target = txt(kid(sc, 'refobj'));
      const o = resolveObj(target);
      if (!o) { R.gap(`shortcut:${nameOf(sc)}`, `${where}: shortcut ${nameOf(sc)} -> ${target} does not resolve; skipped.`, 'cosmetic'); continue; }
      if (o.kind !== 'querySubject') { if (o.kind !== 'dimension') R.gap(`shortcut:${nameOf(sc)}`, `${where}: shortcut ${nameOf(sc)} points at a ${o.kind}, not a query subject; skipped.`, 'cosmetic'); continue; }
      exposed.push({ label: nameOf(sc), target: o, via: [...index.entries()].find(([, v]) => v.el === sc)?.[0] });
    }
    R.note(`${where}: read the ${kids(layer, 'namespace').length || 1} subject area(s) of ${nameOf(layer)} (${kids(layer, 'namespace').map(nameOf).join(', ')}).`);
  } else {
    for (const [p, o] of index) if (o.kind === 'querySubject' && kid(kid(o.el, 'definition'), 'modelQuery')) exposed.push({ label: nameOf(o.el), target: o, via: p });
    if (!exposed.length) for (const [p, o] of index) if (o.kind === 'querySubject') exposed.push({ label: nameOf(o.el), target: o, via: p });
  }

  const done = new Map();
  for (const x of exposed) {
    if (done.has(x.target.path)) { const s = done.get(x.target.path); byPath.set(x.via, s); continue; }
    const qs = x.target.el;
    const raw = [];
    const collect = (el) => { for (const c of el.children) { if (c.name === 'queryItem') raw.push({ el: c, calc: false }); else if (c.name === 'calculation') raw.push({ el: c, calc: true }); else if (c.name === 'queryItemFolder' || c.name === 'folder') collect(c); } };
    collect(qs);
    const cols = []; const calcs = []; const votes = new Map(); const aliasVotes = new Map();
    for (const { el, calc } of raw) {
      const label = nameOf(el); if (!label) continue;
      const ex = kid(el, 'expression');
      const meta = { label, usage: txt(kid(el, 'usage')), regAgg: txt(kid(el, 'regularAggregate')), datatype: txt(kid(el, 'datatype')), hidden: txt(kid(el, 'hidden')) === 'true', el };
      if (!calc && ex && passthrough(ex)) {
        const r = refsOfExpr(ex); const last = r[r.length - 1];
        const ph = physicalOf(last.item, last.alias);
        if (!ph) { calcs.push({ ...meta, expr: exprText(ex) }); continue; }
        votes.set(ph.owner, (votes.get(ph.owner) || 0) + 1);
        if (ph.alias) aliasVotes.set(ph.alias, (aliasVotes.get(ph.alias) || 0) + 1);
        cols.push({ ...meta, physical: ph.name, owner: ph.owner, datatype: meta.datatype || txt(kid(ph.obj.el, 'datatype')) });
      } else if (!calc && !ex) {
        votes.set(x.target.path, (votes.get(x.target.path) || 0) + 1);
        cols.push({ ...meta, physical: txt(kid(el, 'externalName')) || label, owner: x.target.path });
      } else calcs.push({ ...meta, expr: exprText(ex) });
    }
    const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1]);
    const ownerPath = ranked[0]?.[0] || x.target.path;
    const owner = resolveObj(ownerPath) || x.target;
    const ph = physicalTable(owner, x.label);
    const grainKeys = findAll(owner.el, 'determinant').filter((d) => txt(kid(d, 'identifiesRow')) === 'true').flatMap((d) => kids(kid(d, 'key'), 'refobj').map((r) => leafOf(txt(r))));
    const t = R.addTable({ name: x.label, english: `${x.label}: ${ph.english || 'a query subject'} (${x.target.path}).`, physical: ph.physical, data_source: ph.data_source, source_ref: x.target.path, ...(grainKeys.length ? { grain: `one row per ${grainKeys.join(', ')}` } : {}) });
    const s = R.subject([x.label, nameOf(qs)], t, 'fm');
    s.phys = new Map(); s.ownerPath = ownerPath; s.ownerObj = owner;
    done.set(x.target.path, s);
    if (ranked.length > 1) R.gap(`table:${t.name}`, `${where}: ${t.name} reads ${ranked.length} physical tables; it is built over ${leafOf(ownerPath)}, and ${ranked.slice(1).map(([p, k]) => `${k} column(s) of ${leafOf(p)}`).join(', ')} are left out.`, 'degraded', 'Split the query subject or rebuild it as SQL in the target if those columns are needed.');
    for (const c of cols) {
      if (c.owner !== ownerPath) continue;
      const e = R.addColumn(t, { name: c.label, physical_name: c.physical, type: typeOf(c.datatype), usage: c.usage, agg: REG_AGG[c.regAgg] || null, hidden: c.hidden });
      R.setItem(s, [c.label], e); s.phys.set(lc(c.physical), e);
      R.factMetric(e, c.label, `${x.target.path}.[${c.label}]`);
    }
    for (const c of calcs) {
      const def = { name: c.label, expr: c.expr, usage: c.usage, regAgg: c.regAgg, datatype: c.datatype, table: t.name, hidden: c.hidden, source_ref: `${x.target.path}.[${c.label}]` };
      def.resolve = resolver(s);
      R.calcDefs.push(def);
      R.setItem(s, [c.label], { kind: 'calc', def });
    }
    const alias = [...aliasVotes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (alias) { claim(alias, s); s.alias = alias; }
    byPath.set(x.via, s); byPath.set(x.target.path, s);
    if (!alias) claim(ownerPath, s);
    s.embedded = [qs, owner.el];
  }

  // embedded filters (always applied to the query subject)
  for (const s of new Set(done.values())) {
    for (const el of s.embedded) for (const fd of findAll(kid(el, 'filters'), 'filterDefinition')) {
      const label = txt(kid(fd, 'displayName')) || nameOf(fd) || 'filter';
      const expr = exprText(kid(fd, 'expression'));
      const fid = `f-model-${slug(label)}-${hash(s.table.name, label)}`;
      try {
        const cx = R.context({ label, resolve: resolver(s), auto: false, dims: () => null, source: expr });
        const low = lowerCognos(parseCognos(expr), cx);
        if (low.measure) throw new Residue('a filter on a summary');
        const cond = fmt(low.node);
        const field = (cond.match(/\$\{([^}:]+)\}/) || [])[1] || `${s.table.name}.${s.table.columns[0]?.name}`;
        R.filters.push({ id: fid, scope: 'global', applies_to: [], field, english: `Always applied (model filter ${label} on ${s.table.name}): ${expr}.`, condition: cond, control: { kind: 'none' }, source_ref: `${s.table.source_ref}:${label}` });
        R.note(`${s.table.name}: the model filter ${label} (${expr}) is always applied in Cognos (${fd.attrs.application || 'before aggregation'}); it is a report-wide filter here.`);
      } catch (e) {
        if (!(e instanceof Residue)) throw e;
        R.gap(fid, `${s.table.name}: model filter ${label} (${expr}) not converted: ${e.message}.`, 'degraded');
      }
    }
  }

  // relationships (Database Layer joins, between the exposed tables)
  const rels = findAll(top, 'relationship');
  for (const rel of rels) {
    const lp = txt(kid(kid(rel, 'left'), 'refobj')); const rp = txt(kid(kid(rel, 'right'), 'refobj'));
    const L = anchors.get(lp); const Rt = anchors.get(rp);
    const label = nameOf(rel) || `${leafOf(lp)} - ${leafOf(rp)}`;
    if (!L || !Rt || L === Rt) continue;
    let conds = [];
    try {
      const ast = parseCognos(exprText(kid(rel, 'expression')));
      const flat = (n) => (n.t === 'bin' && n.op === 'AND' ? [...flat(n.l), ...flat(n.r)] : [n]);
      conds = flat(ast);
      if (conds.some((c) => !(c.t === 'bin' && c.op === '=' && c.l.t === 'path' && c.r.t === 'path'))) throw new Error('not an equality join');
    } catch (e) { R.gap(`relationship:${label}`, `${where}: relationship ${label} is not a plain equality join (${e.message}); add it by hand.`, 'degraded'); continue; }
    const side = (parts) => {
      const p = joinPath(parts.slice(0, -1)); const leaf = parts[parts.length - 1];
      const s = anchors.get(p) || (resolveObj(p) && anchors.get(resolveObj(p).path));
      if (!s) return null;
      let e = s.phys.get(lc(leaf));
      if (!e) {
        const db = resolveObj(joinPath([...segsOf(resolveObj(p)?.path || p), leaf]));
        e = R.addColumn(s.table, { name: leaf, physical_name: leaf, type: typeOf(txt(kid(db?.el, 'datatype'))) || 'integer', usage: 'key', hidden: true });
        s.phys.set(lc(leaf), e);
      }
      return { s, ref: `${e.table}.${e.name}` };
    };
    const pairs = conds.map((c) => [side(c.l.parts), side(c.r.parts)]);
    if (pairs.some(([a, b]) => !a || !b)) { R.gap(`relationship:${label}`, `${where}: relationship ${label}: a join column could not be bound.`, 'degraded'); continue; }
    const lcols = []; const rcols = [];
    for (const [a, b] of pairs) { if (a.s === L) { lcols.push(a.ref); rcols.push(b.ref); } else { lcols.push(b.ref); rcols.push(a.ref); } }
    relate(R, { left: L.table.name, right: Rt.table.name, lcols, rcols, lmax: txt(kid(kid(rel, 'left'), 'maxcard')), rmax: txt(kid(kid(rel, 'right'), 'maxcard')), lmin: txt(kid(kid(rel, 'left'), 'mincard')), rmin: txt(kid(kid(rel, 'right'), 'mincard')), src: label });
  }

  // what has no neutral form
  for (const d of findAll(top, 'dimension')) {
    const hs = kids(d, 'hierarchy').map((h) => `${nameOf(h)} (${kids(h, 'level').map(nameOf).join(' > ')})`);
    R.gap(`dimension:${nameOf(d)}`, `${where}: DMR dimension "${nameOf(d)}"${hs.length ? ` with hierarchy ${hs.join('; ')}` : ''} is OLAP metadata over the relational model; it is not converted.`, 'degraded', 'Rebuild the drill path as a hierarchy in the target.');
  }
  for (const pm of kids(kid(project, 'parameterMaps'), 'parameterMap')) R.gap(`parameter-map:${nameOf(pm)}`, `${where}: parameter map "${nameOf(pm)}" (session-parameter substitution) is not translated; any SQL or filter that uses it needs a manual review.`, 'degraded');
  for (const sv of kids(kid(project, 'securityViews'), 'securityView')) {
    const sets = findAll(sv, 'set').map((st) => `${st.attrs.includeRule || 'include'} ${kids(st, 'refobj').map(txt).join(', ')}`);
    R.gap(`security-view:${nameOf(sv)}`, `${where}: security view ${nameOf(sv)} (${sets.join('; ')}) limits which objects a package shows; object-level access is set up in the target's sharing, not in the model.`, 'cosmetic');
  }
  for (const pk of kids(kid(project, 'packages'), 'package')) R.note(`${where}: package ${nameOf(pk)}${txt(kid(pk, 'description')) ? ` (${txt(kid(pk, 'description'))})` : ''} publishes ${txt(findAll(pk, 'viewref')[0]) || 'the model'}.`);
}

function exprTextPlain(el) {
  return el.nodes.map((x) => (typeof x === 'string' ? x : exprTextPlain(x))).join(' ').replace(/\s+/g, ' ').trim();
}
