// node --test "engine/tests/*.test.mjs"
// The direct Sisense reader (read/sisense/direct): data model + dashboard JAQL -> neutral summary, no Power BI model.
// Fixtures: test-data/sisense/converter (copies of ATA's sisense-to-powerbi fixtures) and test-data/sisense/direct.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sisenseDirectToSummary } from '../read/sisense/direct/index.mjs';
import { lowerMeasure, lowerFilter, parseFormula } from '../read/sisense/direct/jaql.mjs';
import { sisenseToSummary } from '../read/sisense/via-powerbi/index.mjs';
import { validateSummary } from '../summary/validate.mjs';
import { N, Residue, render, tidy } from '../summary/neutral.mjs';
import { metric, field } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = (...p) => testData('sisense', 'converter', ...p);
const DX = (...p) => testData('sisense', 'direct', ...p);
const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const SF = { '*': { class: 'snowflake', server: 'acct', warehouse: 'WH', dbname: 'DB' } };
const FIXTURES = [
  ['complex-retail', FX('complex-retail'), SF],
  ['complex-retail (no sources)', FX('complex-retail'), {}],
  ['e2e-sales', FX('e2e-sales'), json(FX('e2e-sales', 'sources.json'))],
  ['e2e-sales (dashboards only, no model)', FX('e2e-sales', 'dashboards.json'), json(FX('e2e-sales', 'sources.json'))],
  ['live-model', DX('live-model'), json(DX('live-model', 'sources.json'))],
];
const BACKENDS = [['powerbi', 'summaryToPowerBi'], ['tableau', 'summaryToTableau'], ['quicksight', 'summaryToQuickSight'], ['streamlit', 'summaryToStreamlit'], ['omni', 'summaryToOmni']];
const items = (s) => [...s.metrics, ...s.calculated_fields];
const unresolved = (s) => items(s).filter((x) => x.confidence === 'unresolved');
const visuals = (s) => s.pages.flatMap((p) => p.visuals);
const byTitle = (s, t) => visuals(s).find((v) => v.title === t);

for (const [name, input, sources] of FIXTURES) {
  test(`sisense-direct ${name}: valid summary, no DAX in it, every backend builds it, nothing unresolved that the ATA route converted`, async () => {
    const { summary, residue } = await sisenseDirectToSummary(input, { sources });
    const check = validateSummary(summary);
    assert.deepEqual(check.errors, [], check.errors.slice(0, 5).join(' | '));
    assert.equal(summary.source.tool, 'sisense');
    assert.equal(summary.source.object_type, 'dashboard');
    // nothing passed through Power BI: every item keeps Sisense's own language, no DAX anywhere
    assert.ok(items(summary).every((x) => ['jaql', 'elasticube sql'].includes(x.source_language)));
    assert.doesNotMatch(JSON.stringify(summary), /CALCULATE\(|SUMX\(|DIVIDE\(|BLANK\(\)|ISBLANK\(|DISTINCTCOUNT|COUNTROWS\(|ALLSELECTED|Csv\.Document|'[A-Z_]+'\[/);
    for (const x of unresolved(summary)) {
      assert.ok(residue.some((r) => r.id === x.id), `${x.name} is in the residue`);
      assert.ok(summary.gaps.some((g) => g.item === x.id), `${x.name} has a gap`);
    }
    for (const r of residue) assert.ok(summary.gaps.some((g) => g.item === r.id), `residue ${r.name} has a gap`);
    for (const x of items(summary).filter((i) => i.confidence === 'interpreted')) assert.ok(x.notes, `${x.name} says why it is interpreted`);
    for (const [tool, fn] of BACKENDS) {
      const { res, items: built } = (await import(`../write/${tool}/build.mjs`))[fn](summary, { name: summary.source.object_name });
      assert.ok(Object.keys(res.files).length, `${tool} wrote files`);
      for (const m of summary.metrics) assert.ok(built.some((i) => i.id === m.id), `${tool} lists metric ${m.name}`);
    }
    // the ATA route leaves no item unresolved: what it can't convert it drops, with a gap naming it. So the comparison is
    // item by item: whatever the direct reader leaves unresolved, the ATA route didn't convert either.
    const ata = (await sisenseToSummary(input, { sources })).summary;
    const ataLost = (n) => unresolved(ata).some((x) => x.name === n) || ata.gaps.some((g) => String(g.english).includes(n));
    for (const x of unresolved(summary)) assert.ok(ataLost(x.name), `${x.name} is unresolved here but the ATA route converted it`);
  });
}

test('sisense-direct complex-retail: measures, formulas, windows, filters, visuals', async () => {
  const { summary: s, residue } = await sisenseDirectToSummary(FX('complex-retail'), { sources: SF });
  assert.equal(s.source.object_name, 'Complex Ecommerce');
  // Sisense COUNT is a distinct count; formulas read their context
  assert.equal(metric(s, 'Orders').formula, 'COUNT_DISTINCT(${Commerce.Visit ID})');
  const m = metric(s, 'Margin %');
  assert.equal(m.formula, '(SUM(${Commerce.Revenue}) - SUM(${Commerce.Cost})) / SUM(${Commerce.Revenue})');
  assert.equal(m.source_expression, '([R] - [C]) / [R]');
  assert.equal(m.source_language, 'jaql');
  assert.equal(metric(s, 'Revenue (k)').formula, 'ROUND((SUM(${Commerce.Revenue}) / 1000), 1)');
  // what ATA dropped as gaps the direct reader carries in structured fields
  assert.deepEqual(metric(s, 'Running Revenue').window, { type: 'running_total', order_by: ['Commerce.Date (Months)'], partition_by: [] });
  assert.deepEqual(metric(s, 'Revenue Rank').window, { type: 'rank', order_by: ['Brand.Brand'], partition_by: [], direction: 'desc' });
  assert.deepEqual(metric(s, 'Share').window, { type: 'percent_of_total', partition_by: [] });
  // a filtered context item -> a metric filter (members compared as text on a numeric column, as Sisense does)
  assert.deepEqual(metric(s, 'Online revenue').filters, ["CAST(${Commerce.Revenue} AS TEXT) = 'Online'"]);
  assert.equal(metric(s, 'Online revenue').confidence, 'interpreted');
  // DIFFPAST isn't a Sisense function with a known meaning: the only unresolved item
  assert.deepEqual(unresolved(s).map((x) => x.name), ['Revenue MoM']);
  assert.deepEqual(residue.map((r) => r.name), ['Revenue MoM']);
  // date levels -> bucket fields
  assert.equal(field(s, 'Commerce', 'Date (Months)').formula, "DATE_TRUNC('month', ${Commerce.Date})");
  // CSV extracts read as warehouse tables once landed, with a gap per table
  assert.deepEqual(s.tables.find((t) => t.name === 'Commerce').physical.table, 'Commerce');
  assert.ok(s.gaps.some((g) => g.item === 'table:Commerce' && /CSV file/.test(g.english)));
  assert.deepEqual(s.relationships.map((r) => [r.from, r.to]).sort(), [['Commerce.Brand ID', 'Brand.Brand ID'], ['Commerce.Category ID', 'Category.Category ID'], ['Commerce.Country ID', 'Country.Country ID']]);
  // dashboard filters -> page filters with conditions + controls (the disabled one is left out)
  const pf = (fld) => s.filters.filter((f) => f.scope === 'page' && f.field === fld);
  assert.equal(pf('Commerce.Gender')[0].condition, "${Commerce.Gender} IN ('Male', 'Female')");
  assert.deepEqual(pf('Commerce.Gender')[0].control, { kind: 'multi_select', default: ['Male', 'Female'] });
  assert.deepEqual([pf('Country.Country')[0].condition, pf('Country.Country')[0].exclude], ["${Country.Country} <> 'Unknown'", true]);
  assert.equal(pf('Commerce.Date (Months)')[0].control.kind, 'relative_date');
  assert.equal(pf('Commerce.Age Range')[0].condition, "CONTAINS(LOWER(${Commerce.Age Range}), '2')");
  assert.equal(pf('Brand.Brand')[0].condition, null); // the cascading level with nothing selected
  assert.ok(s.gaps.some((g) => /top 5 by Revenue/.test(g.english)));
  // visuals
  assert.equal(byTitle(s, 'Top 10 Countries').top_n.n, 10);
  assert.deepEqual(byTitle(s, 'Top 10 Countries').top_n, { n: 10, by: 'metric:Revenue', field: 'Country.Country' });
  assert.equal(byTitle(s, 'Revenue by Category and Gender').kind, 'stacked_column');
  assert.equal(byTitle(s, 'Quantity by Brand').kind, 'donut');
  assert.equal(byTitle(s, 'Cost vs Revenue by Brand').kind, 'bubble');
  assert.deepEqual(byTitle(s, 'Orders gauge').format, { axis: { min: 0, max: 10000 } });
  assert.deepEqual(byTitle(s, 'Revenue by Country and Quarter').fields.columns, ['Commerce.Date (Quarters)']);
  assert.equal(byTitle(s, 'Revenue distribution').kind, 'box');
  assert.equal(byTitle(s, 'Card').kind, 'table'); // BloX: data kept, with a gap
  assert.deepEqual(byTitle(s, 'Female revenue by category').filters.map((id) => s.filters.find((f) => f.id === id).condition), ["${Commerce.Gender} = 'Female'"]);
  assert.equal(visuals(s).filter((v) => v.kind === 'filter_control').length, 9);
});

test('sisense-direct e2e-sales: COUNT / DUPCOUNT, live tables, filters that skip a widget', async () => {
  const { summary: s } = await sisenseDirectToSummary(FX('e2e-sales'), { sources: json(FX('e2e-sales', 'sources.json')) });
  assert.equal(metric(s, 'Visits').formula, 'COUNT_DISTINCT(${Commerce.visit_id})');
  assert.equal(metric(s, 'Rows').formula, 'COUNT(${Commerce.visit_id})');
  assert.equal(metric(s, 'AOV').formula, 'SUM(${Commerce.revenue}) / COUNT_DISTINCT(${Commerce.visit_id})');
  const t = s.tables.find((x) => x.name === 'Commerce');
  assert.deepEqual([t.physical.database, t.physical.schema, t.physical.table], ['e2e', 'main', 'commerce']);
  assert.equal(s.data_sources[0].type, 'postgres');
  // the pivot ignores dashboard filters: the page filter lists the visuals it applies to
  const gender = s.filters.find((f) => f.scope === 'page');
  assert.equal(gender.applies_to.length, 3);
  assert.ok(!gender.applies_to.includes(byTitle(s, 'Pivot').id));
  assert.deepEqual(byTitle(s, 'Pivot').filters.map((id) => s.filters.find((f) => f.id === id).condition), ["${Brand.brand} <> 'Dune'"]);
  assert.equal(byTitle(s, 'Monthly').position.col, 6);
});

test('sisense-direct live model: custom columns, measured values, multi-pass, period functions, ranks', async () => {
  const { summary: s } = await sisenseDirectToSummary(DX('live-model'), { sources: json(DX('live-model', 'sources.json')) });
  assert.equal(s.source.object_name, 'Store Performance');
  // ElastiCube custom columns -> calculated fields
  assert.equal(field(s, 'Orders', 'Net').formula, '${Orders.Amount} - ${Orders.Discount}');
  assert.equal(field(s, 'Orders', 'Net').source_language, 'elasticube sql');
  assert.equal(field(s, 'Orders', 'Big Order').formula, "CASE WHEN (${Orders.Amount} > 1000) THEN 'Big' ELSE 'Small' END");
  assert.equal(field(s, 'Orders', 'Ship Days').confidence, 'interpreted');
  // a live custom table is the warehouse's own SQL
  assert.match(s.tables.find((t) => t.name === 'Targets').physical.sql, /^SELECT REGION/);
  // measured values: ([A], [C]) -> a metric filter; ([A], ALL([C])) -> ignore the selections on C
  assert.equal(metric(s, 'Web share').formula, '${metric:Web share (part 1)} / ${metric:Web share (part 2)}');
  assert.deepEqual(metric(s, 'Web share (part 1)').filters, ["${Orders.Channel} = 'Web'"]);
  assert.deepEqual(metric(s, 'Web share (part 2)').grain, { type: 'view', ignore_filters_on: ['Orders.Channel'] });
  // AVG([Store], [A]): per store, then averaged
  assert.deepEqual(metric(s, 'Avg store total').grain, { type: 'include', dimensions: ['Stores.Store'], aggregate: 'avg' });
  // period functions against the axis' date
  assert.deepEqual(metric(s, 'Amount LY').time_intelligence, { type: 'prior_year', date: 'Orders.Order Date' });
  assert.equal(metric(s, 'YoY growth').formula, '(SUM(${Orders.Amount}) - ${metric:YoY growth (part 1)}) / ${metric:YoY growth (part 1)}');
  assert.deepEqual(metric(s, 'YTD Amount').time_intelligence, { type: 'ytd', date: 'Orders.Order Date' });
  assert.deepEqual(metric(s, 'Prev month').time_intelligence, { type: 'prior_period', unit: 'month', n: 1, date: 'Orders.Order Date' });
  assert.equal(metric(s, 'Net per order').formula, 'SUM(${Orders.Net}) / COUNT_DISTINCT(${Orders.Order ID})');
  assert.equal(metric(s, 'Store rank').window.type, 'dense_rank');
  assert.equal(metric(s, 'Store rank').window.direction, 'asc');
  assert.equal(metric(s, 'Share flag').formula, 'CASE WHEN (${metric:Share flag (part 1)} > 0.1) THEN 1 ELSE 0 END');
  assert.deepEqual(unresolved(s).map((x) => x.name).sort(), ['Amount Rank', 'Next month', 'Running avg', 'Store Region']);
  // filters: years members, starts with, or, strict bound, next N with offset
  const cond = (fld) => s.filters.find((f) => f.field === fld)?.condition;
  assert.equal(cond('Orders.Order Date (Years)'), '${Orders.Order Date (Years)} = 2025');
  assert.equal(cond('Orders.Channel'), "STARTSWITH(LOWER(${Orders.Channel}), 'web')");
  assert.equal(cond('Orders.Status'), "(${Orders.Status} = 'Open') OR CONTAINS(LOWER(${Orders.Status}), 'ship')");
  assert.equal(cond('Orders.Amount'), '${Orders.Amount} > 0');
  assert.equal(cond('Orders.Order Date (Months)'), "(${Orders.Order Date} >= DATEADD('month', 1, DATE_TRUNC('month', CURRENT_DATE()))) AND (${Orders.Order Date} < DATEADD('month', 4, DATE_TRUNC('month', CURRENT_DATE())))");
  // bottom N -> top_n sorted ascending; a filter on an aggregated value is a gap
  const stores = byTitle(s, 'Stores');
  assert.equal(stores.kind, 'stacked_bar');
  assert.deepEqual(stores.top_n, { n: 5, by: 'metric:Amount', field: 'Stores.Store' });
  assert.deepEqual(stores.sort[0], { by: 'metric:Amount', direction: 'asc' });
  assert.ok(s.gaps.some((g) => /aggregated value Amount filter/.test(g.english)));
  assert.equal(field(s, 'Orders', 'Order Date (Weeks)').confidence, 'interpreted');
});

test('sisense-direct: every item of a source extract is accounted for', async () => {
  const extract = { tables: [{ id: 'x-t1', name: 'Commerce' }, { id: 'x-t9', name: 'Ghost' }], calculations: [{ id: 'x-c1', name: 'Margin %', kind: 'formula' }], pages: [{ id: 'x-p1', name: 'Complex Ecommerce', visuals: [{ id: 'x-v1', title: 'Margin bridge' }] }] };
  const { summary: s } = await sisenseDirectToSummary(FX('complex-retail'), { sources: SF, extract });
  assert.deepEqual(s.tables.find((t) => t.name === 'Commerce').source_refs, ['x-t1']);
  assert.deepEqual(metric(s, 'Margin %').source_refs, ['x-c1']);
  assert.deepEqual(byTitle(s, 'Margin bridge').source_refs, ['x-v1']);
  assert.ok(s.gaps.some((g) => g.item === 'x-t9'));
  assert.deepEqual(validateSummary(s).errors, []);
});

// ------------------------------------------------------------------ lowering, unit level

const ctx = (axis = { dims: ['T.D (Months)'], date: { raw: 'T.D', level: 'months' } }) => {
  const helpers = [];
  return {
    helpers, axis,
    dim: (j) => {
      const c = /\[T\.(\w+)\]/.exec(j.dim)?.[1];
      const types = { A: 'number', B: 'number', S: 'text', D: 'timestamp' };
      if (!types[c]) throw new Residue(`unknown ${j.dim}`);
      return { ref: `T.${c}`, type: types[c], raw: `T.${c}`, rawType: types[c] };
    },
    helper: (spec) => { helpers.push(spec); return `H${helpers.length}`; },
  };
};
const A = { dim: '[T.A]', agg: 'sum' };
const f = (formula, context = { '[a]': A }, c = ctx()) => { const r = lowerMeasure({ formula, context }, c); return { ...r, formula: tidy(render(r.ast)) }; };

test('sisense-direct lowering: formulas', () => {
  assert.equal(f('[a] * 2').formula, 'SUM(${T.A}) * 2');
  assert.equal(f('SUM([x]) / DUPCOUNT([x])', { '[x]': { dim: '[T.B]' } }).formula, 'SUM(${T.B}) / COUNT(${T.B})');
  assert.equal(f('IF([a] > 10, 1, 0)').formula, 'CASE WHEN (SUM(${T.A}) > 10) THEN 1 ELSE 0 END');
  assert.equal(f('SUM([x] * [y])', { '[x]': { dim: '[T.A]' }, '[y]': { dim: '[T.B]' } }).formula, 'SUM((${T.A} * ${T.B}))');
  assert.deepEqual(f('RSUM([a])').window, { type: 'running_total', order_by: ['T.D (Months)'], partition_by: [] });
  assert.deepEqual(f('PASTMONTH([a])').time_intelligence, { type: 'prior_period', unit: 'month', n: 1, date: 'T.D' });
  const c = ctx();
  assert.equal(f('[a] / CONTRIBUTION([a])', { '[a]': A }, c).formula, 'SUM(${T.A}) / ${metric:H1}');
  assert.equal(c.helpers[0].window.type, 'percent_of_total');
  // measured value with a filtered dimension
  assert.deepEqual(f('([a], [s])', { '[a]': A, '[s]': { dim: '[T.S]', filter: { members: ['x', 'y'] } } }).filters.map((x) => tidy(render(x))), ["${T.S} IN ('x', 'y')"]);
  assert.deepEqual(parseFormula('([a], [s]) / 2').tuples.map((t) => t.args), [['[s]']]);
  // no exact neutral form -> Residue
  for (const src of ['NEXT([a])', 'RAVG([a])', 'YTDAVG([a])', 'RSUM([a], 1)', 'RANK([a], "DESC", "1234")', 'SUM([a])', '[x] + 1', 'DIFFPAST([a])']) assert.throws(() => f(src, { '[a]': A, '[x]': { dim: '[T.A]' } }), Residue, src);
  assert.throws(() => f('PASTYEAR([a])', { '[a]': A }, ctx({ dims: ['T.S'], date: null })), /needs a date/);
  assert.throws(() => f('RSUM([a])', { '[a]': A }, ctx({ dims: [], date: null })), /split by/);
  // YTDSUM only of additive measures
  assert.throws(() => f('YTDSUM([v])', { '[v]': { dim: '[T.A]', agg: 'avg' } }), Residue);
});

test('sisense-direct lowering: filters', () => {
  const b = { ref: 'T.S', type: 'text', raw: 'T.S' };
  const n = { ref: 'T.A', type: 'number', raw: 'T.A' };
  const d = { ref: 'T.D (Days)', type: 'date', raw: 'T.D', level: 'days' };
  const c = (bb, flt, level) => tidy(render(lowerFilter(bb, flt, level).cond));
  assert.equal(c(b, { members: ['a'] }), "${T.S} = 'a'");
  assert.equal(c(b, { exclude: { members: ['a', 'b'] } }), "${T.S} NOT IN ('a', 'b')");
  assert.equal(c(n, { from: 1, to: 5 }), '(${T.A} >= 1) AND (${T.A} <= 5)');
  assert.equal(c(b, { doesntContain: 'X' }), "NOT CONTAINS(LOWER(${T.S}), 'x')");
  assert.equal(c(d, { from: '2025-01-01T00:00:00' }), "${T.D (Days)} >= CAST('2025-01-01' AS DATE)");
  assert.equal(c(d, { last: { count: 7, offset: 0 } }, 'days'), "(${T.D} >= DATEADD('day', -6, DATE_TRUNC('day', CURRENT_DATE()))) AND (${T.D} < DATEADD('day', 1, DATE_TRUNC('day', CURRENT_DATE())))");
  assert.deepEqual(lowerFilter(b, { all: true }), { all: true });
  assert.equal(lowerFilter(b, { top: { count: 3, by: A } }).rank.n, 3);
  assert.throws(() => lowerFilter(n, { contains: '1' }), Residue);
  assert.throws(() => lowerFilter(b, { last: { count: 2 } }, 'minutes'), Residue);
  assert.equal(render(N.ref('T.A')), '${T.A}');
});
