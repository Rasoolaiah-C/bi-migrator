// Tableau .twb XML -> neutral intermediate representation (IR).
// The IR is tool-agnostic: datasources (connections, physical tables, joins,
// columns, calcs), parameters, worksheets (mark + shelves + encodings + filters)
// and dashboards (sized zones). model.mjs / report.mjs turn it into Power BI.

import { parseXml, kids, kid, find, findAll, localName } from './xml.mjs';

export const stripBrackets = (s) => {
  if (s == null) return s;
  s = String(s).trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  return s.replace(/\]\]/g, ']');
};

// "[DEMO].[ORDERS]" / "[DB].[SCHEMA].[T]" -> ['DEMO','ORDERS']
export function splitBracketPath(s) {
  const parts = [];
  const re = /\[((?:[^\]]|\]\])*)\]/g;
  let m;
  while ((m = re.exec(s || ''))) parts.push(m[1].replace(/\]\]/g, ']'));
  return parts.length ? parts : s ? [s] : [];
}

// A shelf / encoding field reference: "[ds].[sum:Sales:qk]".
const REF_RE = /\[((?:[^\]]|\]\])*)\]\.\[((?:[^\]]|\]\])*)\]/g;
const DERIVATIONS = new Set([
  'none', 'sum', 'avg', 'min', 'max', 'cnt', 'ctd', 'cntd', 'med', 'attr', 'usr', 'std', 'stp', 'var', 'vrp',
  'yr', 'qr', 'mn', 'dy', 'wk', 'wd', 'hr', 'mt', 'sc', 'mdy', 'my', 'qy',
  'tyr', 'tqr', 'tmn', 'twk', 'tdy', 'thr', 'tmt', 'tsc',
  // quick table calcs (flagged downstream)
  'pcto', 'pctd', 'rsum', 'ravg', 'rmin', 'rmax', 'rank', 'diff', 'pdiff', 'mavg', 'msum', 'cume', 'pctr',
]);

export function parseFieldRef(dsName, inner) {
  inner = inner.replace(/\]\]/g, ']');
  if (inner === ':Measure Names' || inner === 'Measure Names') return { ds: dsName, special: 'measure-names' };
  if (inner === 'Multiple Values' || inner === ':Measure Values') return { ds: dsName, special: 'measure-values' };
  const parts = inner.split(':');
  if (parts.length < 3) return { ds: dsName, field: inner, derivations: ['none'], typeSuffix: '' };
  const typeSuffix = parts.pop();
  const derivations = [];
  while (parts.length > 1 && DERIVATIONS.has(parts[0])) derivations.push(parts.shift());
  return { ds: dsName, field: parts.join(':'), derivations: derivations.length ? derivations : ['none'], typeSuffix };
}

export function parseShelf(text) {
  const out = [];
  if (!text) return out;
  REF_RE.lastIndex = 0;
  let m;
  while ((m = REF_RE.exec(text))) out.push(parseFieldRef(m[1].replace(/\]\]/g, ']'), m[2]));
  return out;
}

const unquote = (v) => {
  if (v == null) return v;
  const s = String(v).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  if (s.startsWith('#') && s.endsWith('#')) return s.slice(1, -1);
  return s;
};

// ---------------------------------------------------------------- datasources

function parseConnections(connNode) {
  const conns = [];
  if (!connNode) return conns;
  const named = findAll(connNode, 'named-connection');
  for (const nc of named) {
    const c = kid(nc, 'connection');
    if (c) conns.push({ name: nc.attrs.name, caption: nc.attrs.caption, ...connAttrs(c) });
  }
  if (!named.length && connNode.attrs.class && connNode.attrs.class !== 'federated') {
    conns.push({ name: connNode.attrs.name || connNode.attrs.class, ...connAttrs(connNode) });
  }
  return conns;
}

function connAttrs(c) {
  const a = c.attrs;
  return {
    class: a.class,
    server: a.server,
    port: a.port,
    dbname: a.dbname,
    schema: a.schema,
    warehouse: a.warehouse,
    filename: a.filename || a.directory,
    httpPath: a['v-http-path'] || a.httppath,
    project: a.project || a['EXECCATALOG'] || a.dbname,
    authentication: a.authentication,
  };
}

// Flatten a <relation> tree into tables + join clauses.
function walkRelation(rel, acc) {
  if (!rel) return;
  const type = rel.attrs.type;
  if (type === 'table') {
    const path = splitBracketPath(rel.attrs.table);
    const table = path[path.length - 1];
    const schema = path.length >= 2 ? path[path.length - 2] : undefined;
    const database = path.length >= 3 ? path[path.length - 3] : undefined;
    const cols = findAll(rel, 'column').map((c) => ({ name: c.attrs.name, datatype: c.attrs.datatype }));
    acc.tables.push({ id: rel.attrs.name, connection: rel.attrs.connection, kind: 'table', database, schema, table, columns: cols });
  } else if (type === 'text') {
    acc.tables.push({ id: rel.attrs.name, connection: rel.attrs.connection, kind: 'sql', sql: rel.text.trim(), columns: [] });
  } else if (type === 'join') {
    const clause = kid(rel, 'clause');
    const exprs = clause ? collectEquiPairs(kid(clause, 'expression')) : [];
    const subs = kids(rel, 'relation');
    for (const s of subs) walkRelation(s, acc);
    for (const [l, r] of exprs) {
      const lp = splitBracketPath(l);
      const rp = splitBracketPath(r);
      acc.joins.push({
        joinType: rel.attrs.join || 'inner',
        leftTable: lp.length > 1 ? lp[0] : undefined, leftColumn: lp[lp.length - 1],
        rightTable: rp.length > 1 ? rp[0] : undefined, rightColumn: rp[rp.length - 1],
      });
    }
    if (!exprs.length && clause) acc.gaps.push({ kind: 'join', detail: `join on non-equality / computed key in relation '${rel.attrs.name || ''}' was not converted` });
  } else if (type === 'union') {
    acc.gaps.push({ kind: 'union', detail: `union relation '${rel.attrs.name}' — build it as a Power Query Table.Combine or a warehouse view` });
    acc.tables.push({ id: rel.attrs.name, connection: rel.attrs.connection, kind: 'unsupported', columns: [] });
  } else if (type === 'collection') {
    for (const s of kids(rel, 'relation')) walkRelation(s, acc);
  } else if (type) {
    acc.gaps.push({ kind: 'relation', detail: `relation type '${type}' (${rel.attrs.name || ''}) not supported` });
  }
}

function collectEquiPairs(expr) {
  if (!expr) return [];
  const op = expr.attrs.op;
  const subs = kids(expr, 'expression');
  if (op === 'AND') return subs.flatMap(collectEquiPairs);
  if (op === '=' && subs.length === 2) {
    const [a, b] = subs.map((s) => s.attrs.op);
    if (/^\[.*\]$/.test(a) && /^\[.*\]$/.test(b) && !kids(subs[0], 'expression').length && !kids(subs[1], 'expression').length) return [[a, b]];
  }
  return [];
}

function parseColumnEl(c) {
  const a = c.attrs;
  const calcEl = kid(c, 'calculation');
  const col = {
    name: stripBrackets(a.name),
    caption: a.caption,
    datatype: a.datatype,
    role: a.role,
    type: a.type,
    hidden: a.hidden === 'true',
    defaultFormat: a['default-format'],
  };
  if (a['param-domain-type']) col.paramDomain = a['param-domain-type'];
  if (calcEl) {
    const cls = calcEl.attrs.class;
    if (cls === 'tableau') {
      col.calc = { formula: calcEl.attrs.formula ?? '', isTableCalc: !!kid(calcEl, 'table-calc') };
      const tcEl = kid(calcEl, 'table-calc');
      if (tcEl?.attrs['ordering-type']) col.tableCalcOrdering = tcEl.attrs['ordering-type'];
    } else if (cls === 'categorical-bin') {
      col.group = {
        source: stripBrackets(calcEl.attrs.column),
        default: calcEl.attrs.default != null ? unquote(calcEl.attrs.default) : undefined,
        bins: kids(calcEl, 'bin').map((b) => ({
          value: unquote(b.attrs.value),
          others: b.attrs.others === 'true',
          members: kids(b, 'value').map((v) => unquote(v.text)),
        })),
      };
    } else if (cls === 'bin') {
      col.bin = { source: stripBrackets(calcEl.attrs.formula || calcEl.attrs.column || ''), size: calcEl.attrs['size-parameter'] || calcEl.attrs.size };
    } else {
      col.unsupportedCalc = cls;
    }
  }
  return col;
}

function parseDatasource(dsEl, gaps) {
  const name = dsEl.attrs.name;
  const caption = dsEl.attrs.caption || name;
  const connNode = kid(dsEl, 'connection');
  const connections = parseConnections(connNode);
  const acc = { tables: [], joins: [], gaps: [] };

  // Tableau Desktop writes <object-graph> as a direct child of <datasource> (after </connection>);
  // older / hand-edited files carry it inside <connection>. Search the whole datasource.
  const graph = find(dsEl, 'object-graph');
  if (graph) {
    const objectTables = {};
    for (const obj of findAll(graph, 'object')) {
      const rel = find(kid(obj, 'properties') || obj, 'relation');
      const before = acc.tables.length;
      walkRelation(rel, acc);
      for (let k = before; k < acc.tables.length; k++) acc.tables[k].objectId = obj.attrs.id;
      objectTables[obj.attrs.id] = acc.tables[before];
      if (acc.tables[before]) acc.tables[before].caption = obj.attrs.caption;
    }
    for (const r of findAll(graph, 'relationship')) {
      const pairs = collectEquiPairs(kid(r, 'expression'));
      const first = kid(r, 'first-end-point')?.attrs['object-id'];
      const second = kid(r, 'second-end-point')?.attrs['object-id'];
      for (const [l, rr] of pairs) {
        acc.joins.push({
          joinType: 'relationship',
          leftTable: objectTables[first]?.id, leftColumn: stripBrackets(l),
          rightTable: objectTables[second]?.id, rightColumn: stripBrackets(rr),
          logical: true,
        });
      }
      if (!pairs.length) acc.gaps.push({ kind: 'relationship', detail: 'logical relationship on a non-equality / computed key was not converted' });
    }
  } else if (connNode) {
    const rel = kids(connNode, 'relation')[0];
    walkRelation(rel, acc);
  }

  // metadata-records: physical columns + owning table
  const meta = [];
  for (const mr of findAll(connNode || dsEl, 'metadata-record')) {
    if (mr.attrs.class !== 'column') continue;
    const t = (k) => kid(mr, k)?.text?.trim();
    meta.push({
      remoteName: t('remote-name'),
      localName: stripBrackets(t('local-name')),
      parent: stripBrackets(t('parent-name')),
      localType: t('local-type'),
    });
  }

  const columns = kids(dsEl, 'column').map(parseColumnEl);
  for (const g of acc.gaps) gaps.push({ ...g, datasource: caption });

  return { name, caption, connections, tables: acc.tables, joins: acc.joins, metadata: meta, columns };
}

function parseParameters(dsEl) {
  return kids(dsEl, 'column').map((c) => {
    const col = parseColumnEl(c);
    const members = findAll(c, 'member').map((m) => ({ value: unquote(m.attrs.value), alias: m.attrs.alias }));
    const range = kid(c, 'range');
    return {
      name: col.name,
      caption: col.caption || col.name,
      datatype: col.datatype,
      domain: col.paramDomain || 'any',
      value: unquote(c.attrs.value ?? col.calc?.formula),
      members,
      range: range ? { min: range.attrs.min, max: range.attrs.max, step: range.attrs.granularity } : undefined,
    };
  });
}

// ---------------------------------------------------------------- worksheets

function parseGroupFilter(gf) {
  if (!gf) return null;
  const fn = gf.attrs.function;
  if (fn === 'member') return { include: [unquote(gf.attrs.member)] };
  if (fn === 'union') {
    const vals = [];
    for (const g of kids(gf, 'groupfilter')) {
      const r = parseGroupFilter(g);
      if (!r || !r.include) return { unsupported: 'union of non-member filters' };
      vals.push(...r.include);
    }
    return { include: vals };
  }
  if (fn === 'except') {
    const subs = kids(gf, 'groupfilter');
    const base = subs[0] && subs[0].attrs.function === 'level-members';
    const ex = subs[1] && parseGroupFilter(subs[1]);
    if (base && ex?.include) return { exclude: ex.include };
    return { unsupported: 'except filter' };
  }
  if (fn === 'level-members') return { all: true };
  if (fn === 'end') {
    const ord = findAll(gf, 'groupfilter').find((g) => g.attrs.function === 'order');
    return { topN: { count: gf.attrs.count, end: gf.attrs.end, by: gf.attrs.expression || ord?.attrs.expression || 'field order' } };
  }
  if (fn === 'order') return { sort: { direction: gf.attrs.direction, by: gf.attrs.expression } };
  if (fn === 'filter') return { condition: gf.attrs.expression };
  return { unsupported: `groupfilter function '${fn}'` };
}

function parseWorksheet(ws) {
  const table = kid(ws, 'table');
  const view = kid(table, 'view');
  const dsList = kids(kid(view, 'datasources'), 'datasource').map((d) => d.attrs.name);
  const deps = {};
  for (const dd of kids(view, 'datasource-dependencies')) {
    const ds = dd.attrs.datasource;
    deps[ds] = {
      columns: kids(dd, 'column').map(parseColumnEl),
      instances: kids(dd, 'column-instance').map((ci) => ({
        name: stripBrackets(ci.attrs.name),
        column: stripBrackets(ci.attrs.column),
        derivation: ci.attrs.derivation,
        tableCalc: kid(ci, 'table-calc')?.attrs,
      })),
    };
  }

  const filters = [];
  for (const f of kids(view, 'filter')) {
    const ref = parseShelf(f.attrs.column)[0];
    const gf = parseGroupFilter(kid(f, 'groupfilter'));
    const entry = { cls: f.attrs.class, ref, ...gf };
    if (f.attrs.class === 'quantitative') {
      const t = (k) => kid(f, k)?.text?.trim();
      entry.range = { min: t('min'), max: t('max') };
    } else if (f.attrs.class === 'relative-date') {
      entry.relativeDate = { ...f.attrs };
    }
    filters.push(entry);
  }

  const panes = findAll(table, 'pane');
  const pane = panes[0];
  const mark = kid(pane, 'mark')?.attrs.class || 'Automatic';
  // one mark per pane: a dual axis has a pane per measure, possibly with different marks
  const marks = panes.map((p) => kid(p, 'mark')?.attrs.class || 'Automatic');
  const encodings = {};
  const encEl = pane && kid(pane, 'encodings');
  for (const e of kids(encEl)) {
    const ref = e.attrs.column ? parseShelf(e.attrs.column)[0] : null;
    if (!ref) continue;
    (encodings[e.name] ||= []).push(ref);
  }

  const titleRuns = findAll(kid(ws, 'layout-options') || {}, 'run').map((r) => r.text).join('').trim();

  return {
    name: ws.attrs.name,
    title: titleRuns || undefined,
    datasources: dsList,
    dependencies: deps,
    mark,
    marks,
    rows: parseShelf(kid(table, 'rows')?.text),
    cols: parseShelf(kid(table, 'cols')?.text),
    encodings,
    filters,
  };
}

// ---------------------------------------------------------------- dashboards

function parseDashboard(db) {
  const size = kid(db, 'size')?.attrs || {};
  const width = Number(size.maxwidth || size.minwidth || size.width) || 1000;
  const height = Number(size.maxheight || size.minheight || size.height) || 800;
  const zones = [];
  const walk = (z) => {
    for (const c of kids(z, 'zone')) {
      const a = c.attrs;
      const type = a['type-v2'] || a.type || (a.name ? 'viz' : 'layout');
      // zone coords are in 1/100000 of the dashboard; missing ones (hand-edited/minimal XML) fill the canvas
      const n = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);
      const box = {
        x: Math.round((n(a.x, 0) / 100000) * width),
        y: Math.round((n(a.y, 0) / 100000) * height),
        w: Math.round((n(a.w, 100000) / 100000) * width),
        h: Math.round((n(a.h, 100000) / 100000) * height),
        sized: ['x', 'y', 'w', 'h'].some((k) => a[k] !== undefined && a[k] !== ''), // false: report.mjs lays it out
      };
      if (type === 'viz' && a.name) zones.push({ kind: 'worksheet', worksheet: a.name, ...box });
      else if (type === 'filter') zones.push({ kind: 'filter', worksheet: a.name, ref: parseShelf(a.param)[0], mode: a.mode, ...box });
      else if (type === 'paramctrl') zones.push({ kind: 'parameter', param: stripBrackets(splitBracketPath(a.param).pop()), mode: a.mode, ...box });
      else if (type === 'text') zones.push({ kind: 'text', text: findAll(c, 'run').map((r) => r.text).join(''), ...box });
      else if (type === 'title') zones.push({ kind: 'title', ...box });
      else if (!type.startsWith('layout') && type !== 'empty') zones.push({ kind: 'other', zoneType: type, worksheet: a.name, ...box });
      walk(c);
    }
  };
  walk(kid(db, 'zones'));
  return { name: db.attrs.name, width, height, zones };
}

// ---------------------------------------------------------------- entry point

export function parseWorkbook(xmlText) {
  const doc = parseXml(xmlText);
  const root = doc.children.find((c) => c.name === 'workbook' || c.name === 'datasource');
  if (!root) throw new Error('not a Tableau workbook/datasource (no <workbook> or <datasource> root)');
  const gaps = [];
  const dsEls = root.name === 'datasource' ? [root] : kids(kid(root, 'datasources'), 'datasource');
  const datasources = [];
  let parameters = [];
  for (const d of dsEls) {
    if (d.attrs.name === 'Parameters') parameters = parseParameters(d);
    else datasources.push(parseDatasource(d, gaps));
  }
  const worksheets = kids(kid(root, 'worksheets'), 'worksheet').map(parseWorksheet);
  const dashboards = kids(kid(root, 'dashboards'), 'dashboard')
    .filter((d) => d.attrs.type !== 'storyboard')
    .map(parseDashboard);
  const stories = kids(kid(root, 'dashboards'), 'dashboard').filter((d) => d.attrs.type === 'storyboard');
  for (const s of stories) gaps.push({ kind: 'story', detail: `story '${s.attrs.name}' not converted — Power BI uses bookmarks; rebuild by hand` });
  return { version: root.attrs.version, datasources, parameters, worksheets, dashboards, gaps };
}

export { localName };
