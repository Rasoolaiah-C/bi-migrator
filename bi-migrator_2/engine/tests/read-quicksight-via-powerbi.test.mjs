// node --test engine/tests/read-quicksight-via-powerbi.test.mjs
// Amazon QuickSight through ATA's quicksight-to-powerbi converter (read/quicksight/via-powerbi). Fixtures are copies of ATA's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { quicksightToSummary } from '../read/quicksight/via-powerbi/index.mjs';
import { roundTrip, metric, field, unresolved } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = (...p) => testData('quicksight', 'converter', ...p);
const SRC = { 'snowflake-demo': { class: 'snowflake', server: 'acct.snowflakecomputing.com', warehouse: 'WH', dbname: 'DEMO_DB' } };

test('QuickSight complex-retail: level-aware share -> grain helper, conditional aggregates, calculated fields', async () => {
  const { summary } = await quicksightToSummary(FX('complex-retail'), { sources: SRC });
  assert.equal(summary.source.tool, 'quicksight');
  assert.equal(summary.source.object_type, 'analysis');
  const share = metric(summary, 'Revenue Share of Region');
  assert.equal(share.source_language, 'quicksight');
  assert.equal(share.formula, 'SUM(${Orders Enriched.NET_REVENUE}) / ${metric:Revenue Share of Region (part 1)}');
  assert.deepEqual(metric(summary, 'Revenue Share of Region (part 1)').grain, { type: 'fixed', dimensions: ['Orders Enriched.REGION'] });
  assert.equal(metric(summary, 'Avg Big Order').formula, 'AVG(CASE WHEN (${Orders Enriched.NET_REVENUE} >= 500) THEN ${Orders Enriched.NET_REVENUE} END)');
  const os = field(summary, 'Orders Enriched', 'Order Size');
  assert.equal(os.source_language, 'quicksight');
  assert.equal(os.formula, "CASE WHEN (${Orders Enriched.NET_REVENUE} >= 500) THEN 'Large' WHEN (${Orders Enriched.NET_REVENUE} >= 100) THEN 'Medium' ELSE 'Small' END");
  assert.equal(summary.pages.length, 2);
  // ATA's own placeholders (parameters, table calculations, percentileOver, firstValue, a cross-dataset field) ...
  const ata = ['Big Order', 'First Order Channel', 'P90 Line', 'Prev Month Revenue', 'Revenue 3mo Avg', 'Revenue MoM', 'Revenue Rank', 'Running Revenue', 'Target Attainment', 'v15', 'v8'];
  // ... plus what ATA translated but summary/daxlower.mjs can't lower yet (distinctCountIf, FORMAT "yyyy-MM", DATEVALUE).
  const lowering = [];
  assert.deepEqual(unresolved(summary).map((x) => x.name).sort(), [...ata, ...lowering].sort());
  roundTrip(summary);
});

test('QuickSight e2e-sales: sumIf and ifelse keep their QuickSight text', async () => {
  const sources = JSON.parse(fs.readFileSync(FX('e2e-sales', 'sources.json'), 'utf8'));
  const { summary } = await quicksightToSummary(FX('e2e-sales'), { sources });
  const big = metric(summary, 'Big Sales');
  assert.equal(big.source_expression, 'sumIf({amount}, {amount} > 100)');
  assert.equal(big.formula, 'SUM(CASE WHEN (${Sales.amount} > 100) THEN ${Sales.amount} END)');
  const size = field(summary, 'Sales', 'Size');
  assert.equal(size.source_expression, "ifelse({amount} > 100, 'Big', isNull({amount}), 'Unknown', 'Small')");
  assert.equal(size.formula, "CASE WHEN (${Sales.amount} > 100) THEN 'Big' WHEN (${Sales.amount} IS NULL) THEN 'Unknown' ELSE 'Small' END");
  assert.deepEqual(unresolved(summary).map((x) => x.name), []);
  roundTrip(summary);
});
