// node --test "engine/tests/*.test.mjs"
// The direct Streamlit reader (read/streamlit/direct): the app's Python, read statically -> neutral summary,
// no Power BI model. Fixtures: test-data/streamlit/converter/* and ATA's streamlit-to-powerbi fixtures plus a patterns app
// (test-data/streamlit/direct/).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { streamlitDirectToSummary } from '../read/streamlit/direct/index.mjs';
import { parseExpr, parseModule, fparts } from '../read/streamlit/direct/py.mjs';
import { streamlitToSummary } from '../read/streamlit/via-powerbi/index.mjs';
import { validateSummary } from '../summary/validate.mjs';
import { summaryToExtract } from '../summary/extract.mjs';
import { metric, field } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SF = { '*': { class: 'snowflake', server: 'acct', warehouse: 'WH', dbname: 'DEMO_DB' } };
const FX = (n) => testData('streamlit', 'direct', n);
const FIXTURES = [
  ['complex-retail', testData('streamlit', 'converter', 'complex-retail'), SF],
  ['e2e-app', testData('streamlit', 'converter', 'e2e-app'), { warehouse: { class: 'postgres', server: 'localhost', dbname: 'e2e' } }],
  ['simple-retail', FX('simple-retail'), SF],
  ['retail-fulfillment-control-tower', FX('retail-fulfillment-control-tower'), SF],
  ['patterns', FX('patterns'), SF],
];
const BACKENDS = [['powerbi', 'summaryToPowerBi'], ['tableau', 'summaryToTableau'], ['quicksight', 'summaryToQuickSight'], ['streamlit', 'summaryToStreamlit'], ['omni', 'summaryToOmni']];
const count = (s, c) => [...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === c).length;
const page = (s, n) => s.pages.find((p) => p.name === n);
const visual = (s, title) => s.pages.flatMap((p) => p.visuals).find((v) => v.title === title);

for (const [name, dir, sources] of FIXTURES) {
  test(`streamlit-direct ${name}: valid summary, no DAX in it, every backend builds it, no more unresolved than the ATA route`, async () => {
    const { summary, residue } = await streamlitDirectToSummary(dir, { sources });
    const check = validateSummary(summary);
    assert.deepEqual(check.errors, [], check.errors.slice(0, 5).join(' | '));
    assert.equal(summary.source.tool, 'streamlit');
    assert.equal(summary.source.object_type, 'app');
    // nothing passed through Power BI: Python source expressions, no DAX
    assert.ok([...summary.metrics, ...summary.calculated_fields].every((x) => x.source_language === 'python'));
    assert.doesNotMatch(JSON.stringify(summary), /CALCULATE\(|SUMX\(|DIVIDE\(|BLANK\(\)|DISTINCTCOUNT/);
    // every unresolved item is in the residue and has a gap; every residue item is an unresolved item
    for (const x of [...summary.metrics, ...summary.calculated_fields].filter((i) => i.confidence === 'unresolved')) {
      assert.ok(residue.some((r) => r.id === x.id), `${x.name} is in the residue`);
      assert.ok(summary.gaps.some((g) => g.item === x.id), `${x.name} has a gap`);
    }
    for (const r of residue) assert.ok(summary.gaps.some((g) => g.item === r.id), `residue ${r.name} has a gap`);
    // every table runs the app's own SQL
    for (const t of summary.tables) assert.ok(t.physical.sql, `${t.name} keeps its SQL`);
    for (const [tool, fn] of BACKENDS) {
      const out = (await import(`../write/${tool}/build.mjs`))[fn](summary, { name: summary.source.object_name });
      assert.ok(Object.keys(out.res.files).length, `${tool} wrote files`);
      for (const m of summary.metrics) assert.ok(out.items.some((i) => i.id === m.id), `${tool} lists metric ${m.name}`);
    }
    const ata = (await streamlitToSummary(dir, { sources })).summary;
    assert.ok(count(summary, 'unresolved') <= count(ata, 'unresolved'), `unresolved ${count(summary, 'unresolved')} vs ATA ${count(ata, 'unresolved')}`);
    assert.ok(summaryToExtract(summary).extract.tables.length);
  });
}

test('streamlit-direct complex-retail: SQL tables, pandas columns, KPIs, sidebar widgets, tabs, merge', async () => {
  const { summary: s } = await streamlitDirectToSummary(FIXTURES[0][1], { sources: SF });
  // the .sql file's query, exact
  const orders = s.tables.find((t) => t.name === 'orders');
  assert.match(orders.physical.sql, /^SELECT o\.ORDER_ID[\s\S]+WHERE o\.ORDER_STATUS <> 'TEST'$/);
  assert.equal(orders.data_source, s.data_sources[0].id);
  // pandas derivations -> calculated fields (pandas W periods start on Monday, as the neutral week does)
  assert.equal(field(s, 'orders', 'ORDER_MONTH').formula, "DATE_TRUNC('month', ${orders.ORDER_DATE})");
  assert.equal(field(s, 'orders', 'IS_BIG').formula, 'CASE WHEN (${orders.NET_REVENUE} >= 500) THEN TRUE ELSE FALSE END');
  assert.equal(field(s, 'orders', 'ORDER_DATE (week)').formula, "DATE_TRUNC('week', ${orders.ORDER_DATE})");
  assert.equal(field(s, 'orders', 'ORDER_DATE (week)').confidence, 'exact');
  // KPIs: reductions and their ratios (max(x, 1) -> GREATEST), Python kept
  assert.equal(metric(s, 'Avg order value').formula, '${metric:Sum of NET_REVENUE} / GREATEST(${metric:Distinct count of ORDER_ID}, 1)');
  assert.equal(metric(s, 'Avg order value').source_expression, 'df["NET_REVENUE"].sum() / max(df["ORDER_ID"].nunique(), 1)');
  assert.equal(metric(s, 'Margin %').formula, '${metric:Sum of GROSS_PROFIT} / ${metric:Sum of NET_REVENUE}');
  // widgets: multiselect / selectbox / date range -> filter controls; slider, text search, checkbox -> parameters
  const ctl = (f) => s.filters.find((x) => x.field === f && x.control.kind !== 'none');
  assert.deepEqual(ctl('orders.REGION').control, { kind: 'multi_select', default: ['West', 'East'] });
  assert.equal(ctl('orders.CATEGORY').control.kind, 'single_select');
  assert.equal(ctl('orders.ORDER_DATE').control.kind, 'date_range');
  assert.deepEqual(s.parameters.map((p) => [p.name, p.type, p.default]), [['Minimum revenue', 'integer', 100], ['Product contains', 'text', ''], ['Big orders only', 'boolean', false]]);
  const cond = s.filters.map((f) => f.condition).filter(Boolean);
  assert.ok(cond.includes('${orders.NET_REVENUE} >= ${param:Minimum revenue}'));
  assert.ok(cond.includes("(${param:Product contains} = '') OR CONTAINS(LOWER(${orders.PRODUCT_NAME}), LOWER(${param:Product contains}))"), cond.join(' | '));
  assert.ok(cond.includes('(${param:Big orders only} <> TRUE) OR (${orders.IS_BIG} = TRUE)'), cond.join(' | '));
  // tabs -> pages, with the sidebar controls on each; pages/ -> its own page
  assert.deepEqual(s.pages.map((p) => p.name), ['Complex Retail', 'Complex Retail: Trend', 'Complex Retail: Mix', 'Complex Retail: Detail', 'Returns']);
  assert.equal(page(s, 'Complex Retail: Mix').visuals.filter((v) => v.kind === 'filter_control').length, 3);
  // charts: plotly stacked bars, a donut, a top 25 table, a pivot
  assert.equal(visual(s, 'Orders by month and channel').kind, 'stacked_column');
  assert.equal(page(s, 'Complex Retail: Mix').visuals.find((v) => v.kind === 'donut').fields.x[0], 'orders.SEGMENT');
  assert.deepEqual(page(s, 'Complex Retail: Mix').visuals.find((v) => v.kind === 'table').top_n, { n: 25, by: 'metric:Sum of NET_REVENUE', field: 'orders.PRODUCT_NAME' });
  assert.deepEqual(page(s, 'Complex Retail: Mix').visuals.find((v) => v.kind === 'pivot').fields, { rows: ['orders.REGION'], columns: ['orders.ORDER_CHANNEL'], values: ['metric:Distinct count of ORDER_ID'] });
  // merge -> a relationship; the target year is a metric filter
  assert.ok(s.relationships.some((r) => r.from === 'targets.REGION' && r.to === 'orders.REGION'));
  // st.map has no neutral visual: a gap, never a guess
  assert.ok(s.gaps.some((g) => /st\.map/.test(g.english)));
  // pandas groupby drops empty keys -> a not-empty visual filter
  assert.ok(s.filters.some((f) => f.condition === '${orders.ORDER_MONTH} IS NOT NULL'));
});

test('streamlit-direct control tower: lib/ helpers followed (loader, filters through session_state, KPI dicts, if/return chains)', async () => {
  const { summary: s } = await streamlitDirectToSummary(FX('retail-fulfillment-control-tower'), { sources: SF });
  // df.columns = [c.lower() ...] in the loader: the column names pandas sees, warehouse names kept
  const t = s.tables[0];
  assert.equal(t.columns.find((c) => c.name === 'order_id').physical_name, 'ORDER_ID');
  // apply_filters() reads the form's values from st.session_state -> one control per widget on every page
  assert.deepEqual(s.filters.filter((f) => f.control.kind !== 'none').map((f) => [f.field, f.control.kind]), [['orders.order_date', 'date_range'], ['orders.region', 'multi_select'], ['orders.category', 'multi_select'], ['orders.order_channel', 'multi_select'], ['orders.order_status', 'multi_select']]);
  // compute_kpis(df)['return_rate'] = (a / n * 100) if n > 0 else 0.0
  assert.equal(metric(s, 'Return Rate').formula, 'CASE WHEN (${metric:Row count (orders)} > 0) THEN ((${metric:Sum of is_returned} / ${metric:Row count (orders)}) * 100) ELSE 0 END');
  // `if len(df) == 0: return 0.0` then `return x` -> CASE; st.progress -> a gauge
  assert.equal(visual(s, 'SLA: Shipped Within 3 Days').kind, 'gauge');
  assert.match(metric(s, 'SLA: Shipped Within 3 Days').formula, /^CASE WHEN \(\$\{metric:Row count \(orders\)\} = 0\) THEN 0 ELSE/);
  // groupby().apply(lambda g: pd.Series({...})) and an if/elif/else function applied to a grouped value
  assert.equal(metric(s, 'On Time Pct').formula, '(${metric:On Time} / ${metric:Row count (orders)}) * 100');
  assert.equal(metric(s, 'Status').formula, "CASE WHEN (${metric:Average of days_to_ship} <= 3) THEN 'Healthy' WHEN (${metric:Average of days_to_ship} <= 5) THEN 'Watch' ELSE 'Critical' END");
  // df.loc[cond, col].sum() -> a metric filter
  assert.deepEqual(metric(s, 'Revenue at Risk (Returned Orders)').filters, ['${orders.is_returned} = 1']);
  // sort_values().head(10) -> top 10; the OR row filter and the text search on the exceptions table
  assert.deepEqual(visual(s, 'Top 10 Slowest Stores').top_n, { n: 10, by: 'metric:Average of days_to_ship', field: 'orders.store_name' });
  assert.ok(s.filters.some((f) => f.condition === '((${orders.days_to_ship} > 5) OR (${orders.is_returned} = 1)) OR (${orders.is_cancelled} = 1)'));
  assert.ok(s.parameters.some((p) => p.name === 'Search by Order ID or Store Name'));
  assert.equal(count(s, 'unresolved'), 0);
});

test('streamlit-direct patterns: query parameters, np.where, windows, value_counts, altair, Snowpark', async () => {
  const { summary: s } = await streamlitDirectToSummary(FX('patterns'), { sources: SF });
  // a widget bound into the query: a parameter; the SQL runs with its default value and a gap says so
  const sales = s.tables.find((t) => t.name === 'sales');
  assert.match(sales.physical.sql, /WHERE REGION = 'West'$/);
  assert.deepEqual(s.parameters.find((p) => p.name === 'Region').allowed, { kind: 'list', values: ['West', 'East', 'North'] });
  assert.ok(s.gaps.some((g) => /reads parameter Region/.test(g.english)));
  assert.match(s.tables.find((t) => t.name === 'orders').physical.sql, /ORDER_YEAR = 2024$/);
  assert.equal(field(s, 'sales', 'NET').formula, '${sales.AMOUNT} - COALESCE(${sales.DISCOUNT}, 0)');
  assert.equal(field(s, 'sales', 'SIZE_BAND').formula, "CASE WHEN (${sales.AMOUNT} >= 1000) THEN 'Large' ELSE 'Small' END");
  assert.equal(metric(s, 'Large share').formula, "AVG(CASE WHEN (${sales.SIZE_BAND} = 'Large') THEN 1 ELSE 0 END)");
  assert.equal(metric(s, 'Large share').format, '0.0%');
  assert.deepEqual(metric(s, 'Running').window, { type: 'running_total', order_by: ['sales.ORDER_DATE (month)'], partition_by: [] });
  assert.equal(visual(s, 'count by CHANNEL').fields.y[0], 'metric:Row count (sales)');
  assert.equal(visual(s, 'Order sizes').kind, 'histogram');
  assert.deepEqual(visual(s, 'NET by REGION').fields, { x: ['sales.REGION'], y: ['metric:Sum of NET'] });
  // Snowpark filter("SQL") lowered with the Looker reader's SQL lowering
  assert.deepEqual(metric(s, 'Big web orders').filters, ["(${sales 2.AMOUNT} > 500) AND (${sales 2.CHANNEL} = 'WEB')"]);
});

test('streamlit-direct: Python with no exact neutral form is unresolved (gap + residue), never approximated', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bim-std-'));
  fs.writeFileSync(path.join(dir, 'app.py'), [
    'import streamlit as st',
    'conn = st.connection("snowflake")',
    'df = conn.query("SELECT ORDER_DATE, AMOUNT, NOTE FROM DB.S.ORDERS")',
    'df["LABEL"] = df["ORDER_DATE"].dt.strftime("%b %Y")',
    'df["HAS_X"] = df["NOTE"].str.contains("a.*b")',
    'st.metric("Spread", df["AMOUNT"].agg(lambda s: s.max() - s.min()))',
    'st.metric("Total", df["AMOUNT"].sum())',
  ].join('\n'));
  try {
    const { summary: s, residue } = await streamlitDirectToSummary(dir, { sources: SF });
    assert.deepEqual(validateSummary(s).errors, []);
    assert.deepEqual(residue.map((r) => [r.kind, r.name]), [['calculated_field', 'LABEL'], ['calculated_field', 'HAS_X'], ['metric', 'Spread']]);
    assert.match(residue[1].reason, /regular expression/);
    for (const r of residue) assert.ok(s.gaps.some((g) => g.item === r.id));
    assert.equal(field(s, 'df', 'LABEL').formula, null);
    assert.equal(metric(s, 'Spread').source_expression, 'df["AMOUNT"].agg(lambda s: s.max() - s.min())');
    assert.equal(metric(s, 'Sum of AMOUNT').confidence, 'exact');
    // the KPI still shows the unresolved metric (a named placeholder in every target)
    assert.ok(s.pages[0].visuals.some((v) => v.fields.values?.[0] === 'metric:Spread'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('streamlit-direct: the entry script or an upload folder holding the app are accepted, with no sources there is no data source', async () => {
  const { summary: a } = await streamlitDirectToSummary(path.join(FIXTURES[1][1], 'streamlit_app.py'), { sources: FIXTURES[1][2] });
  assert.equal(a.source.object_name, 'E2E Sales');
  assert.equal(a.data_sources[0].type, 'postgres');
  const { summary: b } = await streamlitDirectToSummary(testData('streamlit', 'converter'), {});
  assert.equal(b.source.object_name, 'Complex Retail');
  assert.deepEqual(b.data_sources, []);
  assert.ok(b.gaps.some((g) => /Connection 'snowflake'/.test(g.english)));
  assert.deepEqual(validateSummary(b).errors, []);
});

test('streamlit-direct py parser: expressions, f-strings, statements', () => {
  const e = parseExpr('df.groupby(["a", "b"], as_index=False).agg(n=("c", "sum")).nlargest(5, "n")');
  assert.equal(e.t, 'call'); assert.equal(e.fn.name, 'nlargest'); assert.equal(e.args[0].v, 5);
  assert.equal(parseExpr('(a / b * 100) if b > 0 else 0.0').t, 'ifexp');
  assert.equal(parseExpr('lambda g: g["d"].sum()').body.py, 'g["d"].sum()');
  assert.equal(parseExpr('~(df["a"] != 1) & df["b"].isin(["x"])').op, '&');
  assert.deepEqual(fparts("${total:,.0f} and {x['k']:.1f}%").map((p) => p.lit ?? `${p.expr.py}|${p.spec}`), ['$', 'total|,.0f', ' and ', "x['k']|.1f", '%']);
  const m = parseModule('import pandas as pd\n\n@st.cache_data\ndef load(x: int = 1) -> pd.DataFrame:\n    if x:\n        return 1\n    elif x > 2:\n        return 2\n    else:\n        return 3\nwith st.sidebar:\n    a, b = st.columns(2)\nq = """SELECT 1\n  FROM t"""  # comment\n');
  assert.deepEqual(m.body.map((s) => s.t), ['import', 'decorator', 'def', 'with', 'assign']);
  assert.deepEqual(m.body[2].params.map((p) => [p.name, p.def?.v]), [['x', 1]]);
  assert.equal(m.body[2].body[0].branches.length, 2);
  assert.equal(m.body[4].value.v, 'SELECT 1\n  FROM t');
});
