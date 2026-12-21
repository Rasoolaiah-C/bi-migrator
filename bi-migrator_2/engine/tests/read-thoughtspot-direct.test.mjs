// node --test "engine/tests/*.test.mjs"
// The direct ThoughtSpot reader (read/thoughtspot/direct): TML -> TML objects + formula trees -> neutral summary,
// no Power BI model. Fixtures: test-data/thoughtspot/converter (complex-retail, e2e-sales), ATA's retail-analytics and a
// worksheet + answer export (test-data/thoughtspot/direct/).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { thoughtspotDirectToSummary } from '../read/thoughtspot/direct/index.mjs';
import { parseFormula, classify, lowerRow, lowerMetric } from '../read/thoughtspot/direct/formula.mjs';
import { parseSearch, relativeKeyword } from '../read/thoughtspot/direct/search.mjs';
import { thoughtspotToSummary } from '../read/thoughtspot/via-powerbi/index.mjs';
import { validateSummary } from '../summary/validate.mjs';
import { N, Residue, render, tidy } from '../summary/neutral.mjs';
import { metric, field } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TS = (...p) => testData('thoughtspot', 'converter', ...p);
const FX = (...p) => testData('thoughtspot', 'direct', ...p);
const SF = { '*': { class: 'snowflake', server: 'acct.snowflakecomputing.com', warehouse: 'WH', dbname: 'RETAIL', schema: 'PUBLIC' } };
const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const FIXTURES = [
  ['complex-retail', TS('complex-retail'), SF],
  ['e2e-sales', TS('e2e-sales'), json(TS('e2e-sales', 'sources.json'))],
  ['retail-analytics', FX('retail-analytics'), SF],
  ['worksheet-answer', FX('worksheet-answer'), json(FX('worksheet-answer', 'sources.json'))],
];
const BACKENDS = [['powerbi', 'summaryToPowerBi'], ['tableau', 'summaryToTableau'], ['quicksight', 'summaryToQuickSight'], ['streamlit', 'summaryToStreamlit'], ['omni', 'summaryToOmni']];
const count = (s, c) => [...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === c).length;
const read = (dir, sources) => thoughtspotDirectToSummary(dir, { sources });

for (const [name, dir, sources] of FIXTURES) {
  test(`thoughtspot-direct ${name}: valid summary, no DAX in it, every backend builds it, no more unresolved than the ATA route`, async () => {
    const { summary, residue } = await read(dir, sources);
    const check = validateSummary(summary);
    assert.deepEqual(check.errors, [], check.errors.slice(0, 5).join(' | '));
    assert.equal(summary.source.tool, 'thoughtspot');
    // nothing passed through Power BI: every item keeps the ThoughtSpot formula language, no DAX anywhere
    assert.ok([...summary.metrics, ...summary.calculated_fields].every((x) => x.source_language === 'thoughtspot formula'));
    assert.doesNotMatch(JSON.stringify(summary), /CALCULATE\(|SUMX\(|DIVIDE\(|BLANK\(\)|ISBLANK\(|DISTINCTCOUNT|'[A-Z_]+'\[/);
    // every unresolved item is in the residue and has a gap
    for (const x of [...summary.metrics, ...summary.calculated_fields].filter((i) => i.confidence === 'unresolved')) {
      assert.ok(residue.some((r) => r.id === x.id), `${x.name} is in the residue`);
      assert.ok(summary.gaps.some((g) => g.item === x.id), `${x.name} has a gap`);
    }
    for (const [tool, fn] of BACKENDS) {
      const { res, items } = (await import(`../write/${tool}/build.mjs`))[fn](summary, { name: summary.source.object_name });
      assert.ok(Object.keys(res.files).length, `${tool} wrote files`);
      for (const m of summary.metrics) assert.ok(items.some((i) => i.id === m.id), `${tool} lists metric ${m.name}`);
    }
    const ata = (await thoughtspotToSummary(dir, { sources })).summary;
    assert.ok(count(summary, 'unresolved') <= count(ata, 'unresolved'), `unresolved ${count(summary, 'unresolved')} vs ATA ${count(ata, 'unresolved')}`);
  });
}

test('thoughtspot-direct complex-retail: formulas, metric filters, grain, windows, parameters, role-played tables', async () => {
  const { summary: s } = await read(TS('complex-retail'), SF);
  assert.equal(s.source.object_name, 'Complex Retail Overview');
  // a MEASURE column -> its aggregation, named as ThoughtSpot names the answer column
  assert.equal(metric(s, 'Total Net Revenue').formula, 'SUM(${ORDER_FACT.Net Revenue})');
  assert.equal(metric(s, 'Unique Number of Unique Customers').formula, 'COUNT_DISTINCT(${ORDER_FACT.Customer Key})');
  assert.equal(metric(s, 'Order Count').formula, 'COUNT_DISTINCT(${ORDER_FACT.Order ID})');
  // the whole formula is one sum_if -> the aggregate + a metric filter
  const cr = metric(s, 'Completed Revenue');
  assert.equal(cr.formula, 'SUM(${ORDER_FACT.Net Revenue})');
  assert.deepEqual(cr.filters, ["(${ORDER_FACT.Order Status} = 'COMPLETE') OR (${ORDER_FACT.Order Status} = 'SHIPPED')"]);
  assert.equal(cr.source_expression, "sum_if ( [ORDER_FACT::ORDER_STATUS] = 'COMPLETE' or [ORDER_FACT::ORDER_STATUS] = 'SHIPPED' , [ORDER_FACT::NET_REVENUE] )");
  assert.deepEqual(metric(s, 'Online Orders').filters, ["${ORDER_FACT.Order Channel} = 'ONLINE'"]);
  // safe_divide: 0 when the denominator is 0
  assert.equal(metric(s, 'Avg Order Value').formula, 'CASE WHEN (COUNT_DISTINCT(${ORDER_FACT.Order ID}) = 0) THEN 0 ELSE (SUM(${ORDER_FACT.Net Revenue}) / COUNT_DISTINCT(${ORDER_FACT.Order ID})) END');
  // parameters, read by id
  assert.equal(field(s, 'ORDER_FACT', 'Big Order').formula, "CASE WHEN (${ORDER_FACT.Net Revenue} >= ${param:Big Order Threshold}) THEN 'Yes' ELSE 'No' END");
  assert.equal(metric(s, 'Revenue Local').formula, "CASE WHEN (${param:Currency} = 'EUR') THEN (SUM(${ORDER_FACT.Net Revenue}) * 0.92) ELSE SUM(${ORDER_FACT.Net Revenue}) END");
  assert.deepEqual(s.parameters.find((p) => p.name === 'Currency').allowed, { kind: 'list', values: ['USD', 'EUR'] });
  // group_aggregate / group_aggregate -> two hidden grain helpers and their ratio
  assert.equal(metric(s, 'Region Share').formula, '${metric:Region Share (part 1)} / ${metric:Region Share (part 2)}');
  assert.deepEqual(metric(s, 'Region Share (part 1)').grain, { type: 'fixed', dimensions: ['CUSTOMER_DIM.Region'], ignore_filters_on: ['*'] });
  assert.deepEqual(metric(s, 'Region Share (part 2)').grain, { type: 'fixed', dimensions: [], ignore_filters_on: ['*'] });
  assert.ok(metric(s, 'Region Share (part 1)').hidden);
  // windows
  assert.deepEqual(metric(s, 'Running Revenue').window, { type: 'running_total', order_by: ['DATE_DIM.Calendar Date'], partition_by: [] });
  assert.deepEqual(metric(s, 'Revenue 3mo Avg').window.frame, { preceding: 2, following: 0 });
  assert.equal(metric(s, 'Revenue Rank').window.direction, 'desc');
  // row-level formulas
  assert.equal(field(s, 'ORDER_FACT', 'Days To Ship').formula, "DATEDIFF('day', ${ORDER_FACT.Order Date}, ${ORDER_FACT.Ship Date})");
  assert.equal(metric(s, 'Average Days To Ship').formula, 'AVG(${ORDER_FACT.Days To Ship})');
  assert.equal(field(s, 'CUSTOMER_DIM', 'Customer Initial').formula, 'UPPER(SUBSTR(${CUSTOMER_DIM.Customer Name}, 1, 1))');
  assert.equal(field(s, 'ORDER_FACT', 'Order Month').formula, "DATE_TRUNC('month', ${ORDER_FACT.Order Date})");
  assert.equal(field(s, 'ORDER_FACT', 'Is Weekend').confidence, 'interpreted'); // day_of_week is a name; the source compares it with numbers
  // only edit_distance has no neutral form (the ATA route left 7 items unresolved)
  assert.deepEqual([...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === 'unresolved').map((x) => x.name), ['Edit Dist']);
  // the role-played SHIP_DATE reads the DATE_DIM warehouse table
  const ship = s.tables.find((t) => t.name === 'SHIP_DATE');
  assert.equal(ship.physical.table, 'DATE_DIM');
  assert.ok(s.relationships.some((r) => r.from === 'ORDER_FACT.SHIP_DATE_KEY' && r.to === 'SHIP_DATE.DATE_KEY'));
  // a join on two columns -> one relationship with column lists; ONE_TO_MANY -> the many side first; INNER kept
  assert.ok(s.relationships.some((r) => JSON.stringify(r.from) === JSON.stringify(['ORDER_FACT.ORDER_STORE_KEY', 'ORDER_FACT.Region Code'])));
  assert.ok(s.relationships.some((r) => r.from === 'RETURNS.ORDER_ID' && r.to === 'ORDER_FACT.Order ID'));
  assert.equal(s.relationships.find((r) => r.to === 'PRODUCT_DIM.PRODUCT_KEY').join, 'inner');
  // the model's own filter applies everywhere; RLS: ts_username -> the user, ts_groups -> a blocker gap
  assert.deepEqual(s.filters.filter((f) => f.scope === 'global').map((f) => f.condition), ["${ORDER_FACT.Order Status} <> 'TEST'"]);
  assert.deepEqual(s.security.map((x) => x.rule), ['${ORDER_FACT.Owner Email} = ${user:email}']);
  assert.ok(s.gaps.some((g) => g.severity === 'blocker' && /ts_groups/.test(g.english)));
  // liveboard: filter controls with their saved values, a period comparison, search filters, sort + top N
  assert.deepEqual(s.filters.find((f) => f.scope === 'page' && f.field === 'CUSTOMER_DIM.Region').control, { kind: 'multi_select', default: ['West', 'East'] });
  const vs = s.pages[0].visuals.find((v) => v.title === 'Revenue vs Last Year by Region');
  assert.deepEqual(vs.fields.y, ['metric:Total Net Revenue (this year)', 'metric:Total Net Revenue (last year)']);
  assert.equal(metric(s, 'Total Net Revenue (last year)').formula, '${metric:Total Net Revenue}');
  assert.match(metric(s, 'Total Net Revenue (last year)').filters[0], /DATEADD\('year', -1, DATE_TRUNC\('year', CURRENT_DATE\(\)\)\)/);
  const kpi = s.pages[0].visuals.find((v) => v.title === 'Total Net Revenue');
  assert.deepEqual(kpi.filters.map((id) => s.filters.find((f) => f.id === id).condition).slice(1), ["${ORDER_FACT.Order Status} <> 'cancelled'"]);
  const top = s.pages[0].visuals.find((v) => v.title === 'Top Products');
  assert.deepEqual(top.top_n, { n: 25, by: 'metric:Total Net Revenue', field: 'PRODUCT_DIM.Product Name' });
  assert.equal(s.pages[0].visuals.find((v) => v.title === 'Orders by Channel Group').kind, 'donut');
  assert.deepEqual(s.pages[0].visuals.find((v) => v.title === 'Revenue and Margin by Month').fields.y, ['metric:Total Net Revenue', 'metric:Gross Margin Pct']);
  assert.equal(field(s, 'ORDER_FACT', 'Order Date (Month)').formula, "DATE_TRUNC('month', ${ORDER_FACT.Order Date})");
  assert.equal(s.pages[0].visuals.filter((v) => v.kind === 'filter_control').length, 3);
});

test('thoughtspot-direct worksheet + answer: table paths, table-level joins, level of detail, include grain, search keywords', async () => {
  const { summary: s } = await read(FX('worksheet-answer'), json(FX('worksheet-answer', 'sources.json')));
  assert.equal(s.source.object_name, 'Weekly Store Sales');
  // table TML: warehouse names, types, the join defined on the table (joins_with)
  const sales = s.tables.find((t) => t.name === 'SALES');
  assert.deepEqual([sales.physical.database, sales.physical.schema, sales.physical.table], ['SHOP', 'CORE', 'SALES_FACT']);
  assert.equal(sales.columns.find((c) => c.name === 'Sale Date').type, 'timestamp');
  assert.equal(sales.columns.find((c) => c.name === 'Sale ID').physical_name, 'SALE_ID');
  assert.deepEqual(s.relationships.map((r) => [r.from, r.to]), [['SALES.STORE_ID', 'STORES.ID']]);
  // table_path ids (SALES_1::AMOUNT) read the table
  assert.equal(field(s, 'SALES', 'Net').formula, '${SALES.Amount} - ${SALES.Discount}');
  assert.equal(metric(s, 'Total Net').formula, 'SUM(${SALES.Net})');
  // group_sum -> fixed grain keeping the selections; an aggregate formula reading it
  assert.deepEqual(metric(s, 'Store Total').grain, { type: 'fixed', dimensions: ['STORES.Store'], keep_selections: true });
  assert.equal(metric(s, 'Share of Store').formula, 'SUM(${SALES.Amount}) / ${metric:Store Total}');
  // an attribute over group_aggregate: a field reading the hidden helper per row
  assert.equal(field(s, 'STORES', 'Store Size').formula, "CASE WHEN (${metric:Store Size (part 1)} > 1000) THEN 'Large' ELSE 'Small' END");
  // query_groups ( ) + { d } -> include; query_filters ( ) + { c } -> a metric filter
  const rl = metric(s, 'Region Lines');
  assert.deepEqual(rl.grain, { type: 'include', dimensions: ['STORES.Region'], aggregate: 'sum' });
  assert.deepEqual(rl.filters, ["${STORES.Region} <> 'Closed'"]);
  // a nested sum_if stays a conditional aggregate
  assert.equal(metric(s, 'Big Sale Share').formula, 'SUM(CASE WHEN (${SALES.Amount} > 100) THEN ${SALES.Amount} END) / SUM(${SALES.Amount})');
  assert.deepEqual(metric(s, 'Running Amount').window.order_by, ['SALES.Sale Date']);
  assert.equal(metric(s, 'Amount Rank').window.direction, 'asc');
  assert.equal(field(s, 'SALES', 'Rounded').formula, 'ROUND((${SALES.Amount} / 10)) * 10');
  assert.equal(field(s, 'SALES', 'Weekday Num').formula, 'MOD((DAYOFWEEK(${SALES.Sale Date}) + 6), 7) + 1');
  assert.equal(field(s, 'STORES', 'Dash Pos').formula, "POSITION('-', ${STORES.Store}) - 1");
  assert.equal(field(s, 'SALES', 'Whole Amount').formula, 'TRUNC(${SALES.Amount})');
  assert.equal(field(s, 'STORES', 'Months Open').confidence, 'interpreted');
  assert.deepEqual([...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === 'unresolved').map((x) => x.name).sort(), ['Broken', 'Moving Sum', 'Sounds Like']);
  // the answer: a week bucket, values on one column ORed, a year keyword, sort + top N, the unplotted columns as tooltips
  const v = s.pages[0].visuals[0];
  assert.equal(v.kind, 'combo');
  assert.deepEqual(v.fields, { x: ['SALES.Sale Date (Week)'], y: ['metric:Total Amount', 'metric:Total Net'], color: ['STORES.Store'], tooltip: ['metric:Running Amount', 'metric:Amount Rank'] });
  assert.deepEqual(v.filters.map((id) => s.filters.find((f) => f.id === id).condition), ["${STORES.Region} IN ('West', 'East')", 'YEAR(${SALES.Sale Date}) = 2024']);
  assert.deepEqual(v.top_n, { n: 10, by: 'metric:Total Amount', field: 'SALES.Sale Date (Week)' });
  assert.ok(s.gaps.some((g) => /the filter on the measure Amount/.test(g.english)));
  assert.ok(s.gaps.some((g) => /"growth"/.test(g.english)));
  assert.deepEqual(s.security.map((x) => x.rule), ['${SALES.Owner} = ${user:email}']);
});

test('thoughtspot-direct: with no warehouse for the connection there is no data source, and the gaps say so', async () => {
  const { summary: s } = await read(TS('complex-retail'), {});
  assert.deepEqual(s.data_sources, []);
  assert.ok(s.gaps.some((g) => /connection '\*'/.test(g.english)));
  assert.deepEqual(validateSummary(s).errors, []);
});

// ------------------------------------------------------------------ lowering, unit level

// a fake model: T::A, T::B numbers, T::S text, T::D date; [Rev] a measure column; [Agg] an aggregate formula; [p] a parameter
function env() {
  const cols = { 'T::A': ['T.A', 'number'], 'T::B': ['T.B', 'number'], 'T::S': ['T.S', 'text'], 'T::D': ['T.D', 'date'], Rev: ['T.Rev', 'number', 'SUM'], Day: ['T.D', 'date'] };
  const types = Object.fromEntries(Object.values(cols).map(([r, t]) => [r, t]));
  let k = 0; const helpers = [];
  return {
    helpers,
    ref: (n) => {
      if (cols[n]) return { kind: 'col', ref: cols[n][0], type: cols[n][1], agg: cols[n][2] || null };
      if (n === 'Agg') return { kind: 'metric', name: 'Agg' };
      if (n === 'p') return { kind: 'param', name: 'P', type: 'number' };
      throw new Residue(`unknown ${n}`);
    },
    kindOfRef: (n) => (n === 'Agg' ? 'agg' : 'row'),
    typeOf: (x) => (x.t === 'ref' ? types[x.name] : x.t === 'num' ? 'number' : x.t === 'str' ? 'text' : x.t === 'call' && x.fn === 'DAYNAME_FULL' ? 'text' : undefined),
    helper: (s) => { helpers.push(s); return `F (part ${++k})`; },
  };
}
const row = (src, e = env()) => tidy(render(lowerRow(parseFormula(src), e).ast));
const met = (src, e = env()) => { const r = lowerMetric(parseFormula(src), e); return { ...r, formula: tidy(render(r.ast)), filters: r.filters?.map((x) => tidy(render(x))) }; };

test('thoughtspot-direct lowering: row-level functions', () => {
  assert.equal(row('if ( [T::A] > 1 ) then "x" else if ( [T::S] in { "a" , "b" } ) then "y" else "z"'), "CASE WHEN (${T.A} > 1) THEN 'x' ELSE CASE WHEN (${T.S} IN ('a', 'b')) THEN 'y' ELSE 'z' END END");
  assert.equal(row('if ( [T::A] > 1 , 1 , 0 )'), 'CASE WHEN (${T.A} > 1) THEN 1 ELSE 0 END');
  assert.equal(row('safe_divide ( [T::A] , [T::B] )'), 'CASE WHEN (${T.B} = 0) THEN 0 ELSE (${T.A} / ${T.B}) END');
  assert.equal(row('substr ( [T::S] , 2 , 3 )'), 'SUBSTR(${T.S}, 3, 3)');
  assert.equal(row('diff_days ( [T::D] , today ( ) )'), "DATEDIFF('day', CURRENT_DATE(), ${T.D})");
  assert.equal(row('add_months ( [T::D] , -1 )'), "DATEADD('month', -1, ${T.D})");
  assert.equal(row('start_of_quarter ( [T::D] )'), "DATE_TRUNC('quarter', ${T.D})");
  assert.equal(row('concat ( [T::S] , "-" , to_string ( [T::A] ) )'), "(${T.S} || '-') || CAST(${T.A} AS TEXT)");
  assert.equal(row('is_weekend ( [T::D] )'), 'DAYOFWEEK(${T.D}) IN (0, 6)');
  assert.equal(row('month ( [T::D] )'), 'MONTHNAME_FULL(${T.D})');
  assert.equal(row('log2 ( [T::A] )'), 'LN(${T.A}) / LN(2)');
  assert.equal(row('not isnull ( [T::S] ) and [T::A] % 2 = 0'), '(NOT (${T.S} IS NULL)) AND (MOD(${T.A}, 2) = 0)');
  assert.equal(row('[T::A] * [p]'), '${T.A} * ${param:P}');
  assert.equal(row('to_integer ( [T::S] )'), 'CAST(${T.S} AS INTEGER)');
  // no exact neutral form -> Residue
  assert.throws(() => row('edit_distance ( [T::S] , [T::S] )'), Residue);
  assert.throws(() => row('to_date ( [T::S] , "%Y" )'), Residue);
  assert.throws(() => row('sum ( [T::A] )'), Residue);
  assert.throws(() => row('[T::A] + '), /doesn't parse/);
  // weeks and month differences are flagged
  assert.match(lowerRow(parseFormula('start_of_week ( [T::D] )'), env()).notes[0], /Monday/);
  assert.match(lowerRow(parseFormula('diff_months ( [T::D] , today ( ) )'), env()).notes[0], /boundaries/);
});

test('thoughtspot-direct lowering: aggregates, metric filters, grain and windows', () => {
  assert.equal(met('unique count ( [T::S] )').formula, 'COUNT_DISTINCT(${T.S})');
  // a top-level *_if: the aggregate + a metric filter; count_if counts the rows
  assert.deepEqual(met('sum_if ( [T::S] = "a" , [T::A] )').filters, ["${T.S} = 'a'"]);
  assert.equal(met('count_if ( [T::A] > 0 )').formula, 'COUNT(1)');
  // nested: a conditional aggregate
  assert.equal(met('sum_if ( [T::A] > 0 , [T::A] ) / sum ( [T::B] )').formula, 'SUM(CASE WHEN (${T.A} > 0) THEN ${T.A} END) / SUM(${T.B})');
  assert.equal(met('[Agg] * 2').formula, '${metric:Agg} * 2');
  assert.throws(() => met('sum ( [Agg] )'), /inside another aggregate/);
  assert.throws(() => met('[T::A] / sum ( [T::B] )'), /outside an aggregate/);
  // group_aggregate: groupings and filters
  assert.deepEqual(met('group_aggregate ( sum ( [T::A] ) , { [T::S] } , query_filters ( ) )').grain, { type: 'fixed', dimensions: ['T.S'], keep_selections: true });
  assert.deepEqual(met('group_aggregate ( sum ( [T::A] ) , query_groups ( ) - { [T::S] } , query_filters ( ) )').grain, { type: 'exclude', dimensions: ['T.S'] });
  assert.deepEqual(met('group_aggregate ( sum ( [T::A] ) , query_groups ( ) , query_filters ( ) - { [T::S] } )').grain, { type: 'view', ignore_filters_on: ['T.S'] });
  assert.equal(met('group_aggregate ( sum ( [T::A] ) , query_groups ( ) , query_filters ( ) )').grain, undefined);
  const gf = met('group_aggregate ( sum ( [T::A] ) , { } , { [T::S] = "x" } )');
  assert.deepEqual([gf.grain, gf.filters], [{ type: 'fixed', dimensions: [], ignore_filters_on: ['*'] }, ["${T.S} = 'x'"]]);
  assert.deepEqual(met('group_max ( [T::A] , [T::S] )').grain, { type: 'fixed', dimensions: ['T.S'], keep_selections: true });
  assert.equal(met('group_max ( [T::A] , [T::S] )').formula, 'MAX(${T.A})');
  // windows: a measure column is aggregated with its own aggregation
  assert.deepEqual(met('cumulative_sum ( [Rev] , [Day] )').window, { type: 'running_total', order_by: ['T.D'], partition_by: [] });
  assert.equal(met('cumulative_sum ( [Rev] , [Day] )').formula, 'SUM(${T.Rev})');
  assert.deepEqual(met('moving_average ( sum ( [T::A] ) , 3 , 1 , [T::D] )').window.frame, { preceding: 3, following: 1 });
  assert.equal(met('rank ( sum ( [T::A] ) , "asc" )').window.direction, 'asc');
  for (const src of ['cumulative_average ( [Rev] , [Day] )', 'moving_sum ( [Rev] , 1 , 1 , [Day] )', 'rank_percentile ( sum ( [T::A] ) , "asc" )']) assert.throws(() => met(src), Residue, src);
  // a structured call inside a larger formula -> a hidden helper metric
  const e = env();
  assert.equal(met('sum ( [T::A] ) / group_aggregate ( sum ( [T::A] ) , { } , { } )', e).formula, 'SUM(${T.A}) / ${metric:F (part 1)}');
  assert.deepEqual(e.helpers[0].grain, { type: 'fixed', dimensions: [], ignore_filters_on: ['*'] });
});

test('thoughtspot-direct lowering: classification', () => {
  const k = (src) => classify(parseFormula(src), env());
  assert.equal(k('[T::A] - [T::B]'), 'row');
  assert.equal(k('sum ( [T::A] )'), 'agg');
  assert.equal(k('[Agg] / 2'), 'agg');
  assert.equal(k('cumulative_sum ( [Rev] , [Day] )'), 'agg');
  assert.equal(k('if ( group_sum ( [T::A] , [T::S] ) > 5 ) then "big" else "small"'), 'lod');
  // read per row, group functions need fixed groupings
  const e = env();
  assert.equal(tidy(render(lowerRow(parseFormula('group_sum ( [T::A] , [T::S] ) > 5'), e).ast)), '${metric:F (part 1)} > 5');
  assert.throws(() => lowerRow(parseFormula('group_aggregate ( sum ( [T::A] ) , query_groups ( ) , { } ) > 5'), env()), Residue);
});

test('thoughtspot-direct search queries', () => {
  const q = parseSearch("[Region] [Amount] [Order Date].monthly [Status] = 'complete' [Channel].'web' [Channel].'store' [Order Date].'last 30 days' [Amount] between 10 and 20 [Order Date].'this year' vs [Order Date].'last year' sort by [Amount] descending top 10 growth");
  assert.deepEqual(q.columns, ['Region', 'Amount', 'Order Date']);
  assert.equal(q.buckets.get('Order Date'), 'monthly');
  assert.deepEqual(q.filters.map((f) => [f.col, f.op, f.values || f.keyword]), [['Status', '=', ['complete']], ['Channel', '=', ['web', 'store']], ['Order Date', 'relative', 'last 30 days'], ['Amount', 'between', ['10', '20']]]);
  assert.deepEqual(q.vs, [{ col: 'Order Date', keywords: ['this year', 'last year'] }]);
  assert.deepEqual(q.sort, [{ col: 'Amount', dir: 'desc' }]);
  assert.deepEqual(q.top, { n: 10, end: 'top' });
  assert.deepEqual(q.unknown, ['growth']);
  assert.deepEqual(relativeKeyword('last 3 quarters'), { unit: 'quarter', first: -3, last: -1 });
  assert.deepEqual(relativeKeyword('this month'), { unit: 'month', first: 0, last: 0 });
  assert.equal(relativeKeyword('2024'), null);
});

test('thoughtspot-direct: date keyword filters in neutral form', async () => {
  const { summary: s } = await read(TS('complex-retail'), SF);
  const f = s.filters.find((x) => x.scope === 'visual' && x.condition.includes("'month', -12"));
  assert.equal(f.condition, "(${ORDER_FACT.Order Date} >= DATEADD('month', -12, DATE_TRUNC('month', CURRENT_DATE()))) AND (${ORDER_FACT.Order Date} < DATEADD('month', 0, DATE_TRUNC('month', CURRENT_DATE())))");
  assert.equal(f.control.kind, 'relative_date');
  assert.equal(f.english, 'Order Date in last 12 months.');
  // the neutral AST builders agree with what the reader rendered
  assert.equal(render(N.call('CURRENT_DATE', [])), 'CURRENT_DATE()');
});
