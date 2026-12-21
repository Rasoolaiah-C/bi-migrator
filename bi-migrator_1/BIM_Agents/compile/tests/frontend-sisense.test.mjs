// node --test BIM_Agents/compile/tests/ — Sisense via ATA's sisense-to-powerbi converter (fixtures copied from ATA).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sisenseToSummary } from '../frontends/sisense/index.mjs';
import { roundTrip, metric, field, unresolved } from './helpers.mjs';

const FX = (...p) => path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'sisense', ...p);
const snowflake = { '*': { class: 'snowflake', server: 'acct', warehouse: 'WH', dbname: 'DB' } };

test('Sisense complex-retail: JAQL formulas, CONTRIBUTION -> selection-total helper, nothing unresolved', async () => {
  const { summary } = await sisenseToSummary(FX('complex-retail'), { sources: snowflake });
  assert.equal(summary.source.tool, 'sisense');
  assert.equal(summary.source.object_type, 'dashboard');
  const m = metric(summary, 'Margin %');
  assert.equal(m.source_language, 'jaql');
  assert.equal(m.source_expression, '([R] - [C]) / [R]');
  assert.equal(m.formula, '(SUM(${Commerce.Revenue}) - SUM(${Commerce.Cost})) / SUM(${Commerce.Revenue})');
  assert.equal(metric(summary, 'Orders').formula, 'COUNT_DISTINCT(${Commerce.Visit ID})'); // Sisense COUNT = distinct
  assert.equal(metric(summary, 'Share').formula, 'SUM(${Commerce.Revenue}) / ${metric:Share (part 1)}');
  assert.deepEqual(metric(summary, 'Share (part 1)').grain, { type: 'fixed', dimensions: [], keep_selections: true });
  assert.equal(field(summary, 'Commerce', 'Date (Months)').formula, 'DATE(YEAR(${Commerce.Date}), MONTH(${Commerce.Date}), 1)');
  assert.deepEqual(unresolved(summary).map((x) => x.name), []);
  // what ATA itself could not convert stays a gap (DIFFPAST, RSUM, RANK widgets, BloX)
  assert.ok(summary.gaps.some((g) => /DIFFPAST/.test(g.english)));
  assert.ok(summary.pages.length === 1 && summary.pages[0].visuals.length > 20);
  roundTrip(summary);
});

test('Sisense e2e-sales: DUPCOUNT -> row count, sources from --sources', async () => {
  const sources = JSON.parse(fs.readFileSync(FX('e2e-sales', 'sources.json'), 'utf8'));
  const { summary } = await sisenseToSummary(FX('e2e-sales'), { sources });
  assert.equal(metric(summary, 'Rows').formula, 'COUNT(${Commerce.visit_id})');
  assert.equal(metric(summary, 'AOV').formula, 'SUM(${Commerce.revenue}) / COUNT_DISTINCT(${Commerce.visit_id})');
  assert.deepEqual(unresolved(summary).map((x) => x.name), []);
  assert.deepEqual(summary.tables.map((t) => t.name).sort(), ['Brand', 'Commerce']);
  roundTrip(summary);
});
