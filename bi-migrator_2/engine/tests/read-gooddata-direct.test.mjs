// node --test "engine/tests/*.test.mjs"
// The direct GoodData reader (read/gooddata/direct): declarative layout -> LDM + MAQL trees -> neutral summary,
// no Power BI model. Fixtures: test-data/gooddata/converter (copies of ATA's) and test-data/gooddata/direct/feature-mix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gooddataDirectToSummary } from '../read/gooddata/direct/index.mjs';
import { parseMaql } from '../read/gooddata/direct/maql.mjs';
import { lowerMetric } from '../read/gooddata/direct/lower.mjs';
import { gooddataToSummary } from '../read/gooddata/via-powerbi/index.mjs';
import { validateSummary } from '../summary/validate.mjs';
import { summaryToExtract } from '../summary/extract.mjs';
import { N, Residue, render, tidy } from '../summary/neutral.mjs';
import { metric, field, roundTrip } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GD = (...p) => testData('gooddata', 'converter', ...p);
const FX = (...p) => testData('gooddata', 'direct', ...p);
const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const SF = { 'demo-snowflake': { class: 'snowflake', server: 'acct', warehouse: 'WH', dbname: 'DEMO_DB' } };
const FIXTURES = [
  ['complex-retail', GD('complex-retail'), SF],
  ['test_workspace_orders', GD('test_workspace_orders.json'), { '*': { class: 'snowflake', server: 'acct', warehouse: 'WH', dbname: 'DEMO_DB', schema: 'DEMO' } }],
  ['e2e-sales', GD('e2e-sales'), json(GD('e2e-sales', 'sources.json'))],
  ['complex-retail (no sources)', GD('complex-retail'), {}],
  ['feature-mix', FX('feature-mix'), json(FX('feature-mix', 'sources.json'))],
];
const BACKENDS = [['powerbi', 'summaryToPowerBi'], ['tableau', 'summaryToTableau'], ['quicksight', 'summaryToQuickSight'], ['streamlit', 'summaryToStreamlit'], ['omni', 'summaryToOmni']];
const count = (s, c) => [...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === c).length;
const visuals = (s) => s.pages.flatMap((p) => p.visuals);
const byTitle = (s, t) => visuals(s).find((v) => v.title === t);
const read = (input, sources) => gooddataDirectToSummary(input, { sources });

for (const [name, input, sources] of FIXTURES) {
  test(`gooddata-direct ${name}: valid summary, no DAX in it, every backend builds it, no more unresolved than the ATA route`, async () => {
    const { summary, residue } = await read(input, sources);
    const check = validateSummary(summary);
    assert.deepEqual(check.errors, [], check.errors.slice(0, 5).join(' | '));
    assert.equal(summary.source.tool, 'gooddata');
    assert.equal(summary.source.object_type, 'workspace');
    assert.ok([...summary.metrics, ...summary.calculated_fields].every((x) => ['maql', 'gooddata insight'].includes(x.source_language)));
    assert.doesNotMatch(JSON.stringify(summary), /CALCULATE\(|SUMX\(|DIVIDE\(|BLANK\(\)|ISBLANK\(|DISTINCTCOUNT|KEEPFILTERS|REMOVEFILTERS|'[A-Z_]+'\[/);
    for (const x of [...summary.metrics, ...summary.calculated_fields].filter((i) => i.confidence === 'unresolved')) {
      assert.ok(residue.some((r) => r.id === x.id), `${x.name} is in the residue`);
      assert.ok(summary.gaps.some((g) => g.item === x.id), `${x.name} has a gap`);
    }
    for (const r of residue) assert.ok(summary.gaps.some((g) => g.item === r.id), `residue ${r.name} has a gap`);
    for (const x of [...summary.metrics, ...summary.calculated_fields].filter((i) => i.confidence === 'interpreted')) assert.ok(x.notes, `${x.name} says why it is interpreted`);
    for (const [tool, fn] of BACKENDS) {
      const { res, items } = (await import(`../write/${tool}/build.mjs`))[fn](summary, { name: summary.source.object_name });
      assert.ok(Object.keys(res.files).length, `${tool} wrote files`);
      for (const m of summary.metrics) assert.ok(items.some((i) => i.id === m.id), `${tool} lists metric ${m.name}`);
    }
    roundTrip(summary); // no metric with a formula becomes a Power BI placeholder
    if (input.startsWith(GD())) {
      const ata = (await gooddataToSummary(input, { sources })).summary;
      assert.ok(count(summary, 'unresolved') <= count(ata, 'unresolved'), `unresolved ${count(summary, 'unresolved')} vs ATA ${count(ata, 'unresolved')}`);
    }
  });
}

test('gooddata-direct complex-retail: LDM, MAQL WHERE -> filters, BY ALL -> grain, FOR PREVIOUS -> time intelligence, visuals', async () => {
  const { summary: s, residue } = await read(GD('complex-retail'), SF);
  assert.equal(s.source.object_name, 'Complex Retail');
  assert.deepEqual(s.tables.map((t) => t.name), ['Customer', 'Product', 'Order']);
  assert.deepEqual(s.tables.find((t) => t.name === 'Order').physical, { database: 'DEMO_DB', table: 'ORDER_FACT', load: [{ kind: 'warehouse', data_source: 'ds-1', relation: { kind: 'table', database: 'DEMO_DB', table: 'ORDER_FACT' } }] });
  assert.deepEqual(s.relationships.map((r) => [r.from, r.to, r.cardinality]), [['Order.CUSTOMER_KEY', 'Customer.Customer', 'many_to_one'], ['Order.PRODUCT_KEY', 'Product.Product', 'many_to_one']]);
  const m = metric(s, 'Completed Revenue');
  assert.equal(m.source_language, 'maql');
  assert.equal(m.source_expression, 'SELECT SUM({fact/net_revenue}) WHERE {label/status.name} IN ("complete", "shipped")');
  assert.equal(m.formula, 'SUM(${Order.Net Revenue (fact)})');
  assert.deepEqual(m.filters, ["${Order.Status} IN ('complete', 'shipped')"]);
  assert.equal(metric(s, 'Order Count').formula, 'COUNT_DISTINCT(${Order.Order})');
  assert.equal(metric(s, 'Safe Margin').formula, 'COALESCE((${metric:Net Profit} / ${metric:Net Revenue}), 0)');
  assert.deepEqual(metric(s, 'Big Orders').filters, ['${Order.Net Revenue (fact)} > 500']);
  assert.equal(metric(s, 'Region Share').formula, '${metric:Net Revenue} / ${metric:Region Share (part 1)}');
  assert.deepEqual(metric(s, 'Region Share (part 1)').grain, { type: 'view', ignore_filters_on: ['Customer.Region'] });
  assert.ok(metric(s, 'Region Share (part 1)').hidden);
  // ATA left FOR PREVIOUS as a placeholder; here it is a period comparison
  assert.deepEqual(metric(s, 'Revenue LY').time_intelligence, { type: 'prior_year', date: 'Order.ORDER_DATE_KEY' });
  assert.equal(metric(s, 'Revenue LY').confidence, 'interpreted');
  assert.deepEqual(residue.map((r) => r.name).sort(), ['Revenue Rank', 'Running Revenue']);
  assert.equal(field(s, 'Order', 'Date - Month/Year').formula, "DATE_TRUNC('month', ${Order.ORDER_DATE_KEY})");
  // visuals
  assert.equal(byTitle(s, 'Revenue by Category and Channel').kind, 'stacked_column');
  assert.deepEqual(byTitle(s, 'Revenue by Region and Quarter').fields, { rows: ['Customer.Region', 'Product.Category'], columns: ['Order.Date - Quarter/Year'], values: ['metric:Net Revenue', 'metric:Order Count'] });
  assert.deepEqual(byTitle(s, 'Top products').sort, [{ by: 'metric:Net Revenue', direction: 'desc' }]);
  assert.deepEqual(byTitle(s, 'Orders heatmap').fields, { x: ['Order.Channel'], y: ['Customer.Region'], color: ['metric:Order Count'] });
  assert.deepEqual(byTitle(s, 'Revenue by state').fields, { x: ['Customer.State'], size: ['metric:Net Revenue'] });
  assert.equal(byTitle(s, 'Mystery').kind, 'table');
  assert.ok(s.gaps.some((g) => /xyz_unknown/.test(g.english)));
  // dashboard filters -> controls with the saved selection as default, and in the parity checks
  assert.deepEqual(s.pages[0].visuals.slice(0, 3).map((v) => v.kind), ['filter_control', 'filter_control', 'filter_control']);
  assert.deepEqual(s.filters.find((f) => f.scope === 'page' && f.field === 'Customer.Region').control, { kind: 'multi_select', default: ['West', 'East'] });
  assert.deepEqual(s.filters.find((f) => f.scope === 'page' && f.field === 'Order.ORDER_DATE_KEY').control, { kind: 'relative_date', default: { unit: 'month', from: -12, to: 0 } });
  const pc = s.parity_checks.find((p) => p.source_ref === byTitle(s, 'Orders by Region').id);
  assert.ok(pc.filters.includes("${Order.Status} IN ('complete', 'shipped')"));
  assert.ok(pc.filters.includes("${Customer.Region} IN ('West', 'East')"));
  assert.ok(pc.filters.includes("${Order.Status} <> 'cancelled'"));
});

test('gooddata-direct e2e-sales and the model-only layout', async () => {
  const { summary: s } = await read(GD('e2e-sales'), json(GD('e2e-sales', 'sources.json')));
  assert.deepEqual(metric(s, 'Web Revenue').filters, ["${Orders.Channel} = 'web'"]);
  assert.equal(metric(s, 'Max Revenue').formula, 'MAX(${Orders.Net Revenue})');
  assert.deepEqual(s.tables.find((t) => t.name === 'Orders').physical.schema, 'main');
  assert.deepEqual(s.filters.filter((f) => f.scope === 'visual').map((f) => f.condition).sort(), ["${Orders.Channel} <> 'phone'", "(${Orders.ORDER_DATE} >= CAST('2024-01-01' AS DATE)) AND (${Orders.ORDER_DATE} <= CAST('2024-12-31' AS DATE))"]);
  const o = (await read(GD('test_workspace_orders.json'), { '*': { class: 'snowflake', server: 'acct', dbname: 'DEMO_DB', schema: 'DEMO' } })).summary;
  assert.equal(metric(o, 'Avg Order Value').formula, '${metric:Net Revenue} / ${metric:Order Count}');
  assert.equal(o.pages.length, 0);
  assert.equal(o.relationships[0].to, 'Customer.Customer Key');
});

test('gooddata-direct feature-mix: relative WHERE, BY, FOR PREVIOUS, COUNT(attr, dataset), insight measures, drills, SQL dataset', async () => {
  const { summary: s, residue } = await read(FX('feature-mix'), json(FX('feature-mix', 'sources.json')));
  assert.deepEqual(metric(s, 'Amount This Year').filters, ['${Sales.Sold - Year} = YEAR(CURRENT_DATE())']);
  assert.match(metric(s, 'Amount Last 3 Months').filters[0], /DATEADD\('month', -3, DATE_TRUNC\('month', CURRENT_DATE\(\)\)\)/);
  assert.deepEqual(metric(s, 'Amount per Country').grain, { type: 'fixed', dimensions: ['Store.Country'], keep_selections: true });
  assert.equal(metric(s, 'Amount per Country').confidence, 'interpreted');
  assert.deepEqual(metric(s, 'Amount Total').grain, { type: 'fixed', dimensions: [], keep_selections: true });
  assert.deepEqual(metric(s, 'Amount PM').time_intelligence, { type: 'prior_period', date: 'Sales.SOLD_AT', n: 1, unit: 'month' });
  assert.equal(metric(s, 'Big Or Small').formula, 'CASE WHEN (SUM(${Sales.Amount (fact)}) > 1000) THEN 1 ELSE 0 END');
  assert.deepEqual(metric(s, 'Stores With Sales').filter_tables, ['Sales']);
  assert.deepEqual(residue.map((r) => r.name).sort(), ['Amount Next', 'Broken', 'No PF', 'Uses Broken']);
  // insight measures: a measure filter, arithmetic, same period last year, an ad-hoc fact aggregation
  assert.deepEqual(metric(s, 'Web Amount').filters, ["${Sales.Channel} = 'web'"]);
  assert.equal(metric(s, 'Amount minus web').formula, '${metric:Amount} - ${metric:Web Amount}');
  assert.deepEqual(metric(s, 'Amount LY').time_intelligence, { type: 'prior_year', date: 'Sales.SOLD_AT' });
  assert.equal(metric(s, 'Average cost').formula, 'AVG(${Sales.Cost})');
  const mix = byTitle(s, 'Mix');
  assert.deepEqual(mix.format.measure_series, ['bar', 'bar', 'bar', 'line', 'line']);
  assert.deepEqual(mix.top_n, { n: 5, by: 'metric:Amount', field: 'Sales.Sold - Week/Year' });
  assert.equal(field(s, 'Sales', 'Sold - Week/Year').confidence, 'interpreted');
  assert.ok(s.gaps.some((g) => /measure value filter/.test(g.english)));
  assert.deepEqual(s.interactions.map((i) => i.kind), ['drill_through', 'url']);
  assert.equal(s.interactions[0].to, s.pages.find((p) => p.name === 'Detail').id);
  // composite reference, SQL dataset, data filters, widgets, orphan insight
  assert.deepEqual(s.relationships[0].from, ['Sales.STORE_ID', 'Sales.STORE_CODE']);
  assert.equal(s.tables.find((t) => t.name === 'Sales').physical.sql, 'SELECT * FROM RETAIL.PUBLIC.SALES WHERE NOT TEST');
  assert.ok(s.gaps.some((g) => g.severity === 'blocker' && /workspace data filters/.test(g.english)));
  assert.ok(s.gaps.some((g) => /iframe/.test(g.english)));
  assert.ok(s.gaps.some((g) => /Orphan/.test(g.english)));
  assert.deepEqual(s.filters.find((f) => f.field === 'Sales.Channel' && f.scope === 'page').control, { kind: 'single_select', default: 'web' });
});

test('gooddata-direct: an extract is fully accounted for (tied by source ref / name, or a gap)', async () => {
  const ata = (await gooddataToSummary(GD('complex-retail'), { sources: SF })).summary;
  const { extract } = summaryToExtract(ata);
  const { summary: s } = await gooddataDirectToSummary(GD('complex-retail'), { sources: SF, extract });
  const text = JSON.stringify(s);
  for (const c of extract.calculations) assert.ok(text.includes(JSON.stringify(c.id).slice(1, -1)) || s.gaps.some((g) => g.item === c.id), `calculation ${c.name}`);
  for (const t of extract.tables) assert.ok(text.includes(JSON.stringify(t.id).slice(1, -1)) || s.gaps.some((g) => g.item === t.id), `table ${t.name}`);
  assert.deepEqual(validateSummary(s).errors, []);
});

test('gooddata-direct MAQL lowering', () => {
  const T = { a: { ref: 'T.A', type: 'text', table: 'T' }, f: { ref: 'T.F', type: 'number', table: 'T' }, y: { ref: 'T.D - Year', type: 'integer', table: 'T', gran: 'year', instance: 'd' } };
  const env = {
    col: (kind, id) => { if (!T[id]) throw new Residue(`${id} unknown`); return T[id]; },
    metric: (id) => id.toUpperCase(), datasetTable: () => 'T', helper: () => 'H', dateRaw: () => 'T.D',
  };
  const low = (s) => { const r = lowerMetric(parseMaql(s), env); return { f: tidy(render(r.ast)), filters: r.filters.map((x) => tidy(render(x))), grain: r.grain, ti: r.time_intelligence }; };
  assert.equal(low('SELECT SUM({fact/f}) / COUNT({attribute/a})').f, 'SUM(${T.F}) / COUNT_DISTINCT(${T.A})');
  assert.deepEqual(low('SELECT SUM({fact/f}) WHERE {label/a} NOT IN ("x", "y") AND {fact/f} BETWEEN 1 AND 5').filters, ["${T.A} NOT IN ('x', 'y')", '(${T.F} >= 1) AND (${T.F} <= 5)']);
  assert.deepEqual(low('SELECT {metric/m} BY ALL {attribute/a}').grain, { type: 'view', ignore_filters_on: ['T.A'] });
  assert.deepEqual(low('SELECT {metric/m} FOR PREVIOUS({attribute/y}, 2)').ti, { type: 'prior_period', date: 'T.D', n: 2, unit: 'year' });
  assert.equal(low('SELECT {metric/m} / (SELECT {metric/m} BY ALL {attribute/a})').f, '${metric:M} / ${metric:H}');
  assert.equal(low('SELECT CASE WHEN {metric/m} > 0 THEN {metric/m} ELSE NULL END').f, 'CASE WHEN (${metric:M} > 0) THEN ${metric:M} ELSE NULL END');
  assert.deepEqual(low('SELECT {metric/m} WHERE {attribute/y} >= THIS - 2').filters, ['${T.D - Year} >= (YEAR(CURRENT_DATE()) - 2)']);
  assert.equal(low('SELECT PERCENTILE({fact/f}, 0.9)').f, 'PERCENTILE(${T.F}, 0.9)');
  for (const bad of ['SELECT RUNSUM({metric/m})', 'SELECT SUM({metric/m})', 'SELECT {fact/f}', 'SELECT {metric/m} WHERE {metric/m} > 1', 'SELECT {metric/m} HAVING {metric/m} > 1', 'SELECT SUM({fact/f}', 'SELECT {metric/m} BY {attribute/a}, ALL OTHER', 'SELECT SUM({fact/zz})']) {
    assert.throws(() => low(bad), Residue, bad);
  }
  assert.ok(N); // neutral AST helpers imported for parity with the other direct-reader tests
});

test('gooddata-direct: no export files is an error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bim-gd-direct-'));
  try {
    await assert.rejects(() => gooddataDirectToSummary(dir), /no export files/);
    fs.writeFileSync(path.join(dir, 'x.json'), '{"other": 1}');
    await assert.rejects(() => gooddataDirectToSummary(dir), /no GoodData declarative layout/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
