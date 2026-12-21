// node --test "engine/tests/*.test.mjs"
// Mode reports via ATA's mode-to-powerbi converter (read/mode/via-powerbi). Fixtures are copies of ATA's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { modeToSummary } from '../read/mode/via-powerbi/index.mjs';
import { roundTrip, metric, unresolved } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = (...p) => testData('mode', 'converter', ...p);
const SF = { '*': { class: 'snowflake', server: 'acct.snowflakecomputing.com', warehouse: 'WH', dbname: 'DB' } };

test('Mode e2e-sales (folder + sources.json): each query is a SQL table, chart aggregations are metrics', async () => {
  const sources = JSON.parse(fs.readFileSync(FX('e2e-sales', 'sources.json'), 'utf8'));
  const { summary } = await modeToSummary(FX('e2e-sales'), { sources });
  assert.equal(summary.source.tool, 'mode');
  assert.equal(summary.source.object_type, 'report');
  assert.equal(summary.source.object_name, 'E2E Sales');
  assert.deepEqual(summary.tables.map((t) => t.name).sort(), ['Monthly', 'Orders']);
  assert.match(summary.tables.find((t) => t.name === 'Orders').physical.sql, /where o\.amount >= 10/);
  const m = metric(summary, 'Sum of amount');
  assert.equal(m.formula, 'SUM(${Orders.amount})');
  assert.equal(m.source_language, 'sql');
  assert.equal(m.source_expression, 'SUM(amount)');
  assert.equal(metric(summary, 'Count of order_id').formula, 'COUNT(${Orders.order_id})');
  assert.deepEqual(unresolved(summary), []);
  roundTrip(summary);
});

test('Mode report JSON files: fixture shape and the API shape (_embedded)', async () => {
  const a = (await modeToSummary(FX('report-fixture.json'), { sources: SF })).summary;
  assert.deepEqual(a.metrics.map((m) => m.name).sort(), ['Sum of revenue', 'Sum of revenue (Region Revenue)']);
  assert.deepEqual(unresolved(a), []);
  roundTrip(a);
  // no --sources entry for its data source: the summary still builds, the connection is a gap
  const b = (await modeToSummary(FX('report-r1.json'))).summary;
  assert.equal(b.source.object_name, 'Monthly Revenue Report');
  assert.ok(b.gaps.some((g) => /Mode data source 49894/.test(g.english)));
  assert.deepEqual(unresolved(b), []);
  roundTrip(b);
});

test('Mode: a folder with no report JSON is an error, not an empty summary', async () => {
  await assert.rejects(() => modeToSummary(FX('e2e-sales', 'sources.json')), /no Mode report JSON/);
});
