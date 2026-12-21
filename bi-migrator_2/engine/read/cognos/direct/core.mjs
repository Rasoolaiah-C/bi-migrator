// The shared state of one Cognos read: tables, columns, the item index every expression resolves through,
// calculated fields, metrics, residue and gaps. model.mjs (data modules, Framework Manager) fills the model;
// report.mjs reads report specifications against it; index.mjs assembles the summary.

import { createHash } from 'node:crypto';
import { english, pretty, refsIn, structureEnglish, Residue, walkN } from '../../../summary/neutral.mjs';
import { parseCognos, ParseError } from './expr.mjs';
import { lowerCognos, fmt, REG_AGG } from './lower.mjs';

export const hash = (...p) => createHash('sha1').update(p.join('|')).digest('hex').slice(0, 8);
export const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';
export const lc = (s) => String(s ?? '').trim().toLowerCase();

// Cognos data types (data modules: NVARCHAR(16), BIGINT ...; Framework Manager: characterLength16, int32 ...)
export function typeOf(dt) {
  const d = lc(dt);
  if (!d) return null;
  if (/char|text|string|clob|graphic/.test(d)) return 'text';
  if (/^(big|small|tiny)?int|^int(16|32|64)?|integer/.test(d)) return 'integer';
  if (/decimal|numeric|double|float|real|number|money/.test(d)) return 'number';
  if (/^date$/.test(d)) return 'date';
  if (/timestamp|datetime|^time$/.test(d)) return 'timestamp';
  if (/bool/.test(d)) return 'boolean';
  return null;
}

// Cognos format JSON ({"formatGroup":{"currencyFormat":{"decimalSize":"2"}}}) -> a neutral format string
export function formatOf(f) {
  let g;
  try { g = (typeof f === 'string' ? JSON.parse(f) : f)?.formatGroup; } catch { return undefined; }
  if (!g) return undefined;
  const [kind, o = {}] = Object.entries(g)[0] || [];
  const dec = Number.isFinite(Number(o.decimalSize)) && o.decimalSize !== '' ? Number(o.decimalSize) : null;
  const frac = (n) => (n ? `.${'0'.repeat(n)}` : '');
  if (kind === 'percentFormat') return `0${frac(dec ?? 1)}%`;
  if (kind === 'currencyFormat') return `$#,##0${frac(dec ?? 2)}`;
  if (kind === 'numberFormat') { if (dec === null && o.useGrouping === undefined) return undefined; return `${o.useGrouping === 'false' ? '0' : '#,##0'}${frac(dec ?? 0)}`; }
  return undefined;
}

export class Reader {
  constructor({ sources = {}, dialect } = {}) {
    this.sources = sources || {}; this.dialect = dialect;
    this.tables = []; this.relationships = []; this.dataSources = [];
    this.calcFields = []; this.metrics = []; this.residue = []; this.gaps = [];
    this.params = new Map(); this.filters = []; this.pages = []; this.interactions = []; this.security = [];
    this.parity = []; this.notes = []; this.openQuestions = []; this.calcDefs = [];
    this.subjects = []; // { keys:Set(lc), module, table, items: Map(lc -> entry) }
    this.inferred = new Set();
    this.reports = []; this.models = [];
  }

  gap(item, english, severity = 'degraded', suggestion) {
    if (this.gaps.some((g) => g.item === item && g.english === english)) return;
    this.gaps.push({ item, english, severity, ...(suggestion ? { suggestion } : {}) });
  }
  note(t) { if (!this.notes.includes(t)) this.notes.push(t); }

  // ------------------------------------------------------------------ tables and columns
  uniqueTable(base) { let n = base; let k = 2; while (this.tables.some((t) => lc(t.name) === lc(n))) n = `${base} (${k++})`; return n; }
  addTable({ name, english: en, physical, data_source, source_ref, grain }) {
    const n = this.uniqueTable(name);
    const t = { id: `t-${slug(n)}-${hash('table', n)}`, name: n, english: en || `Table ${n}.`, ...(grain ? { grain } : {}), ...(data_source ? { data_source } : {}), physical, columns: [], source_ref };
    this.tables.push(t);
    return t;
  }
  taken(table, name) { return table.columns.some((c) => lc(c.name) === lc(name)) || this.calcFields.some((c) => c.table === table.name && lc(c.name) === lc(name)); }
  uniqueColumn(table, base) { let n = base; let k = 2; while (this.taken(table, n)) n = `${base} (${k++})`; return n; }
  // a physical column; returns the item entry the index keeps for it
  addColumn(table, { name, physical_name, type, usage, agg, hidden, format }) {
    const n = this.uniqueColumn(table, name);
    const t = type || 'text';
    const role = usage === 'fact' ? 'measure_base' : t === 'date' || t === 'timestamp' ? 'date' : /(^|[\s_])(key|id|code)$/i.test(name) || usage === 'key' ? 'key' : 'dimension';
    table.columns.push({ name: n, ...(physical_name && physical_name !== n ? { physical_name } : {}), type: t, role, ...(hidden ? { hidden: true } : {}), ...(format ? { format } : {}) });
    return { kind: 'col', table: table.name, name: n, physical: physical_name || n, type: t, fact: usage === 'fact', agg: agg || null, hidden: !!hidden, format };
  }
  subject(keys, table, module) {
    const s = { keys: new Set(keys.filter(Boolean).map(lc)), module: lc(module), table, items: new Map() };
    this.subjects.push(s);
    return s;
  }
  setItem(subj, keys, entry) { for (const k of keys) if (k && !subj.items.has(lc(k))) subj.items.set(lc(k), entry); }
  findSubject(key, module) {
    const hits = this.subjects.filter((s) => s.keys.has(lc(key)));
    return hits.find((s) => module && s.module === lc(module)) || hits[0];
  }

  // an item entry -> what an expression binds to
  res(entry) {
    if (entry.kind === 'col') return { kind: 'col', ref: `${entry.table}.${entry.name}`, type: entry.type, fact: entry.fact, agg: entry.agg, table: entry.table };
    if (entry.kind === 'calc') return this.lowerCalc(entry.def);
    if (entry.kind === 'metric') return { kind: 'metric', name: entry.name, agg: null };
    throw new Residue('unknown item');
  }

  // a report / model reference with no model behind it: the table and column are inferred from the path
  inferColumn(tableName, colName, hint = {}) {
    let s = this.subjects.find((x) => x.inferred && x.keys.has(lc(tableName)));
    if (!s) {
      const t = this.addTable({ name: pretty(tableName), physical: { table: tableName }, source_ref: tableName });
      s = this.subject([tableName], t); s.inferred = true;
      this.inferred.add(t.name);
    }
    let e = s.items.get(lc(colName));
    if (!e) {
      const fact = !!hint.fact;
      e = this.addColumn(s.table, { name: pretty(colName), physical_name: colName, type: hint.type || (fact ? 'number' : 'text'), usage: fact ? 'fact' : 'attribute', agg: fact ? hint.agg || null : null });
      this.setItem(s, [colName], e);
    }
    return e;
  }

  // ------------------------------------------------------------------ metrics and calculated fields
  uniqueMetric(base) { let n = base; let k = 2; while (this.metrics.some((m) => lc(m.name) === lc(n))) n = `${base} (${k++})`; return n; }
  metricId(name) { return `m-${slug(name)}-${hash('metric', name)}`; }
  fieldId(table, name) { return `cf-${slug(table)}-${slug(name)}-${hash('field', table, name)}`; }
  homeOf(node) { const r = refsIn(node).find((x) => !/^(metric|param|field):/.test(x)); return r ? r.split('.')[0] : undefined; }
  tableOfRef(ref) { return this.tables.find((t) => ref.startsWith(`${t.name}.`) && (t.columns.some((c) => `${t.name}.${c.name}` === ref) || this.calcFields.some((c) => c.table === t.name && `${t.name}.${c.name}` === ref))); }

  // a metric's structure as a comparable key (to reuse an identical metric instead of duplicating it)
  static sig(m) { return JSON.stringify([m.formula, m.grain || null, m.window || null, m.filters || null]); }
  sameMetric(m) { const s = Reader.sig(m); return this.metrics.find((x) => !x.hidden && x.formula && Reader.sig(x) === s); }

  // lowering context shared by model calculations and report items
  context({ label, resolve, auto, dims, source }) {
    const cx = {
      label, resolve, auto, dims, notes: [], created: [], params: new Set(),
      note: (t) => { if (!cx.notes.includes(t)) cx.notes.push(t); },
      param: (name) => { const p = this.param(name); cx.params.add(p.name); return p.name; },
      helper: ({ formula, grain, window: win, what }) => {
        const name = this.uniqueMetric(`${label} (part ${cx.created.length + 1})`);
        const m = { id: this.metricId(name), name, hidden: true, english: '', formula: fmt(formula), home_table: this.homeOf(formula), ...(grain ? { grain } : {}), ...(win ? { window: win } : {}), confidence: 'exact', source_expression: source, source_language: 'cognos', source_ref: label, notes: `part of ${label}: ${what}` };
        m.english = `${capital(english(formula))}${structureEnglish({ grain, window: win }) ? `, ${structureEnglish({ grain, window: win })}` : ''}.`;
        this.metrics.push(m); cx.created.push(name);
        return name;
      },
    };
    return cx;
  }

  // lower one expression; returns { kind: 'metric', ... } | { kind: 'row', ... } (not yet added to the summary)
  lowerText(text, cx) {
    let ast;
    try { ast = parseCognos(text); } catch (e) { if (e instanceof ParseError) throw new Residue(`the expression doesn't parse (${e.message})`); throw e; }
    return this.lowerAst(ast, cx);
  }
  lowerAst(ast, cx) {
    const out = lowerCognos(ast, cx);
    if (cx.forceAgg && !out.measure) {
      out.node = { t: 'call', fn: cx.forceAgg, args: [out.node] }; out.measure = true; out.type = 'number';
    }
    let def = { formula: out.node };
    // the whole expression is one structured part: it is the metric itself
    if (out.node.t === 'ref' && out.node.name.startsWith('metric:') && cx.created.includes(out.node.name.slice(7))) {
      const h = out.node.name.slice(7);
      const i = this.metrics.findIndex((m) => m.name === h);
      const hm = this.metrics.splice(i, 1)[0];
      cx.created.splice(cx.created.indexOf(h), 1);
      def = { formulaText: hm.formula, grain: hm.grain, window: hm.window };
    }
    return { ...out, ...def };
  }

  // turn a lowered expression into a metric (dedupes identical ones); returns its name
  addMetric({ name, low, cx, source, source_ref, format, hidden, reuse = true, extra = {} }) {
    const formula = low.formulaText || fmt(low.formula);
    const m = { formula, ...(low.grain ? { grain: low.grain } : {}), ...(low.window ? { window: low.window } : {}) };
    if (reuse) { const same = this.sameMetric(m); if (same) return same.name; }
    const n = this.uniqueMetric(name);
    const struct = structureEnglish({ grain: low.grain, window: low.window });
    const en = low.formulaText ? `"${n}"${struct ? `: ${struct}` : ''}.` : `${capital(english(low.formula))}${struct ? `, ${struct}` : ''}.`;
    const home = low.formula ? this.homeOf(low.formula) : this.homeOf(parseRefs(formula));
    this.metrics.push({ id: this.metricId(n), name: n, ...(hidden ? { hidden: true } : {}), english: en, formula, ...(home ? { home_table: home } : {}), ...(format ? { format } : {}), ...m,
      ...this.confidence(cx), source_expression: source, source_language: 'cognos', source_ref, ...extra });
    this.usedBy(cx, n);
    return n;
  }
  addField({ table, name, low, cx, source, source_ref, format }) {
    const formula = fmt(low.formula);
    const same = this.calcFields.find((c) => c.table === table && c.formula === formula);
    if (same) return same.name;
    const t = this.tables.find((x) => x.name === table);
    const n = this.uniqueColumn(t, name);
    this.calcFields.push({ id: this.fieldId(table, n), name: n, table, type: low.type && low.type !== 'null' ? low.type : 'text', english: `${capital(english(low.formula))}.`, formula, ...(format ? { format } : {}),
      ...this.confidence(cx), source_expression: source, source_language: 'cognos', source_ref });
    this.usedBy(cx, n);
    return n;
  }
  confidence(cx) { return cx.notes.length ? { confidence: 'interpreted', notes: cx.notes.join('; ') } : { confidence: 'exact' }; }
  usedBy(cx, name) { for (const p of cx.params) { const x = this.params.get(lc(p)); if (x && !x.used_by.includes(name)) x.used_by.push(name); } }

  unresolved({ kind, name, table, source, source_ref, reason, type }) {
    let id; let n;
    const twin = this.metrics.find((m) => m.confidence === 'unresolved' && m.source_expression === source && (m.name === name || m.name.startsWith(`${name} (`)));
    if (kind !== 'field' && twin) return { kind: 'metric', name: twin.name, unresolved: true };
    if (kind === 'field' && table) {
      n = this.uniqueColumn(this.tables.find((x) => x.name === table), name); id = this.fieldId(table, n);
      this.calcFields.push({ id, name: n, table, type: type || 'text', english: `Not converted automatically: ${reason}.`, formula: null, confidence: 'unresolved', source_expression: source, source_language: 'cognos', source_ref });
    } else {
      kind = 'metric';
      n = this.uniqueMetric(name); id = this.metricId(n);
      this.metrics.push({ id, name: n, english: `Not converted automatically: ${reason}.`, formula: null, confidence: 'unresolved', source_expression: source, source_language: 'cognos', source_ref });
    }
    this.residue.push({ id, kind, name: n, source_expression: source, reason });
    this.gap(id, `${kind === 'metric' ? 'Metric' : 'Calculated field'} "${n}" (${String(source).replace(/\s+/g, ' ').slice(0, 200)}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one; the target gets a named placeholder until then.');
    return kind === 'metric' ? { kind: 'metric', name: n, unresolved: true } : { kind: 'col', ref: `${table}.${n}`, type: type || 'text', table, unresolved: true };
  }

  // ------------------------------------------------------------------ model calculations (lazily, once each)
  // def = { name, expr, usage, regAgg, datatype, format, table (or null), resolve, source_ref, hidden }
  lowerCalc(def) {
    if (def.res) return def.res;
    if (def.busy) throw new Residue(`"${def.name}" refers to itself`);
    def.busy = true;
    try {
      const calculated = lc(def.regAgg) === 'calculated';
      const cx = this.context({ label: def.name, resolve: def.resolve, auto: calculated, dims: () => null, source: def.expr });
      try {
        const low = this.lowerText(def.expr, cx);
        const constant = !low.measure && !refsIn(low.formula).length && (calculated || def.usage === 'fact');
        if (low.measure || constant) {
          if (!constant && !calculated && def.usage !== 'fact' && !low.grain && !low.window) cx.note('a summary inside a model calculation: computed at the grain of the visual that shows it');
          const name = this.addMetric({ name: def.name, low, cx, source: def.expr, source_ref: def.source_ref, format: def.format, hidden: def.hidden, reuse: false });
          def.res = { kind: 'metric', name, agg: null };
        } else {
          const tables = new Set(refsIn(low.formula).filter((r) => !/^(metric|param):/.test(r)).map((r) => this.tableOfRef(r)?.name).filter(Boolean));
          const table = def.table || (tables.size === 1 ? [...tables][0] : null);
          if (!table) throw new Residue(tables.size ? 'a row-level calculation across several tables' : 'a calculation that reads no table');
          if ([...tables].some((t) => t !== table)) throw new Residue('a row-level calculation that reads another table');
          const name = this.addField({ table, name: def.name, low: { ...low, type: typeOf(def.datatype) || low.type }, cx, source: def.expr, source_ref: def.source_ref, format: def.format });
          def.res = { kind: 'col', ref: `${table}.${name}`, type: typeOf(def.datatype) || low.type || 'text', fact: def.usage === 'fact', agg: REG_AGG[def.regAgg] || null, table };
        }
      } catch (e) {
        if (!(e instanceof Residue)) throw e;
        for (const h of cx.created) { const i = this.metrics.findIndex((m) => m.name === h); if (i >= 0) this.metrics.splice(i, 1); }
        const asField = !calculated && def.usage !== 'fact' && def.table;
        def.res = this.unresolved({ kind: asField ? 'field' : 'metric', name: def.name, table: def.table, source: def.expr, source_ref: def.source_ref, reason: e.message, type: typeOf(def.datatype) });
      }
      return def.res;
    } finally { def.busy = false; }
  }

  // a fact column's default summary as a metric (what Cognos shows when the column is dropped on a visual)
  factMetric(entry, label, source_ref) {
    if (!entry.fact || !entry.agg || entry.hidden) return;
    const ref = `\${${entry.table}.${entry.name}}`;
    const formula = `${entry.agg}(${ref})`;
    if (this.metrics.some((m) => m.formula === formula && !m.grain && !m.window)) return;
    const name = this.uniqueMetric(label);
    this.metrics.push({ id: this.metricId(name), name, english: `${capital({ SUM: 'total', AVG: 'average', MIN: 'lowest', MAX: 'highest', COUNT: 'number of', COUNT_DISTINCT: 'number of distinct', MEDIAN: 'median', STDDEV: 'standard deviation of', VARIANCE: 'variance of' }[entry.agg] || entry.agg)} ${pretty(entry.name)}.`,
      formula, home_table: entry.table, ...(entry.format ? { format: entry.format } : {}), confidence: 'exact', source_expression: `${entry.agg.toLowerCase()}(${entry.physical})`, source_language: 'cognos', source_ref, notes: 'the column\'s default summary in the Cognos model' });
  }

  // ------------------------------------------------------------------ parameters
  param(name) {
    const k = lc(name);
    if (!this.params.has(k)) this.params.set(k, { id: `prm-${slug(name)}-${hash('param', name)}`, name, english: '', type: null, used_by: [], source_ref: name });
    return this.params.get(k);
  }

  // relationships: the first ones that connect two tables are active; one closing a loop is kept inactive
  addRelationship(r) {
    const parent = this._uf ||= new Map();
    const find = (x) => { while (parent.has(x) && parent.get(x) !== x) x = parent.get(x); return x; };
    const a = find(r.fromTable); const b = find(r.toTable);
    const active = a !== b;
    if (active) parent.set(a, b);
    else this.note(`Relationship ${r.fromTable} -> ${r.toTable} closes a loop of joins; it is kept inactive (Cognos picks the join path per query).`);
    const { fromTable, toTable, ...rest } = r;
    this.relationships.push({ ...rest, active });
  }
}

export const capital = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
function parseRefs(formula) { const out = { t: 'x', refs: [] }; for (const m of String(formula).matchAll(/\$\{([^}]+)\}/g)) out.refs.push({ t: 'ref', name: m[1] }); return out; }
export { walkN };
