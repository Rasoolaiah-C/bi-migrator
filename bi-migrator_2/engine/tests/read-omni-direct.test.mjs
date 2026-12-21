// node --test "engine/tests/*.test.mjs"
// The direct Omni reader (read/omni/direct): Omni model files + dashboard documents -> neutral summary, with no
// Power BI model in between. Fixtures: test-data/omni/converter/{complex-retail,e2e-sales}, ATA's orders-overview, a model
// written by the Omni backend from the Looker complex-retail summary (roundtrip-looker-retail: level_of_detail,
// derived SQL views, import-document dashboards) and a hand-written one (joins-filters: multi-column and many-to-many
// joins, topic filters, measures over measures, level of detail) in test-data/omni/direct/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { omniDirectToSummary, binCase } from '../read/omni/direct/index.mjs';
import { bindColumns, omniFilter, lowerOmniSql } from '../read/omni/direct/sql.mjs';
import { omniToSummary } from '../read/omni/via-powerbi/index.mjs';
import { validateSummary } from '../summary/validate.mjs';
import { N, Residue, render, tidy } from '../summary/neutral.mjs';
import { metric, field, unresolved } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SF = { '*': { class: 'snowflake', server: 'acct.snowflakecomputing.com', warehouse: 'WH', dbname: 'RETAIL' } };
const OM = (n) => testData('omni', 'converter', n);
const FX = (n) => testData('omni', 'direct', n);
const FIXTURES = [
  ['complex-retail', OM('complex-retail'), SF],
  ['e2e-sales', OM('e2e-sales'), JSON.parse(fs.readFileSync(OM('e2e-sales/sources.json'), 'utf8'))],
  ['orders-overview', FX('orders-overview'), SF],
  ['roundtrip-looker-retail', FX('roundtrip-looker-retail'), SF],
  ['joins-filters', FX('joins-filters'), SF],
];
const BACKENDS = [['powerbi', 'summaryToPowerBi'], ['tableau', 'summaryToTableau'], ['quicksight', 'summaryToQuickSight'], ['streamlit', 'summaryToStreamlit'], ['omni', 'summaryToOmni']];
const count = (s, c) => [...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === c).length;
// the ATA route drops a dimension it can't translate (a `calc:` gap, no item): that counts as unresolved too
const ataUnresolved = (s) => count(s, 'unresolved') + s.gaps.filter((g) => /^calc:/.test(g.item) && ![...s.metrics, ...s.calculated_fields].some((x) => `calc:${x.table}.${x.name}` === g.item)).length;
const cache = new Map();
const run = (n, sources) => {
  const f = FIXTURES.find((x) => x[0] === n);
  const k = `${n}|${JSON.stringify(sources ?? f[2])}`;
  if (!cache.has(k)) cache.set(k, omniDirectToSummary(f[1], { sources: sources ?? f[2] }));
  return cache.get(k);
};

for (const [name, dir, sources] of FIXTURES) {
  test(`omni-direct ${name}: valid summary, no DAX in it, every backend builds it, no more unresolved than the ATA route`, async () => {
    const { summary, residue } = await run(name);
    const check = validateSummary(summary);
    assert.deepEqual(check.errors, [], check.errors.slice(0, 5).join(' | '));
    assert.equal(summary.source.tool, 'omni');
    assert.equal(summary.source.object_type, 'dashboard');
    // nothing passed through Power BI: every expression is Omni's own, no DAX anywhere
    assert.ok([...summary.metrics, ...summary.calculated_fields].every((x) => x.source_language === 'omni sql'));
    assert.doesNotMatch(JSON.stringify(summary), /CALCULATE\(|SUMX\(|DIVIDE\(|BLANK\(\)|ISBLANK|COUNTROWS|KEEPFILTERS/);
    // every unresolved item is in the residue and has a gap; every residue entry is an unresolved item
    for (const x of [...summary.metrics, ...summary.calculated_fields].filter((i) => i.confidence === 'unresolved')) {
      assert.equal(x.formula, null);
      assert.ok(residue.some((r) => r.id === x.id), `${x.name} is in the residue`);
      assert.ok(summary.gaps.some((g) => g.item === x.id), `${x.name} has a gap`);
    }
    assert.equal(residue.length, count(summary, 'unresolved'));
    // an interpreted item says what it assumes
    for (const x of [...summary.metrics, ...summary.calculated_fields].filter((i) => i.confidence === 'interpreted')) assert.ok(x.notes, `${x.name} has notes`);
    for (const [tool, fn] of BACKENDS) {
      const { res, items } = (await import(`../write/${tool}/build.mjs`))[fn](summary, { name: summary.source.object_name });
      assert.ok(Object.keys(res.files).length, `${tool} wrote files`);
      for (const m of summary.metrics) assert.ok(items.some((i) => i.id === m.id), `${tool} lists metric ${m.name}`);
    }
    const ata = (await omniToSummary(dir, { sources })).summary;
    assert.ok(count(summary, 'unresolved') <= ataUnresolved(ata), `unresolved ${count(summary, 'unresolved')} vs ATA ${ataUnresolved(ata)}`);
  });
}

test('omni-direct complex-retail: measures, filters, joined views, timeframes', async () => {
  const { summary: s } = await run('complex-retail');
  const m = metric(s, 'Completed Revenue');
  assert.equal(m.source_language, 'omni sql');
  assert.equal(m.source_expression, '${orders.sale_price}');
  assert.equal(m.formula, 'SUM(${Orders.Sale Price})');
  assert.deepEqual(m.filters, ["${Orders.Status} IN ('complete', 'shipped')"]);
  // a boolean dimension compared with TRUE (the ATA route compared the text 'true')
  assert.equal(field(s, 'Orders', 'Is Big').formula, '${Orders.Sale Price} >= 500');
  assert.equal(field(s, 'Orders', 'Is Big').type, 'boolean');
  assert.deepEqual(metric(s, 'Online Orders').filters, ["${Orders.Channel} = 'ONLINE'", '${Orders.Is Big} = TRUE']);
  assert.equal(metric(s, 'Revenue per Order').formula, '${metric:Total Revenue} / ${metric:Order Count}');
  assert.equal(metric(s, 'Revenue Per User').formula, '${metric:Total Revenue} / ${metric:User Count}');
  // a joined view's measure is worked out over the rows that join to the topic base
  assert.deepEqual(metric(s, 'User Count').filter_tables, ['Orders']);
  // percentile has a neutral form (the ATA route left it unresolved)
  assert.equal(metric(s, 'P90 Price').formula, 'PERCENTILE(${Orders.Sale Price}, 0.9)');
  assert.deepEqual(unresolved(s).map((x) => x.name).sort(), ['Channel List', 'Region Gate', 'Running Revenue']);
  assert.match(metric(s, 'Running Revenue').english, /window function/);
  // groups and bins (the ATA route read only their SQL, silently dropping the grouping)
  assert.equal(field(s, 'Orders', 'Size Group').formula, "CASE WHEN (${Orders.Quantity} = 1) THEN 'Single' WHEN (${Orders.Quantity} IN (2, 3, 4, 5)) THEN 'Few' ELSE 'Bulk' END");
  assert.equal(field(s, 'Orders', 'Price Tier').confidence, 'interpreted');
  assert.match(field(s, 'Orders', 'Price Tier').formula, /WHEN \(\$\{Orders\.Sale Price\} < 100\) THEN '>= 0 and < 100'/);
  // a bare column inside an expression -> a hidden raw column; a COALESCE on a joined view is worked out per its rows
  assert.equal(field(s, 'Users', 'Segment').formula, "COALESCE(${Users.SEGMENT (raw)}, 'Unknown')");
  assert.equal(field(s, 'Users', 'Segment').confidence, 'interpreted');
  assert.ok(s.tables.find((t) => t.name === 'Users').columns.some((c) => c.name === 'SEGMENT (raw)' && c.physical_name === 'SEGMENT' && c.hidden));
  // SQL with no neutral form but reading only its own view: computed by the warehouse as written
  const orders = s.tables.find((t) => t.name === 'Orders');
  assert.match(orders.physical.sql, /TO_CHAR\(\("CREATED_AT"\), 'YYYY-MM'\) AS "created_label"/);
  assert.match(orders.physical.sql, /FROM public\.orders AS orders$/);
  assert.ok(orders.columns.some((c) => c.name === 'Weird'));
  // timeframes -> fields; day names sort by the day number
  assert.equal(field(s, 'Orders', 'Created At (Month)').formula, "DATE_TRUNC('month', ${Orders.Created At})");
  assert.equal(field(s, 'Orders', 'Created At (Day of Week)').sort_by, 'Created At (Day of Week Number)');
  assert.equal(field(s, 'Orders', 'Created At (Week)').confidence, 'interpreted'); // the week start isn't in the export
  // one_to_many: the many side first; join types kept
  assert.deepEqual(s.relationships.map((r) => [r.from, r.to, r.join]), [['Orders.User ID', 'Users.ID', 'left'], ['Orders.Product ID', 'Products.ID', 'inner'], ['Returns.Order ID', 'Orders.ID', 'left']]);
  const users = s.tables.find((t) => t.name === 'Users');
  assert.deepEqual([users.physical.database, users.physical.schema, users.physical.table], ['RETAIL', 'public', 'users']);
  // security: the access filter becomes a rule; its "all" bypass and the access grants are gaps
  assert.deepEqual(s.security.map((x) => x.rule), ['${Users.Region} = ${user:attribute:region}']);
  assert.ok(s.gaps.some((g) => g.item === 'security:orders' && /"all"/.test(g.english)));
  assert.ok(s.gaps.some((g) => g.item === 'security:access_grants' && g.severity === 'blocker'));
});

test('omni-direct complex-retail: tiles, sorts, filters and dashboard controls', async () => {
  const { summary: s } = await run('complex-retail');
  const vs = s.pages[0].visuals;
  const v = (t) => vs.find((x) => x.title === t);
  assert.equal(v('Orders by region and channel').kind, 'stacked_column');
  assert.deepEqual(v('Orders by region and channel').fields, { x: ['Users.Region'], y: ['metric:Order Count Distinct'], color: ['Orders.Channel Group'] });
  assert.deepEqual(v('Top products').top_n, { n: 25, by: 'metric:Total Revenue', field: 'Products.Product Name' });
  assert.equal(v('Revenue by region and quarter').kind, 'pivot');
  assert.deepEqual(v('Orders heatmap').fields, { x: ['Orders.Created At (Day of Week)'], y: ['Orders.Created At (Hour of Day)'], color: ['metric:Order Count'] });
  assert.equal(v('Notes').kind, 'text');
  assert.equal(v('Notes').text, 'Retail KPIs\nNet of returns.');
  // a tile filter `not: true, is: none` -> an exclusion that keeps empty values
  const rf = s.filters.find((f) => f.field === 'Returns.Reason');
  assert.equal(rf.condition, "(NOT (${Returns.Reason} = 'none')) OR (${Returns.Reason} IS NULL)");
  assert.deepEqual(rf.applies_to, [v('Returns by reason').id]);
  // table calculations are gaps, never silent
  assert.equal(s.gaps.filter((g) => g.item === `visual:${v('Top products').id}` && /table calculation/.test(g.english)).length, 2);
  // dashboard filters -> controls on the tiles that listen
  const region = s.filters.find((f) => f.scope === 'page' && f.field === 'Users.Region');
  assert.deepEqual(region.control, { kind: 'multi_select', default: ['West', 'East'] });
  assert.equal(region.applies_to.length, 13);
  assert.equal(s.filters.find((f) => f.scope === 'page' && f.field === 'Orders.Created At (Date)').control.kind, 'relative_date');
  assert.deepEqual(vs.slice(0, 4).map((x) => x.kind), ['filter_control', 'filter_control', 'filter_control', 'filter_control']);
  assert.ok(s.parity_checks.some((p) => p.metric === 'Total Revenue' && p.by[0] === 'Orders.Created At (Month)'));
});

test('omni-direct joins-filters: multi-column and many-to-many joins, measures over measures, level of detail', async () => {
  const { summary: s } = await run('joins-filters');
  // several on_sql equalities -> one relationship with column lists; many_to_many kept; inner joins kept
  assert.deepEqual(s.relationships.map((r) => [r.from, r.to, r.cardinality, r.join]), [
    [['Order Lines.Order ID', 'Order Lines.Line No'], ['Shipments.Order ID', 'Shipments.Line No'], 'one_to_one', 'left'],
    ['Order Lines.Region Code', 'Regions.Code', 'many_to_one', 'inner'],
    ['Order Lines.Region Code', 'Targets.Region Code', 'many_to_many', 'left'],
  ]);
  assert.ok(s.gaps.some((g) => g.item === 'join:order_lines.calendar' && /BETWEEN/.test(g.english)));
  // a derived-SQL view keeps its SQL; a bare unquoted column binds to the table
  assert.equal(s.tables.find((t) => t.name === 'Regions').physical.sql, 'SELECT CODE, NAME, COUNTRY FROM SALES.REGIONS WHERE ACTIVE = 1');
  assert.ok(s.tables.find((t) => t.name === 'Order Lines').columns.some((c) => c.name === 'Ship Mode' && c.physical_name === 'SHIP_MODE'));
  assert.equal(field(s, 'Order Lines', 'Line Amount').formula, '(${Order Lines.Qty} * ${Order Lines.Unit Price}) * (1 - COALESCE(${Order Lines.Discount}, 0))');
  assert.equal(field(s, 'Order Lines', 'Region Name').formula, 'UPPER(${Regions.Name})');
  assert.equal(field(s, 'Order Lines', 'Status Group').formula, "CASE WHEN (${Order Lines.Status} IN ('NEW', 'PICKING')) THEN 'Open' WHEN (${Order Lines.Status} = 'SHIPPED') THEN 'Done' ELSE 'Other' END");
  // measures over measures, also of another view
  assert.equal(metric(s, 'Average Order Value').formula, '${metric:Revenue} / ${metric:Order Count}');
  assert.equal(metric(s, 'Revenue Index').formula, '(${metric:Average Order Value} * 100) / ${metric:Units}');
  assert.equal(metric(s, 'Revenue vs Target').formula, '${metric:Revenue} - ${metric:Total Target}');
  // measure filters: booleans, another view's field, comparisons, exclusions that also drop empty values, dates
  assert.deepEqual(metric(s, 'Discounted Revenue').filters, ['${Order Lines.Is Discounted} = TRUE']);
  assert.deepEqual(metric(s, 'West Revenue').filters, ["${Regions.Name} = 'West'"]);
  assert.deepEqual(metric(s, 'Big Line Revenue').filters, ['${Order Lines.Line Amount} >= 1000', "(NOT (${Order Lines.Status} = 'CANCELLED')) AND (${Order Lines.Status} IS NOT NULL)"]);
  assert.deepEqual(metric(s, 'Recent Revenue').filters, ["${Order Lines.Ship Date} >= CAST('2024-01-01' AS DATE)"]);
  assert.equal(metric(s, 'Pro Revenue').confidence, 'interpreted');
  assert.deepEqual(metric(s, 'Pro Revenue').filters, ["LOWER(${Order Lines.Sku}) LIKE 'pro%'"]);
  // level_of_detail and sum_distinct_on -> grain
  assert.deepEqual(metric(s, 'Region Revenue').grain, { type: 'fixed', dimensions: ['Order Lines.Region Code'], keep_selections: true });
  assert.equal(metric(s, 'Avg Order Revenue').formula, 'SUM(${Order Lines.Line Amount})');
  assert.deepEqual(metric(s, 'Avg Order Revenue').grain, { type: 'include', dimensions: ['Order Lines.Order ID'], aggregate: 'avg' });
  assert.equal(metric(s, 'Shipping Per Order').formula, 'MAX(${Order Lines.Shipping Per Order (value)})');
  assert.deepEqual(metric(s, 'Shipping Per Order').grain, { type: 'include', dimensions: ['Order Lines.Order ID'], aggregate: 'sum' });
  assert.equal(field(s, 'Order Lines', 'Shipping Per Order (value)').formula, '${Shipments.Freight}');
  // week start from model.yaml (Sunday)
  assert.equal(field(s, 'Order Lines', 'Ship Date (Week)').formula, "DATEADD('day', (-MOD((DAYOFWEEK(${Order Lines.Ship Date}) + 7), 7)), DATE_TRUNC('day', ${Order Lines.Ship Date}))");
  assert.equal(field(s, 'Order Lines', 'Ship Date (Week)').confidence, 'exact');
  assert.deepEqual(unresolved(s).map((x) => x.name).sort(), ['Filtered Ratio', 'Last 30 Revenue', 'Ship Date (Week Of Year)', 'Sku List', 'User Flag']);
  // the warehouse computes TO_CHAR as written
  assert.match(s.tables.find((t) => t.name === 'Order Lines').physical.sql, /TO_CHAR\(\("SHIP_DATE"\), 'IYYY-IW'\) AS "ship_week_label"/);
  assert.deepEqual(s.security.map((x) => x.rule), ['${Regions.Code} = ${user:attribute:region_code}']);
});

test('omni-direct joins-filters: import-document dashboard, topic filters, per-base metrics, tile gaps', async () => {
  const { summary: s } = await run('joins-filters');
  assert.equal(s.source.object_name, 'Sales Review');
  const vs = s.pages[0].visuals;
  const v = (t) => vs.find((x) => x.title === t);
  // the topic's always_where_sql / always_where_filters filter every tile of the topic, not the shipments tile
  for (const t of ['Revenue', 'Revenue by region', 'Weekly detail', 'Status by month', 'Regional LOD']) {
    const conds = (v(t).filters || []).map((id) => s.filters.find((f) => f.id === id).condition);
    assert.ok(conds.includes("${Order Lines.Status} <> 'TEST'") && conds.includes("${Regions.Country} = 'US'"), t);
  }
  assert.equal(v('Shipments by carrier').filters, undefined);
  assert.equal(v('Shipments by carrier').kind, 'stacked_bar');
  // tile filters: an exclusion list and a date range
  const conds = v('Revenue by region').filters.map((id) => s.filters.find((f) => f.id === id).condition);
  assert.ok(conds.includes("(NOT (${Order Lines.Status} = 'CANCELLED')) OR (${Order Lines.Status} IS NULL)"));
  assert.ok(conds.includes("(${Order Lines.Ship Date} >= CAST('2024-01-01' AS DATE)) AND (${Order Lines.Ship Date} <= CAST('2024-06-30' AS DATE))"));
  assert.deepEqual(v('Revenue by region').top_n, { n: 10, by: 'metric:Revenue', field: 'Order Lines.Region Name' });
  // a shipments measure asked from the order-lines topic counts only the shipments that join
  assert.deepEqual(metric(s, 'Shipment Count (Order Lines)').filter_tables, ['Order Lines']);
  assert.equal(metric(s, 'Shipment Count').filter_tables, undefined);
  assert.ok(v('Weekly detail').fields.values.includes('metric:Shipment Count (Order Lines)'));
  assert.deepEqual(v('Status by month').fields, { rows: ['Order Lines.Status Group'], columns: ['Order Lines.Ship Date (Month)'], values: ['metric:Big Line Revenue'] });
  // what has no form is a gap: SQL tiles, table calculations, measure filters, relative dates
  const gapText = s.gaps.map((g) => g.english).join('\n');
  assert.match(gapText, /Raw SQL: a SQL tile/);
  assert.match(gapText, /table calculation Units WoW/);
  assert.match(gapText, /filter on the measure order_lines.revenue/);
  assert.match(gapText, /Status by month: filter order_lines.ship_date\[date\] .* relative period/);
  assert.equal(v('About').text, 'Sales review - revenue net of discounts');
  // dashboard filters from the import document's filterConfig + tileFilterMap
  const region = s.filters.find((f) => f.scope === 'page' && f.field === 'Regions.Name');
  assert.deepEqual(region.control, { kind: 'multi_select', default: ['West'] });
  assert.equal(region.applies_to.length, 4);
  assert.equal(s.filters.find((f) => f.scope === 'page' && f.field === 'Order Lines.Ship Date (Date)').control.kind, 'date_range');
});

test('omni-direct e2e-sales and orders-overview: fully lowered model, query views left out', async () => {
  const { summary: e } = await run('e2e-sales');
  assert.deepEqual(metric(e, 'Completed Amount').filters, ["${Orders.Status} = 'complete'"]); // a bare filter key: the view's own field
  assert.equal(metric(e, 'Unique Users').formula, 'COUNT_DISTINCT(${Orders.User ID})');
  assert.equal(metric(e, 'Units').formula, 'SUM((${Orders.QUANTITY} * 1))');
  assert.equal(metric(e, 'Per Order').formula, '${metric:Total Amount} / ${metric:Order Count}');
  assert.equal(field(e, 'Orders', 'Channel').formula, 'UPPER(${Orders.CHANNEL (raw)})');
  assert.equal(e.filters.filter((f) => f.scope === 'visual').length, 2);
  assert.deepEqual(unresolved(e), []);
  assert.equal(e.data_sources[0].database, 'E2E');
  const { summary: o } = await run('orders-overview');
  assert.ok(o.review_notes.some((n) => /scratch\.query/.test(n)));
  assert.ok(!o.tables.some((t) => /scratch/i.test(t.name)));
  assert.deepEqual(unresolved(o).map((x) => x.name), ['Region Gate']);
  assert.match(unresolved(o)[0].english, /templating/);
});

test('omni-direct roundtrip-looker-retail: the Omni backend\'s own model reads back', async () => {
  const { summary: s } = await run('roundtrip-looker-retail');
  assert.equal(s.pages[0].name, 'Complex Retail Overview'); // the import document (the v2 copy is read once)
  assert.equal(s.pages.length, 1);
  assert.deepEqual(metric(s, 'Revenue Per Customer').grain, { type: 'include', dimensions: ['Order Fact.Customer Key'], aggregate: 'sum' });
  assert.equal(metric(s, 'Revenue Per Customer').formula, 'MAX(${Order Fact.Revenue Per Customer (value)})');
  assert.equal(metric(s, 'P90 Line Value').formula, 'PERCENTILE(${Order Fact.Net Revenue}, 0.9)');
  assert.match(s.tables.find((t) => t.name === 'Customer Lifetime').physical.sql, /^SELECT o\.CUSTOMER_KEY/);
  assert.deepEqual(s.security.map((x) => x.rule), ['${Customer Dim.Region} = ${user:attribute:allowed_region}']);
  // the backend's placeholders (sql: NULL) are unresolved, not invented
  assert.deepEqual(unresolved(s).map((x) => x.name).sort(), ['Channels List', 'Revenue Yoy Pct', 'Selected Metric']);
});

test('omni-direct: with no warehouse there is no data source, and the summary says so', async () => {
  const { summary: s } = await run('complex-retail', {});
  assert.deepEqual(s.data_sources, []);
  assert.ok(s.gaps.some((g) => g.item === 'connection'));
  // no warehouse to compute TO_CHAR / REGEXP_SUBSTR: those become unresolved instead of computed columns
  assert.deepEqual(unresolved(s).map((x) => x.name).sort(), ['Channel List', 'Created Label', 'Region Gate', 'Running Revenue', 'Weird']);
  assert.deepEqual(validateSummary(s).errors, []);
});

test('omni-direct: bare column names in Omni SQL bind to the view\'s table', () => {
  assert.equal(bindColumns('COALESCE("SEGMENT", \'Unknown\')'), 'COALESCE(${TABLE}."SEGMENT", \'Unknown\')');
  assert.equal(bindColumns('"QUANTITY" * 1'), '${TABLE}."QUANTITY" * 1');
  assert.equal(bindColumns('amount + ${orders.tax}'), '${TABLE}.amount + ${orders.tax}');
  // function names, keywords, type names, date parts and qualified names stay as written
  assert.equal(bindColumns("DATEDIFF(day, created, CURRENT_DATE)"), 'DATEDIFF(day, ${TABLE}.created, CURRENT_DATE)');
  assert.equal(bindColumns('CAST(x AS VARCHAR) || y::string'), 'CAST(${TABLE}.x AS VARCHAR) || ${TABLE}.y::string');
  assert.equal(bindColumns('CASE WHEN "A" IS NULL THEN \'it\'\'s "x"\' ELSE t."B" END'), 'CASE WHEN ${TABLE}."A" IS NULL THEN \'it\'\'s "x"\' ELSE t."B" END');
  const ctx = { dialect: 'snowflake', mode: 'row', ref: (n) => N.ref(`T.${n}`), tableCol: (c, quoted) => N.ref(`T.${quoted ? c : c.toUpperCase()}`) };
  assert.equal(tidy(render(lowerOmniSql('IFF("A" > 0, "A", NULL)', ctx))), 'CASE WHEN (${T.A} > 0) THEN ${T.A} ELSE NULL END');
  assert.throws(() => lowerOmniSql("CASE WHEN {{ omni_attributes.x }} = 'a' THEN 1 END", ctx), Residue);
  assert.throws(() => lowerOmniSql('SUM("A") OVER (PARTITION BY "B")', { ...ctx, mode: 'measure' }), Residue);
});

test('omni-direct: Omni filter objects -> neutral conditions', () => {
  const x = N.ref('T.C');
  const r = (c, type = 'text') => { const o = omniFilter(x, c, type); return o.ast && render(o.ast); };
  assert.equal(r({ is: ['a', 'b'] }), "(${T.C} IN ('a', 'b'))");
  assert.equal(r('a'), "(${T.C} = 'a')");
  assert.equal(r({ is: [1, 2] }, 'number'), '(${T.C} IN (1, 2))');
  assert.equal(r({ is: '5' }, 'number'), '(${T.C} = 5)');
  assert.equal(r({ is: true }, 'boolean'), '(${T.C} = TRUE)');
  assert.equal(r({ is: ['a', null] }), "((${T.C} = 'a') OR (${T.C} IS NULL))");
  // Omni's "is not" keeps empty values, unless null itself is excluded
  assert.equal(r({ not: 'a' }), "((NOT (${T.C} = 'a')) OR (${T.C} IS NULL))");
  assert.equal(r({ not: ['a', null] }), "((NOT (${T.C} = 'a')) AND (${T.C} IS NOT NULL))");
  assert.equal(r({ not: true, is: 'a' }), "((NOT (${T.C} = 'a')) OR (${T.C} IS NULL))");
  assert.equal(r({ greater_than: 5, less_than_or_equal_to: 9 }, 'number'), '((${T.C} > 5) AND (${T.C} <= 9))');
  assert.equal(r({ is_null: true }), '(${T.C} IS NULL)');
  assert.equal(r({ not_null: true }), '(${T.C} IS NOT NULL)');
  assert.equal(r({ on_or_after: '2024-01-01' }, 'timestamp'), "(${T.C} >= CAST('2024-01-01' AS DATE))");
  assert.deepEqual(omniFilter(x, { contains: 'Pro' }).notes, ['"contains" read as a case-insensitive match']);
  assert.equal(r({ contains: 'Pro' }), "(LOWER(${T.C}) LIKE '%pro%')");
  assert.equal(r({ between: [1, 5] }, 'number'), '((${T.C} >= 1) AND (${T.C} <= 5))');
  // no exact form: relative periods, named periods on dates, unknown operators
  assert.throws(() => omniFilter(x, { kind: 'last', value: 30, unit: 'day' }, 'date'), Residue);
  assert.throws(() => omniFilter(x, { is: 'last 30 days' }, 'date'), Residue);
  assert.throws(() => omniFilter(x, { matches_regex: 'a.*' }), Residue);
  // bins
  assert.equal(tidy(render(binCase(x, [0, 10]))), "CASE WHEN (${T.C} IS NULL) THEN NULL WHEN (${T.C} < 0) THEN '< 0' WHEN (${T.C} < 10) THEN '>= 0 and < 10' ELSE '>= 10' END");
});
