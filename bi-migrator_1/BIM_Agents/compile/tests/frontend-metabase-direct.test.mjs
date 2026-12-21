// node --test BIM_Agents/compile/tests/
// The direct Metabase reader (frontends/metabase-direct): API JSON -> MBQL / native SQL -> neutral summary, no Power BI model.
// Fixtures: tests/fixtures/metabase/* (copies of ATA's), the whole ATA metabase-to-powerbi fixture set
// (tests/fixtures-metabase-direct/ata-estate) and a hand-written one (tests/fixtures-metabase-direct/retail-hand).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { metabaseDirectToSummary } from '../frontends/metabase-direct/index.mjs';
import { Lower, lowerAggregation, bucket } from '../frontends/metabase-direct/mbql.mjs';
import { expandNative } from '../frontends/metabase-direct/native.mjs';
import { metabaseToSummary } from '../frontends/metabase/index.mjs';
import { validateSummary } from '../core/validate.mjs';
import { N, Residue, render, tidy } from '../core/neutral.mjs';
import { metric, field } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SF = { '*': { class: 'snowflake', server: 'acct', warehouse: 'WH', dbname: 'DEMO_DB' } };
const json = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const FX = (n) => path.join(HERE, 'fixtures-metabase-direct', n);
const FIXTURES = [
  ['estate', path.join(HERE, 'fixtures', 'metabase', 'estate'), SF],
  ['e2e-sales', path.join(HERE, 'fixtures', 'metabase', 'e2e-sales'), json(path.join(HERE, 'fixtures', 'metabase', 'e2e-sales', 'sources.json'))],
  ['ata-estate', FX('ata-estate'), SF],
  ['retail-hand', FX('retail-hand'), json(FX('retail-hand/sources.json'))],
];
const BACKENDS = [['powerbi', 'summaryToPowerBi'], ['tableau', 'summaryToTableau'], ['quicksight', 'summaryToQuickSight'], ['streamlit', 'summaryToStreamlit'], ['omni', 'summaryToOmni']];
const count = (s, c) => [...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === c).length;
const run = (n) => { const f = FIXTURES.find((x) => x[0] === n); return metabaseDirectToSummary(f[1], { sources: f[2] }); };

for (const [name, dir, sources] of FIXTURES) {
  test(`metabase-direct ${name}: valid summary, no DAX in it, every backend builds it, no more unresolved than the ATA route`, async () => {
    const { summary, residue } = await metabaseDirectToSummary(dir, { sources });
    const check = validateSummary(summary);
    assert.deepEqual(check.errors, [], check.errors.slice(0, 5).join(' | '));
    assert.equal(summary.source.tool, 'metabase');
    assert.ok(![...summary.metrics, ...summary.calculated_fields].some((x) => x.source_language === 'dax'));
    assert.doesNotMatch(JSON.stringify(summary), /CALCULATE\(|SUMX\(|DIVIDE\(|BLANK\(\)|RELATED\(/);
    for (const x of [...summary.metrics, ...summary.calculated_fields].filter((i) => i.confidence === 'unresolved')) {
      assert.ok(residue.some((r) => r.id === x.id), `${x.name} is in the residue`);
      assert.ok(summary.gaps.some((g) => g.item === x.id), `${x.name} has a gap`);
    }
    for (const r of residue) assert.ok(summary.gaps.some((g) => g.item === r.id), `residue ${r.name} has a gap`);
    for (const x of [...summary.metrics, ...summary.calculated_fields].filter((i) => i.confidence === 'interpreted')) assert.ok(x.notes, `${x.name} says what it assumes`);
    for (const [tool, fn] of BACKENDS) {
      const { res, items } = (await import(`../backends/${tool}/build.mjs`))[fn](summary, { name: summary.source.object_name });
      assert.ok(Object.keys(res.files).length, `${tool} wrote files`);
      for (const m of summary.metrics) assert.ok(items.some((i) => i.id === m.id), `${tool} lists metric ${m.name}`);
    }
    const ata = (await metabaseToSummary(dir, { sources })).summary;
    assert.ok(count(summary, 'unresolved') <= count(ata, 'unresolved'), `unresolved ${count(summary, 'unresolved')} vs ATA ${count(ata, 'unresolved')}`);
  });
}

test('metabase-direct estate: custom expressions keep their MBQL, temporal breakouts, pMBQL filters, dashboard parameters', async () => {
  const { summary: s } = await run('estate');
  const f = field(s, 'Order Fact', 'Size Bucket');
  assert.equal(f.source_language, 'mbql');
  assert.match(f.source_expression, /^\["case"/);
  assert.equal(f.formula, "CASE WHEN (${Order Fact.Sales Amount} > 1000) THEN 'Large' ELSE 'Small' END");
  assert.equal(field(s, 'Order Fact', 'Order Date: Month').formula, "DATE_TRUNC('month', ${Order Fact.Order Date})");
  // Metabase weeks start on Sunday by default: the neutral week starts on Monday, so the week is spelled out and marked
  const wk = field(s, 'Order Fact', 'Order Date: Week');
  assert.equal(wk.formula, "DATEADD('day', (-DAYOFWEEK(${Order Fact.Order Date})), DATE_TRUNC('day', ${Order Fact.Order Date}))");
  assert.equal(wk.confidence, 'interpreted');
  // pMBQL `in` and the multi-value `=`; time-interval with include-current -> a range over truncated now
  const conds = s.filters.filter((x) => x.scope === 'visual').map((x) => x.condition);
  assert.ok(conds.includes('${Order Fact.Quantity} IN (1, 2, 3)'));
  assert.ok(conds.includes("(${Order Fact.Order Date} >= DATEADD('month', -6, DATE_TRUNC('month', CURRENT_TIMESTAMP()))) AND (${Order Fact.Order Date} < DATEADD('month', 1, DATE_TRUNC('month', CURRENT_TIMESTAMP())))"));
  assert.ok(s.relationships.some((r) => r.from === 'Order Fact.Customer Key' && r.to === 'Customer Dim.Customer Key'));
  // tabs -> pages; a parameter -> a page filter with a control on the visuals it is mapped to
  assert.ok(s.pages.some((p) => p.name === 'Exec Overview - Detail'));
  const region = s.filters.find((x) => x.scope === 'page' && x.field === 'Customer Dim.Region');
  assert.equal(region.control.kind, 'multi_select');
  assert.ok(s.pages[0].visuals.some((v) => v.kind === 'filter_control' && v.filters?.includes(region.id)));
  // the dashboard grid (24 columns) -> 12 columns
  const trend = s.pages[0].visuals.find((v) => v.title === 'Revenue Trend');
  assert.deepEqual([trend.position.col, trend.position.width], [2, 5]);
  assert.equal(trend.kind, 'line');
});

test('metabase-direct e2e-sales: count-where -> metric filter, FK aggregation counted per order row, != keeps empty values', async () => {
  const { summary: s } = await run('e2e-sales');
  const big = metric(s, 'Big Orders');
  assert.equal(big.formula, 'COUNT(1)');
  assert.deepEqual(big.filters, ['${Orders.Amount} > 100']);
  assert.equal(big.confidence, 'interpreted'); // Metabase shows 0 for a group with no matching row
  assert.equal(field(s, 'Orders', 'Double').formula, '${Orders.Amount} * 2');
  // Sum of Customer → Credit sums the customer's credit once per order (Metabase's LEFT JOIN), not once per customer
  assert.equal(metric(s, 'Sum of Customer → Credit').formula, 'SUM(${Orders.Credit (Customers)})');
  assert.equal(field(s, 'Orders', 'Credit (Customers)').formula, '${Customers.Credit}');
  assert.ok(s.filters.some((f) => f.condition === "(${Orders.Status} <> 'cancelled') OR (${Orders.Status} IS NULL)" && f.exclude && f.values[0] === 'cancelled'));
  const t = s.tables.find((x) => x.name === 'Region Revenue (SQL)');
  assert.match(t.physical.sql, /o\.amount >= 10\s+GROUP BY/); // optional [[...]] with no value dropped
  assert.match(t.physical.sql_template, /\$\{param:Min Amount\} \[\[AND c\.region = \$\{param:Region\}\]\]/);
  assert.deepEqual(s.parameters.map((p) => [p.name, p.type, p.default ?? null]), [['Min Amount', 'number', 10], ['Region', 'text', null]]);
  assert.equal(s.data_sources[0].type, 'postgres');
});

test('metabase-direct ata-estate: card references inlined, multi-stage re-aggregation, legacy 18-column grid', async () => {
  const { summary: s } = await run('ata-estate');
  const t = s.tables.find((x) => x.name === 'Filtered Revenue (pMBQL Native + Tags)');
  assert.match(t.physical.sql, /FROM \(SELECT ORDER_DATE, SUM\(SALES_AMOUNT\) AS REVENUE/);
  assert.match(t.physical.sql, /c\.REGION = 'West' AND 1 = 1 AND o\.QUANTITY >= 1/);
  const avg = metric(s, 'Average of Sum of Sales Amount');
  assert.equal(avg.formula, 'SUM(${Order Fact.Sales Amount})');
  assert.deepEqual(avg.grain, { type: 'include', dimensions: ['Order Fact.Order Date: Week'], aggregate: 'avg' });
  const legacy = s.pages.find((p) => p.name === 'Legacy Grid').visuals.find((v) => v.title === 'Customers by Region');
  assert.deepEqual([legacy.position.col, legacy.position.width], [4, 8]);
  // the model's custom columns migrate even though no question shows them
  assert.equal(field(s, 'Order Fact', 'Tier Bucket').formula, "CASE WHEN (${Customer Dim.Loyalty Tier} IN ('GOLD', 'PLATINUM')) THEN 'Premium' ELSE 'Standard' END");
});

test('metabase-direct retail-hand: joins, custom columns, cumulative and conditional aggregations, nested and native questions', async () => {
  const { summary: s } = await run('retail-hand');
  // a two-column join -> one relationship with column lists; the inner join limits that question's metrics
  assert.ok(s.relationships.some((r) => JSON.stringify([r.from, r.to]) === JSON.stringify([['Sales.Store ID', 'Sales.Product ID'], ['Inventory.Store ID', 'Inventory.Product ID']])));
  assert.deepEqual(metric(s, 'Sum of On Hand').filter_tables, ['Inventory']);
  // the sensitive field is left out
  assert.ok(!s.tables.find((t) => t.name === 'Sales').columns.some((c) => c.name === 'Card Number'));
  // custom columns, one reading another, one through an FK
  assert.equal(field(s, 'Sales', 'Revenue').formula, '(${Sales.Quantity} * ${Sales.Unit Price}) - COALESCE(${Sales.Discount}, 0)');
  assert.equal(field(s, 'Sales', 'Margin').formula, '${Sales.Revenue} - (${Sales.Quantity} * ${Products.Cost})');
  // nested question on a model: reads its custom columns by name, carries its filter (!= keeps empty values)
  const run2 = metric(s, 'Running Revenue');
  assert.equal(run2.formula, 'SUM(${Sales.Revenue})');
  assert.deepEqual(run2.window, { type: 'running_total', order_by: ['Sales.Sold At: Month'], partition_by: [] });
  assert.equal(metric(s, 'Cumulative count').window.type, 'running_total');
  const page = s.pages.find((p) => p.name === 'Retail Performance - Sales');
  const byMonth = page.visuals.find((v) => v.title === 'Revenue by Month');
  assert.ok(byMonth.filters.some((id) => s.filters.find((f) => f.id === id).condition === "(${Sales.Channel} <> 'test') OR (${Sales.Channel} IS NULL)"));
  // conditional aggregations -> metric filters; share -> a ratio over the filtered count
  assert.deepEqual(metric(s, 'Online Revenue').filters, ["${Sales.Channel} = 'online'"]);
  assert.equal(metric(s, 'Online Share').formula, '${metric:Online Orders} / COUNT(1)');
  assert.equal(metric(s, 'Average Ticket').formula, 'SUM(${Sales.Line Revenue}) / COUNT(1)');
  // a legacy metric definition and a segment
  assert.deepEqual(metric(s, 'Gross Units').filters, ['${Sales.Sold At} IS NOT NULL']);
  const mix = page.visuals.find((v) => v.title === 'Channel Mix by Region');
  assert.ok(mix.fields.y.includes('metric:Gross Units'));
  assert.equal(mix.kind, 'stacked_column');
  assert.ok(mix.filters.some((id) => s.filters.find((f) => f.id === id).condition === "${Sales.Channel} IN ('store', 'online')"));
  assert.ok(mix.filters.some((id) => s.filters.find((f) => f.id === id).condition === "CONTAINS(LOWER(${Stores.Store Name}), 'mall')"));
  // a two-stage question: average of daily sums per region -> include grain
  assert.deepEqual(metric(s, 'Average Daily Revenue').grain, { type: 'include', dimensions: ['Sales.Sold At: Day'], aggregate: 'avg' });
  // date literals are whole days in Metabase
  const wk = page.visuals.find((v) => v.title === 'Weekday Pattern (last 30 days)');
  assert.ok(wk.filters.some((id) => s.filters.find((f) => f.id === id).condition === "(${Sales.Sold At} >= CAST('2024-01-01' AS DATE)) AND (${Sales.Sold At} < DATEADD('day', 1, CAST('2026-12-31' AS DATE)))"));
  // top N from order-by + limit
  const stock = s.pages.find((p) => p.name === 'Retail Performance - Stock').visuals.find((v) => v.title === 'Stock Cover by Category');
  assert.deepEqual(stock.top_n, { n: 10, by: 'metric:Sum of On Hand', field: 'Products.Category' });
  // native SQL with a template tag -> parameter; the dashboard filter that sets it is a note, not a lost filter
  const tg = s.tables.find((t) => t.name === 'Store Targets (SQL)');
  assert.match(tg.physical.sql, /s\.region = 'West'$/);
  assert.match(tg.physical.sql_template, /\$\{param:Target Region\} \[\[AND t\.target >= \$\{param:Min Target\}\]\]/);
  assert.deepEqual(s.parameters.find((p) => p.name === 'Target Region').used_by, ['Store Targets (SQL)']);
  assert.ok(s.review_notes.some((n) => /sets the parameter Target Region/.test(n)));
  // dashboard parameters -> page filters with defaults; crossfilter click behaviour
  const reg = s.filters.find((f) => f.scope === 'page' && f.field === 'Stores.Region');
  assert.deepEqual(reg.control, { kind: 'multi_select', default: ['West'] });
  assert.equal(reg.applies_to.length, 2);
  assert.ok(s.interactions.some((i) => i.kind === 'cross_filter' && i.from === mix.id));
});

test('metabase-direct: anything without an exact neutral form is unresolved with a gap and residue, never approximated', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bim-mbd-'));
  try {
    fs.copyFileSync(FX('retail-hand/metadata.json'), path.join(dir, 'metadata.json'));
    fs.writeFileSync(path.join(dir, 'cards.json'), JSON.stringify([
      { id: 1, name: 'Odd', display: 'table', dataset_query: { type: 'query', database: 3, query: { 'source-table': 301,
        expressions: { Code: ['regex-match-first', ['field', 3018, null], '^[a-z]+'] },
        aggregation: [['offset', ['sum', ['field', 3015, null]], -1], ['sum', ['field', 3015, null]]], breakout: [['field', 3018, null]] } } },
      { id: 2, name: 'Needs a value', display: 'table', dataset_query: { type: 'native', database: 3, native: { query: 'SELECT 1 AS x WHERE {{v}} = 1', 'template-tags': { v: { name: 'v', type: 'number' } } } }, result_metadata: [{ name: 'x', base_type: 'type/Integer' }] },
    ]));
    const { summary: s, residue } = await metabaseDirectToSummary(dir, {});
    assert.deepEqual(validateSummary(s).errors, []);
    assert.equal(field(s, 'Sales', 'Code').confidence, 'unresolved');
    assert.equal(field(s, 'Sales', 'Code').formula, null);
    const off = s.metrics.find((m) => m.confidence === 'unresolved');
    assert.match(off.english, /offset/);
    assert.equal(metric(s, 'Sum of Quantity').confidence, 'exact');
    assert.deepEqual(residue.map((r) => r.kind).sort(), ['calculated_field', 'metric']);
    for (const r of residue) assert.ok(s.gaps.some((g) => g.item === r.id));
    assert.ok(s.gaps.some((g) => /Needs a value: .*no default value/.test(g.english)));
    // no sources: the engine and host still come from the metadata, with a gap saying so
    assert.equal(s.data_sources[0].type, 'postgres');
    assert.equal(s.data_sources[0].host, 'pg.example.internal');
    assert.ok(s.gaps.some((g) => /carries no connection details/.test(g.english)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('metabase-direct mbql: expressions, filters and aggregations -> neutral', () => {
  const notes = [];
  const cx = {
    notes,
    field: (c) => ({ ast: N.ref(`T.${c[1]}`), type: /date/i.test(c[1]) ? 'timestamp' : 'number', raw: N.ref(`T.${c[1]}`), rawType: /date/i.test(c[1]) ? 'timestamp' : 'number', unit: c[2]?.['temporal-unit'] || null }),
    expression: (n) => ({ ast: N.ref(`T.${n}`), type: 'number' }),
    segment: () => N.bool(true), metric: (id) => N.ref(`metric:M${id}`), value: (a) => a,
    helper: (spec, k) => N.ref(`metric:H${k ?? 1}`), cumulative: () => ({ window: { type: 'running_total', order_by: ['T.D'], partition_by: [] } }),
  };
  const r = (x) => tidy(render(new Lower(cx).e(x).a));
  assert.equal(r(['log', ['field', 'A']]), 'LOG10(${T.A})'); // Metabase log is base 10
  assert.equal(r(['!=', ['field', 'A'], 1, 2]), '(${T.A} NOT IN (1, 2)) OR (${T.A} IS NULL)');
  assert.equal(r(['=', ['field', 'A'], null]), '${T.A} IS NULL');
  assert.equal(r(['starts-with', ['field', 'A'], 'x', { 'case-sensitive': false }]), "STARTSWITH(LOWER(${T.A}), 'x')");
  assert.equal(r(['does-not-contain', ['field', 'A'], 'x']), "(NOT CONTAINS(${T.A}, 'x')) OR (${T.A} IS NULL)");
  assert.equal(r(['=', ['field', 'Date', { 'temporal-unit': 'month' }], '2024-03-01']), "(${T.Date} >= DATE_TRUNC('month', CAST('2024-03-01' AS DATE))) AND (${T.Date} < DATEADD('month', 1, DATE_TRUNC('month', CAST('2024-03-01' AS DATE))))");
  assert.equal(r(['time-interval', ['field', 'Date'], 'current', 'year']), "(${T.Date} >= DATE_TRUNC('year', CURRENT_TIMESTAMP())) AND (${T.Date} < DATEADD('year', 1, DATE_TRUNC('year', CURRENT_TIMESTAMP())))");
  assert.equal(r(['time-interval', ['field', 'Date'], 2, 'month']), "(${T.Date} >= DATEADD('month', 1, DATE_TRUNC('month', CURRENT_TIMESTAMP()))) AND (${T.Date} < DATEADD('month', 3, DATE_TRUNC('month', CURRENT_TIMESTAMP())))");
  assert.equal(r(['datetime-add', ['field', 'Date'], 3, 'day']), "DATEADD('day', 3, ${T.Date})");
  assert.equal(r(['month-name', ['get-month', ['field', 'Date']]]).startsWith("CASE MONTH(${T.Date}) WHEN 1 THEN 'January'"), true);
  assert.equal(r(['+', ['field', 'Date'], ['interval', -1, 'month']]), "DATEADD('month', -1, ${T.Date})");
  assert.throws(() => r(['regex-match-first', ['field', 'A'], 'x']), Residue);
  assert.throws(() => r(['sum', ['field', 'A']]), Residue); // an aggregate in a custom column
  const ag = (x) => { const s = lowerAggregation(x, cx); return [tidy(render(s.ast)), (s.filters || []).map((f) => tidy(render(f))), s.window?.type]; };
  assert.deepEqual(ag(['stddev', ['field', 'A']]), ['STDDEV_POP(${T.A})', [], undefined]);
  assert.deepEqual(ag(['sum-where', ['field', 'A'], ['>', ['field', 'B'], 0]]), ['SUM(${T.A})', ['${T.B} > 0'], undefined]);
  assert.deepEqual(ag(['cum-count']), ['COUNT(1)', [], 'running_total']);
  assert.deepEqual(ag(['percentile', ['field', 'A'], 0.9]), ['PERCENTILE(${T.A}, 0.9)', [], undefined]);
  assert.deepEqual(ag(['/', ['count-where', ['=', ['field', 'B'], 1]], ['count']]), ['${metric:H1} / COUNT(1)', [], undefined]);
  assert.deepEqual(ag(['aggregation-options', ['metric', 7], { name: 'x' }]), ['${metric:M7}', [], undefined]);
  assert.throws(() => lowerAggregation(['offset', ['sum', ['field', 'A']], -1], cx), Residue);
  assert.equal(tidy(render(bucket('day-of-year', N.ref('T.D')).ast)), "DATEDIFF('day', DATE_TRUNC('year', ${T.D}), ${T.D}) + 1");
  assert.throws(() => bucket('week-of-year', N.ref('T.D')), Residue);
});

test('metabase-direct native: template tags as Metabase substitutes them', () => {
  const cards = new Map([[5, { id: 5, dataset_query: { type: 'native', native: { query: 'SELECT 1 AS a;' } } }], [6, { id: 6, dataset_query: { type: 'query', query: {} } }]]);
  const env = { cards, snippets: new Map([['active', 'status = 1']]), param: (t) => ({ name: t['display-name'] || t.name }) };
  const card = (query, tags) => ({ id: 1, name: 'Q', dataset_query: { type: 'native', native: { query, 'template-tags': tags } } });
  let x = expandNative(card("SELECT * FROM t WHERE r IN ({{r}}) AND {{ff}} AND {{snippet: active}} AND id IN (SELECT a FROM {{#5-x}})", { r: { name: 'r', type: 'text', default: ['a', "b'c"] }, ff: { name: 'ff', type: 'dimension', dimension: ['field', 1, null] }, 'snippet: active': { name: 'snippet: active', type: 'snippet', 'snippet-name': 'active' }, '#5-x': { name: '#5-x', type: 'card', 'card-id': 5 } }), env);
  assert.equal(x.sql, "SELECT * FROM t WHERE r IN ('a', 'b''c') AND 1 = 1 AND status = 1 AND id IN (SELECT a FROM (SELECT 1 AS a))");
  assert.equal(x.template, 'SELECT * FROM t WHERE r IN (${param:r}) AND 1 = 1 AND status = 1 AND id IN (SELECT a FROM (SELECT 1 AS a))');
  assert.deepEqual(x.fieldFilters.map((f) => f.tag), ['ff']);
  x = expandNative(card('SELECT 1 FROM t WHERE 1 = 1 [[AND n > {{n}}]]', { n: { name: 'n', type: 'number', default: 5 } }), env);
  assert.equal(x.sql, 'SELECT 1 FROM t WHERE 1 = 1 AND n > 5');
  assert.match(expandNative(card('SELECT * FROM {{#6-q}}', { '#6-q': { name: '#6-q', type: 'card', 'card-id': 6 } }), env).unreadable, /structured question/);
  assert.match(expandNative(card('SELECT {{snippet: gone}}', {}), env).unreadable, /snippet "gone"/);
});
