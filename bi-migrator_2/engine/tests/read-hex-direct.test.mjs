// node --test "engine/tests/*.test.mjs"
// The direct Hex reader (read/hex/direct): project YAML -> neutral summary, no Power BI model.
// Fixtures: test-data/hex/converter (copies of ATA's hex-to-powerbi fixtures) and test-data/hex/direct.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hexDirectToSummary } from '../read/hex/direct/index.mjs';
import { hexToSummary } from '../read/hex/via-powerbi/index.mjs';
import { validateSummary } from '../summary/validate.mjs';
import { metric, field } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = (...p) => testData('hex', 'converter', ...p);
const DX = (...p) => testData('hex', 'direct', ...p);
const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const SF = { '*': { class: 'snowflake', server: 'acct.snowflakecomputing.com', warehouse: 'WH', dbname: 'RETAIL' } };
const FIXTURES = [
  ['complex-retail', FX('complex-retail'), SF],
  ['e2e-sales', FX('e2e-sales'), json(FX('e2e-sales', 'sources.json'))],
  ['commerce-dashboard', FX('commerce-dashboard.hex.yaml'), SF],
  ['complex-retail (no sources)', FX('complex-retail'), {}],
  ['inputs-and-frames', DX('inputs-and-frames'), json(DX('inputs-and-frames', 'sources.json'))],
];
const BACKENDS = [['powerbi', 'summaryToPowerBi'], ['tableau', 'summaryToTableau'], ['quicksight', 'summaryToQuickSight'], ['streamlit', 'summaryToStreamlit'], ['omni', 'summaryToOmni']];
const count = (s, c) => [...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === c).length;
const visuals = (s) => s.pages.flatMap((p) => p.visuals);
const byTitle = (s, t) => visuals(s).find((v) => v.title === t);

for (const [name, input, sources] of FIXTURES) {
  test(`hex-direct ${name}: valid summary, no DAX in it, every backend builds it, no more unresolved than the ATA route`, async () => {
    const { summary, residue } = await hexDirectToSummary(input, { sources });
    const check = validateSummary(summary);
    assert.deepEqual(check.errors, [], check.errors.slice(0, 5).join(' | '));
    assert.equal(summary.source.tool, 'hex');
    assert.equal(summary.source.object_type, 'project');
    assert.ok(![...summary.metrics, ...summary.calculated_fields].some((x) => x.source_language === 'dax'));
    assert.doesNotMatch(JSON.stringify(summary), /CALCULATE\(|SUMX\(|DIVIDE\(|BLANK\(\)|COUNTROWS\(|WEEKDAY\(/);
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
    const ata = (await hexToSummary(input, { sources })).summary;
    assert.ok(count(summary, 'unresolved') <= count(ata, 'unresolved'), `unresolved ${count(summary, 'unresolved')} vs ATA ${count(ata, 'unresolved')}`);
  });
}

test('hex-direct complex-retail: inputs -> parameters in the SQL, chained cells as CTEs, cells -> visuals, layout, gaps', async () => {
  const { summary: s } = await hexDirectToSummary(FX('complex-retail'), { sources: SF });
  assert.equal(s.source.object_name, 'Complex Retail');
  assert.deepEqual(s.tables.map((t) => t.name).sort(), ['monthly', 'orders', 'product_rank']);
  const orders = s.tables.find((t) => t.name === 'orders').physical.sql;
  // single-valued inputs are bound as parameters; the multiselect is fixed at its default and reported
  assert.match(orders, /WHERE c\."REGION" = \$\{param:region\}\n {2}AND p\."CATEGORY" IN \('Apparel', 'Electronics'\)\n {2}AND o\."ORDER_DATE" >= \$\{param:start_date\}\n {2}AND o\."NET_REVENUE" >= \$\{param:min_revenue\}$/);
  assert.ok(s.gaps.some((g) => g.item === 'table:orders' && /categories/.test(g.english)));
  const P = Object.fromEntries(s.parameters.map((p) => [p.name, p]));
  assert.deepEqual([P.region.type, P.region.default, P.region.allowed.kind], ['text', 'West', 'list']);
  assert.deepEqual(P.min_revenue.allowed, { kind: 'range', min: 0, max: 5000 });
  assert.equal(P.product_search.default, '');
  assert.deepEqual(P.region.used_by, ['orders', 'monthly', 'product_rank']);
  const monthly = s.tables.find((t) => t.name === 'monthly');
  assert.match(monthly.physical.sql, /^WITH orders AS \(SELECT o\."ORDER_ID"/);
  assert.match(monthly.physical.sql, /ILIKE '%' \|\| \$\{param:product_search\} \|\| '%'/);
  assert.equal(monthly.columns.find((c) => c.name === 'ORDERS').type, 'integer');
  // metrics: plain aggregations; the row-index metric is interpreted with a note
  assert.equal(metric(s, 'Distinct count of ORDER_ID').formula, 'COUNT_DISTINCT(${orders.ORDER_ID})');
  assert.equal(metric(s, 'Distinct count of ORDER_ID').source_expression, 'COUNT(DISTINCT ORDER_ID)');
  assert.equal(metric(s, 'Count of Records (orders)').formula, 'COUNT(1)');
  assert.equal(metric(s, 'Max of MARGIN_PCT').confidence, 'interpreted');
  // date buckets: neutral DATE_TRUNC (weeks start on Monday, as in Hex)
  assert.equal(field(s, 'orders', 'ORDER_DATE (Week)').formula, "DATE_TRUNC('week', ${orders.ORDER_DATE})");
  assert.equal(field(s, 'orders', 'ORDER_DATE (Quarter)').formula, "DATE_TRUNC('quarter', ${orders.ORDER_DATE})");
  // explore filters -> visual filters (strict "after" / "greater than")
  assert.deepEqual(s.filters.filter((f) => f.scope === 'visual').map((f) => f.condition).sort(), ["${orders.NET_REVENUE} > 0", "${orders.ORDER_DATE} > CAST('2025-01-01' AS DATE)", "${orders.REGION} IN ('West', 'East')"]);
  // visuals
  assert.equal(byTitle(s, 'Revenue by Category and Channel').kind, 'stacked_column');
  assert.deepEqual(byTitle(s, 'Top products').top_n, { n: 10, by: 'metric:Sum of REVENUE', field: 'product_rank.PRODUCT_NAME' });
  assert.equal(byTitle(s, 'Orders by week and status').format?.stacked, true);
  assert.deepEqual(byTitle(s, 'Price vs revenue').fields, { detail: ['orders.PRODUCT_NAME'], x: ['metric:Average of LIST_PRICE'], y: ['metric:Sum of NET_REVENUE'], size: ['metric:Sum of QUANTITY_ORDERED'] });
  assert.equal(byTitle(s, 'Revenue vs margin').kind, 'combo');
  assert.deepEqual(byTitle(s, 'Orders heatmap').fields, { x: ['orders.ORDER_CHANNEL'], y: ['orders.REGION'], color: ['metric:Distinct count of ORDER_ID'] });
  assert.equal(byTitle(s, 'Revenue by region and quarter').kind, 'pivot');
  // two tabs -> two pages; 120-unit columns -> the 12-column grid; the shared filter -> a control band
  assert.deepEqual(s.pages.map((p) => p.name), ['Complex Retail - Overview', 'Complex Retail - Detail']);
  assert.deepEqual(byTitle(s, 'Orders').position, { col: 4, row: 4, width: 4, height: 3 });
  assert.equal(s.pages[0].visuals[0].kind, 'filter_control');
  assert.ok(s.filters.some((f) => f.scope === 'page' && f.field === 'orders.REGION'));
  // not converted: Python, the legacy chart, the chart over the Python frame
  assert.ok(s.gaps.some((g) => /Python cell forecast/.test(g.english)));
  assert.ok(s.gaps.some((g) => /legacy chart/.test(g.english)));
  assert.ok(s.gaps.some((g) => /Forecast \(python frame\)/.test(g.english)));
});

test('hex-direct inputs-and-frames: input types, sqlsafe, CSV and cell-named columns, Python-frame SQL, control flow, operators', async () => {
  const { summary: s } = await hexDirectToSummary(DX('inputs-and-frames'), { sources: json(DX('inputs-and-frames', 'sources.json')) });
  const subs = s.tables.find((t) => t.name === 'subs').physical.sql;
  assert.match(subs, /FROM analytics\.subscriptions s\nWHERE s\.plan = \$\{param:plan\}/);
  assert.match(subs, /s\.is_active = \$\{param:active_only\}$/);
  const P = Object.fromEntries(s.parameters.map((p) => [p.name, p]));
  assert.deepEqual([P.min_mrr.type, P.active_only.type, P.countries.default], ['number', 'boolean', ['US', 'CA']]);
  assert.deepEqual(s.tables.find((t) => t.name === 'accounts').columns.map((c) => [c.name, c.type]), [['account_id', 'integer'], ['name', 'text'], ['segment', 'text'], ['created_at', 'timestamp'], ['arr', 'number']]);
  assert.deepEqual(s.tables.find((t) => t.name === 'events').columns.map((c) => c.name), ['event_type', 'event_id']);
  // a SQL cell with its own WITH over a dataframe: one WITH list; an alias named like a dataframe isn't a dependency
  const cohorts = s.tables.find((t) => t.name === 'cohorts').physical.sql;
  assert.match(cohorts, /^WITH subs AS \(SELECT .*\), firsts AS \(SELECT account_id/s);
  assert.doesNotMatch(cohorts, /accounts AS \(/);
  assert.ok(!s.tables.some((t) => t.name === 'churn_by_plan'));
  assert.ok(s.gaps.some((g) => g.item === 'table:churn_by_plan' && /Python dataframe/.test(g.english)));
  assert.ok(s.gaps.some((g) => g.item === 'table:templated' && g.severity === 'blocker'));
  assert.equal(metric(s, 'Median of mrr').formula, 'MEDIAN(${subs.mrr})');
  assert.equal(metric(s, 'Std dev of mrr').formula, 'STDDEV(${subs.mrr})');
  assert.equal(field(s, 'subs', 'started_at (Day)').type, 'timestamp');
  const conds = s.filters.filter((f) => f.scope === 'visual').map((f) => f.condition);
  assert.deepEqual(conds, ["${subs.plan} <> 'free'", '(${subs.mrr} >= 10) AND (${subs.mrr} <= 1000)', '${subs.cancelled_at} IS NULL', "${subs.country} LIKE '%U%'"]);
  assert.ok(s.gaps.some((g) => /RELATIVE_LAST/.test(g.english)));
  assert.deepEqual(byTitle(s, 'MRR by country').sort, [{ by: 'subs.country', direction: 'asc' }]);
  assert.equal(byTitle(s, 'Events by type').kind, 'bar');
  // no app layout: one page, notebook order; two shared filters -> two controls side by side
  assert.equal(s.pages.length, 1);
  assert.deepEqual(s.pages[0].visuals.slice(0, 2).map((v) => [v.kind, v.position.col, v.position.width]), [['filter_control', 0, 6], ['filter_control', 6, 6]]);
  assert.ok(s.gaps.some((g) => /WRITEBACK/.test(g.english)));
});

test('hex-direct: an unknown aggregation and an unknown date bucket are unresolved items with gaps and residue', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bim-hex-direct-'));
  try {
    fs.writeFileSync(path.join(dir, 'p.yaml'), [
      'meta: { title: T }',
      'cells:',
      '  - { cellType: SQL, cellId: s1, config: { source: "SELECT d, v FROM t", dataConnectionId: c, resultVariableName: f } }',
      '  - cellType: EXPLORE',
      '    cellId: e1',
      '    config:',
      '      dataframe: f',
      '      spec:',
      '        fields:',
      '          - { value: d, channel: base-axis, dataType: DATE, truncUnit: dayofweek }',
      '          - { value: v, channel: cross-axis, dataType: FLOAT, aggregation: Percentile90 }',
      '        chartConfig: { series: [ { type: bar } ] }',
    ].join('\n'));
    const { summary: s, residue } = await hexDirectToSummary(dir, { sources: SF });
    const un = [...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === 'unresolved');
    assert.equal(un.length, 2);
    for (const x of un) { assert.ok(residue.some((r) => r.id === x.id)); assert.ok(s.gaps.some((g) => g.item === x.id)); }
    assert.deepEqual(validateSummary(s).errors, []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hex-direct: no project YAML is an error', async () => {
  await assert.rejects(() => hexDirectToSummary(FX('e2e-sales', 'sources.json')), /no Hex project YAML/);
});
