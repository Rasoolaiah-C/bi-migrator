// node --test BIM_Agents/compile/tests/ — GoodData via ATA's gooddata-to-powerbi converter (fixtures copied from ATA).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gooddataToSummary } from '../frontends/gooddata/index.mjs';
import { roundTrip, metric, unresolved } from './helpers.mjs';

const FX = (...p) => path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'gooddata', ...p);

test('GoodData complex-retail: MAQL WHERE -> filters, BY ALL -> grain; only ATA placeholders unresolved', async () => {
  const sources = { 'demo-snowflake': { class: 'snowflake', server: 'acct', warehouse: 'WH', dbname: 'DEMO_DB' } };
  const { summary } = await gooddataToSummary(FX('complex-retail'), { sources });
  assert.equal(summary.source.tool, 'gooddata');
  assert.equal(summary.source.object_type, 'workspace');
  const m = metric(summary, 'Completed Revenue');
  assert.equal(m.source_language, 'maql');
  assert.equal(m.source_expression, 'SELECT SUM({fact/net_revenue}) WHERE {label/status.name} IN ("complete", "shipped")');
  assert.equal(m.formula, 'SUM(${Order.Net Revenue (fact)})');
  assert.deepEqual(m.filters, ["${Order.Status} IN ('complete', 'shipped')"]);
  assert.equal(metric(summary, 'Order Count').formula, 'COUNT_DISTINCT(${Order.Order})'); // MAQL COUNT(attribute) = distinct
  assert.deepEqual(metric(summary, 'Region Share (part 1)').grain, { type: 'view', ignore_filters_on: ['Customer.Region'] });
  // FOR PREVIOUS, RUNSUM, RANK: ATA left these as BLANK() placeholders too
  assert.deepEqual(unresolved(summary).map((x) => x.name).sort(), ['Revenue LY', 'Revenue Rank', 'Running Revenue']);
  assert.ok(summary.pages[0].visuals.length > 20);
  roundTrip(summary);
});

test('GoodData: a single layout file with no dashboards -> model only', async () => {
  const sources = { '*': { class: 'snowflake', server: 'acct', warehouse: 'WH', dbname: 'DEMO_DB', schema: 'DEMO' } };
  const { summary } = await gooddataToSummary(FX('test_workspace_orders.json'), { sources });
  assert.equal(metric(summary, 'Avg Order Value').formula, '${metric:Net Revenue} / ${metric:Order Count}');
  assert.deepEqual(unresolved(summary), []);
  assert.equal(summary.pages.length, 0);
  roundTrip(summary);
});

test('GoodData e2e-sales', async () => {
  const sources = JSON.parse(fs.readFileSync(FX('e2e-sales', 'sources.json'), 'utf8'));
  const { summary } = await gooddataToSummary(FX('e2e-sales'), { sources });
  assert.deepEqual(metric(summary, 'Web Revenue').filters, ["${Orders.Channel} = 'web'"]);
  assert.deepEqual(unresolved(summary), []);
  roundTrip(summary);
});
