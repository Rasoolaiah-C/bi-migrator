// node --test "engine/tests/*.test.mjs"
// Hex projects (YAML export) via ATA's hex-to-powerbi converter (read/hex/via-powerbi). Fixtures are copies of ATA's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hexToSummary } from '../read/hex/via-powerbi/index.mjs';
import { roundTrip, metric, field, unresolved } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = (...p) => testData('hex', 'converter', ...p);
const SF = { '*': { class: 'snowflake', server: 'acct.snowflakecomputing.com', warehouse: 'WH', dbname: 'RETAIL' } };

test('Hex complex-retail: SQL cells -> tables, explore filters, Python cell reported', async () => {
  const { summary } = await hexToSummary(FX('complex-retail'), { sources: SF });
  assert.equal(summary.source.tool, 'hex');
  assert.equal(summary.source.object_type, 'project');
  assert.equal(summary.source.object_name, 'Complex Retail');
  assert.deepEqual(summary.tables.map((t) => t.name).sort(), ['monthly', 'orders', 'product_rank']);
  assert.match(summary.tables.find((t) => t.name === 'monthly').physical.sql, /^WITH orders AS/);
  const m = metric(summary, 'Distinct count of ORDER_ID');
  assert.equal(m.formula, 'COUNT_DISTINCT(${orders.ORDER_ID})');
  assert.equal(m.source_language, 'sql');
  assert.equal(m.source_expression, 'COUNT(DISTINCT ORDER_ID)');
  assert.equal(metric(summary, 'Count of Records (orders)').source_expression, 'COUNT(*)');
  assert.equal(field(summary, 'orders', 'ORDER_DATE (Week)').formula, "DATE_TRUNC('week', ${orders.ORDER_DATE})");
  const conds = summary.filters.filter((f) => f.scope === 'visual').map((f) => f.condition).sort();
  assert.deepEqual(conds, ["${orders.NET_REVENUE} >= 0", "${orders.ORDER_DATE} >= '2025-01-01T00:00:00'", "${orders.REGION} IN ('West', 'East')"]);
  assert.ok(summary.gaps.some((g) => /Python cell forecast not converted/.test(g.english)));
  assert.deepEqual(unresolved(summary), []);
  assert.equal(summary.pages.length, 2);
  roundTrip(summary);
});

test('Hex e2e-sales (folder + sources.json) and a single project file', async () => {
  const sources = JSON.parse(fs.readFileSync(FX('e2e-sales', 'sources.json'), 'utf8'));
  const a = (await hexToSummary(FX('e2e-sales'), { sources })).summary;
  assert.equal(metric(a, 'Average of Orders').formula, 'AVG(${by_region.Orders})');
  assert.deepEqual(unresolved(a), []);
  roundTrip(a);
  const b = (await hexToSummary(FX('commerce-dashboard.hex.yaml'), { sources: SF })).summary;
  assert.equal(b.source.object_name, 'Commerce Dashboard');
  assert.equal(metric(b, 'Sum of Revenue').formula, 'SUM(${commerce_joined.Revenue})');
  assert.equal(b.pages.flatMap((p) => p.visuals).length, 6);
  assert.deepEqual(unresolved(b), []);
  roundTrip(b);
});
