// node --test BIM_Agents/compile/tests/ — MicroStrategy via ATA's microstrategy-to-powerbi converter (fixtures copied from ATA).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { microstrategyToSummary } from '../frontends/microstrategy/index.mjs';
import { roundTrip, metric, unresolved } from './helpers.mjs';

const FX = (...p) => path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'microstrategy', ...p);

test('MicroStrategy bundle: facts on their fact table, metric arithmetic, dossier chapters -> pages', async () => {
  const { summary } = await microstrategyToSummary(FX('bundle.json'), { sources: { '*': { class: 'snowflake', server: 'acct', warehouse: 'WH', dbname: 'DEMO_DB' } } });
  assert.equal(summary.source.tool, 'microstrategy');
  assert.equal(summary.source.object_type, 'dossier');
  const m = metric(summary, 'Profit Margin Pct');
  assert.equal(m.source_language, 'microstrategy');
  assert.equal(m.source_expression, '{Total Gross Profit} / {Total Net Revenue}');
  assert.equal(m.formula, '${metric:Total Gross Profit} / ${metric:Total Net Revenue}');
  assert.equal(metric(summary, 'Units Sold').formula, 'SUM(${ORDER_FACT.QUANTITY_ORDERED})');
  assert.deepEqual(unresolved(summary), []);
  assert.deepEqual(summary.pages.map((p) => p.name), ['Revenue by Region and Category', 'Monthly Revenue Trend', 'Channel Performance']);
  roundTrip(summary);
});

test('MicroStrategy e2e-sales: Count<Distinct=True>; a level metric stays unresolved as in ATA', async () => {
  const sources = JSON.parse(fs.readFileSync(FX('e2e-sales', 'sources.json'), 'utf8'));
  const { summary } = await microstrategyToSummary(FX('e2e-sales'), { sources });
  assert.equal(metric(summary, 'Orders').formula, 'COUNT_DISTINCT(${ORDER_FACT.ORDER_ID})');
  // {~+, Region}: ATA's placeholder
  assert.deepEqual(unresolved(summary).map((x) => x.name), ['Region Share']);
  assert.equal(metric(summary, 'Region Share').source_expression, '{Revenue Total} / {~+, Region}');
  roundTrip(summary);
});
