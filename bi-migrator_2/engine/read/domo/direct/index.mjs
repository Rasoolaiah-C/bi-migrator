// Domo (discovery folder / raw card definitions / page stacks) -> bi-summary.json, directly: no Power BI model, no DAX
// in between.
//
//   const { summary, residue } = await domoDirectToSummary(input, { sources, name, extract, dialect });
//
//   *.json --loadDomo (ATA's, unchanged)--> cards, pages, Beast Modes, DataSets --this file + beast.mjs--> neutral
//
// - DataSets -> tables (schema from datasets.json; without it the columns the cards and Beast Modes read, reported);
//   where each one was landed comes from `sources` (DataSet id / name / '*', ATA's --sources format), a discovery
//   dataset-map.json ({ <id>: { database, schema, table } }) or dm-spec.json;
// - Beast Modes (beast-modes.json, card formulas) -> calculated fields (row level) or metrics (aggregate), lowered by
//   beast.mjs: FIXED (BY / ADD / REMOVE, FILTER NONE / ALLOW / DENY) -> grain, OVER (...) -> window or grain, a FIXED
//   inside a larger formula -> a hidden helper metric "<name> (part n)";
// - cards -> visuals (chart type -> neutral kind, columns -> fields, aggregations -> metrics, date grain -> a date
//   bucket field, card filters -> visual filters, sort + limit -> top_n, summary number -> KPI, slicers -> page
//   filter controls, drill paths -> interactions); pages -> pages (card layout -> the 12-column grid).
// Every Beast Mode keeps its text as source_expression ('beast mode'). Whatever has no exact neutral form is an
// unresolved item with a gap (residue[] for the fallback lane); nothing is approximated without a note.
// `dialect` is accepted for the common reader signature; Beast Modes are always read as Domo's MySQL dialect.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadDomo } from '../via-powerbi/vendor/domo.mjs';
import { filesUnder } from '../../via-powerbi-runner.mjs';
import { N, Residue, render, tidy, english, pretty, structureEnglish } from '../../../summary/neutral.mjs';
import { parseBeast, isAggregate, lowerRow, lowerMetric } from './beast.mjs';

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';
const hash = (...p) => createHash('sha1').update(p.join('|')).digest('hex').slice(0, 8);
const up = (s) => String(s ?? '').toUpperCase();
const LANG = 'beast mode';

const TYPE_OF = { STRING: 'text', TEXT: 'text', LONG: 'integer', INTEGER: 'integer', INT: 'integer', DOUBLE: 'number', DECIMAL: 'number', NUMBER: 'number', NUMERIC: 'number', FLOAT: 'number', DATE: 'date', DATETIME: 'timestamp', TIMESTAMP: 'timestamp', BOOLEAN: 'boolean', BOOL: 'boolean' };
const AGG = { SUM: 'SUM', AVG: 'AVG', AVERAGE: 'AVG', MIN: 'MIN', MAX: 'MAX', COUNT: 'COUNT', UNIQUE: 'COUNT_DISTINCT', UNIQUE_COUNT: 'COUNT_DISTINCT', COUNT_DISTINCT: 'COUNT_DISTINCT', COUNT_UNIQUE: 'COUNT_DISTINCT', DISTINCT_COUNT: 'COUNT_DISTINCT', MEDIAN: 'MEDIAN' };
const LABEL = { SUM: 'Sum of', AVG: 'Average of', MIN: 'Min of', MAX: 'Max of', COUNT: 'Count of', COUNT_DISTINCT: 'Unique count of', MEDIAN: 'Median of' };
const SRC_AGG = { SUM: (c) => `SUM(${c})`, AVG: (c) => `AVG(${c})`, MIN: (c) => `MIN(${c})`, MAX: (c) => `MAX(${c})`, COUNT: (c) => `COUNT(${c})`, COUNT_DISTINCT: (c) => `COUNT(DISTINCT ${c})`, MEDIAN: (c) => `MEDIAN(${c})` };
const VALUE_MAPPING = new Set(['VALUE', 'Y', 'Y1', 'Y2', 'SIZE', 'Y_AXIS', 'METRIC', 'SUMMARY']);
// chart type -> [neutral kind, format]
const CHART = {
  badge_singlevalue: ['kpi'], badge_vert_bar: ['column'], badge_vert_stackedbar: ['stacked_column', { stacked: true }], badge_vert_100pct_stackedbar: ['stacked_column', { stacked: true, percent: true }],
  badge_horiz_bar: ['bar'], badge_horiz_stackedbar: ['stacked_bar', { stacked: true }], badge_horiz_100pct_stackedbar: ['stacked_bar', { stacked: true, percent: true }],
  badge_line: ['line'], badge_symbolline: ['line'], badge_curvedline: ['line'], badge_area: ['area'], badge_stackedarea: ['area', { stacked: true }],
  badge_pie: ['pie'], badge_donut: ['donut'], badge_datagrid: ['table'], badge_table: ['table'], table: ['table'], badge_pivot_table: ['pivot'], badge_heatmap_table: ['heatmap'],
  badge_line_bar: ['combo'], badge_vert_bar_line: ['combo'], badge_treemap: ['treemap'], badge_funnel: ['funnel'], badge_waterfall: ['waterfall'], badge_scatter: ['scatter'], badge_bubble: ['bubble'],
  badge_gauge: ['gauge'], badge_filledgauge: ['gauge'], badge_map: ['map_filled'], badge_us_map: ['map_filled'], badge_world_map: ['map_filled'], column: ['column'], line: ['line'],
};
const HINT = { 'line-chart': 'line', 'bar-chart': 'column', 'column-chart': 'column', 'area-chart': 'area', 'pie-chart': 'pie', 'donut-chart': 'donut', table: 'table', 'pivot-table': 'pivot', 'single-value': 'kpi', 'scatter-chart': 'scatter', map: 'map_filled' };
const KIND_EN = { kpi: 'KPI', column: 'Column chart', bar: 'Bar chart', stacked_column: 'Stacked column chart', stacked_bar: 'Stacked bar chart', line: 'Line chart', area: 'Area chart', pie: 'Pie chart', donut: 'Donut chart', table: 'Table', pivot: 'Pivot table', scatter: 'Scatter plot', bubble: 'Bubble chart', map_filled: 'Filled map', waterfall: 'Waterfall', funnel: 'Funnel', treemap: 'Treemap', heatmap: 'Heat map table', combo: 'Combo chart', gauge: 'Gauge' };
// card date grain -> [label, neutral formula]
const GRAIN = {
  DAY: ['Day', (x) => N.call('DATE_TRUNC', [N.str('day'), x])],
  // Domo weeks start on Sunday: the day minus its (0 = Sunday) day of week
  WEEK: ['Week', (x) => N.call('DATEADD', [N.str('day'), N.neg(N.call('DAYOFWEEK', [x])), N.call('DATE_TRUNC', [N.str('day'), x])])],
  MONTH: ['Month', (x) => N.call('DATE_TRUNC', [N.str('month'), x])],
  QUARTER: ['Quarter', (x) => N.call('DATE_TRUNC', [N.str('quarter'), x])],
  YEAR: ['Year', (x) => N.call('DATE_TRUNC', [N.str('year'), x])],
};
// card filter operand -> neutral operator
const OPS = { IN: '=', EQUALS: '=', EQUAL: '=', NOT_IN: '!=', NOT_EQUALS: '!=', NOT_EQUAL: '!=', GREATER_THAN: '>', GREAT_THAN: '>', GREATER_THAN_EQUALS_TO: '>=', GREAT_THAN_EQUALS_TO: '>=', GREATER_THAN_OR_EQUAL: '>=',
  LESS_THAN: '<', LESS_THAN_EQUALS_TO: '<=', LESS_THAN_OR_EQUAL: '<=', BETWEEN: 'between', CONTAINS: 'contains', NOT_CONTAINS: '!contains', STARTS_WITH: 'starts', ENDS_WITH: 'ends', IS_NULL: 'null', IS_NOT_NULL: '!null', NULL: 'null', NOT_NULL: '!null' };

// ------------------------------------------------------------------ entry point

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

export function domoFiles(input) {
  const abs = path.resolve(input);
  if (!fs.existsSync(abs)) throw new Error(`domo: ${input} not found`);
  return fs.statSync(abs).isDirectory() ? filesUnder(abs).filter((f) => /\.json$/i.test(f)) : [abs];
}

export async function domoDirectToSummary(input, { sources = {}, name: forcedName, extract, dialect } = {}) {
  const files = domoFiles(input);
  const data = loadDomo(files);
  // discovery files ATA's loader doesn't read
  const extra = { datasetMap: {}, blocked: [] };
  for (const f of files) {
    const base = path.basename(f).toLowerCase();
    if (base === 'dataset-map.json') Object.assign(extra.datasetMap, readJson(f) || {});
    else if (base === 'blocked-beast-modes.json') extra.blocked.push(...[].concat(readJson(f) || []));
  }
  if (!data.cards.length && !data.beastModes.length && !data.datasets.size) throw new Error(`domo: no Domo cards, Beast Modes or DataSets in ${input}`);
  const r = new DomoReader(data, extra, { sources: sources || {}, dialect });
  r.build();
  const name = forcedName || data.pages[0]?.title || data.pages[0]?.name || 'Domo Migration';
  return r.summary(name, path.resolve(input), extract);
}

// ------------------------------------------------------------------ the reader

export class DomoReader {
  constructor(data, extra, { sources }) {
    this.data = data; this.extra = extra; this.sources = sources;
    this.gaps = []; this.notes = []; this.residue = []; this.openQuestions = [];
    this.tables = new Map();     // DataSet id -> table record
    this.tableNames = new Set();
    this.calcFields = []; this.metrics = []; this.filters = []; this.pages = []; this.parity = []; this.interactions = [];
    this.dataSources = []; this.dsKey = new Map();
    this.beasts = new Map();     // `${dsId}|${name lower}` -> entry
    this.metricNames = new Set(); this.metricKey = new Map(); this.buckets = new Map();
    this.cardsById = new Map(data.cards.map((c) => [String(c.id), c]));
  }

  gap(item, text, severity = 'degraded', suggestion) { if (!this.gaps.some((g) => g.item === item && g.english === text)) this.gaps.push({ item, english: text, severity, ...(suggestion ? { suggestion } : {}) }); }
  note(t) { if (!this.notes.includes(t)) this.notes.push(t); }

  build() {
    this.collectBeasts();
    // every DataSet a card, a Beast Mode or datasets.json names becomes a table
    for (const id of this.data.datasets.keys()) this.table(id);
    for (const c of this.data.cards) if (c.datasetId) this.table(c.datasetId);
    for (const e of this.beasts.values()) this.beastOut(e);
    for (const b of this.extra.blocked) {
      this.gap(`beast:${b.id || b.name}`, `Beast Mode "${b.name}" (${String(b.sql || b.formula || '').replace(/\s+/g, ' ').slice(0, 160)}) is listed as blocked in the export (Domo couldn't validate it), so it isn't migrated.`, 'degraded', 'Check it in Domo; rebuild it by hand in the target if a card needs it.');
    }
    this.layout();
    if (!this.data.cards.length) this.gap('report', 'No cards in the input: only the DataSets and Beast Modes are migrated.', 'cosmetic');
    if (this.weekNote) this.note('Card date grain Week: weeks start on Sunday, as in Domo\'s default calendar; change the summary if the Domo instance starts weeks on another day.');
    if (this.textNote) this.note('Domo compares text case-insensitively; the summary\'s card filters compare values as written (pattern filters are made case-insensitive). Check with parity where the data mixes case.');
  }

  // ---------------------------------------------------------------- Beast Modes
  collectBeasts() {
    const add = (b, dsHint, cardId) => {
      const name = b?.name; const sql = b?.sql ?? b?.formula ?? b?.expression;
      if (!name || sql === undefined || sql === null) return;
      const ds = String(b.dataSourceId || b.datasetId || dsHint || this.dsOfCard(b.cardId || cardId) || this.guessDataset(sql) || '');
      const key = `${ds}|${String(name).toLowerCase()}`;
      const prev = this.beasts.get(key);
      if (prev) { if (cardId && !prev.cards.includes(String(cardId))) prev.cards.push(String(cardId)); return; }
      this.beasts.set(key, { b: { ...b, sql: String(sql) }, ds, name: String(name), cards: [...new Set([b.cardId, cardId].filter(Boolean).map(String))], out: undefined });
    };
    for (const b of this.data.beastModes) add(b, null, b.cardId);
    for (const c of this.data.cards) for (const b of [...(c.formulas || []), ...(c.cardFormulas || []), ...(c.beastModes || [])]) add(b, c.datasetId, c.id);
    // which cards show each one
    for (const c of this.data.cards) for (const col of c.columns || []) { const e = this.beastEntry(c.datasetId, col.column); if (e && !e.cards.includes(String(c.id))) e.cards.push(String(c.id)); }
  }

  dsOfCard(id) { return id ? this.cardsById.get(String(id))?.datasetId : undefined; }

  // a Beast Mode without a DataSet: the one DataSet there is, else the one whose columns it reads
  guessDataset(sql) {
    const ids = [...new Set([...this.data.datasets.keys(), ...this.data.cards.map((c) => c.datasetId).filter(Boolean).map(String)])];
    if (ids.length <= 1) return ids[0];
    const names = [...String(sql).matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    return ids.find((id) => { const cols = (this.data.datasets.get(id)?.schema?.columns || []).map((c) => c.name); return names.length && names.every((n) => cols.includes(n)); }) || ids[0];
  }

  beastEntry(ds, name) {
    if (!name) return null;
    return this.beasts.get(`${ds ?? ''}|${String(name).toLowerCase()}`) || null;
  }

  // entry -> { kind: 'field', ref, type } | { kind: 'metric', name } (+ unresolved); null while in progress
  beastOut(e) {
    if (e.out !== undefined) return e.out;
    e.out = null;
    const t = this.table(e.ds);
    const src = e.b.sql;
    const prev = this.current;
    this.current = { name: e.name, k: 0, entry: e };
    const mark = this.metrics.length;
    const drop = () => { for (const m of this.metrics.splice(mark)) this.metricNames.delete(m.name.toLowerCase()); };
    let agg = /\b(SUM|AVG|AVERAGE|COUNT|MIN|MAX|MEDIAN|APPROX\w*|RANK|DENSE_RANK|NTILE|LAG|LEAD|PERCENT_RANK|ROW_NUMBER)\s*\(|\bOVER\s*\(/i.test(src);
    try {
      const p = parseBeast(src);
      agg = isAggregate(p);
      const env = this.env(e, t);
      if (agg) {
        const r = lowerMetric(p, env);
        const name = this.uniqueMetric(e.name);
        this.metrics.push(this.metricItem(name, r, { source: src, sourceRef: e.b.id || e.name, home: t.name, format: e.b.format }));
        e.out = { kind: 'metric', name };
      } else {
        const r = lowerRow(p, env);
        const type = TYPE_OF[up(e.b.dataType)] || this.typeOf(r.ast) || 'text';
        const item = this.calcField(t, { name: e.name, type, ast: r.ast, source: src, sourceRef: e.b.id || e.name, confidence: r.notes.length ? 'interpreted' : 'exact', notes: r.notes.join('; ') });
        e.out = { kind: 'field', ref: item.ref, type };
      }
    } catch (err) {
      if (!(err instanceof Residue)) throw err;
      drop();
      e.out = agg ? this.unresolvedMetric(e, t, err.message) : this.unresolvedField(e, t, err.message);
    } finally { this.current = prev; }
    return e.out;
  }

  env(e, t) {
    return {
      ref: (name) => this.resolve(t, name),
      columns: () => t.columns.map((c) => `${t.name}.${c.name}`),
      helper: (s) => this.helperMetric(s, t),
      cardDims: () => this.cardDimsOf(e, t),
    };
  }

  // `name` in a Beast Mode -> a column, a row-level Beast Mode (field) or an aggregate one (metric)
  resolve(t, name, preferBeast = false, allowUnresolved = false) {
    const col = this.column(t, name);
    const e = this.beastEntry(t.id, name);
    if (col && !(preferBeast && e)) return { kind: 'col', ref: `${t.name}.${col.name}`, type: col.type };
    if (e) {
      const out = this.beastOut(e);
      if (!out) throw new Residue(`it reads \`${name}\`, which depends on itself`);
      if (out.unresolved && !(allowUnresolved && out.kind === 'field')) throw new Residue(`it reads the Beast Mode \`${name}\`, which isn't converted`);
      return out.kind === 'metric' ? { kind: 'metric', name: out.name } : { kind: 'field', ref: out.ref, type: out.type };
    }
    throw new Residue(`\`${name}\` isn't a column or Beast Mode of DataSet ${t.name}`);
  }

  column(t, name) { return t.cols.get(name) || t.columns.find((c) => c.name.toLowerCase() === String(name).toLowerCase()); }

  // the grouping of the one card a Beast Mode is on (for RANK)
  cardDimsOf(e, t) {
    const cards = e.cards.map((id) => this.cardsById.get(id)).filter((c) => c && String(c.datasetId) === t.id);
    if (cards.length !== 1) return [];
    const c = cards[0];
    const dims = [];
    for (const col of c.columns || []) {
      if (this.isValueColumn(t, col)) continue;
      try { dims.push(this.dimRef(t, col.column, c, col)); } catch (err) { if (!(err instanceof Residue)) throw err; return []; }
      // a grouping that isn't converted can't be ranked across
      if (this.calcFields.some((f) => `${f.table}.${f.name}` === dims[dims.length - 1] && f.formula === null)) return [];
    }
    return [...new Set(dims)];
  }

  // ---------------------------------------------------------------- items
  uniqueMetric(base) {
    let n = base; let k = 2;
    while (this.metricNames.has(n.toLowerCase())) n = `${base} (${k++})`;
    this.metricNames.add(n.toLowerCase());
    return n;
  }

  uniqueField(t, base) {
    const taken = (n) => t.columns.some((c) => c.name.toLowerCase() === n.toLowerCase()) || this.calcFields.some((f) => f.table === t.name && f.name.toLowerCase() === n.toLowerCase());
    let n = base; let k = 2; while (taken(n)) n = `${base} (${k++})`;
    return n;
  }

  calcField(t, { name, type, ast, formula, source, sourceRef, confidence = 'exact', notes, english: en, language = LANG, hidden, format }) {
    const n = this.uniqueField(t, name);
    const item = {
      id: `cf-${slug(t.name)}-${slug(n)}-${hash(t.name, n)}`, name: n, table: t.name, type,
      english: en || (ast ? `${pretty(n)}: ${english(ast)}, per ${t.name} row.` : `${pretty(n)}.`),
      formula: formula !== undefined ? formula : ast ? tidy(render(ast)) : null, confidence, source_expression: String(source ?? ''), source_language: language,
      source_ref: String(sourceRef ?? name), ...(hidden ? { hidden: true } : {}), ...(format ? { format } : {}), ...(notes ? { notes } : {}),
    };
    this.calcFields.push(item);
    return { ref: `${t.name}.${n}`, item };
  }

  metricItem(name, r, { source, sourceRef, home, format, hidden, notes = [], language = LANG }) {
    const filters = (r.filters || []).map((x) => tidy(render(x)));
    const st = structureEnglish({ filters, grain: r.grain, window: r.window }, r.filters || []);
    const e = english(r.ast);
    const extra = r.grain?.type === 'exclude' ? `, ignoring the card's split by ${r.grain.dimensions.map((d) => pretty(d.split('.').slice(1).join('.'))).join(', ')}` : '';
    const all = [...new Set([...(r.notes || []), ...notes])];
    return {
      id: `m-${slug(name)}-${hash(home || '', name)}`, name, english: `${e[0].toUpperCase()}${e.slice(1)}${st ? `, ${st}` : ''}${extra}.`,
      formula: tidy(render(r.ast)), home_table: home, ...(format ? { format } : {}), ...(filters.length ? { filters } : {}),
      ...(r.grain ? { grain: r.grain } : {}), ...(r.window ? { window: r.window } : {}),
      confidence: all.length ? 'interpreted' : 'exact', source_expression: String(source ?? ''), source_language: language, source_ref: String(sourceRef ?? name),
      ...(hidden ? { hidden: true } : {}), ...(all.length ? { notes: all.join('; ') } : {}),
    };
  }

  // a FIXED part of a larger Beast Mode -> a hidden helper metric "<name> (part n)"
  helperMetric(s, t) {
    const cur = this.current || { name: 'Beast Mode', k: 0 };
    const name = this.uniqueMetric(`${cur.name} (part ${++cur.k})`);
    this.metrics.push(this.metricItem(name, s, { source: cur.entry?.b.sql || cur.name, sourceRef: `${cur.entry?.b.id || cur.name} part ${cur.k}`, home: t.name, hidden: true }));
    return name;
  }

  unresolvedField(e, t, reason) {
    const { item, ref } = this.calcField(t, { name: e.name, type: TYPE_OF[up(e.b.dataType)] || 'text', formula: null, source: e.b.sql, sourceRef: e.b.id || e.name, confidence: 'unresolved', english: `Not converted automatically: ${reason}.` });
    this.residue.push({ id: item.id, kind: 'calculated_field', name: item.name, table: t.name, source_expression: item.source_expression, reason });
    this.gap(item.id, `Field ${t.name}.${item.name} (${item.source_expression.replace(/\s+/g, ' ').slice(0, 160)}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one.');
    return { kind: 'field', ref, type: item.type, unresolved: true };
  }

  unresolvedMetric(e, t, reason) {
    const name = this.uniqueMetric(e.name);
    const item = { id: `m-${slug(name)}-${hash(t.name, name)}`, name, english: `Not converted automatically: ${reason}.`, formula: null, home_table: t.name, confidence: 'unresolved', source_expression: e.b.sql, source_language: LANG, source_ref: String(e.b.id || e.name) };
    this.metrics.push(item);
    this.residue.push({ id: item.id, kind: 'metric', name, source_expression: e.b.sql, reason });
    this.gap(item.id, `Metric "${name}" (${e.b.sql.replace(/\s+/g, ' ').slice(0, 160)}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one; the target gets a named placeholder until then.');
    return { kind: 'metric', name, unresolved: true };
  }

  // agg over a column / field ref -> metric name (one per aggregate, column and label)
  aggMetric(t, ref, agg, { name, source, notes = [] }) {
    const key = `${agg}|${ref}|${name || ''}`;
    if (this.metricKey.has(key)) return this.metricKey.get(key);
    const col = ref.split('.').slice(1).join('.');
    const mname = this.uniqueMetric(name || `${LABEL[agg]} ${col}`);
    const ast = agg === 'COUNT_DISTINCT' ? N.call('COUNT_DISTINCT', [N.ref(ref)]) : N.call(agg, [N.ref(ref)]);
    this.metrics.push(this.metricItem(mname, { ast }, { source: source || SRC_AGG[agg](`\`${col}\``), sourceRef: `${t.id}.${mname}`, home: t.name, notes }));
    this.metricKey.set(key, mname);
    return mname;
  }

  typeOf(n) {
    if (!n) return undefined;
    switch (n.t) {
      case 'num': return Number.isInteger(n.v) ? 'integer' : 'number';
      case 'str': return 'text';
      case 'bool': return 'boolean';
      case 'null': return undefined;
      case 'ref': {
        if (n.name.startsWith('metric:')) return 'number';
        const [tn, ...rest] = n.name.split('.'); const c = rest.join('.');
        const t = [...this.tables.values()].find((x) => x.name === tn);
        return t?.columns.find((x) => x.name === c)?.type || this.calcFields.find((x) => x.table === tn && x.name === c)?.type;
      }
      case 'bin':
        if (['=', '<>', '<', '<=', '>', '>=', 'AND', 'OR'].includes(n.op)) return 'boolean';
        if (n.op === '/') return 'number';
        { const a = this.typeOf(n.l); const b = this.typeOf(n.r); if ((a === 'date' || a === 'timestamp') && (n.op === '+' || n.op === '-') && b !== a) return a; return a === 'integer' && b === 'integer' ? 'integer' : 'number'; }
      case 'not': case 'isnull': case 'in': case 'like': return 'boolean';
      case 'neg': return this.typeOf(n.e);
      case 'case': { const ts = [...n.whens.map(([, v]) => this.typeOf(v)), this.typeOf(n.else)].filter(Boolean); return ts.includes('text') ? 'text' : ts[0]; }
      case 'cast': return { TEXT: 'text', NUMBER: 'number', INTEGER: 'integer', DATE: 'date', TIMESTAMP: 'timestamp', BOOLEAN: 'boolean' }[n.type];
      case 'call': {
        const f = n.fn;
        if (f === 'DATEADD') return this.typeOf(n.args[2]) === 'timestamp' ? 'timestamp' : 'date';
        if (f === 'DATE_TRUNC') return 'date';
        if (f === 'CURRENT_DATE') return 'date';
        if (f === 'CURRENT_TIMESTAMP') return 'timestamp';
        if (['YEAR', 'MONTH', 'QUARTER', 'DAY', 'HOUR', 'MINUTE', 'DAYOFWEEK', 'DATEDIFF', 'LENGTH', 'COUNT', 'COUNT_DISTINCT', 'MOD', 'FLOOR', 'CEIL', 'SIGN'].includes(f)) return f === 'MOD' ? (this.typeOf(n.args[0]) === 'integer' ? 'integer' : 'number') : 'integer';
        if (['UPPER', 'LOWER', 'TRIM', 'LEFT', 'RIGHT', 'SUBSTR', 'REPLACE', 'CONCAT', 'SPLIT_PART', 'MONTHNAME_FULL', 'DAYNAME_FULL'].includes(f)) return 'text';
        if (f === 'CONTAINS') return 'boolean';
        if (['COALESCE', 'GREATEST', 'LEAST', 'NULLIF', 'MIN', 'MAX'].includes(f)) return n.args.map((x) => this.typeOf(x)).find(Boolean);
        return 'number';
      }
      default: return undefined;
    }
  }

  // ---------------------------------------------------------------- DataSets -> tables
  table(id) {
    id = String(id ?? '');
    if (this.tables.has(id)) return this.tables.get(id);
    const ds = this.data.datasets.get(id);
    let label = ds?.name || this.extra.datasetMap[id]?.name || (id ? `DataSet ${id}` : 'DataSet');
    let n = label; let k = 2; while (this.tableNames.has(n.toLowerCase())) n = `${label} (${k++})`;
    this.tableNames.add(n.toLowerCase());
    const t = { id, name: n, ds, columns: [], cols: new Map() };
    this.tables.set(id, t);
    const schema = ds?.schema?.columns || [];
    if (schema.length) for (const c of schema) this.addColumn(t, c.name, TYPE_OF[up(c.type)] || 'text');
    else this.inferColumns(t);
    return t;
  }

  addColumn(t, name, type) {
    if (t.cols.has(name)) return t.cols.get(name);
    const c = { name, type, role: /(^|_| )(id|key)$/i.test(name) ? 'key' : type === 'number' || type === 'integer' ? 'measure_base' : type === 'date' || type === 'timestamp' ? 'date' : 'dimension' };
    t.columns.push(c); t.cols.set(name, c);
    return c;
  }

  // no schema in the export: the columns the cards and Beast Modes read, types guessed from how they are used
  inferColumns(t) {
    const used = new Map();
    const isBeast = (n) => [...this.beasts.values()].some((e) => e.ds === t.id && e.name.toLowerCase() === String(n).toLowerCase());
    const note = (n, type) => { if (!n || isBeast(n)) return; if (!used.has(n) || (used.get(n) === 'text' && type !== 'text')) used.set(n, type); };
    for (const card of this.data.cards.filter((c) => String(c.datasetId) === t.id)) {
      for (const c of card.columns || []) note(c.column, c.aggregation && !/COUNT|UNIQUE/i.test(c.aggregation) ? 'number' : 'text');
      for (const g of card.groupBy || []) note(g?.column || g, 'text');
      for (const f of card.filters || []) {
        // a comparison filter's values tell a number or date column
        const vals = [].concat(f.values ?? []).map(String);
        const cmp = ['>', '>=', '<', '<=', 'between'].includes(OPS[up(f.operand || f.operator)]) && vals.length;
        note(f.column, cmp && vals.every((v) => /^-?\d+(\.\d+)?$/.test(v)) ? 'number' : cmp && vals.every((v) => /^\d{4}-\d{2}-\d{2}/.test(v)) ? 'date' : 'text');
      }
      if (card.summaryNumber?.column) note(card.summaryNumber.column, /COUNT|UNIQUE/i.test(card.summaryNumber.aggregation || '') ? 'text' : 'number');
      if (card.dateGrain?.column) used.set(card.dateGrain.column, 'timestamp');
    }
    for (const e of [...this.beasts.values()].filter((x) => x.ds === t.id)) for (const m of e.b.sql.matchAll(/(SUM|AVG|MIN|MAX)?\s*\(?\s*`([^`]+)`/gi)) note(m[2], m[1] ? 'number' : 'text');
    for (const [n, type] of used) this.addColumn(t, n, type);
    this.gap(`table:${t.name}`, `DataSet ${t.name}: the export has no schema for it (datasets.json from /v1/datasets/:id), so its columns are the ones the cards and Beast Modes read, with guessed types.`, 'degraded', 'Export the DataSet schema, or check the column types in the target.');
  }

  // where the DataSet was landed
  physicalOf(t) {
    const map = this.sources[t.id] || (t.ds?.name && this.sources[t.ds.name]) || this.sources['*'];
    const dm = this.extra.datasetMap[t.id];
    const landed = this.data.landed.get(t.id)?.path;
    const fallback = dm?.table || landed?.[2] || t.ds?.name || t.name;
    if (map?.csv || map?.folder) {
      const file = map.csv ? path.basename(map.csv) : `${t.ds?.name || t.id}.csv`;
      const conn = { class: 'textscan', filename: map.folder || path.dirname(map.csv) };
      const dsId = this.dataSource(conn, `csv:${conn.filename}`, { type: 'csv', english: `CSV files in ${conn.filename}` });
      return { physical: { table: file, load: [{ kind: 'file', data_source: dsId, relation: { kind: 'table', table: file } }] }, dsId, from: `the CSV ${file}` };
    }
    if (map?.class) {
      const table = map.table || fallback;
      const database = map.table ? map.dbname || dm?.database : dm?.database || landed?.[0] || map.dbname;
      const schema = map.table ? map.schema || dm?.schema : dm?.schema || landed?.[1] || map.schema;
      const conn = { class: map.class, ...(map.server ? { server: map.server } : {}), ...(map.warehouse ? { warehouse: map.warehouse } : {}), ...(map.dbname || database ? { dbname: map.dbname || database } : {}), ...(map.httpPath ? { httpPath: map.httpPath } : {}), ...(map.port ? { port: map.port } : {}) };
      const dsId = this.dataSource(conn, JSON.stringify(conn), { schema: map.schema });
      if (!map.server) this.openQuestions.push({ question: `Which server holds the landed Domo DataSets (${map.class})? It isn't in the sources.`, blocking: false, answer: null });
      if (!map.table && !dm?.table && !landed) this.gap(`table:${t.name}`, `DataSet ${t.name}: no landed table is named for it, so the summary reads a table called "${table}"${schema ? ` in ${schema}` : ''}.`, 'degraded', 'Give its landed table ("table", "schema") in the sources, or a dataset-map.json.');
      const rel = { kind: 'table', ...(database ? { database } : {}), ...(schema ? { schema } : {}), table };
      return { physical: { ...(database ? { database } : {}), ...(schema ? { schema } : {}), table, load: [{ kind: 'warehouse', data_source: dsId, relation: rel }] }, dsId, from: [database, schema, table].filter(Boolean).join('.') };
    }
    this.gap(`connection:${t.name}`, `DataSet ${t.name} lives inside Domo${dm?.table ? ` (landed as ${[dm.database, dm.schema, dm.table].filter(Boolean).join('.')}, on a warehouse the export doesn't name)` : ''}: land it in the warehouse (or export it to CSV) and map it in the sources.`, 'degraded', 'Pick the database connection for it in BI Migrator (Connect tab), or pass sources.');
    return { physical: { ...(dm?.database ? { database: dm.database } : {}), ...(dm?.schema ? { schema: dm.schema } : {}), table: fallback }, dsId: null, from: 'a copy that is not mapped yet' };
  }

  dataSource(conn, key, { type, english: en, schema } = {}) {
    if (!this.dsKey.has(key)) {
      const id = `ds-${this.dataSources.length + 1}`;
      this.dsKey.set(key, id);
      this.dataSources.push({
        id, type: type || conn.class, ...(conn.server ? { host: conn.server } : {}), ...(conn.dbname ? { database: conn.dbname } : {}), ...(schema ? { schema } : {}), ...(conn.warehouse ? { warehouse: conn.warehouse } : {}),
        english: en || `${conn.class} connection${conn.server ? ` to ${conn.server}` : ''}${conn.dbname ? `, database ${conn.dbname}` : ''} (where the Domo DataSets are landed)`, connection: conn,
      });
    }
    return this.dsKey.get(key);
  }

  finalizeTable(t) {
    const { physical, dsId, from } = this.physicalOf(t);
    const cols = t.columns.length ? t.columns : [{ name: 'Row', type: 'integer', role: 'dimension', hidden: true }];
    if (!t.columns.length) this.gap(`table:${t.name}`, `DataSet ${t.name} has no known columns.`, 'cosmetic');
    return { id: `t-${slug(t.name)}-${hash(t.name)}`, name: t.name, english: `${t.name}: the Domo DataSet ${t.ds?.name || t.id}${t.ds?.rows ? ` (${t.ds.rows} rows)` : ''}, read from ${from}.`, ...(dsId ? { data_source: dsId } : {}), physical, columns: cols, source_ref: t.id || t.name };
  }

  // ---------------------------------------------------------------- cards
  isValueColumn(t, c) {
    if (c.aggregation || VALUE_MAPPING.has(up(c.mapping))) return true;
    const e = this.beastEntry(t.id, c.column);
    if (e && (c.beastModeId || c._isCalc || !this.column(t, c.column))) { const out = this.beastOut(e); return out?.kind === 'metric'; }
    return false;
  }

  // a card's grouping column -> 'Table.Column' (a date bucket when the card sets a date grain on it)
  dimRef(t, name, card, c = {}) {
    const r = this.resolve(t, name, !!(c.beastModeId || c._isCalc), true);
    if (r.kind === 'metric') throw new Residue(`${name} is an aggregate Beast Mode`);
    if (card?.dateGrain?.column === name) return this.bucketField(t, r, name, card.dateGrain.dateTimeElement);
    return r.ref;
  }

  bucketField(t, r, name, grain) {
    const g = GRAIN[up(grain)];
    if (!g) throw new Residue(`date grain ${grain}`);
    if (!['date', 'timestamp'].includes(r.type)) throw new Residue(`${name} isn't a date, so it has no ${String(grain).toLowerCase()} grain`);
    const key = `${r.ref}|${up(grain)}`;
    if (this.buckets.has(key)) return this.buckets.get(key);
    if (up(grain) === 'WEEK') this.weekNote = true;
    const x = this.calcField(t, { name: `${name} (${g[0]})`, type: 'date', ast: g[1](N.ref(r.ref)), source: `\`${name}\` by ${up(grain)}`, sourceRef: `${t.id}.${name}.${up(grain)}`, language: 'domo card' });
    this.buckets.set(key, x.ref);
    return x.ref;
  }

  // a card value column -> 'metric:Name'
  valueRef(t, c, where) {
    const e = this.beastEntry(t.id, c.column);
    const col = this.column(t, c.column);
    const useBeast = e && (c.beastModeId || c._isCalc || !col);
    const aggRaw = c.aggregation ? up(c.aggregation) : null;
    const agg = aggRaw ? AGG[aggRaw] : null;
    if (aggRaw && !agg) throw new Residue(`aggregation ${c.aggregation}`);
    const alias = c.alias && c.alias !== c.column ? c.alias : null;
    if (useBeast) {
      const out = this.beastOut(e);
      if (out.kind === 'metric') return `metric:${out.name}`;
      if (agg) return `metric:${this.aggMetric(t, out.ref, agg, { name: alias || undefined, notes: out.unresolved ? [`reads ${out.ref}, which isn't converted yet (see its gap)`] : [] })}`;
      const a = ['number', 'integer'].includes(out.type) ? 'SUM' : 'COUNT';
      return `metric:${this.aggMetric(t, out.ref, a, { name: alias || undefined, notes: [`${where}: the card names no aggregation for ${c.column}; Domo ${a === 'SUM' ? 'sums' : 'counts'} it by default`, ...(out.unresolved ? [`reads ${out.ref}, which isn't converted yet (see its gap)`] : [])] })}`;
    }
    if (!col) throw new Residue(`${c.column} isn't a column of DataSet ${t.name}`);
    const ref = `${t.name}.${col.name}`;
    if (agg) return `metric:${this.aggMetric(t, ref, agg, { name: alias || undefined })}`;
    const a = ['number', 'integer'].includes(col.type) ? 'SUM' : 'COUNT';
    return `metric:${this.aggMetric(t, ref, a, { name: alias || undefined, notes: [`${where}: the card names no aggregation for ${c.column}; Domo ${a === 'SUM' ? 'sums' : 'counts'} it by default`] })}`;
  }

  layout() {
    const placed = new Set();
    let pages = this.data.pages.map((p) => ({ id: String(p.id ?? p.title ?? p.name), name: p.title || p.name || String(p.id), cardIds: (p.cardIds || (p.cards || []).map((c) => c.id) || []).map(String) }));
    if (!pages.length && this.data.cards.length) {
      // no page export: one page per _pageId the cards carry (else one page of every card)
      const groups = new Map();
      const cards = [...this.data.cards].sort((a, b) => (a._pageOrder ?? 0) - (b._pageOrder ?? 0));
      for (const c of cards) { const k = String(c._pageId ?? 'cards'); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(String(c.id)); }
      pages = [...groups].map(([id, cardIds]) => ({ id, name: groups.size === 1 ? 'Cards' : `Page ${id}`, cardIds }));
      this.note('The export has no pages.json: the cards are laid out on ' + (pages.length === 1 ? 'one page' : `${pages.length} pages (by the page id each card carries)`) + '.');
    }
    for (const p of pages) {
      const page = { id: `p-${slug(p.name)}-${hash(p.id)}`, name: p.name, english: '', visuals: [], source_ref: p.id };
      const auto = { k: 0 };
      for (const id of p.cardIds) {
        const card = this.cardsById.get(id);
        if (!card) { this.gap(`card:${id}`, `${page.name}: card ${id} isn't in the export, so it isn't migrated.`, 'degraded', 'Export its definition (/api/content/v3/cards/:id).'); continue; }
        placed.add(id);
        this.card(card, page, this.position(card, auto));
      }
      this.finishPage(page);
    }
    const rest = this.data.cards.filter((c) => !placed.has(String(c.id)));
    if (rest.length) {
      const page = { id: `p-other-cards-${hash('other')}`, name: 'Other cards', english: '', visuals: [], source_ref: 'other-cards' };
      const auto = { k: 0 };
      for (const c of rest) this.card(c, page, this.position({ ...c, w: undefined }, auto));
      this.note(`${rest.length} card(s) on no exported page are on the page "Other cards".`);
      this.finishPage(page);
    }
  }

  finishPage(page) {
    const titled = page.visuals.filter((x) => x.title).map((x) => x.title);
    page.english = `${page.visuals.length} visual(s)${titled.length ? `: ${titled.slice(0, 6).join(', ')}${titled.length > 6 ? ', …' : ''}` : ''}.`;
    this.pages.push(page);
  }

  // Domo card layout (x / y / w / h on the page grid) -> the 12-column grid; else two cards per row
  position(card, auto) {
    if (card.w !== undefined && card.w !== null) {
      const cols = Number(card.gridCols) || 100;
      const rowScale = card.gridCols ? 0.5 : 0.2;
      const col = Math.max(0, Math.min(11, Math.round((Number(card.x) || 0) * 12 / cols)));
      return { col, row: Math.max(0, Math.round((Number(card.y) || 0) * rowScale)), width: Math.max(1, Math.min(12 - col, Math.round(Number(card.w) * 12 / cols) || 1)), height: Math.max(1, Math.round((Number(card.h) || 30) * rowScale)) };
    }
    const k = auto.k++;
    return { col: (k % 2) * 6, row: Math.floor(k / 2) * 7, width: 6, height: 7 };
  }

  card(card, page, position) {
    const title = card.title || '';
    const where = `${page.name}${title ? ` / ${title}` : ''}`;
    const vid = `v-${slug(page.id)}-${slug(card.id)}-${hash(page.id, card.id)}`;
    const ct = String(card.chartType || '');
    if (/image|document|html|webcontent/i.test(ct)) { this.gap(`visual:${vid}`, `${where}: the ${ct} card isn't migrated.`, 'cosmetic', 'Add it by hand in the target.'); return; }
    if (/^(badge_text|text|badge_rich_text|notebook)$/i.test(ct)) { page.visuals.push({ id: vid, title, kind: 'text', english: 'Text block.', fields: {}, text: String(card.text || card.description || title), position, source_ref: String(card.id) }); return; }
    if (!card.columns?.length && !card.summaryNumber) { this.gap(`visual:${vid}`, `${where}: the card has no query definition in the export, so it isn't migrated.`, 'degraded', 'Export the card definitions (/api/content/v3/cards/:id).'); return; }
    if (!card.datasetId) { this.gap(`visual:${vid}`, `${where}: the card's DataSet isn't known, so it isn't migrated.`, 'degraded', 'Export the page stacks, or add "datasetId" to the card.'); return; }
    const t = this.table(card.datasetId);
    let [kind, fmt] = CHART[ct] || [];
    if (!kind) {
      kind = HINT[String(card.kindHint || '').toLowerCase()] || 'table';
      this.gap(`visual:${vid}`, `${where}: Domo chart type ${ct || '?'} is shown as a ${KIND_EN[kind]?.toLowerCase() || kind}${/trendline/i.test(ct) ? ' (its trend lines aren\'t migrated)' : ''}.`, 'cosmetic', 'Pick the closest visual in the target.');
    }
    const dims = []; const series = []; const meas = [];
    for (const c of card.columns || []) {
      try {
        if (this.isValueColumn(t, c)) meas.push(this.valueRef(t, c, where));
        else (up(c.mapping) === 'SERIES' ? series : dims).push(this.dimRef(t, c.column, card, c));
      } catch (e) {
        if (!(e instanceof Residue)) throw e;
        this.gap(`visual:${vid}`, `${where}: ${c.column} isn't shown (${e.message}).`, 'degraded', 'Add it in the target.');
      }
    }
    if (card.summaryNumber?.column && kind === 'kpi' && !meas.length) {
      try { meas.push(this.valueRef(t, { ...card.summaryNumber, alias: card.summaryNumber.label || card.summaryNumber.alias, aggregation: card.summaryNumber.aggregation || 'SUM' }, where)); } catch (e) { if (!(e instanceof Residue)) throw e; this.gap(`visual:${vid}`, `${where}: the summary number isn't shown (${e.message}).`, 'degraded'); }
    }
    const D = [...new Set(dims)]; const S = [...new Set(series.filter((x) => !D.includes(x)))]; const M = [...new Set(meas)];
    const fields = {};
    switch (kind) {
      case 'kpi': case 'gauge': fields.values = M.slice(0, 1); if (M.length > 1) this.note(`${where}: a ${kind} with ${M.length} values shows the first.`); break;
      case 'table': fields.values = [...D, ...S, ...M]; break;
      case 'pivot': case 'heatmap': fields.rows = D; fields.columns = S; fields.values = M; break;
      case 'scatter': case 'bubble': fields.detail = [...D, ...S]; fields.x = M.slice(0, 1); fields.y = M.slice(1, 2); if (kind === 'bubble' && M[2]) fields.size = [M[2]]; break;
      case 'map_filled': fields.x = D; fields.y = M.slice(0, 1); break;
      default: fields.x = D; fields.y = M; if (S.length) fields.color = S;
    }
    for (const k of Object.keys(fields)) if (!fields[k]?.length) delete fields[k];
    if (!Object.keys(fields).length) { this.gap(`visual:${vid}`, `${where}: no column of the card could be shown; the visual isn't migrated.`, 'degraded'); return; }
    const v = { id: vid, title, kind, english: visualEnglish(kind, fields), fields, ...(fmt ? { format: { ...fmt } } : {}), ...(position ? { position } : {}), source_ref: String(card.id) };
    if (kind === 'map_filled') this.note(`${where}: set the location column's geographic role in the target.`);
    // sort and row limit
    const sort = [];
    for (const o of card.orderBy || []) {
      const colName = o.column || o.name || o.field;
      const dir = /desc/i.test(o.order || o.direction || o.sortOrder || '') ? 'desc' : 'asc';
      const c = (card.columns || []).find((x) => x.column === colName) || { column: colName, aggregation: o.aggregation };
      try { sort.push({ by: this.isValueColumn(t, c) ? this.valueRef(t, c, where) : this.dimRef(t, colName, card, c), direction: dir }); } catch (e) { if (!(e instanceof Residue)) throw e; this.gap(`visual:${vid}`, `${where}: the sort by ${colName} isn't converted (${e.message}).`, 'cosmetic'); }
    }
    if (sort.length && kind !== 'kpi') v.sort = sort;
    const limit = Number(card.limit);
    if (limit > 0 && kind !== 'kpi') {
      const by = sort.find((s) => s.by.startsWith('metric:'));
      if (by && D.length) v.top_n = { n: limit, by: by.by, field: D[0] };
      else this.gap(`visual:${vid}`, `${where}: the card shows at most ${limit} rows${sort.length ? '' : ' (in no stated order)'}; the limit isn't migrated.`, 'cosmetic', 'Add a Top N filter in the target if it matters.');
    }
    // card filters -> visual filters
    const own = [];
    for (const f of card.filters || []) {
      const op = OPS[up(f.operand || f.operator || 'IN')];
      const vals = [].concat(f.values ?? []).map((x) => (x === null ? null : String(x)));
      let b;
      try { const r = this.resolve(t, f.column); if (r.kind === 'metric') throw new Residue(`${f.column} is an aggregate Beast Mode (a filter on a measure)`); b = r; } catch (e) {
        if (!(e instanceof Residue)) throw e;
        this.gap(`visual:${vid}`, `${where}: the filter on ${f.column} isn't applied (${e.message}).`, 'degraded', 'Add the filter by hand in the target.');
        continue;
      }
      const cond = op ? filterCondition(b, op, vals) : undefined;
      if (!cond) { this.gap(`visual:${vid}`, `${where}: the filter ${f.column} ${f.operand || f.operator || ''} ${vals.join(', ')} has no exact neutral form; it isn't applied.`, 'degraded', 'Set the filter by hand in the target.'); continue; }
      if (b.type === 'text' && ['=', '!='].includes(op)) this.textNote = true;
      const isList = (op === '=' || op === '!=') && !['date', 'timestamp'].includes(b.type) && vals.every((x) => x !== null);
      const fid = `f-${slug(vid)}-${hash(vid, f.column, op, JSON.stringify(vals))}`;
      const entry = { id: fid, scope: 'visual', applies_to: [vid], field: b.ref, english: `${filterEnglish(b, op, vals, cond)}.`, condition: tidy(render(cond)), control: { kind: 'none' }, ...(isList ? { values: vals, ...(op === '!=' ? { exclude: true } : {}) } : {}), source_ref: `${card.id}:filter:${f.column}` };
      this.filters.push(entry); own.push(entry); (v.filters ||= []).push(fid);
    }
    const dr = card.dateRange?.dateTimeRange || card.dateRange;
    if (dr && dr.dateTimeRangeType && up(dr.dateTimeRangeType) !== 'ALL') this.gap(`visual:${vid}`, `${where}: the card's date range (${dr.dateTimeRangeType}${card.dateRange?.column?.column ? ` on ${card.dateRange.column.column}` : ''}) isn't migrated.`, 'degraded', 'Add a relative date filter in the target.');
    if ((card.conditionalFormats || []).length) this.gap(`visual:${vid}`, `${where}: conditional formatting isn't migrated.`, 'cosmetic', 'Add it in the target.');
    if ((card.drillPath || []).length) this.interactions.push({ kind: 'drill_down', from: vid, english: `${where}: drill down through ${card.drillPath.map((d) => d.column || d.name || d.title || d.id || String(d)).join(' > ')} (Domo drill path; rebuild the drill views in the target).` });
    page.visuals.push(v);
    if (M.length) this.parity.push({ id: `pc-${slug(vid)}-${hash(page.id, vid)}`, english: `${title || kind}: ${M.map((m) => m.slice(7)).join(', ')}${[...D, ...S].length ? ` by ${[...D, ...S].map((x) => pretty(x.split('.').slice(1).join('.'))).join(', ')}` : ''}.`, metric: M[0].slice(7), by: [...D, ...S], ...(own.length ? { filters: own.map((f) => f.condition) } : {}), source_ref: vid });
    // a summary number on a chart -> its own KPI next to it
    if (kind !== 'kpi' && card.summaryNumber?.column) {
      try {
        const m = this.valueRef(t, { ...card.summaryNumber, alias: card.summaryNumber.label || card.summaryNumber.alias, aggregation: card.summaryNumber.aggregation || 'SUM' }, where);
        page.visuals.push({ id: `${vid}-summary`, title: card.summaryNumber.label || `${title} total`, kind: 'kpi', english: visualEnglish('kpi', { values: [m] }), fields: { values: [m] }, ...(own.length ? { filters: own.map((f) => f.id) } : {}), source_ref: `${card.id}:summary` });
        for (const f of own) f.applies_to.push(`${vid}-summary`);
      } catch (e) { if (!(e instanceof Residue)) throw e; this.gap(`visual:${vid}`, `${where}: the summary number isn't migrated (${e.message}).`, 'cosmetic'); }
    }
    // slicers -> page filter controls
    for (const s of card.slicers || []) this.slicer(page, t, s, where);
  }

  slicer(page, t, s, where) {
    const colName = s.column || s.columnName;
    let r;
    try { r = this.resolve(t, colName); if (r.kind === 'metric') throw new Residue('an aggregate Beast Mode'); } catch (e) { if (!(e instanceof Residue)) throw e; this.gap(`filter:${page.id}:${colName}`, `${where}: the slicer on ${colName} isn't migrated (${e.message}).`, 'degraded'); return; }
    const fid = `f-${slug(page.id)}-${slug(colName)}-${hash(page.id, colName)}`;
    if (this.filters.some((f) => f.id === fid)) return;
    const control = { kind: ['date', 'timestamp'].includes(r.type) ? 'date_range' : ['number', 'integer'].includes(r.type) ? 'range' : 'multi_select' };
    this.filters.push({ id: fid, scope: 'page', applies_to: [page.id], field: r.ref, english: `People can filter ${pretty(colName)} on the page.`, condition: null, control, source_ref: `${page.source_ref}:slicer:${colName}` });
    page.visuals.push({ id: `v-${slug(page.id)}-control-${slug(colName)}-${hash(page.id, fid)}`, title: s.name || colName, kind: 'filter_control', english: `Filter control on ${pretty(colName)}.`, fields: { values: [r.ref] }, filters: [fid], source_ref: `slicer:${colName}` });
  }

  // ---------------------------------------------------------------- summary
  summary(name, input, extract) {
    const tables = [...this.tables.values()].filter((t) => t.id || t.columns.length).map((t) => this.finalizeTable(t));
    const visible = this.metrics.filter((m) => !m.hidden).length;
    const s = {
      summary_version: '1.0',
      source: { tool: 'domo', object_type: 'page', object_name: name, extract: input },
      purpose: { english: `Domo page${this.pages.length === 1 ? '' : 's'} "${name}": ${this.pages.length} page(s)${this.pages.length ? ` (${this.pages.map((p) => p.name).slice(0, 8).join(', ')})` : ''} over ${tables.length} DataSet(s), with ${visible} metric(s).`, audience: '' },
      data_sources: this.dataSources,
      tables, relationships: [],
      calculated_fields: this.calcFields,
      metrics: this.metrics, parameters: [], filters: this.filters, pages: this.pages,
      interactions: this.interactions,
      security: [],
      parity_checks: this.parity,
      gaps: this.gaps,
      open_questions: this.openQuestions.filter((q, i, l) => l.findIndex((y) => y.question === q.question) === i),
      review_notes: this.notes,
    };
    if (tables.length > 1) this.note('Domo cards each read one DataSet; the summary keeps the DataSets as separate tables with no relationships between them.');
    if (extract) reconcile(s, extract);
    return { summary: s, residue: this.residue };
  }
}

// ------------------------------------------------------------------ helpers

// a card filter on b ({ ref, type }) -> neutral condition (undefined when it has no exact form)
export function filterCondition(b, op, values) {
  const x = N.ref(b.ref);
  const isDate = b.type === 'date' || b.type === 'timestamp';
  const lit = (v) => {
    if (v === null) return undefined;
    const s = String(v);
    if (b.type === 'number' || b.type === 'integer') return /^-?\d+(\.\d+)?$/.test(s.trim()) ? N.num(Number(s)) : undefined;
    if (b.type === 'boolean') return /^(true|false)$/i.test(s) ? N.bool(/^true$/i.test(s)) : undefined;
    if (isDate) return /^\d{4}-\d{2}-\d{2}$/.test(s) ? N.cast(N.str(s), 'DATE') : /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(s) ? N.cast(N.str(s.replace('T', ' ')), 'TIMESTAMP') : undefined;
    return N.str(s);
  };
  if (op === 'null') return N.isnull(x);
  if (op === '!null') return N.isnull(x, true);
  const ls = values.map(lit);
  if (!ls.length || ls.some((l) => l === undefined)) return undefined;
  const pat = (pre, post) => (b.type === 'text' && ls.length === 1 && !/[%_]/.test(values[0]) ? N.like(N.call('LOWER', [x]), N.call('LOWER', [N.str(`${pre}${values[0]}${post}`)])) : undefined);
  switch (op) {
    case '=': return ls.length === 1 ? N.bin('=', x, ls[0]) : N.in(x, ls);
    // SQL semantics, as Domo runs card filters: NOT IN / <> also leave out the empty (NULL) rows
    case '!=': return ls.length === 1 ? N.bin('<>', x, ls[0]) : N.in(x, ls, true);
    case '>': case '>=': case '<': case '<=': return ls.length === 1 ? N.bin(op, x, ls[0]) : undefined;
    case 'between': return ls.length === 2 ? N.bin('AND', N.bin('>=', x, ls[0]), N.bin('<=', x, ls[1])) : undefined;
    case 'contains': return pat('%', '%');
    case '!contains': { const p = pat('%', '%'); return p && N.not(p); }
    case 'starts': return pat('', '%');
    case 'ends': return pat('%', '');
    default: return undefined;
  }
}

function filterEnglish(b, op, vals, cond) {
  const col = pretty(b.ref.split('.').slice(1).join('.'));
  if (op === '=' || op === '!=') return `${col} ${op === '!=' ? 'is not' : 'is'} ${vals.length > 1 ? 'one of ' : ''}${vals.slice(0, 8).join(', ')}${vals.length > 8 ? ', …' : ''}`;
  const say = { contains: 'contains', '!contains': "doesn't contain", starts: 'starts with', ends: 'ends with' }[op];
  if (say) return `${col} ${say} "${vals[0]}" (any case)`;
  if (op === 'null' || op === '!null') return `${col} is ${op === '!null' ? 'not ' : ''}empty`;
  return `Only where ${english(cond)}`;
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
  const lc = (x) => String(x ?? '').toLowerCase();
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


