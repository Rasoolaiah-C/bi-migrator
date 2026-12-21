// Amazon QuickSight (analysis / dashboard definitions + datasets) -> bi-summary.json, read directly: no Power BI
// model, no DAX in between.
//
//   const { summary, residue } = await quicksightDirectToSummary(input, { sources, name, dialect, extract });
//
//   loading   ATA's loader (read/quicksight/via-powerbi/vendor/quicksight.mjs loadQs, unchanged): describe-analysis /
//             describe-dashboard definitions, describe-data-set and describe-data-source JSON
//   parser    ATA's calculated-field parser (vendor/qsexpr.mjs parseQs, unchanged); its Power BI half is not used
//   model     model.mjs: datasets -> tables (one per logical-table leaf), relationships (one per join, several
//             column pairs -> column lists), data sources, row filters pushed into the table's SQL
//   lowering  lower.mjs: calculated fields -> neutral formula + grain (LAC-A / LAC-W) / window (table
//             calculations) / time intelligence (period over period); row-level -> calculated fields,
//             aggregated -> metrics
//   report    here: parameters, sheets -> pages, visuals (field wells, sort, layout), filter groups -> filters and
//             top N, filter controls, text boxes, actions -> interactions, row-level security -> gaps
//
// `input`: an export folder (or a single file, or an upload folder holding the export in sub-folders); every *.json
// under it is offered to the loader. `sources` maps QuickSight data source ids (or names, or "*") to warehouses,
// the same file as ATA's --sources. residue[] lists what has no faithful neutral form; each is already in the
// summary as an `unresolved` item with a gap, for summary/fallback.mjs.

import fs from 'node:fs';
import path from 'node:path';
import { loadQs } from '../via-powerbi/vendor/quicksight.mjs';
import { N, Residue, render, tidy, english, pretty, refsIn, structureEnglish } from '../../../summary/neutral.mjs';
import { QsModel, slug, hash, arnId, CAST_TYPE } from './model.mjs';
import { QsLowering, parseExpr, PARAM } from './lower.mjs';

const SRC_LANG = 'quicksight';
const AGG = { SUM: 'SUM', AVERAGE: 'AVG', MIN: 'MIN', MAX: 'MAX', COUNT: 'COUNT', DISTINCT_COUNT: 'COUNT_DISTINCT', MEDIAN: 'MEDIAN', STDEV: 'STDDEV', STDEVP: 'STDDEV_POP', VAR: 'VARIANCE', VARP: 'VAR_POP' };
const ALABEL = { SUM: 'Sum of', AVG: 'Average of', MIN: 'Min of', MAX: 'Max of', COUNT: 'Count of', COUNT_DISTINCT: 'Distinct count of', MEDIAN: 'Median of', STDDEV: 'Std dev of', STDDEV_POP: 'Population std dev of', VARIANCE: 'Variance of', VAR_POP: 'Population variance of' };
const QSFN = { SUM: 'sum', AVG: 'avg', MIN: 'min', MAX: 'max', COUNT: 'count', COUNT_DISTINCT: 'distinct_count', MEDIAN: 'median', STDDEV: 'stdev', STDDEV_POP: 'stdevp', VARIANCE: 'var', VAR_POP: 'varp' };
const GRAN = { YEAR: ['year', 'Year'], QUARTER: ['quarter', 'Quarter'], MONTH: ['month', 'Month'], WEEK: ['week', 'Week'], DAY: ['day', 'Day'], HOUR: ['hour', 'Hour'], MINUTE: ['minute', 'Minute'], SECOND: ['second', 'Second'] };
const PTYPE = { StringParameterDeclaration: 'text', IntegerParameterDeclaration: 'integer', DecimalParameterDeclaration: 'number', DateTimeParameterDeclaration: 'date' };
const REL_UNIT = { YEAR: 'year', QUARTER: 'quarter', MONTH: 'month', WEEK: 'week', DAY: 'day', HOUR: 'hour', MINUTE: 'minute' };
const KIND_EN = { kpi: 'KPI', gauge: 'Gauge', column: 'Column chart', bar: 'Bar chart', stacked_column: 'Stacked column chart', stacked_bar: 'Stacked bar chart', line: 'Line chart', area: 'Area chart', combo: 'Combo chart', pie: 'Pie chart', donut: 'Donut chart', table: 'Table', pivot: 'Pivot table', scatter: 'Scatter plot', treemap: 'Treemap', heatmap: 'Heatmap', map_point: 'Map', map_filled: 'Filled map', funnel: 'Funnel', waterfall: 'Waterfall', box: 'Box plot', histogram: 'Histogram', filter_control: 'Filter control', text: 'Text' };

function jsonFiles(p, depth = 6, out = []) {
  if (!fs.existsSync(p)) throw new Error(`quicksight: ${p} not found`);
  if (!fs.statSync(p).isDirectory()) { out.push(p); return out; }
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    const f = path.join(p, e.name);
    if (e.isDirectory()) { if (depth > 0 && !/^(node_modules|\.git|__pycache__)$/.test(e.name)) jsonFiles(f, depth - 1, out); } else if (/\.json$/i.test(e.name)) out.push(f);
  }
  return out;
}

export async function quicksightDirectToSummary(input, { sources = {}, name, dialect, extract } = {}) {
  const at = path.resolve(input);
  const qs = loadQs(jsonFiles(at));
  if (!qs.analyses.length && !qs.datasets.size) throw new Error(`quicksight: no analysis, dashboard or dataset definition under ${input}`);
  const r = new QuickSightReader(qs, { sources, dialect });
  r.build();
  return r.summary(name || qs.analyses[0]?.name || [...qs.datasets.values()][0]?.Name || 'QuickSight Migration', at, extract);
}

export class QuickSightReader {
  constructor(qs, { sources, dialect } = {}) {
    this.qs = qs;
    this.gaps = []; this.notes = []; this.questions = []; this.residue = [];
    this.model = new QsModel(qs, { sources, dialect, gap: (...a) => this.gap(...a), note: (s) => this.note(s), question: (q) => this.questions.push({ question: q, blocking: false, answer: null }) });
    this.calcFields = []; this.metrics = []; this.metricNames = new Set(); this.fieldNames = new Set();
    this.parameters = []; this.paramIndex = new Map();
    this.filters = []; this.pages = []; this.interactions = []; this.security = []; this.parity = [];
    this.implicit = new Map(); this.buckets = new Map(); this.bucketBase = new Map(); this.inline = new Map();
    this.along = new Map(); this.dsCalcMap = new Map();
  }

  gap(item, text, severity = 'degraded', suggestion) {
    if (this.gaps.some((g) => g.item === item && g.english === text)) return;
    this.gaps.push({ item, english: text, severity, ...(suggestion ? { suggestion } : {}) });
  }
  note(s) { if (!this.notes.includes(s)) this.notes.push(s); }

  // ---------------------------------------------------------------- names
  uniqueMetric(base, table) {
    let n = String(base).trim() || 'Metric';
    if (this.metricNames.has(n.toLowerCase()) && table) n = `${base} (${table})`;
    let k = 2; const b = n;
    while (this.metricNames.has(n.toLowerCase())) n = `${b} ${k++}`;
    this.metricNames.add(n.toLowerCase());
    return n;
  }
  uniqueField(table, base) {
    const t = this.model.tables.find((x) => x.name === table);
    const taken = (n) => this.fieldNames.has(`${table}.${n}`.toLowerCase()) || t?.columns.some((c) => c.name.toLowerCase() === n.toLowerCase());
    let n = base; let k = 2;
    if (taken(n)) n = `${base} (calc)`;
    const b = n;
    while (taken(n)) n = `${b} ${k++}`;
    this.fieldNames.add(`${table}.${n}`.toLowerCase());
    return n;
  }

  // ---------------------------------------------------------------- build
  build() {
    if (!this.qs.analyses.length) {
      for (const ds of this.qs.datasets.values()) { const rec = this.model.dataset(ds.Arn || ds.DataSetId); if (rec) { this.datasetCalcs(rec); this.datasetSecurity(rec); } }
      this.gap('report', 'The export has no analysis or dashboard definition; only the datasets are migrated.', 'cosmetic');
      return this;
    }
    for (const a of this.qs.analyses) this.analysis(a);
    return this;
  }

  analysis(a) {
    a.scopes = new Map();
    for (const d of a.DataSetIdentifierDeclarations || []) {
      const rec = this.model.dataset(d.DataSetArn);
      if (!rec) continue;
      const calcs = new Map();
      for (const c of a.CalculatedFields || []) if (c.DataSetIdentifier === d.Identifier) calcs.set(c.Name, { name: c.Name, expression: c.Expression, origin: 'analysis', key: `calc:${a.id}|${d.Identifier}|${c.Name}`, state: 'new' });
      a.scopes.set(d.Identifier, { a, ident: d.Identifier, rec, calcs, key: `${a.id}|${d.Identifier}` });
    }
    for (const c of a.CalculatedFields || []) if (!a.scopes.has(c.DataSetIdentifier)) {
      const id = `m-${slug(c.Name)}-${hash(a.id, c.DataSetIdentifier, c.Name)}`;
      this.unresolvedItem({ id, name: this.uniqueMetric(c.Name), kind: 'metric', source: c.Expression, ref: `${a.id}:${c.Name}`, reason: `its dataset ${c.DataSetIdentifier} isn't in the export` });
    }
    this.params(a);
    this.addressing(a);
    for (const s of a.scopes.values()) { this.datasetCalcs(s.rec); this.datasetSecurity(s.rec); }
    for (const s of a.scopes.values()) for (const e of s.calcs.values()) this.quiet(() => this.define(e, s));
    for (const sheet of a.Sheets || []) this.sheet(a, sheet);
  }

  // ---------------------------------------------------------------- references
  dsCalcs(rec) {
    if (this.dsCalcMap.has(rec.key)) return this.dsCalcMap.get(rec.key);
    const m = new Map();
    for (const c of rec.created) m.set(c.name, { name: c.name, expression: c.expression, origin: 'dataset', key: `dscalc:${rec.key}|${c.name}`, state: 'new' });
    for (const c of rec.casts) m.set(c.name, { name: c.name, cast: c, origin: 'cast', key: `cast:${rec.key}|${c.name}`, state: 'new', expression: `cast of ${c.raw}` });
    this.dsCalcMap.set(rec.key, m);
    return m;
  }
  dsScope(rec) { return { a: null, rec, calcs: null, key: `ds:${rec.key}` }; }
  datasetCalcs(rec) { for (const e of this.dsCalcs(rec).values()) this.quiet(() => this.define(e, this.dsScope(rec))); }
  quiet(f) { try { return f(); } catch (e) { if (!(e instanceof Residue)) throw e; return null; } }

  resolve(scope, name) {
    const rec = scope.rec;
    const c = rec.cols.get(name);
    if (c && !c.cast) return { kind: 'column', ref: `${c.leaf.name}.${c.name}`, type: c.type, table: c.leaf.name, column: c.name };
    const dc = this.dsCalcs(rec).get(name);
    if (dc) return this.define(dc, this.dsScope(rec));
    const ac = scope.calcs?.get(name);
    if (ac) return this.define(ac, scope);
    throw new Residue(`{${name}} isn't a column or calculated field of dataset ${rec.name}`);
  }

  param(a, name) {
    const p = a && this.paramIndex.get(`${a.id}|${name}`);
    if (!p) throw new Residue(a ? `parameter \${${name}} isn't declared in the analysis` : `dataset parameter \${${name}}`);
    if (p.multi) throw new Residue(`parameter \${${name}} holds several values (the neutral parameter holds one)`);
    return { name: p.item.name, type: p.item.type };
  }

  // ---------------------------------------------------------------- calculated fields
  define(entry, scope, parentAlong) {
    if (entry.state === 'busy') throw new Residue(`{${entry.name}} refers to itself`);
    if (entry.state === 'new') {
      entry.state = 'busy';
      try { entry.binding = this.lowerCalc(entry, scope, this.along.get(entry.key) || parentAlong || this.currentAlong); } finally { entry.state = 'done'; }
    }
    if (entry.binding.kind === 'unresolved') throw new Residue(`{${entry.name}} isn't converted (${entry.binding.reason})`);
    return entry.binding;
  }

  lowerCalc(entry, scope, along) {
    const rec = scope.rec;
    const sourceRef = scope.a ? `${scope.a.id}:${scope.ident}.${entry.name}` : `${rec.name}.${entry.name}`;
    const notes = []; const helpers = []; const tables = new Set();
    const prevAlong = this.currentAlong; this.currentAlong = along;
    const cx = {
      notes, along, bucketBase: this.bucketBase,
      resolve: (n) => { const b = this.resolve(scope, n); if (b.table) tables.add(b.table); return b; },
      param: (n) => this.param(scope.a, n),
      helper: (spec, suffix) => {
        const hname = this.uniqueMetric(`${entry.name} (${suffix || `part ${helpers.length + 1}`})`);
        helpers.push({ name: hname, spec });
        return hname;
      },
    };
    try {
      if (entry.cast) return this.castField(entry, rec);
      const r = new QsLowering(cx).top(parseExpr(entry.expression));
      const structure = !!(r.grain || r.window || r.time_intelligence);
      if (entry.mustAgg && !r.agg && !structure) throw new Residue('a visual value that isn\'t aggregated');
      const home = this.model.homeOf(rec, [...tables]) || rec.root?.name;
      if (r.agg || structure) {
        for (const h of helpers) this.pushMetric({ name: h.name, home, spec: h.spec, source: entry.expression, ref: sourceRef, hidden: true, parent: entry.name, notes });
        const name = this.uniqueMetric(entry.name, home);
        const m = this.pushMetric({ name, home, spec: r, source: entry.expression, ref: sourceRef, notes, key: entry.key });
        return { kind: 'metric', name: m.name };
      }
      if (helpers.length) throw new Residue('a row-level field built on a level-aware aggregation');
      const table = this.model.homeOf(rec, [...tables]);
      if (!table) throw new Residue(`it reads columns of tables that aren't related one to another (${[...tables].join(', ')})`);
      const name = this.uniqueField(table, entry.name);
      const formula = tidy(render(r.ast));
      const type = r.ty || 'text';
      this.calcFields.push({
        id: `cf-${slug(table)}-${slug(name)}-${hash(entry.key, name)}`, name, table, type,
        english: `${pretty(name)}: ${english(r.ast)}, per ${table} row.`, formula,
        confidence: notes.length ? 'interpreted' : 'exact', ...(notes.length ? { notes: notes.join('; ') } : {}),
        source_expression: entry.expression, source_language: SRC_LANG, source_ref: sourceRef,
      });
      for (const p of refsIn(r.ast).filter((x) => x.startsWith('param:'))) this.parameters.find((q) => q.name === p.slice(6))?.used_by.push(name);
      return { kind: 'field', ref: `${table}.${name}`, type, table };
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      for (const h of helpers) this.metricNames.delete(h.name.toLowerCase());
      const looksAgg = entry.mustAgg || /\b(sum|avg|min|max|count|distinct_?count|median|stdevp?|varp?|percentile\w*|\w+over|\w+if|percentoftotal|running\w+|rank|denserank|percentilerank|lag|lead|difference|percentdifference|window\w+|periodover\w+|periodtodate\w+|firstvalue|lastvalue)\s*\(/i.test(entry.expression || '');
      const home = entry.cast ? entry.cast.leaf.name : this.model.homeOf(rec, [...tables]) || rec.root?.name;
      if (looksAgg || !home) {
        const name = this.uniqueMetric(entry.name, home);
        this.unresolvedItem({ id: `m-${slug(name)}-${hash(entry.key, name)}`, name, kind: 'metric', home, source: entry.expression, ref: sourceRef, reason: e.message });
      } else {
        const name = this.uniqueField(home, entry.name);
        this.unresolvedItem({ id: `cf-${slug(home)}-${slug(name)}-${hash(entry.key, name)}`, name, kind: 'calculated_field', table: home, source: entry.expression, ref: sourceRef, reason: e.message });
      }
      return { kind: 'unresolved', reason: e.message };
    } finally { this.currentAlong = prevAlong; }
  }

  castField(entry, rec) {
    const c = entry.cast; const table = c.leaf.name;
    const iso = !c.format || /^yyyy-MM-dd('T'| )?(HH:mm:ss(\.SSS)?)?$/.test(c.format);
    if (['date', 'timestamp'].includes(c.to) && c.from === 'text' && !iso) throw new Residue(`the text column is read as a date with the pattern '${c.format}'; the neutral language parses only ISO dates`);
    const ast = N.cast(N.ref(`${table}.${c.raw}`), CAST_TYPE[c.to]);
    const name = this.uniqueField(table, c.name);
    const notes = c.from === 'text' && ['integer', 'number'].includes(c.to) ? ['QuickSight skips text that isn\'t a number; a warehouse CAST may fail on it'] : [];
    this.calcFields.push({ id: `cf-${slug(table)}-${slug(name)}-${hash(entry.key)}`, name, table, type: c.to, english: `${pretty(name)}: ${pretty(c.raw)} read as ${c.to}, per ${table} row.`, formula: tidy(render(ast)), confidence: notes.length ? 'interpreted' : 'exact', ...(notes.length ? { notes: notes.join('; ') } : {}), source_expression: `CastColumnTypeOperation ${c.name} -> ${c.to}${c.format ? ` (format ${c.format})` : ''}`, source_language: SRC_LANG, source_ref: `${rec.name}.${c.name}` });
    return { kind: 'field', ref: `${table}.${name}`, type: c.to, table };
  }

  pushMetric({ name, home, spec, source, ref, hidden, parent, notes = [], key }) {
    const ast = spec.ast;
    const formula = tidy(render(ast));
    const st = [structureEnglish({ filters: [], grain: spec.grain }), windowEnglish(spec.window)].filter(Boolean).join(', ');
    const ti = spec.time_intelligence ? `, ${spec.time_intelligence.type === 'prior_year' ? 'for the same period a year before' : `for the ${spec.time_intelligence.n > 1 ? `${spec.time_intelligence.n} ` : ''}${spec.time_intelligence.unit}${spec.time_intelligence.n > 1 ? 's' : ''} before`}` : '';
    const m = {
      id: `m-${slug(name)}-${hash(key || ref, name)}`, name, ...(hidden ? { hidden: true } : {}), ...(home ? { home_table: home } : {}),
      english: `${english(ast)}${st ? `, ${st}` : ''}${ti}.`.replace(/^./, (c) => c.toUpperCase()),
      formula, ...(spec.grain ? { grain: spec.grain } : {}), ...(spec.window ? { window: spec.window } : {}), ...(spec.time_intelligence ? { time_intelligence: spec.time_intelligence } : {}),
      confidence: notes.length ? 'interpreted' : 'exact', ...(notes.length || parent ? { notes: [...(parent ? [`part of ${parent}`] : []), ...notes].join('; ') } : {}),
      source_expression: source, source_language: SRC_LANG, source_ref: ref,
    };
    this.metrics.push(m);
    for (const p of refsIn(ast).filter((x) => x.startsWith('param:'))) this.parameters.find((q) => q.name === p.slice(6))?.used_by.push(name);
    return m;
  }

  unresolvedItem({ id, name, kind, home, table, source, ref, reason }) {
    const base = { id, name, english: `Not converted automatically: ${reason}.`, formula: null, confidence: 'unresolved', source_expression: source, source_language: SRC_LANG, source_ref: ref };
    if (kind === 'metric') this.metrics.push({ ...base, ...(home ? { home_table: home } : {}) });
    else this.calcFields.push({ ...base, table, type: 'text' });
    this.residue.push({ id, kind, name, ...(table ? { table } : {}), source_expression: source, reason });
    this.gap(id, `${kind === 'metric' ? 'Metric' : 'Calculated field'} "${name}" (${String(source).replace(/\s+/g, ' ').slice(0, 160)}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one; the target gets a named placeholder until then.');
  }

  // ---------------------------------------------------------------- parameters
  params(a) {
    for (const decl of a.ParameterDeclarations || []) {
      const [kind, d] = Object.entries(decl)[0] || [];
      if (!d?.Name) continue;
      const type = PTYPE[kind] || 'text';
      const multi = d.ParameterValueType === 'MULTI_VALUED';
      const dv = d.DefaultValues || {};
      let def = dv.StaticValues?.length ? dv.StaticValues[0] : null;
      if (def !== null && type === 'date') def = String(def).slice(0, 10);
      if (def !== null && (type === 'integer' || type === 'number')) def = Number(def);
      let name = d.Name; let k = 2;
      while (this.parameters.some((p) => p.name === name)) name = `${d.Name} (${k++})`;
      const extra = [];
      if (multi) extra.push(`it holds several values in QuickSight${dv.StaticValues?.length > 1 ? ` (default ${dv.StaticValues.join(', ')})` : ''}`);
      if (dv.DynamicValue) extra.push(`its default comes from each user's rows of ${dv.DynamicValue.DefaultValueColumn?.ColumnName || 'a dataset column'}`);
      if (dv.RollingDate) extra.push(`it defaults to ${dv.RollingDate.Expression}`);
      const item = { id: `prm-${slug(name)}-${hash(a.id, d.Name)}`, name, english: `Parameter ${name} (${type}${multi ? ', several values' : ''})${extra.length ? `; ${extra.join('; ')}` : ''}.`, type, default: def, allowed: { kind: 'any' }, used_by: [], source_ref: `${a.id}:${d.Name}` };
      if (multi) this.gap(item.id, `Parameter ${name} holds several values in QuickSight; the neutral parameter holds one, so the formulas and filters that read it aren't converted.`, 'degraded', 'Rebuild it as a multi-select filter in the target.');
      if (dv.DynamicValue) this.gap(item.id, `Parameter ${name}: its per-user default (from ${dv.DynamicValue.DefaultValueColumn?.ColumnName || 'a dataset column'} by ${dv.DynamicValue.UserNameColumn?.ColumnName || dv.DynamicValue.GroupNameColumn?.ColumnName || 'user'}) isn't migrated.`, 'degraded');
      if (dv.RollingDate) this.gap(item.id, `Parameter ${name}: its rolling default (${dv.RollingDate.Expression}) isn't migrated; set the default in the target.`, 'cosmetic');
      this.parameters.push(item);
      this.paramIndex.set(`${a.id}|${d.Name}`, { item, multi });
    }
    for (const sheet of a.Sheets || []) for (const pc of sheet.ParameterControls || []) {
      const [kind, d] = Object.entries(pc)[0] || [];
      const p = this.paramIndex.get(`${a.id}|${d?.SourceParameterName}`)?.item;
      if (!p) continue;
      const vals = d.SelectableValues?.Values;
      if (vals?.length && p.allowed.kind === 'any') p.allowed = { kind: 'list', values: vals.map((v) => (p.type === 'integer' || p.type === 'number' ? Number(v) : v)) };
      if (kind === 'Slider' && p.allowed.kind === 'any') p.allowed = { kind: 'range', min: d.MinimumValue, max: d.MaximumValue, step: d.StepSize };
    }
  }

  // ---------------------------------------------------------------- the fields each table calculation is computed along
  addressing(a) {
    for (const sheet of a.Sheets || []) for (const vv of sheet.Visuals || []) {
      const [, v] = Object.entries(vv)[0] || [];
      const all = fieldsOf(v);
      const dims = [];
      for (const f of all.dims) { const b = this.tryDim(a, f); if (b?.ref && !b.ref.startsWith('metric:')) dims.push(b.ref); }
      for (const f of all.meas) {
        const [kind, d] = Object.entries(f)[0];
        let entry = null;
        if (kind === 'CalculatedMeasureField') { try { entry = this.inlineEntry(a, d, v, all.meas.length).entry; } catch (e) { if (!(e instanceof Residue)) throw e; } } else {
          const s = a.scopes.get(d.Column?.DataSetIdentifier);
          entry = s && (s.calcs.get(d.Column.ColumnName) || this.dsCalcs(s.rec).get(d.Column.ColumnName));
        }
        if (entry && !this.along.has(entry.key) && dims.length) this.along.set(entry.key, [...new Set(dims)]);
      }
    }
  }
  tryDim(a, f) { try { return this.dim(a, f); } catch (e) { if (!(e instanceof Residue)) throw e; return null; } }

  // ---------------------------------------------------------------- field wells
  scopeOf(a, col) {
    const s = a.scopes.get(col?.DataSetIdentifier);
    if (!s) throw new Residue(`dataset ${col?.DataSetIdentifier} isn't migrated`);
    return s;
  }

  // a dimension field -> { ref } (a date at a granularity -> its truncated field)
  dim(a, f) {
    const [kind, d0] = Object.entries(f)[0];
    const d = d0.UnaggregatedField || d0;
    const s = this.scopeOf(a, d.Column);
    const b = this.resolve(s, d.Column.ColumnName);
    if (b.kind === 'metric') return { ref: `metric:${b.name}`, meas: true, ident: s.ident };
    if (kind === 'DateDimensionField' && d.DateGranularity && GRAN[d.DateGranularity]) return { ref: this.bucket(b, d.DateGranularity), ident: s.ident };
    return { ref: b.ref, ident: s.ident };
  }

  bucket(b, gran) {
    const key = `${b.ref}|${gran}`;
    if (this.buckets.has(key)) return this.buckets.get(key);
    const [unit, label] = GRAN[gran];
    const col = b.ref.slice(b.table.length + 1);
    const base = N.ref(b.ref);
    const ast = unit === 'week' ? N.call('DATEADD', [N.str('day'), N.num(-1), N.call('DATE_TRUNC', [N.str('week'), N.call('DATEADD', [N.str('day'), N.num(1), base])])]) : N.call('DATE_TRUNC', [N.str(unit), base]);
    const name = this.uniqueField(b.table, `${col} (${label})`);
    this.calcFields.push({ id: `cf-${slug(b.table)}-${slug(name)}-${hash(key)}`, name, table: b.table, type: ['hour', 'minute', 'second'].includes(unit) ? 'timestamp' : 'date', english: `${pretty(col)} at ${unit} level${unit === 'week' ? ' (weeks starting on Sunday, as QuickSight)' : ''}, per ${b.table} row.`, formula: tidy(render(ast)), confidence: 'exact', source_expression: `{${col}} at ${gran} granularity`, source_language: SRC_LANG, source_ref: `${b.ref}@${gran}`, hidden: true });
    const ref = `${b.table}.${name}`;
    this.buckets.set(key, ref); this.bucketBase.set(ref, b.ref);
    return ref;
  }

  // a measure field -> { ref: 'metric:...' }
  measure(a, f, v) {
    const [kind, d] = Object.entries(f)[0];
    if (kind === 'CalculatedMeasureField') return this.inlineMetric(a, d, v);
    const s = this.scopeOf(a, d.Column);
    const b = this.resolve(s, d.Column.ColumnName);
    if (b.kind === 'metric') return { ref: `metric:${b.name}`, ident: s.ident };
    const af = d.AggregationFunction;
    let fn;
    if (kind === 'NumericalMeasureField') {
      if (af?.PercentileAggregation) throw new Residue(`percentile ${af.PercentileAggregation.PercentileValue} aggregation in the field well`);
      fn = AGG[af?.SimpleNumericalAggregation || (typeof af === 'string' ? af : null) || 'SUM'];
    } else fn = AGG[(typeof af === 'string' ? af : af?.SimpleNumericalAggregation) || 'COUNT'];
    if (!fn) throw new Residue(`aggregation ${JSON.stringify(af)}`);
    return { ref: `metric:${this.implicitMetric(b, fn, d.Column.ColumnName, fmtOf(d.FormatConfiguration), `${a.id}:${d.FieldId}`)}`, ident: s.ident };
  }

  implicitMetric(b, fn, colName, format, ref) {
    const key = `${b.ref}|${fn}`;
    if (this.implicit.has(key)) return this.implicit.get(key);
    const name = this.uniqueMetric(`${ALABEL[fn]} ${colName}`, b.table);
    const ast = N.call(fn, [N.ref(b.ref)]);
    this.metrics.push({ id: `m-${slug(name)}-${hash(key)}`, name, home_table: b.table, english: `${english(ast).replace(/^./, (c) => c.toUpperCase())} (the visual's own aggregation).`, formula: tidy(render(ast)), ...(format ? { format } : {}), confidence: 'exact', source_expression: `${QSFN[fn]}({${colName}})`, source_language: SRC_LANG, source_ref: ref });
    this.implicit.set(key, name);
    return name;
  }

  // a calculated measure written on the visual itself
  inlineEntry(a, d, v, count) {
    const refs = [...String(d.Expression).matchAll(/(?<!\$)\{([^}]+)\}/g)].map((m) => m[1]);
    const scopes = [...a.scopes.values()];
    const has = (s, r) => s.rec.cols.has(r) || this.dsCalcs(s.rec).has(r) || s.calcs.has(r);
    const s = scopes.find((x) => refs.every((r) => has(x, r))) || (scopes.length === 1 ? scopes[0] : null);
    if (!s) throw new Residue(`no dataset of the analysis has ${refs.map((r) => `{${r}}`).join(', ')}`);
    const norm = String(d.Expression).replace(/\s+/g, '').toLowerCase();
    const same = [...s.calcs.values()].find((c) => String(c.expression).replace(/\s+/g, '').toLowerCase() === norm);
    if (same) return { entry: same, scope: s };
    const key = `inline:${s.key}|${norm}`;
    if (!this.inline.has(key)) {
      const title = titleOf(v);
      const label = (v.ChartConfiguration?.FieldOptions?.SelectedFieldOptions || []).find((o) => o.FieldId === d.FieldId)?.CustomLabel;
      this.inline.set(key, { name: label || (count === 1 && title ? title : `${title || 'Visual'} (${d.FieldId})`), expression: d.Expression, origin: 'visual', key, state: 'new', mustAgg: true });
    }
    return { entry: this.inline.get(key), scope: s };
  }
  inlineMetric(a, d, v) {
    const { entry, scope } = this.inlineEntry(a, d, v, fieldsOf(v).meas.length);
    const b = this.define(entry, scope);
    if (b.kind !== 'metric') throw new Residue(`the visual value ${d.Expression} isn't aggregated`);
    return { ref: `metric:${b.name}`, ident: scope.ident };
  }

  // ---------------------------------------------------------------- sheets -> pages
  sheet(a, sheet) {
    const page = { id: `p-${slug(sheet.Name || sheet.SheetId)}-${hash(a.id, sheet.SheetId)}`, name: sheet.Name || sheet.SheetId, english: '', visuals: [], source_ref: `${a.id}:${sheet.SheetId}` };
    const where = (t) => `${page.name}${t ? ` / ${t}` : ''}`;
    const pos = layoutOf(sheet, (t) => this.gap(`page:${page.name}`, `${page.name}: ${t}`, 'cosmetic'));
    let below = Math.max(0, ...[...pos.values()].map((p) => p.row + p.height));
    const place = (id) => pos.get(id) || (() => { const p = { col: 0, row: below, width: 12, height: 8 }; below += 8; return p; })();
    const built = new Map(); // QuickSight visual id -> { v, datasets, fieldRefs }
    for (const vv of sheet.Visuals || []) {
      const [type, body] = Object.entries(vv)[0] || [];
      if (!body) continue;
      try {
        const out = this.visual(a, page, type, body, where);
        if (!out) continue;
        out.v.position = place(body.VisualId);
        page.visuals.push(out.v);
        built.set(body.VisualId, out);
      } catch (e) {
        if (!(e instanceof Residue)) throw e;
        this.gap(`visual:${where(titleOf(body) || body.VisualId)}`, `${where(titleOf(body) || body.VisualId)}: ${e.message}; the visual isn't migrated.`, 'degraded');
      }
    }
    for (const tb of sheet.TextBoxes || []) {
      const text = String(tb.Content || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      if (text) page.visuals.push({ id: `v-text-${hash(a.id, sheet.SheetId, tb.SheetTextBoxId)}`, title: '', kind: 'text', english: 'Text block.', fields: {}, text, position: place(tb.SheetTextBoxId), source_ref: `${a.id}:${tb.SheetTextBoxId}` });
    }
    for (const im of sheet.Images || []) page.visuals.push({ id: `v-image-${hash(a.id, sheet.SheetId, im.SheetImageId)}`, title: '', kind: 'image', english: 'Image.', fields: {}, position: place(im.SheetImageId), source_ref: `${a.id}:${im.SheetImageId}` });
    const controls = this.sheetFilters(a, sheet, page, built, where);
    for (const pc of sheet.ParameterControls || []) {
      const [, d] = Object.entries(pc)[0] || [];
      const p = this.paramIndex.get(`${a.id}|${d?.SourceParameterName}`)?.item;
      this.gap(`parameter:${page.name}/${d?.Title || d?.SourceParameterName}`, `${page.name}: the control "${d?.Title || ''}" for parameter ${p?.name || d?.SourceParameterName} isn't drawn on the page; the parameter itself is migrated${p?.used_by?.length ? ` (used by ${p.used_by.slice(0, 4).join(', ')})` : ''}.`, 'cosmetic', 'Add the target\'s parameter control where the sheet had it.');
    }
    if (controls.length) {
      const per = Math.min(4, controls.length); const w = Math.floor(12 / per); const band = Math.ceil(controls.length / per) * 2;
      for (const v of page.visuals) if (v.position) v.position.row += band;
      page.visuals.unshift(...controls.map((c, k) => ({ id: `v-control-${slug(c.title)}-${hash(page.id, c.fid)}`, title: c.title, kind: 'filter_control', english: `Filter control on ${pretty(c.field.split('.').slice(1).join('.'))}.`, fields: { values: [c.field] }, filters: [c.fid], position: { col: (k % per) * w, row: Math.floor(k / per) * 2, width: w, height: 2 }, source_ref: `${a.id}:${c.source}` })));
    }
    // actions -> interactions
    for (const vv of sheet.Visuals || []) {
      const [, body] = Object.entries(vv)[0] || [];
      for (const act of body?.Actions || []) {
        if (act.Status === 'DISABLED') continue;
        for (const op of act.ActionOperations || []) {
          const k = Object.keys(op)[0];
          const label = `${titleOf(body) || body.VisualId}: ${act.Name || 'action'}`;
          if (k === 'FilterOperation') this.interactions.push({ kind: 'cross_filter', from: page.id, english: `${label}: selecting a data point filters ${op.FilterOperation?.TargetVisualsConfiguration?.SameSheetTargetVisualConfiguration ? 'the other visuals on the sheet' : 'the target visuals'}.` });
          else if (k === 'NavigationOperation') { const tgt = op.NavigationOperation?.LocalNavigationConfiguration?.TargetSheetId; const to = (a.Sheets || []).find((x) => x.SheetId === tgt); this.interactions.push({ kind: 'navigate', from: page.id, ...(to ? { to: `p-${slug(to.Name || to.SheetId)}-${hash(a.id, to.SheetId)}` } : {}), english: `${label}: opens sheet ${to?.Name || tgt}.` }); }
          else if (k === 'URLOperation') this.interactions.push({ kind: 'url', from: page.id, english: `${label}: opens ${op.URLOperation?.URLTemplate || 'a web address'}.` });
          else this.gap(`action:${label}`, `${where(label)}: action ${k} isn't migrated.`, 'cosmetic');
        }
      }
    }
    // parity: what each visual shows
    for (const v of page.visuals) {
      const ms = Object.entries(v.fields || {}).filter(([r]) => r !== 'tooltip').flatMap(([, l]) => l).filter((r) => r.startsWith('metric:'));
      if (!ms.length || v.kind === 'filter_control') continue;
      const ds = [...new Set(['x', 'rows', 'columns', 'color', 'detail'].flatMap((k) => v.fields[k] || []).filter((r) => !r.startsWith('metric:')))];
      const own = (v.filters || []).map((id) => this.filters.find((f) => f.id === id)).filter((f) => f?.condition);
      this.parity.push({ id: `pc-${slug(v.id)}`, english: `${v.title || v.kind}: ${[...new Set(ms.map((r) => r.slice(7)))].join(', ')}${ds.length ? ` by ${ds.map((d) => pretty(d.split('.').slice(1).join('.'))).join(', ')}` : ''}.`, metric: ms[0].slice(7), by: ds, ...(own.length ? { filters: own.map((f) => f.condition) } : {}), source_ref: v.id });
    }
    const titled = page.visuals.filter((x) => x.title).map((x) => x.title);
    page.english = `${page.visuals.length} visual(s)${titled.length ? `: ${titled.slice(0, 6).join(', ')}${titled.length > 6 ? ', …' : ''}` : ''}.`;
    this.pages.push(page);
  }

  // one QuickSight visual -> { v, idents, refs }, or null (with a gap)
  visual(a, page, type, body, where) {
    const title = titleOf(body);
    const note = (t, sev = 'cosmetic') => this.gap(`visual:${where(title || body.VisualId)}`, `${where(title || body.VisualId)}: ${t}`, sev);
    const cfg = body.ChartConfiguration || {};
    const fw = cfg.FieldWells || {};
    const w = Object.values(fw).find((x) => x && typeof x === 'object' && !Array.isArray(x)) || fw;
    const byFid = new Map(); const idents = new Set();
    const bindOne = (f, role) => {
      const [kind, d0] = Object.entries(f)[0] || [];
      const d = d0?.UnaggregatedField || d0;
      if (!d) return null;
      if (d.Column?.DataSetIdentifier) idents.add(d.Column.DataSetIdentifier);
      try {
        const asMeasure = role === 'meas' && /MeasureField$/.test(kind);
        const b = asMeasure ? this.measure(a, f, body) : this.dim(a, f.UnaggregatedField ? { CategoricalDimensionField: d } : f);
        if (b.ident) idents.add(b.ident);
        byFid.set(d.FieldId, b.ref);
        return b.ref;
      } catch (e) {
        if (!(e instanceof Residue)) throw e;
        note(`field ${d.Column?.ColumnName || d.Expression || d.FieldId} isn't migrated (${e.message}).`, 'degraded');
        return null;
      }
    };
    const D = (list) => (list || []).map((f) => bindOne(f, /MeasureField$/.test(Object.keys(f)[0]) ? 'meas' : 'dim')).filter(Boolean);
    const M = (list) => (list || []).map((f) => bindOne(f, 'meas')).filter(Boolean);
    const fields = {}; const format = {};
    let kind;
    switch (type) {
      case 'KPIVisual': kind = 'kpi'; fields.values = M(w.Values).slice(0, 1); if ((w.TargetValues || []).length || (w.TrendGroups || []).length) note('KPI target / trend comparison isn\'t migrated (the KPI shows its value).'); break;
      case 'GaugeChartVisual': kind = 'gauge'; fields.y = M(w.Values).slice(0, 1); if ((w.TargetValues || []).length) note('gauge target isn\'t migrated (set the gauge maximum in the target).'); break;
      case 'BarChartVisual': {
        const h = cfg.Orientation === 'HORIZONTAL'; const stacked = /STACKED/.test(cfg.BarsArrangement || '');
        kind = h ? (stacked ? 'stacked_bar' : 'bar') : (stacked ? 'stacked_column' : 'column');
        fields.x = D(w.Category); fields.y = M(w.Values); fields.color = D(w.Colors);
        if (cfg.BarsArrangement === 'STACKED_PERCENT') format.percent = true;
        if ((w.SmallMultiples || []).length) note('small multiples aren\'t migrated.');
        break;
      }
      case 'LineChartVisual': kind = /AREA/.test(cfg.Type || '') ? 'area' : 'line'; if (cfg.Type === 'STACKED_AREA') format.stacked = true; fields.x = D(w.Category); fields.y = M(w.Values); fields.color = D(w.Colors); if ((w.SmallMultiples || []).length) note('small multiples aren\'t migrated.'); if ((cfg.ForecastConfigurations || []).length) note('forecast isn\'t migrated.'); break;
      case 'ComboChartVisual': {
        kind = 'combo'; fields.x = D(w.Category);
        const bars = M(w.BarValues); const lines = M(w.LineValues);
        fields.y = [...bars, ...lines]; format.measure_series = [...bars.map(() => 'bar'), ...lines.map(() => 'line')];
        if ((w.Colors || []).length) note('the combo chart\'s color split isn\'t migrated.');
        break;
      }
      case 'PieChartVisual': kind = cfg.DonutOptions?.ArcOptions?.ArcThickness && cfg.DonutOptions.ArcOptions.ArcThickness !== 'WHOLE' ? 'donut' : 'pie'; fields.x = D(w.Category); fields.y = M(w.Values).slice(0, 1); if ((w.SmallMultiples || []).length) note('small multiples aren\'t migrated.'); break;
      case 'TableVisual':
        kind = 'table';
        if (fw.TableUnaggregatedFieldWells) { fields.values = (w.Values || []).map((x) => bindOne({ CategoricalDimensionField: x.UnaggregatedField || x }, 'dim')).filter(Boolean); note('an unaggregated table (one row per dataset row) is migrated as a table grouped by its fields: identical rows collapse.'); } else fields.values = [...D(w.GroupBy), ...M(w.Values)];
        break;
      case 'PivotTableVisual': kind = 'pivot'; fields.rows = D(w.Rows); fields.columns = D(w.Columns); fields.values = M(w.Values); break;
      case 'ScatterPlotVisual':
        if (fw.ScatterPlotUnaggregatedFieldWells) throw new Residue('an unaggregated scatter plot');
        kind = 'scatter'; fields.x = M(w.XAxis).slice(0, 1); fields.y = M(w.YAxis).slice(0, 1); fields.detail = D(w.Category); fields.size = M(w.Size).slice(0, 1); fields.label = D(w.Label);
        break;
      case 'HeatMapVisual': kind = 'heatmap'; fields.x = D(w.Columns); fields.y = D(w.Rows); fields.color = M(w.Values).slice(0, 1); break;
      case 'TreeMapVisual': kind = 'treemap'; fields.x = D(w.Groups); fields.y = M(w.Sizes).slice(0, 1); fields.color = M(w.Colors).slice(0, 1); break;
      case 'FunnelChartVisual': kind = 'funnel'; fields.x = D(w.Category); fields.y = M(w.Values).slice(0, 1); break;
      case 'WaterfallVisual': kind = 'waterfall'; fields.x = D(w.Categories); fields.y = M(w.Values).slice(0, 1); if ((w.Breakdowns || []).length) note('the waterfall breakdown isn\'t migrated.'); break;
      case 'FilledMapVisual': kind = 'map_filled'; fields.x = D(w.Geospatial); fields.y = M(w.Values).slice(0, 1); note('map: set the location field\'s geographic role in the target.'); break;
      case 'GeospatialMapVisual': kind = 'map_point'; fields.x = D(w.Geospatial); fields.size = M(w.Values).slice(0, 1); fields.color = D(w.Colors); note('map: set the latitude / longitude fields\' geographic roles in the target.'); break;
      case 'BoxPlotVisual': kind = 'box'; fields.x = D(w.GroupBy); fields.y = M(w.Values).slice(0, 1); break;
      case 'HistogramVisual': {
        kind = 'histogram';
        fields.x = (w.Values || []).map((f) => { const [, d] = Object.entries(f)[0]; return d?.Column ? bindOne({ NumericalDimensionField: { FieldId: d.FieldId, Column: d.Column } }, 'dim') : null; }).filter(Boolean).slice(0, 1);
        note('histogram: the bin settings aren\'t migrated (the histogram bins the field\'s row values).');
        break;
      }
      case 'InsightVisual': note('an insight (auto-narrative / computation) visual isn\'t migrated.'); return null;
      case 'EmptyVisual': return null;
      default: {
        const all = fieldsOf(body);
        kind = 'table'; fields.values = [...D(all.dims), ...M(all.meas)];
        note(`${type} has no neutral visual kind; migrated as a table of its fields.`);
      }
    }
    for (const k of Object.keys(fields)) if (!fields[k]?.length) delete fields[k];
    if (!Object.keys(fields).length) { note('no field could be bound; the visual isn\'t migrated.', 'degraded'); return null; }
    if (['column', 'bar', 'stacked_column', 'stacked_bar', 'line', 'area', 'pie', 'donut', 'treemap', 'combo', 'funnel', 'waterfall', 'box', 'gauge', 'heatmap', 'map_filled'].includes(kind) && !fields.y && !fields.color?.some((r) => r.startsWith('metric:'))) {
      const all = [...(fields.x || []), ...(fields.color || []), ...(fields.y || [])];
      for (const k of Object.keys(fields)) delete fields[k];
      fields.values = all; kind = 'table'; note('the chart has no value that could be migrated; shown as a table.');
    }
    const v = { id: `v-${slug(body.VisualId)}-${hash(a.id, page.id, body.VisualId)}`, title, kind, english: visualEnglish(kind, fields), fields, ...(Object.keys(format).length ? { format } : {}), source_ref: `${a.id}:${body.VisualId}` };
    // sort
    const sc = cfg.SortConfiguration || {};
    const sorts = [];
    for (const k of ['CategorySort', 'RowSort', 'ColorSort']) for (const s of sc[k] || []) {
      if (s.FieldSort && byFid.has(s.FieldSort.FieldId)) sorts.push({ by: byFid.get(s.FieldSort.FieldId), direction: s.FieldSort.Direction === 'ASC' ? 'asc' : 'desc' });
      else if (s.ColumnSort?.SortBy) { try { const b = this.resolve(this.scopeOf(a, s.ColumnSort.SortBy), s.ColumnSort.SortBy.ColumnName); sorts.push({ by: b.kind === 'metric' ? `metric:${b.name}` : b.ref, direction: s.ColumnSort.Direction === 'ASC' ? 'asc' : 'desc' }); } catch (e) { if (!(e instanceof Residue)) throw e; } }
    }
    if (sorts.length) v.sort = sorts.slice(0, 1);
    if (sc.CategoryItemsLimit?.ItemsLimit) note(`shows only the first ${sc.CategoryItemsLimit.ItemsLimit} categories${sc.CategoryItemsLimit.OtherCategories === 'INCLUDE' ? ' (the rest grouped as Other)' : ''}; not migrated.`);
    if ((cfg.ReferenceLines || []).length) note('reference lines aren\'t migrated.');
    if ((body.ConditionalFormatting?.ConditionalFormattingOptions || []).length) note('conditional formatting isn\'t migrated.');
    return { v, idents, refs: new Set(Object.values(fields).flat()) };
  }

  // ---------------------------------------------------------------- filter groups -> filters, top N, controls
  sheetFilters(a, sheet, page, built, where) {
    const controls = [];
    const controlOf = new Map();
    for (const fc of sheet.FilterControls || []) {
      const [kind, d] = Object.entries(fc)[0] || [];
      if (!d) continue;
      const k = kind === 'Dropdown' || kind === 'List' ? (d.Type === 'SINGLE_SELECT' ? 'single_select' : 'multi_select') : kind === 'Slider' ? 'range' : kind === 'DateTimePicker' ? (d.Type === 'DATE_RANGE' ? 'date_range' : 'single_select') : kind === 'RelativeDateTime' ? 'relative_date' : kind === 'TextField' || kind === 'TextArea' ? 'search' : 'multi_select';
      controlOf.set(d.SourceFilterId, { kind: k, title: d.Title, id: d.FilterControlId });
    }
    const visualsOf = (ident, cross) => [...built.entries()].filter(([, o]) => cross || o.idents.has(ident)).map(([id]) => id);
    for (const g of a.FilterGroups || []) {
      if (g.Status === 'DISABLED') continue;
      const sc = g.ScopeConfiguration || {};
      const entry = sc.AllSheets ? { Scope: 'ALL_VISUALS' } : (sc.SelectedSheets?.SheetVisualScopingConfigurations || []).find((x) => x.SheetId === sheet.SheetId);
      if (!entry) continue;
      for (const f of g.Filters || []) {
        const [kind, d] = Object.entries(f)[0] || [];
        if (!d) continue;
        const label = `filter ${d.Column?.ColumnName || d.FilterId}`;
        const fail = (why, sev = 'degraded') => this.gap(`filter:${page.name}/${d.FilterId}`, `${where()}: ${label} (${kind}) isn't migrated: ${why}.`, sev, 'Recreate the filter in the target.');
        const cross = g.CrossDataset === 'ALL_DATASETS';
        const ids = entry.Scope === 'SELECTED_VISUALS' ? (entry.VisualIds || []).filter((x) => built.has(x)) : visualsOf(d.Column?.DataSetIdentifier, false);
        if (kind === 'TopBottomFilter') { try { this.topN(a, d, ids.map((x) => built.get(x)), where); } catch (e) { if (!(e instanceof Residue)) throw e; fail(e.message); } continue; }
        // the filter on its own dataset's column, and (cross-dataset) on every other dataset of the sheet with that column
        const scopes = [d.Column?.DataSetIdentifier];
        if (cross) for (const [ident, s] of a.scopes) if (ident !== d.Column?.DataSetIdentifier && [...built.values()].some((o) => o.idents.has(ident)) && (s.rec.cols.has(d.Column?.ColumnName) || s.calcs.has(d.Column?.ColumnName))) scopes.push(ident);
        const ctl = controlOf.get(d.FilterId);
        for (const [k, ident] of scopes.entries()) {
          let spec;
          try { spec = this.filterSpec(a, kind, { ...d, Column: { ...d.Column, DataSetIdentifier: ident } }); } catch (e) { if (!(e instanceof Residue)) throw e; fail(e.message); continue; }
          const visual = entry.Scope === 'SELECTED_VISUALS';
          const targets = visual ? ids.filter((x) => k === 0 || built.get(x).idents.has(ident)) : visualsOf(ident, false);
          const fid = `f-${slug(page.name)}-${slug(d.Column?.ColumnName || d.FilterId)}-${hash(a.id, sheet.SheetId, d.FilterId, ident)}`;
          const control = ctl ? { kind: ctl.kind, ...(spec.values && !spec.exclude && spec.condition ? { default: spec.values } : {}) } : { kind: 'none' };
          const neutralIds = targets.map((x) => built.get(x).v.id);
          if (visual && !neutralIds.length) continue;
          if (!spec.condition && !ctl) continue; // everything selected and no control: nothing to carry
          this.filters.push({ id: fid, scope: visual ? 'visual' : 'page', applies_to: visual ? neutralIds : [page.id], field: spec.field, english: spec.english, condition: spec.condition, control, ...(spec.values ? { values: spec.values } : {}), ...(spec.exclude ? { exclude: true } : {}), source_ref: `${a.id}:${g.FilterGroupId}/${d.FilterId}` });
          if (visual) for (const x of targets) (built.get(x).v.filters ||= []).push(fid);
          if (ctl && k === 0) controls.push({ fid, title: ctl.title || pretty(d.Column?.ColumnName || ''), field: spec.field, source: ctl.id });
        }
      }
    }
    for (const [fidSrc, c] of controlOf) if (!controls.some((x) => x.source === c.id)) this.gap(`filter:${page.name}/${c.title || fidSrc}`, `${where()}: filter control "${c.title || ''}" isn't migrated (its filter ${fidSrc} isn't).`, 'cosmetic');
    return controls;
  }

  // one QuickSight filter -> { field, condition, english, values?, exclude? }
  filterSpec(a, kind, d) {
    const s = this.scopeOf(a, d.Column);
    const col = d.Column.ColumnName;
    let b = this.resolve(s, col);
    const af = d.AggregationFunction;
    if (af && b.kind !== 'metric') {
      const fn = AGG[af.NumericalAggregationFunction?.SimpleNumericalAggregation || af.CategoricalAggregationFunction || af.DateAggregationFunction || af.SimpleNumericalAggregation];
      if (!fn) throw new Residue(`aggregation ${JSON.stringify(af)}`);
      b = { kind: 'metric', name: this.implicitMetric(b, fn, col, null, `${a.id}:${d.FilterId}`) };
    }
    const field = b.kind === 'metric' ? `metric:${b.name}` : b.ref;
    const x = N.ref(field);
    const type = b.kind === 'metric' ? 'number' : b.type;
    const label = pretty(col);
    const litOf = (v) => (v === null || v === undefined ? N.null() : (type === 'integer' || type === 'number') && /^-?\d+(\.\d+)?$/.test(String(v)) ? N.num(v) : (type === 'timestamp' || type === 'date') && /^\d{4}-\d{2}-\d{2}/.test(String(v)) ? tsLit(v) : N.str(v));
    const pv = (name) => N.ref(`param:${this.param(a, name).name}`);
    const nulls = (cond, opt, includeList) => {
      if (opt === 'NULLS_ONLY') return N.isnull(x);
      if (opt === 'ALL_VALUES' && !includeList && cond) return N.bin('OR', cond, N.isnull(x));
      return cond;
    };
    const out = (cond, english, extra = {}) => ({ field, condition: cond ? tidy(render(cond)) : null, english, ...extra });
    if (kind === 'CategoryFilter') {
      const c = d.Configuration || {};
      const fl = c.FilterListConfiguration || c.CustomFilterListConfiguration;
      if (fl) {
        if (fl.SelectAllOptions === 'FILTER_ALL_VALUES') return out(null, `People can pick ${label} values (all selected to start with).`);
        const vals = (fl.CategoryValues || []).map(String);
        const op = fl.MatchOperator || 'CONTAINS';
        if (fl.NullOption === 'NULLS_ONLY') return out(N.isnull(x), `Only rows where ${label} is empty.`);
        if (!vals.length) throw new Residue('a value list with no values');
        if (['CONTAINS', 'EQUALS', 'DOES_NOT_CONTAIN', 'DOES_NOT_EQUAL'].includes(op)) {
          const neg = /NOT/.test(op);
          const cond = nulls(N.in(x, vals.map(litOf), neg), fl.NullOption, !neg);
          return out(cond, `${label} ${neg ? 'is not' : 'is'} one of ${vals.slice(0, 8).join(', ')}${vals.length > 8 ? ', …' : ''}.`, { values: vals, ...(neg ? { exclude: true } : {}) });
        }
        if (op === 'STARTS_WITH' || op === 'ENDS_WITH') {
          const cond = vals.map((v) => N.like(x, N.str(op === 'STARTS_WITH' ? `${likeEsc(v)}%` : `%${likeEsc(v)}`))).reduce((acc, e) => N.bin('OR', acc, e));
          return out(nulls(cond, fl.NullOption, true), `${label} ${op === 'STARTS_WITH' ? 'starts' : 'ends'} with ${vals.join(' or ')}.`);
        }
        throw new Residue(`category match ${op}`);
      }
      const cf = c.CustomFilterConfiguration;
      if (cf) {
        if (cf.NullOption === 'NULLS_ONLY') return out(N.isnull(x), `Only rows where ${label} is empty.`);
        const v = cf.ParameterName ? pv(cf.ParameterName) : cf.CategoryValue !== undefined ? litOf(cf.CategoryValue) : null;
        if (!v) throw new Residue('a custom filter with no value');
        const vt = cf.ParameterName ? `parameter ${cf.ParameterName}` : `"${cf.CategoryValue}"`;
        const op = cf.MatchOperator;
        const C = { EQUALS: () => N.bin('=', x, v), DOES_NOT_EQUAL: () => N.bin('<>', x, v), CONTAINS: () => N.call('CONTAINS', [x, v]), DOES_NOT_CONTAIN: () => N.not(N.call('CONTAINS', [x, v])), STARTS_WITH: () => N.call('STARTSWITH', [x, v]), ENDS_WITH: () => N.call('ENDSWITH', [x, v]) }[op];
        if (!C) throw new Residue(`category match ${op}`);
        return out(nulls(C(), cf.NullOption, !/NOT/.test(op)), `${label} ${op.toLowerCase().replace(/_/g, ' ')} ${vt}.`);
      }
      throw new Residue('a category filter with no configuration');
    }
    if (kind === 'NumericRangeFilter' || kind === 'TimeRangeFilter') {
      if (d.SelectAllOptions === 'FILTER_ALL_VALUES') return out(null, `People can pick a range of ${label} (everything to start with).`);
      if (d.NullOption === 'NULLS_ONLY') return out(N.isnull(x), `Only rows where ${label} is empty.`);
      if (d.ExcludePeriodConfiguration) throw new Residue('a range that excludes a period');
      const time = kind === 'TimeRangeFilter';
      const lo = time ? d.RangeMinimumValue : d.RangeMinimum; const hi = time ? d.RangeMaximumValue : d.RangeMaximum;
      const unit = time && d.TimeGranularity && d.TimeGranularity !== 'MILLISECOND' ? REL_UNIT[d.TimeGranularity] || (d.TimeGranularity === 'SECOND' ? 'second' : null) : null;
      if (time && d.TimeGranularity && !unit && d.TimeGranularity !== 'MILLISECOND') throw new Residue(`time granularity ${d.TimeGranularity}`);
      const valOf = (r) => {
        if (!r) return null;
        if (r.Parameter) return pv(r.Parameter);
        if (r.StaticValue !== undefined) return time ? tsLit(r.StaticValue) : N.num(r.StaticValue);
        if (r.RollingDate?.Expression) {
          const cx = { notes: [], resolve: () => { throw new Residue('a rolling date that reads a field'); }, param: (n) => this.param(a, n), helper: () => { throw new Residue('a rolling date with an aggregate'); } };
          const v = new QsLowering(cx).L(parseExpr(r.RollingDate.Expression));
          if (cx.notes.length) throw new Residue(`rolling date ${r.RollingDate.Expression}`);
          return v.n;
        }
        throw new Residue('a range bound that is neither a value, a parameter nor a rolling date');
      };
      const L = valOf(lo); const H = valOf(hi);
      if (!L && !H) throw new Residue('a range with no bounds');
      const t = (e) => (unit ? N.call('DATE_TRUNC', [N.str(unit), e]) : e);
      const parts = [];
      if (L) parts.push(N.bin(d.IncludeMinimum === false ? '>' : '>=', t(x), t(L)));
      if (H) parts.push(N.bin(d.IncludeMaximum === false ? '<' : '<=', t(x), t(H)));
      const cond = nulls(parts.reduce((acc, e) => N.bin('AND', acc, e)), d.NullOption, false);
      return out(cond, `Only where ${english(cond)}${unit ? ` (compared by ${unit})` : ''}.`);
    }
    if (kind === 'NumericEqualityFilter' || kind === 'TimeEqualityFilter') {
      if (d.SelectAllOptions === 'FILTER_ALL_VALUES') return out(null, `People can pick a ${label} value.`);
      if (d.NullOption === 'NULLS_ONLY') return out(N.isnull(x), `Only rows where ${label} is empty.`);
      const time = kind === 'TimeEqualityFilter';
      const v = d.ParameterName ? pv(d.ParameterName) : d.Value !== undefined ? (time ? tsLit(d.Value) : N.num(d.Value)) : null;
      if (!v) throw new Residue('an equality filter with no value');
      const unit = time && d.TimeGranularity ? REL_UNIT[d.TimeGranularity] || null : null;
      if (time && d.TimeGranularity && !unit) throw new Residue(`time granularity ${d.TimeGranularity}`);
      const t = (e) => (unit ? N.call('DATE_TRUNC', [N.str(unit), e]) : e);
      const neg = d.MatchOperator === 'DOES_NOT_EQUAL';
      const cond = nulls(N.bin(neg ? '<>' : '=', t(x), t(v)), d.NullOption, !neg);
      return out(cond, `Only where ${english(cond)}.`);
    }
    if (kind === 'RelativeDatesFilter') {
      const unit = REL_UNIT[String(d.TimeGranularity || '').toUpperCase()];
      if (!unit) throw new Residue(`relative dates by ${d.TimeGranularity}`);
      if (d.ExcludePeriodConfiguration) throw new Residue('relative dates that exclude a period');
      const n = Number(d.RelativeDateValue ?? 1); const ty = String(d.RelativeDateType || '').toUpperCase();
      // QuickSight: THIS = the current period, PREVIOUS = the one before, LAST N = the N periods ending with the current one, NEXT N = the N after it
      const win = { THIS: [0, 0], NOW: [0, 0], PREVIOUS: [-1, -1], LAST: [-(n - 1), 0], NEXT: [1, n] }[ty];
      if (!win || !Number.isInteger(n) || n < 1) throw new Residue(`relative date type ${ty}`);
      const anchor = d.AnchorDateConfiguration?.ParameterName ? pv(d.AnchorDateConfiguration.ParameterName) : ['hour', 'minute'].includes(unit) ? N.call('CURRENT_TIMESTAMP', []) : N.call('CURRENT_DATE', []);
      if (d.AnchorDateConfiguration?.AnchorOption && !['NOW'].includes(d.AnchorDateConfiguration.AnchorOption) && !d.AnchorDateConfiguration.ParameterName) throw new Residue(`anchor ${d.AnchorDateConfiguration.AnchorOption}`);
      const trunc = (e) => (unit === 'week' ? N.call('DATEADD', [N.str('day'), N.num(-1), N.call('DATE_TRUNC', [N.str('week'), N.call('DATEADD', [N.str('day'), N.num(1), e])])]) : N.call('DATE_TRUNC', [N.str(unit), e]));
      const start = (k) => (k === 0 ? trunc(anchor) : N.call('DATEADD', [N.str(unit), N.num(k), trunc(anchor)]));
      const cond = nulls(N.bin('AND', N.bin('>=', x, start(win[0])), N.bin('<', x, start(win[1] + 1))), d.NullOption, false);
      const en = { THIS: `this ${unit}`, NOW: `this ${unit}`, PREVIOUS: `the previous ${unit}`, LAST: `the last ${n} ${unit}s (including this one)`, NEXT: `the next ${n} ${unit}s` }[ty];
      return out(cond, `${label} in ${en}${d.AnchorDateConfiguration?.ParameterName ? ` of parameter ${d.AnchorDateConfiguration.ParameterName}` : ''}.`);
    }
    throw new Residue(`${kind} has no neutral form`);
  }

  topN(a, d, outs, where) {
    const sortc = (d.AggregationSortConfigurations || [])[0];
    if (!sortc) throw new Residue('a top / bottom filter with no sort');
    if (d.ParameterName) throw new Residue(`a top / bottom count from parameter ${d.ParameterName}`);
    const n = Number(d.Limit);
    if (!Number.isInteger(n) || n <= 0) throw new Residue(`a top / bottom count of ${d.Limit}`);
    const s = this.scopeOf(a, sortc.Column);
    const b = this.resolve(s, sortc.Column.ColumnName);
    const af = sortc.AggregationFunction;
    const by = b.kind === 'metric' ? b.name : this.implicitMetric(b, AGG[af?.NumericalAggregationFunction?.SimpleNumericalAggregation || af?.SimpleNumericalAggregation || af?.CategoricalAggregationFunction || 'SUM'] || 'SUM', sortc.Column.ColumnName, null, `${a.id}:${d.FilterId}`);
    const f = this.dim(a, { CategoricalDimensionField: { Column: d.Column } });
    const asc = String(sortc.SortDirection || 'DESC').toUpperCase() === 'ASC';
    if (asc) this.gap(`filter:${d.FilterId}`, `${where()}: bottom ${n} ${pretty(d.Column.ColumnName)} by ${by} is carried as top_n with direction "asc"; check the target keeps the lowest values.`, 'degraded');
    for (const o of outs) { o.v.top_n = { n, by: `metric:${by}`, field: f.ref, ...(asc ? { direction: 'asc' } : {}) }; o.v.sort = [{ by: `metric:${by}`, direction: asc ? 'asc' : 'desc' }]; }
  }

  // ---------------------------------------------------------------- security
  datasetSecurity(rec) {
    if (rec.securityDone) return; rec.securityDone = true;
    const ds = rec.ds;
    if (ds.RowLevelPermissionDataSet && ds.RowLevelPermissionDataSet.Status !== 'DISABLED') this.gap(`security:${rec.name}`, `Dataset ${rec.name} has row-level security from the rules dataset ${arnId(ds.RowLevelPermissionDataSet.Arn)} (${ds.RowLevelPermissionDataSet.PermissionPolicy || 'GRANT_ACCESS'}); its rules aren't in the export and aren't migrated.`, 'blocker', 'Recreate the row-level security in the target before sharing it.');
    if (ds.RowLevelPermissionTagConfiguration && ds.RowLevelPermissionTagConfiguration.Status !== 'DISABLED') this.gap(`security:${rec.name}`, `Dataset ${rec.name} has tag-based row-level security (${(ds.RowLevelPermissionTagConfiguration.TagRules || []).map((r) => `${r.TagKey} -> ${r.ColumnName}`).join(', ')}); not migrated.`, 'blocker', 'Recreate the row-level security in the target before sharing it.');
    for (const r of ds.ColumnLevelPermissionRules || []) this.gap(`security:${rec.name}`, `Dataset ${rec.name}: columns ${(r.ColumnNames || []).join(', ')} are restricted to ${(r.Principals || []).map(arnId).join(', ')} in QuickSight; column-level security isn't migrated.`, 'degraded', 'Restrict those columns in the target.');
  }

  // ---------------------------------------------------------------- the summary
  summary(name, input, extract) {
    for (const rec of this.model.datasets.values()) if (rec?.assumed) this.note(`Dataset ${rec.name}: its joins are read as many-to-one (each row of the left table matches at most one row of the right one); QuickSight flattens the join, so if a right table repeats a key, QuickSight's totals of left-table values count rows several times.`);
    const visible = this.metrics.filter((m) => !m.hidden).length;
    const s = {
      summary_version: '1.0',
      source: { tool: 'quicksight', object_type: 'analysis', object_name: name, extract: input },
      purpose: { english: `QuickSight analysis "${name}": ${this.pages.length} page(s)${this.pages.length ? ` (${this.pages.map((p) => p.name).slice(0, 8).join(', ')})` : ''} over ${this.model.tables.length} table(s), with ${visible} metric(s).`, audience: '' },
      data_sources: this.model.dataSources,
      tables: this.model.tables, relationships: this.model.relationships,
      calculated_fields: this.calcFields,
      metrics: this.metrics, parameters: this.parameters, filters: this.filters, pages: this.pages,
      interactions: this.interactions,
      security: this.security,
      parity_checks: this.parity,
      gaps: this.gaps,
      open_questions: this.questions.filter((q, k, l) => l.findIndex((x) => x.question === q.question) === k),
      review_notes: this.notes,
    };
    if (extract) reconcile(s, extract);
    return { summary: s, residue: this.residue };
  }
}

// ------------------------------------------------------------------ helpers

const titleOf = (v) => v?.Title?.FormatText?.PlainText || String(v?.Title?.FormatText?.RichText || '').replace(/<[^>]+>/g, '').trim() || '';
const likeEsc = (s) => String(s).replace(/[%_]/g, (c) => `\\${c}`);
const tsLit = (v) => { const s = String(v).replace('T', ' ').replace(/Z$/, '').slice(0, 19); return N.cast(N.str(s.length === 10 ? `${s} 00:00:00` : s), 'TIMESTAMP'); };

// every field of a visual's wells: { dims, meas }
function fieldsOf(v) {
  const dims = []; const meas = [];
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { for (const x of o) walk(x); return; }
    for (const [k, x] of Object.entries(o)) {
      if (/DimensionField$/.test(k) && x?.Column) dims.push({ [k]: x });
      else if (/MeasureField$/.test(k) && (x?.Column || x?.Expression)) meas.push({ [k]: x });
      else if (k === 'UnaggregatedField' && x?.Column) dims.push({ CategoricalDimensionField: x });
      else walk(x);
    }
  };
  walk(v?.ChartConfiguration?.FieldWells);
  return { dims, meas };
}

// sheet layout -> Map(element id -> { col, row, width, height }) on the 12-column grid (rows ≈ 40px)
function layoutOf(sheet, note) {
  const out = new Map();
  const cfg = sheet.Layouts?.[0]?.Configuration || {};
  if (cfg.GridLayout) {
    let fx = 0; let fy = 0; let rowH = 0;
    for (const e of cfg.GridLayout.Elements || []) {
      let col = e.ColumnIndex; let row = e.RowIndex;
      if (col === undefined || row === undefined) { if (fx + (e.ColumnSpan || 12) > 36) { fx = 0; fy += rowH; rowH = 0; } col = fx; row = fy; fx += e.ColumnSpan || 12; rowH = Math.max(rowH, e.RowSpan || 8); }
      const c = Math.max(0, Math.min(11, Math.round(col / 3)));
      out.set(e.ElementId, { col: c, row: Math.round((row * 18) / 40), width: Math.max(1, Math.min(12 - c, Math.round((e.ColumnSpan || 12) / 3))), height: Math.max(1, Math.round(((e.RowSpan || 8) * 18) / 40)) });
    }
  } else if (cfg.FreeFormLayout) {
    const W = parseFloat(cfg.FreeFormLayout.CanvasSizeOptions?.ScreenCanvasSizeOptions?.OptimizedViewPortWidth) || 1600;
    for (const e of cfg.FreeFormLayout.Elements || []) {
      const x = parseFloat(e.XAxisLocation) || 0; const y = parseFloat(e.YAxisLocation) || 0; const w = parseFloat(e.Width) || W / 2; const h = parseFloat(e.Height) || 300;
      const c = Math.max(0, Math.min(11, Math.round((x / W) * 12)));
      out.set(e.ElementId, { col: c, row: Math.round(y / 40), width: Math.max(1, Math.min(12 - c, Math.round((w / W) * 12))), height: Math.max(1, Math.round(h / 40)) });
    }
  } else if (cfg.SectionBasedLayout) note('the section-based (paginated) layout is migrated as visuals stacked full width.');
  return out;
}

// a QuickSight number format -> a format string
function fmtOf(fc) {
  if (!fc || typeof fc !== 'object') return undefined;
  const find = (o, k) => { if (!o || typeof o !== 'object') return null; if (o[k]) return o[k]; for (const v of Object.values(o)) { const r = find(v, k); if (r) return r; } return null; };
  const dec = (c) => { const n = c?.DecimalPlacesConfiguration?.DecimalPlaces; return Number.isInteger(n) && n > 0 ? `.${'0'.repeat(n)}` : ''; };
  const pct = find(fc, 'PercentageDisplayFormatConfiguration');
  if (pct) return `0${dec(pct)}%`;
  const cur = find(fc, 'CurrencyDisplayFormatConfiguration');
  if (cur) return `${{ USD: '$', EUR: '€', GBP: '£', JPY: '¥', INR: '₹' }[cur.Symbol] ?? ''}#,##0${dec(cur)}`;
  const num = find(fc, 'NumberDisplayFormatConfiguration');
  if (num) return `${num.Prefix || ''}${num.SeparatorConfiguration?.ThousandsSeparator?.Visibility === 'HIDDEN' ? '0' : '#,##0'}${dec(num)}${num.Suffix || ''}`;
  return undefined;
}

function windowEnglish(w) {
  if (!w) return '';
  const along = (w.order_by || []).map((r) => pretty(r.split('.').slice(1).join('.'))).join(', ');
  const per = w.partition_by?.length ? `, restarting for each ${w.partition_by.map((r) => pretty(r.split('.').slice(1).join('.'))).join(', ')}` : '';
  const t = {
    running_total: `as a running total along ${along}`, rank: `ranked ${w.direction === 'asc' ? 'lowest' : 'highest'} first across ${along}`, dense_rank: `ranked ${w.direction === 'asc' ? 'lowest' : 'highest'} first across ${along}, without gaps`,
    lookup: `for the ${w.offset < 0 ? 'previous' : 'next'}${Math.abs(w.offset) > 1 ? ` ${Math.abs(w.offset)}th` : ''} ${along}`, difference: `minus its value for the previous ${along}`, percent_difference: `as the change from the previous ${along}, as a share of it`,
    moving_average: `averaged over the ${w.frame?.preceding ?? 0} previous and ${w.frame?.following ?? 0} next ${along} values`,
  }[w.type] || w.type;
  return `${t}${per}`;
}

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

export { PARAM };
