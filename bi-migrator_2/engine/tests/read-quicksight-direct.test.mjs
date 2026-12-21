// node --test "engine/tests/*.test.mjs"
// The direct QuickSight reader (read/quicksight/direct): analysis + datasets -> neutral summary, no Power BI model.
// Fixtures: test-data/quicksight/converter/{complex-retail,e2e-sales}, ATA's orders-overview fixture and a hand-written
// export with multi-column joins, parameters and table calculations (test-data/quicksight/direct/).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { quicksightDirectToSummary } from '../read/quicksight/direct/index.mjs';
import { QsLowering, parseExpr, formatDate } from '../read/quicksight/direct/lower.mjs';
import { sqlCondition } from '../read/quicksight/direct/model.mjs';
import { quicksightToSummary } from '../read/quicksight/via-powerbi/index.mjs';
import { validateSummary } from '../summary/validate.mjs';
import { N, Residue, render, tidy } from '../summary/neutral.mjs';
import { metric, field, unresolved } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SF = { 'snowflake-demo': { class: 'snowflake', server: 'acct.snowflakecomputing.com', warehouse: 'WH', dbname: 'DEMO_DB' } };
const QS = (n) => testData('quicksight', 'converter', n);
const FX = (n) => testData('quicksight', 'direct', n);
const FIXTURES = [
  ['complex-retail', QS('complex-retail'), SF],
  ['e2e-sales', QS('e2e-sales'), JSON.parse(fs.readFileSync(QS('e2e-sales/sources.json'), 'utf8'))],
  ['orders-overview', FX('orders-overview'), SF],
  ['joins-params', FX('joins-params'), {}], // the connection comes from the export's describe-data-source JSON
];
const BACKENDS = [['powerbi', 'summaryToPowerBi'], ['tableau', 'summaryToTableau'], ['quicksight', 'summaryToQuickSight'], ['streamlit', 'summaryToStreamlit'], ['omni', 'summaryToOmni']];
const count = (s, c) => [...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === c).length;
const run = async (n, src) => (await quicksightDirectToSummary(FIXTURES.find((f) => f[0] === n)[1], { sources: src ?? FIXTURES.find((f) => f[0] === n)[2] })).summary;

for (const [name, dir, sources] of FIXTURES) {
  test(`quicksight-direct ${name}: valid summary, no DAX in it, every backend builds it, no more unresolved than the ATA route`, async () => {
    const { summary, residue } = await quicksightDirectToSummary(dir, { sources });
    const check = validateSummary(summary);
    assert.deepEqual(check.errors, [], check.errors.slice(0, 5).join(' | '));
    assert.equal(summary.source.tool, 'quicksight');
    assert.equal(summary.source.object_type, 'analysis');
    // nothing passed through Power BI: every expression is QuickSight's own, no DAX functions anywhere
    assert.ok([...summary.metrics, ...summary.calculated_fields].every((x) => x.source_language === 'quicksight'));
    assert.doesNotMatch(JSON.stringify(summary), /CALCULATE\(|SUMX\(|DIVIDE\(|BLANK\(\)|ALLEXCEPT|ISBLANK/);
    // every unresolved item is in the residue and has a gap; every residue entry is an unresolved item
    for (const x of [...summary.metrics, ...summary.calculated_fields].filter((i) => i.confidence === 'unresolved')) {
      assert.ok(residue.some((r) => r.id === x.id), `${x.name} is in the residue`);
      assert.ok(summary.gaps.some((g) => g.item === x.id), `${x.name} has a gap`);
    }
    assert.equal(residue.length, count(summary, 'unresolved'));
    for (const [tool, fn] of BACKENDS) {
      const { res, items } = (await import(`../write/${tool}/build.mjs`))[fn](summary, { name: summary.source.object_name });
      assert.ok(Object.keys(res.files).length, `${tool} wrote files`);
      for (const m of summary.metrics) assert.ok(items.some((i) => i.id === m.id), `${tool} lists metric ${m.name}`);
      for (const c of summary.calculated_fields) assert.ok(items.some((i) => i.id === c.id), `${tool} lists field ${c.name}`);
    }
    const ata = (await quicksightToSummary(dir, { sources })).summary;
    assert.ok(count(summary, 'unresolved') <= count(ata, 'unresolved'), `unresolved ${count(summary, 'unresolved')} vs ATA ${count(ata, 'unresolved')}`);
  });
}

test('quicksight-direct complex-retail: the dataset is a star of its logical tables, not one flattened query', async () => {
  const s = await run('complex-retail');
  assert.deepEqual(s.tables.map((t) => t.name), ['Orders Enriched', 'Customers', 'Products', 'Stores', 'Regional Targets']);
  assert.deepEqual(s.relationships.map((r) => [r.from, r.to, r.join || 'left']), [
    ['Orders Enriched.CUSTOMER_KEY', 'Customers.CUSTOMER_KEY', 'left'],
    ['Orders Enriched.PRODUCT_KEY', 'Products.PRODUCT_KEY', 'inner'],
    ['Orders Enriched.STORE_KEY', 'Stores.STORE_KEY', 'left'],
  ]);
  const cust = s.tables.find((t) => t.name === 'Customers');
  assert.deepEqual([cust.physical.database, cust.physical.schema, cust.physical.table], ['DEMO_DB', 'DEMO', 'CUSTOMER_DIM']);
  // the dataset's row filter reads only the fact table: pushed into its SQL
  assert.equal(s.tables[0].physical.sql, 'SELECT * FROM "DEMO_DB"."DEMO"."ORDER_FACT" WHERE (("ORDER_STATUS" <> \'TEST\'))');
  assert.equal(s.tables.find((t) => t.name === 'Regional Targets').physical.sql, 'select REGION, YEAR, TARGET_REVENUE, PRIOR_YEAR_REVENUE from DEMO_DB.DEMO.REGIONAL_TARGETS where YEAR >= 2024');
  assert.equal(s.data_sources[0].type, 'snowflake');
  // a calculated field lives on the table its columns can all be reached from
  assert.equal(field(s, 'Customers', 'Region Clean').formula, "COALESCE(${Customers.REGION}, 'Unknown')");
  assert.equal(field(s, 'Orders Enriched', 'Customer Label').formula, "((${Customers.CUSTOMER_NAME} || ' (') || CAST(${Orders Enriched.CUSTOMER_KEY} AS TEXT)) || ')'");
  // row-level security and column-level security -> gaps (the rules dataset isn't in the export)
  assert.ok(s.gaps.some((g) => g.item === 'security:Orders Enriched' && g.severity === 'blocker'));
});

test('quicksight-direct complex-retail: calculated fields, level-aware and table calculations, parameters', async () => {
  const s = await run('complex-retail');
  const os2 = field(s, 'Orders Enriched', 'Order Size');
  assert.equal(os2.source_expression, "ifelse({NET_REVENUE} >= 500, 'Large', {NET_REVENUE} >= 100, 'Medium', 'Small')");
  assert.equal(os2.formula, "CASE WHEN (${Orders Enriched.NET_REVENUE} >= 500) THEN 'Large' WHEN (${Orders Enriched.NET_REVENUE} >= 100) THEN 'Medium' ELSE 'Small' END");
  assert.equal(field(s, 'Orders Enriched', 'Order Year Month').formula, "(CAST(YEAR(${Orders Enriched.ORDER_DATE}) AS TEXT) || '-') || RIGHT(('0' || CAST(MONTH(${Orders Enriched.ORDER_DATE}) AS TEXT)), 2)");
  assert.equal(field(s, 'Orders Enriched', 'Order Dow').formula, 'DAYOFWEEK(${Orders Enriched.ORDER_DATE}) + 1');
  assert.equal(field(s, 'Orders Enriched', 'Profit Margin').type, 'number');
  // ${BigOrderThreshold} -> a parameter reference (the ATA route left it unresolved)
  assert.equal(field(s, 'Orders Enriched', 'Big Order').formula, "CASE WHEN (${Orders Enriched.NET_REVENUE} >= ${param:BigOrderThreshold}) THEN 'Yes' ELSE 'No' END");
  assert.deepEqual(s.parameters.find((p) => p.name === 'BigOrderThreshold').allowed, { kind: 'range', min: 100, max: 2000, step: 50 });
  assert.deepEqual(s.parameters.find((p) => p.name === 'MetricSelector').allowed, { kind: 'list', values: ['Revenue', 'Orders', 'Units'] });
  // conditional aggregates
  assert.equal(metric(s, 'Online Orders').formula, "COUNT_DISTINCT(CASE WHEN (${Orders Enriched.ORDER_CHANNEL} = 'ONLINE') THEN ${Orders Enriched.ORDER_ID} END)");
  assert.equal(metric(s, 'Avg Big Order').formula, 'AVG(CASE WHEN (${Orders Enriched.NET_REVENUE} >= 500) THEN ${Orders Enriched.NET_REVENUE} END)');
  // LAC-W: sum / sumOver(..., [REGION], PRE_AGG) -> a hidden helper at the region grain, keeping selections (interpreted: PRE_AGG)
  assert.equal(metric(s, 'Revenue Share of Region').formula, 'SUM(${Orders Enriched.NET_REVENUE}) / ${metric:Revenue Share of Region (part 1)}');
  assert.deepEqual(metric(s, 'Revenue Share of Region (part 1)').grain, { type: 'fixed', dimensions: ['Customers.REGION'], keep_selections: true });
  assert.equal(metric(s, 'Revenue Share of Region').confidence, 'interpreted');
  assert.deepEqual(metric(s, 'Revenue Share Total (part 1)').grain, { type: 'fixed', dimensions: [], keep_selections: true });
  assert.equal(metric(s, 'Revenue Share Total').confidence, 'exact');
  // table calculations -> windows; a date sort follows the date level the visual shows
  assert.deepEqual(metric(s, 'Running Revenue').window, { type: 'running_total', order_by: ['Orders Enriched.ORDER_DATE'], partition_by: [] });
  assert.deepEqual(metric(s, 'Prev Month Revenue').window, { type: 'lookup', offset: -1, order_by: ['Orders Enriched.ORDER_DATE'], partition_by: [] });
  assert.deepEqual(metric(s, 'Revenue 3mo Avg').window, { type: 'moving_average', order_by: ['Orders Enriched.ORDER_DATE (Month)'], partition_by: [], frame: { preceding: 2, following: 0 } });
  // period over period -> a prior-period helper and the difference
  assert.equal(metric(s, 'Revenue MoM').formula, 'SUM(${Orders Enriched.NET_REVENUE}) - ${metric:Revenue MoM (prior month)}');
  assert.deepEqual(metric(s, 'Revenue MoM (prior month)').time_intelligence, { type: 'prior_period', date: 'Orders Enriched.ORDER_DATE', n: 1, unit: 'month' });
  // what has no exact neutral form is unresolved, with the reason
  assert.deepEqual(unresolved(s).map((x) => x.name).sort(), ['First Order Channel', 'P90 Line', 'Revenue Rank', 'Signup Parsed', 'Target Attainment']);
  assert.match(metric(s, 'Revenue Rank').english, /no visual shows it/);
});

test('quicksight-direct complex-retail: visuals, sorts, filters, controls and layout', async () => {
  const s = await run('complex-retail');
  const [ov, det] = s.pages;
  const v = (p, t) => p.visuals.find((x) => x.title === t);
  // a visual's own calculated measure that repeats an analysis calculated field reuses its metric
  assert.deepEqual(v(ov, 'Orders').fields, { values: ['metric:Order Count'] });
  assert.equal(v(ov, 'Revenue by Category and Channel Group').kind, 'stacked_column');
  assert.deepEqual(v(ov, 'Revenue by Category and Channel Group').sort, [{ by: 'metric:Sum of NET_REVENUE', direction: 'desc' }]);
  assert.deepEqual(v(ov, 'Revenue vs 3mo Avg').format, { measure_series: ['bar', 'line'] });
  assert.deepEqual(v(ov, 'Revenue by Region and Quarter').fields.columns, ['Orders Enriched.ORDER_DATE (Quarter)']);
  assert.equal(field(s, 'Orders Enriched', 'ORDER_DATE (Quarter)').formula, "DATE_TRUNC('quarter', ${Orders Enriched.ORDER_DATE})");
  // top / bottom filter -> top_n on the visual it scopes
  assert.deepEqual(v(ov, 'Top Products').top_n, { n: 25, by: 'metric:Sum of NET_REVENUE', field: 'Products.PRODUCT_NAME' });
  // filter groups: relative dates, an aggregated range on one visual, an exclusion list; controls on top
  const rel = s.filters.find((f) => f.field === 'Orders Enriched.ORDER_DATE' && f.control.kind === 'relative_date');
  assert.equal(rel.condition, "(${Orders Enriched.ORDER_DATE} >= DATEADD('month', -11, DATE_TRUNC('month', CURRENT_DATE()))) AND (${Orders Enriched.ORDER_DATE} < DATEADD('month', 1, DATE_TRUNC('month', CURRENT_DATE())))");
  const amt = s.filters.find((f) => f.field === 'metric:Sum of NET_REVENUE');
  assert.equal(amt.scope, 'visual');
  assert.deepEqual(amt.applies_to, [v(ov, 'Top Products').id]);
  assert.equal(amt.condition, '(${metric:Sum of NET_REVENUE} >= 0) AND (${metric:Sum of NET_REVENUE} <= 5000)');
  const st = s.filters.find((f) => f.field === 'Orders Enriched.ORDER_STATUS');
  assert.equal(st.condition, "${Orders Enriched.ORDER_STATUS} NOT IN ('CANCELLED', 'TEST')");
  assert.deepEqual(ov.visuals.slice(0, 3).map((x) => x.kind), ['filter_control', 'filter_control', 'filter_control']);
  const region = s.filters.find((f) => f.id === ov.visuals[0].filters[0]);
  assert.deepEqual([region.field, region.condition, region.control.kind], ['Customers.REGION', null, 'multi_select']);
  // a time range bounded by a date parameter, compared by day
  assert.ok(s.filters.some((f) => f.condition === "DATE_TRUNC('day', ${Orders Enriched.ORDER_DATE}) <= DATE_TRUNC('day', ${param:AsOfDate})"));
  // a multi-valued parameter has no neutral form: its filter is a gap, not a guess
  assert.ok(s.gaps.some((g) => /RegionParam/.test(g.english) && g.item.startsWith('filter:')));
  // the 36-column grid -> the 12-column grid
  assert.deepEqual(v(det, 'Price vs Revenue by Product').position, { col: 0, row: 0, width: 4, height: 4 });
  assert.ok(!det.visuals.some((x) => x.title === 'Revenue summary'), 'the insight visual is a gap');
  assert.ok(s.interactions.some((i) => i.kind === 'cross_filter' && i.from === ov.id));
});

test('quicksight-direct e2e-sales: a join on differently named keys, a renamed column, sumIf and ifelse', async () => {
  const s = await run('e2e-sales');
  assert.deepEqual(s.relationships.map((r) => [r.from, r.to]), [['Sales.customer_id', 'Customers.cust_id']]);
  const c = s.tables.find((t) => t.name === 'Customers').columns.find((x) => x.name === 'Segment');
  assert.equal(c.physical_name, 'segment');
  assert.equal(metric(s, 'Big Sales').source_expression, 'sumIf({amount}, {amount} > 100)');
  assert.equal(metric(s, 'Big Sales').formula, 'SUM(CASE WHEN (${Sales.amount} > 100) THEN ${Sales.amount} END)');
  assert.equal(field(s, 'Sales', 'Size').formula, "CASE WHEN (${Sales.amount} > 100) THEN 'Big' WHEN (${Sales.amount} IS NULL) THEN 'Unknown' ELSE 'Small' END");
  assert.equal(field(s, 'Sales', 'Margin').formula, '${Sales.profit} / ${Sales.amount}');
  assert.equal(s.filters.find((f) => f.field === 'Sales.channel').condition, "${Sales.channel} NOT IN ('phone')");
  assert.deepEqual(unresolved(s), []);
});

test('quicksight-direct joins-params: multi-column join, pushed row filters, casts, a connection from the export', async () => {
  const s = await run('joins-params');
  assert.deepEqual(s.data_sources.map((d) => [d.type, d.host, d.database, d.warehouse]), [['snowflake', 'retail.snowflakecomputing.com', 'RETAIL', 'BI_WH']]);
  assert.deepEqual(s.relationships.map((r) => [r.from, r.to, r.join || 'left']), [
    [['Store Sales.STORE_ID', 'Store Sales.REGION_CODE'], ['Stores.STORE_ID', 'Stores.REGION_CODE'], 'left'],
    ['Store Sales.PRODUCT_CODE', 'Products.PRODUCT_CODE', 'inner'],
  ]);
  const t = (n) => s.tables.find((x) => x.name === n);
  assert.equal(t('Store Sales').physical.sql, 'SELECT * FROM "RETAIL"."SALES"."SALES_FACT" WHERE ((("AMOUNT" > 0) AND ("CHANNEL" <> \'TEST\')))');
  // a filter after an INNER join on the joined table's column filters that table first: same rows
  assert.equal(t('Products').physical.sql, 'SELECT * FROM "RETAIL"."SALES"."PRODUCT" WHERE (("CATEGORY" <> \'Internal\'))');
  assert.equal(t('Stores').physical.sql, 'select STORE_ID, REGION_CODE, STORE_NAME, OPENED_ON from RETAIL.SALES.STORES where ACTIVE = 1');
  assert.deepEqual(t('Store Sales').columns.find((c) => c.name === 'Channel'), { name: 'Channel', physical_name: 'CHANNEL', type: 'text', role: 'dimension' });
  // a text column cast to a date (ISO format): the loaded column is hidden, a field converts it
  assert.equal(field(s, 'Stores', 'OPENED_ON').formula, 'CAST(${Stores.OPENED_ON (as loaded)} AS TIMESTAMP)');
  assert.equal(field(s, 'Store Sales', 'Days Open').formula, "DATEDIFF('day', ${Stores.OPENED_ON}, ${Store Sales.SALE_DATE})");
  assert.equal(field(s, 'Store Sales', 'Store Label').formula, "(${Stores.STORE_NAME} || ' #') || CAST(${Store Sales.STORE_ID} AS TEXT)");
});

test('quicksight-direct joins-params: grains, windows, period comparisons, parameters', async () => {
  const s = await run('joins-params');
  assert.deepEqual(metric(s, 'Region Total All Data').grain, { type: 'fixed', dimensions: ['Store Sales.REGION_CODE'] }); // PRE_FILTER: ignores filters
  assert.equal(metric(s, 'Share of Category').formula, 'SUM(${Store Sales.AMOUNT}) / ${metric:Share of Category (total)}');
  assert.deepEqual(metric(s, 'Share of Category (total)').grain, { type: 'fixed', dimensions: ['Products.CATEGORY'], keep_selections: true });
  // rank: across the fields of the visual that shows it, minus its partition
  assert.deepEqual(metric(s, 'Amount Rank').window, { type: 'rank', order_by: ['Products.PRODUCT_NAME'], partition_by: ['Products.CATEGORY'], direction: 'desc' });
  // LAC-A: fixed grain keeping selections; the visual's aggregate over it: include grain
  assert.deepEqual(metric(s, 'Store Total').grain, { type: 'fixed', dimensions: ['Store Sales.STORE_ID'], keep_selections: true });
  assert.deepEqual(metric(s, 'Avg Store Total').grain, { type: 'include', dimensions: ['Store Sales.STORE_ID'], aggregate: 'avg' });
  assert.equal(metric(s, 'Avg Store Total').confidence, 'interpreted');
  assert.deepEqual(metric(s, 'Last Year Amount').time_intelligence, { type: 'prior_year', date: 'Store Sales.SALE_DATE' });
  assert.equal(metric(s, 'YoY Pct').formula, '(SUM(${Store Sales.AMOUNT}) - ${metric:YoY Pct (prior year)}) / ${metric:YoY Pct (prior year)}');
  // sorted by the date the visual shows by week (QuickSight weeks start on Sunday)
  assert.deepEqual(metric(s, 'Units Change').window, { type: 'difference', order_by: ['Store Sales.SALE_DATE (Week)'], partition_by: [], offset: -1 });
  assert.equal(field(s, 'Store Sales', 'SALE_DATE (Week)').formula, "DATEADD('day', -1, DATE_TRUNC('week', DATEADD('day', 1, ${Store Sales.SALE_DATE})))");
  assert.deepEqual(metric(s, 'Running Units').window, { type: 'running_total', order_by: ['Store Sales.SALE_DATE'], partition_by: ['Store Sales.REGION_CODE'] });
  assert.equal(metric(s, 'Median Amount').formula, 'PERCENTILE(${Store Sales.AMOUNT}, 0.5)');
  assert.equal(field(s, 'Store Sales', 'Channel Code').formula, "CASE WHEN (${Store Sales.Channel} = 'ONLINE') THEN 1 WHEN (${Store Sales.Channel} = 'STORE') THEN 2 ELSE 0 END");
  assert.equal(field(s, 'Products', 'Kit Flag').formula, "CASE WHEN CONTAINS(LOWER(${Products.PRODUCT_NAME}), LOWER('kit')) THEN 'Kit' ELSE 'Other' END");
  assert.equal(field(s, 'Store Sales', 'Weekday Name').formula, 'DAYNAME(${Store Sales.SALE_DATE})');
  assert.equal(field(s, 'Store Sales', 'Is Top Region').formula, 'CASE WHEN (${Store Sales.REGION_CODE} = ${param:TopRegion}) THEN 1 ELSE 0 END');
  assert.deepEqual(s.parameters.map((p) => [p.name, p.type, p.default]), [['Threshold', 'number', 100], ['TopRegion', 'text', 'WEST'], ['StartDate', 'date', '2024-01-01']]);
  assert.deepEqual(s.parameters[1].used_by, ['Is Top Region']);
  assert.deepEqual(unresolved(s).map((x) => [x.name, x.english]), [['Rolling Sum', 'Not converted automatically: windowSum() has no neutral form.']]);
});

test('quicksight-direct joins-params: filters of every kind, top N, free-form layout, navigation', async () => {
  const s = await run('joins-params');
  const f = (field, pred = () => true) => s.filters.find((x) => x.field === field && pred(x));
  assert.deepEqual(f('Store Sales.Channel').control, { kind: 'multi_select', default: ['ONLINE', 'STORE'] });
  assert.equal(f('Store Sales.Channel').condition, "${Store Sales.Channel} IN ('ONLINE', 'STORE')");
  assert.equal(f('Store Sales.SALE_DATE').condition, "(${Store Sales.SALE_DATE} >= ${param:StartDate}) AND (${Store Sales.SALE_DATE} < CAST('2025-01-01 00:00:00' AS TIMESTAMP))");
  assert.equal(f('Store Sales.SALE_DATE').control.kind, 'date_range');
  assert.equal(f('Products.PRODUCT_NAME').condition, "STARTSWITH(${Products.PRODUCT_NAME}, 'Pro')");
  assert.equal(f('Store Sales.UNITS').condition, '(${Store Sales.UNITS} > 1) OR (${Store Sales.UNITS} IS NULL)');
  assert.equal(f('Quotas.REGION_CODE').condition, '${Quotas.REGION_CODE} = ${param:TopRegion}');
  assert.equal(f('Quotas.QUARTER_START').condition, "(${Quotas.QUARTER_START} >= DATEADD('quarter', -1, DATE_TRUNC('quarter', CURRENT_DATE()))) AND (${Quotas.QUARTER_START} < DATE_TRUNC('quarter', CURRENT_DATE()))");
  assert.ok(!s.filters.some((x) => x.source_ref.endsWith('/fOff')), 'a disabled filter group is left out');
  const [sales, quotas] = s.pages;
  const tbl = sales.visuals.find((v) => v.title === 'Products');
  assert.deepEqual(tbl.top_n, { n: 10, by: 'metric:Sum of AMOUNT', field: 'Products.PRODUCT_NAME' });
  assert.deepEqual(tbl.filters, [f('Products.PRODUCT_NAME').id]);
  assert.equal(sales.visuals.find((v) => v.title === 'Share by Category').kind, 'bar');
  assert.deepEqual(sales.visuals.find((v) => v.title === 'Weekly Units').fields.y, ['metric:Units Change', 'metric:Weekly Units (w3)']);
  assert.deepEqual(quotas.visuals.map((v) => v.position), [{ col: 0, row: 0, width: 6, height: 10 }, { col: 6, row: 0, width: 6, height: 10 }]);
  assert.deepEqual(quotas.visuals[0].sort, [{ by: 'Quotas.REGION_CODE', direction: 'asc' }]);
  assert.deepEqual(s.interactions, [{ kind: 'navigate', from: quotas.id, to: sales.id, english: 'Quota by Region: Open sales: opens sheet Sales.' }]);
  assert.ok(s.gaps.some((g) => g.item === 'parameter:Sales/Threshold' && g.severity === 'cosmetic'));
});

test('quicksight-direct: joins and row filters it can\'t carry exactly are gaps, not guesses', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bim-qsd-'));
  try {
    const col = (Name, Type = 'STRING') => ({ Name, Type });
    const src = 'arn:aws:quicksight:us-east-1:1:datasource/wh';
    fs.writeFileSync(path.join(dir, 'ds.json'), JSON.stringify({ DataSet: {
      Arn: 'arn:aws:quicksight:us-east-1:1:dataset/x', DataSetId: 'x', Name: 'Orders',
      PhysicalTableMap: {
        o: { RelationalTable: { DataSourceArn: src, Schema: 'S', Name: 'ORDERS', InputColumns: [col('ID'), col('CUST'), col('AMOUNT', 'DECIMAL')] } },
        c: { RelationalTable: { DataSourceArn: src, Schema: 'S', Name: 'CUSTOMERS', InputColumns: [col('CUST_ID'), col('TIER')] } },
        f: { S3Source: { DataSourceArn: src, InputColumns: [col('CUST_ID'), col('NOTE')] } },
      },
      LogicalTableMap: {
        lo: { Source: { PhysicalTableId: 'o' } }, lc: { Alias: 'customers', Source: { PhysicalTableId: 'c' } }, lf: { Alias: 'notes', Source: { PhysicalTableId: 'f' } },
        j1: { Source: { JoinInstruction: { LeftOperand: 'lo', RightOperand: 'lc', Type: 'LEFT', OnClause: '{CUST} = {CUST_ID}' } }, DataTransforms: [{ FilterOperation: { ConditionExpression: "{TIER} = 'GOLD'" } }] },
        j2: { Source: { JoinInstruction: { LeftOperand: 'j1', RightOperand: 'lf', Type: 'RIGHT', OnClause: '{CUST} = {lf.CUST_ID} OR {ID} = {NOTE}' } } },
      },
    } }));
    const { summary: s } = await quicksightDirectToSummary(dir, { sources: { wh: { class: 'postgres', server: 'db', dbname: 'D' } } });
    assert.deepEqual(validateSummary(s).errors, []);
    assert.deepEqual(s.tables.map((t) => t.name), ['Orders', 'Customers', 'Notes']);
    // the filter on the LEFT-joined table would drop orders, which filtering that table can't do: not applied, reported
    assert.ok(s.gaps.some((g) => /row filter \{TIER\} = 'GOLD' isn't applied \(it filters Customers after a LEFT join/.test(g.english)));
    assert.equal(s.tables[1].physical.table, 'CUSTOMERS');
    // an ON clause with OR has no relationship form; an S3 file has no warehouse source
    assert.deepEqual(s.relationships.map((r) => [r.from, r.to]), [['Orders.CUST', 'Customers.CUST_ID']]);
    assert.ok(s.gaps.some((g) => /isn't a list of column = column conditions/.test(g.english) || /not a list of column = column conditions/.test(g.english)));
    assert.ok(s.gaps.some((g) => g.item === 'table:Notes'));
    assert.ok(s.gaps.some((g) => g.item === 'report'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ------------------------------------------------------------------ the lowering itself
const COLS = { AMOUNT: 'number', UNITS: 'integer', REGION: 'text', NAME: 'text', D: 'timestamp', CAT: 'text' };
const cx = (extra = {}) => {
  const helpers = [];
  return {
    notes: [], helpers, along: [], bucketBase: new Map([['T.D (Month)', 'T.D']]),
    resolve: (n) => { if (n === 'Total') return { kind: 'metric', name: 'Total' }; if (!COLS[n]) throw new Residue(`no column ${n}`); return { kind: 'column', ref: `T.${n}`, type: COLS[n], table: 'T' }; },
    param: (n) => ({ name: n, type: 'number' }),
    helper: (spec, suffix) => { helpers.push({ ...spec, suffix }); return `H ${suffix || helpers.length}`; },
    ...extra,
  };
};
const low = (src, c = cx()) => { const r = new QsLowering(c).top(parseExpr(src)); return { ...r, f: tidy(render(r.ast)) }; };
const residue = (src, re, c) => assert.throws(() => low(src, c), (e) => e instanceof Residue && re.test(e.message), src);

test('quicksight-direct lowering: scalar functions -> neutral', () => {
  const cases = [
    ["ifelse({AMOUNT} > ${Threshold}, 'Big', 'Small')", "CASE WHEN (${T.AMOUNT} > ${param:Threshold}) THEN 'Big' ELSE 'Small' END"],
    ["switch({REGION}, 'W', 1, 2)", "CASE WHEN (${T.REGION} = 'W') THEN 1 ELSE 2 END"],
    ["notIn({REGION}, ['A', 'B'])", "${T.REGION} NOT IN ('A', 'B')"],
    ['isNotNull({NAME}) AND NOT isNull({D})', '(${T.NAME} IS NOT NULL) AND (NOT (${T.D} IS NULL))'],
    ["truncDate('WK', {D})", "DATEADD('day', -1, DATE_TRUNC('week', DATEADD('day', 1, ${T.D})))"],
    ["truncDate('Q', {D})", "DATE_TRUNC('quarter', ${T.D})"],
    ["addDateTime(-3, 'MM', {D})", "DATEADD('month', -3, ${T.D})"],
    ["dateDiff({D}, now(), 'HH')", "DATEDIFF('hour', ${T.D}, CURRENT_TIMESTAMP())"],
    ['dateDiff({D}, now())', "DATEDIFF('day', ${T.D}, CURRENT_TIMESTAMP())"],
    ["extract('WD', {D})", 'DAYOFWEEK(${T.D}) + 1'],
    ["extract('Q', {D})", 'QUARTER(${T.D})'],
    ["formatDate({D}, 'dd MMM yyyy')", "(((RIGHT(('0' || CAST(DAY(${T.D}) AS TEXT)), 2) || ' ') || MONTHNAME(${T.D})) || ' ') || CAST(YEAR(${T.D}) AS TEXT)"],
    ['epochDate(1700000000)', "DATEADD('second', 1700000000, CAST('1970-01-01 00:00:00' AS TIMESTAMP))"],
    ["concat({NAME}, '-', {REGION})", "(${T.NAME} || '-') || ${T.REGION}"],
    ["contains({NAME}, 'x')", "CONTAINS(${T.NAME}, 'x')"],
    ["endsWith({NAME}, 'Inc', CASE_INSENSITIVE)", "ENDSWITH(LOWER(${T.NAME}), LOWER('Inc'))"],
    ["locate({NAME}, 'a')", "POSITION('a', ${T.NAME})"],
    ['substring({NAME}, 2, 3)', 'SUBSTR(${T.NAME}, 2, 3)'],
    ["split({NAME}, ',', 2)", "SPLIT_PART(${T.NAME}, ',', 2)"],
    ['strlen(toLower(trim({NAME})))', 'LENGTH(LOWER(TRIM(${T.NAME})))'],
    ['round({AMOUNT}) + decimalToInt({AMOUNT}) + log({AMOUNT})', '((ROUND(${T.AMOUNT}, 0) + TRUNC(${T.AMOUNT})) + LOG10(${T.AMOUNT}))'],
    ['intToDecimal({UNITS}) / 2', 'CAST(${T.UNITS} AS NUMBER) / 2'],
    ["parseDate({NAME})", 'CAST(${T.NAME} AS DATE)'],
    ['coalesce({NAME}, toString({UNITS}))', 'COALESCE(${T.NAME}, CAST(${T.UNITS} AS TEXT))'],
    ['/* a comment */ {AMOUNT} * 2', '${T.AMOUNT} * 2'],
  ];
  for (const [src, want] of cases) { const r = low(src); assert.equal(r.f, tidy(want), src); assert.ok(!r.agg, src); }
  const pi = low('parseInt({NAME})', cx());
  assert.equal(pi.f, 'CAST(${T.NAME} AS INTEGER)');
  const c = cx(); low('parseDecimal({NAME})', c);
  assert.equal(c.notes.length, 1, 'parseDecimal is interpreted: QuickSight gives NULL for text that is not a number');
});

test('quicksight-direct lowering: aggregates, level-aware and table calculations -> metric structure', () => {
  assert.equal(low('sum({AMOUNT}) / distinct_count({NAME})').f, 'SUM(${T.AMOUNT}) / COUNT_DISTINCT(${T.NAME})');
  assert.equal(low("countIf({NAME}, {REGION} = 'W')").f, "COUNT(CASE WHEN (${T.REGION} = 'W') THEN ${T.NAME} END)");
  assert.equal(low('stdevp({AMOUNT}) + varp({AMOUNT}) + median({AMOUNT})').f, '(STDDEV_POP(${T.AMOUNT}) + VAR_POP(${T.AMOUNT})) + MEDIAN(${T.AMOUNT})');
  assert.equal(low('percentileCont({AMOUNT}, 25)').f, 'PERCENTILE(${T.AMOUNT}, 0.25)');
  assert.equal(low('{Total} * 2').f, '${metric:Total} * 2');
  // LAC-W
  assert.deepEqual(low('sumOver({AMOUNT}, [{REGION}], PRE_FILTER)').grain, { type: 'fixed', dimensions: ['T.REGION'] });
  assert.deepEqual(low('maxOver(max({AMOUNT}), [{REGION}])').grain, { type: 'fixed', dimensions: ['T.REGION'], keep_selections: true });
  const pre = low('countOver({NAME}, [], PRE_AGG)');
  assert.deepEqual([pre.f, pre.grain], ['COUNT(${T.NAME})', { type: 'fixed', dimensions: [], keep_selections: true }]);
  // LAC-A
  assert.deepEqual(low('sum({AMOUNT}, [{REGION}, {CAT}])').grain, { type: 'fixed', dimensions: ['T.REGION', 'T.CAT'], keep_selections: true });
  assert.deepEqual(low('max(sum({AMOUNT}, [{REGION}]))').grain, { type: 'include', dimensions: ['T.REGION'], aggregate: 'max' });
  // a structured part inside an expression -> a hidden helper metric
  const c = cx();
  assert.equal(low('sum({AMOUNT}) / sumOver(sum({AMOUNT}), [{CAT}])', c).f, 'SUM(${T.AMOUNT}) / ${metric:H 1}');
  assert.deepEqual(c.helpers[0].grain, { type: 'fixed', dimensions: ['T.CAT'], keep_selections: true });
  const p = cx();
  assert.equal(low('percentOfTotal(count({NAME}), [{REGION}])', p).f, 'COUNT(${T.NAME}) / ${metric:H total}');
  // windows
  assert.deepEqual(low('runningSum(sum({AMOUNT}), [{D} ASC], [{REGION}])').window, { type: 'running_total', order_by: ['T.D'], partition_by: ['T.REGION'] });
  assert.deepEqual(low('runningSum(sum({AMOUNT}), [{D} ASC])', cx({ along: ['T.D (Month)'] })).window.order_by, ['T.D (Month)'], 'the date level the visual shows');
  assert.deepEqual(low('lag(sum({AMOUNT}), [{D} ASC], 2)').window, { type: 'lookup', offset: -2, order_by: ['T.D'], partition_by: [] });
  assert.deepEqual(low('lead(sum({AMOUNT}), [{D} ASC], 1, [{REGION}])').window, { type: 'lookup', offset: 1, order_by: ['T.D'], partition_by: ['T.REGION'] });
  assert.deepEqual(low('windowAvg(avg({AMOUNT}), [{D} ASC], 1, 1)').window.frame, { preceding: 1, following: 1 });
  assert.deepEqual(low('denseRank([max({AMOUNT}) ASC], [{REGION}])', cx({ along: ['T.REGION', 'T.NAME'] })).window, { type: 'dense_rank', order_by: ['T.NAME'], partition_by: ['T.REGION'], direction: 'asc' });
  assert.deepEqual(low('percentDifference(sum({AMOUNT}), [{D} ASC], -1, [])').window.type, 'percent_difference');
  // period over period
  assert.deepEqual(low('periodOverPeriodLastValue(sum({AMOUNT}), {D}, QUARTER, 2)').time_intelligence, { type: 'prior_period', date: 'T.D', n: 2, unit: 'quarter' });
  const y = cx();
  assert.equal(low('periodOverPeriodDifference(sum({AMOUNT}), {D}, YEAR)', y).f, 'SUM(${T.AMOUNT}) - ${metric:H prior year}');
  assert.deepEqual(y.helpers[0].time_intelligence, { type: 'prior_year', date: 'T.D' });
});

test('quicksight-direct lowering: what has no exact neutral form is a Residue', () => {
  residue('percentile({AMOUNT}, 50)', /nearest-rank/);
  residue('percentileOver(sum({AMOUNT}), 90, [{REGION}])', /nearest-rank/);
  residue('firstValue({NAME}, [{D} ASC], [{REGION}])', /first value/);
  residue('windowSum(sum({AMOUNT}), [{D} ASC], 2, 0)', /windowSum\(\) has no neutral form/);
  residue('runningAvg(sum({AMOUNT}), [{D} ASC])', /runningAvg/);
  residue('runningSum(sum({AMOUNT}), [{D} DESC])', /descending/);
  residue('rank([sum({AMOUNT}) DESC])', /no visual shows it/);
  residue('avgOver(sum({AMOUNT}), [{REGION}])', /re-aggregates/);
  residue('sumOver(avg({AMOUNT}), [{REGION}], PRE_AGG)', /sumOver\(\) of avg\(\)/);
  residue('difference(sum({AMOUNT}), [{D} ASC], -2, [])', /previous one/);
  residue('sum({AMOUNT}) + {UNITS}', /mixes aggregated and row-level/);
  residue('sum({Total})', /aggregated again/);
  residue("parseDate({NAME}, 'MM/dd/yyyy')", /ISO/);
  residue("formatDate({D}, 'hh:mm a')", /pattern letter 'hh'/);
  residue("dateDiff({D}, now(), 'WK')", /weeks/);
  residue("toString({AMOUNT}, '0.00')", /format/);
  residue("locate({NAME}, 'a', 3)", /start position/);
  residue('periodToDateSum(sum({AMOUNT}), {D}, YEAR)', /periodToDateSum/);
  residue('isWorkDay({D})', /isworkday\(\) has no neutral form/);
  residue('{MISSING} + 1', /no column MISSING/);
  residue('sum({AMOUNT}', /doesn't parse/);
  residue('${Multi} = 1', /several values/, cx({ param: () => { throw new Residue('parameter ${Multi} holds several values'); } }));
});

test('quicksight-direct: ${Param} reaches ATA\'s parser as a reference; strings and field names are left alone', () => {
  const ast = parseExpr("ifelse({a$b} = '${not a param}', ${P}, 0)");
  const refs = []; const walk = (n) => { if (!n || typeof n !== 'object') return; if (n.t === 'ref') refs.push(n.name); Object.values(n).forEach(walk); };
  walk(ast);
  assert.deepEqual(refs, ['a$b', '\u0001P']);
  assert.equal(render(formatDate(N.ref('T.D'), "yyyy'Q'M")), "((CAST(YEAR(${T.D}) AS TEXT) || 'Q') || CAST(MONTH(${T.D}) AS TEXT))");
  // dataset row filters -> the warehouse SQL of one table
  const q = (n) => `"${n}"`;
  assert.equal(sqlCondition(parseExpr("{A} > 0 AND in({B}, ['x', 'y']) OR isNull({C})"), q), '(((("A" > 0) AND ("B" IN (\'x\', \'y\'))) OR ("C" IS NULL)))'.slice(1, -1));
  assert.throws(() => sqlCondition(parseExpr("contains({A}, 'x')"), q), Residue);
  assert.throws(() => sqlCondition(parseExpr('{A} > ${P}'), q), Residue);
});
