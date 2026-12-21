// node --test "engine/tests/*.test.mjs"
// Omni model + dashboard exports via ATA's omni-to-powerbi converter (read/omni/via-powerbi). Fixtures are copies of ATA's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { omniToSummary } from '../read/omni/via-powerbi/index.mjs';
import { roundTrip, metric, field, unresolved } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = (...p) => testData('omni', 'converter', ...p);
const SF = { '*': { class: 'snowflake', server: 'acct.snowflakecomputing.com', warehouse: 'WH', dbname: 'RETAIL' } };

test('Omni complex-retail: measure filters, cross-view measures, same coverage as ATA', async () => {
  const { summary } = await omniToSummary(FX('complex-retail'), { sources: SF });
  assert.equal(summary.source.tool, 'omni');
  assert.equal(summary.source.object_type, 'dashboard');
  const m = metric(summary, 'Completed Revenue');
  assert.equal(m.source_language, 'omni sql');
  assert.equal(m.source_expression, '${orders.sale_price}');
  assert.equal(m.formula, 'SUM(${Orders.Sale Price})');
  assert.deepEqual(m.filters, ["${Orders.Status} IN ('complete', 'shipped')"]);
  assert.deepEqual(metric(summary, 'Online Orders').filters, ["${Orders.Channel} IN ('ONLINE')", "${Orders.Is Big} IN ('true')"]);
  assert.equal(metric(summary, 'Revenue per Order').formula, '${metric:Total Revenue} / ${metric:Order Count}');
  // a joined view's measure is evaluated over the rows that join to the topic base
  assert.deepEqual(metric(summary, 'User Count').filter_tables, ['Orders']);
  assert.equal(field(summary, 'Orders', 'Created At (Month)').formula, 'DATE(YEAR(${Orders.Created At}), MONTH(${Orders.Created At}), 1)');
  // only what ATA itself left as placeholders (percentile, list, window function)
  assert.deepEqual(unresolved(summary).map((x) => x.name).sort(), ['Channel List', 'P90 Price', 'Running Revenue']);
  assert.ok(summary.gaps.some((g) => /access_filters/.test(g.english)), 'row-level security is reported');
  roundTrip(summary);
});

test('Omni e2e-sales (sources.json): fully lowered', async () => {
  const sources = JSON.parse(fs.readFileSync(FX('e2e-sales', 'sources.json'), 'utf8'));
  const { summary } = await omniToSummary(FX('e2e-sales'), { sources });
  assert.deepEqual(metric(summary, 'Completed Amount').filters, ["${Orders.Status} IN ('complete')"]);
  assert.equal(metric(summary, 'Unique Users').formula, 'COUNT_DISTINCT(${Orders.User ID})');
  assert.equal(summary.filters.filter((f) => f.scope === 'visual').length, 2);
  assert.deepEqual(unresolved(summary), []);
  roundTrip(summary);
});
