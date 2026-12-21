// node --test engine/tests/read-metabase-via-powerbi.test.mjs
// Metabase through ATA's metabase-to-powerbi converter (read/metabase/via-powerbi). Fixtures are copies of ATA's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { metabaseToSummary } from '../read/metabase/via-powerbi/index.mjs';
import { roundTrip, metric, field, unresolved } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = (...p) => testData('metabase', 'converter', ...p);
const SF = { '*': { class: 'snowflake', server: 'acct', warehouse: 'WH', dbname: 'DEMO_DB' } };

test('Metabase estate (metadata + dashboards + pMBQL cards): custom expressions keep their MBQL', async () => {
  const { summary } = await metabaseToSummary(FX('estate'), { sources: SF });
  assert.equal(summary.source.tool, 'metabase');
  assert.equal(summary.source.object_type, 'dashboard');
  const f = field(summary, 'Order Fact', 'Size Bucket');
  assert.equal(f.source_language, 'mbql');
  assert.match(f.source_expression, /^\["case"/);
  assert.equal(f.formula, "CASE WHEN (${Order Fact.Sales Amount} > 1000) THEN 'Large' ELSE 'Small' END");
  assert.equal(field(summary, 'Order Fact', 'Days to Now').formula, "DATEDIFF('day', ${Order Fact.Order Date}, CURRENT_TIMESTAMP())");
  assert.ok(summary.pages.length >= 3);
  assert.deepEqual(unresolved(summary).map((x) => x.name), []);
  roundTrip(summary);
});

test('Metabase e2e-sales: segment filter, FK aggregation, native SQL question', async () => {
  const sources = JSON.parse(fs.readFileSync(FX('e2e-sales', 'sources.json'), 'utf8'));
  const { summary } = await metabaseToSummary(FX('e2e-sales'), { sources });
  const big = metric(summary, 'Big Orders');
  assert.equal(big.formula, 'COUNT(1)');
  assert.deepEqual(big.filters, ['${Orders.Amount} > 100']);
  assert.equal(field(summary, 'Orders', 'Double').formula, '${Orders.Amount} * 2');
  assert.equal(field(summary, 'Orders', 'Double').source_language, 'mbql');
  assert.ok(summary.tables.some((t) => t.name === 'Region Revenue (SQL)' && t.physical.sql));
  assert.deepEqual(unresolved(summary).map((x) => x.name), []);
  roundTrip(summary);
});
