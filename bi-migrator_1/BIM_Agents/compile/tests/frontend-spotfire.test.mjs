// node --test BIM_Agents/compile/tests/ — Spotfire via ATA's spotfire-to-powerbi converter (fixtures copied from ATA).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spotfireToSummary } from '../frontends/spotfire/index.mjs';
import { roundTrip, metric, field, unresolved } from './helpers.mjs';

const FX = (...p) => path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'spotfire', ...p);
const snowflake = { '*': { class: 'snowflake', server: 'acct', warehouse: 'WH', dbname: 'DB' } };

test('Spotfire complex-retail: calculated columns lowered; OVER / Rank / properties stay gaps as in ATA', async () => {
  const { summary } = await spotfireToSummary(FX('complex-retail'), { sources: snowflake });
  assert.equal(summary.source.tool, 'spotfire');
  assert.equal(summary.source.object_type, 'analysis');
  const m = metric(summary, 'Sum(Profit) / Sum(Revenue)');
  assert.equal(m.source_language, 'spotfire');
  assert.equal(m.formula, 'SUM(${Sales.Profit}) / SUM(${Sales.Revenue})');
  assert.equal(field(summary, 'Sales', 'Size Band').formula, "CASE WHEN (${Sales.Revenue} >= 1000) THEN 'Large' WHEN (${Sales.Revenue} >= 100) THEN 'Medium' ELSE 'Small' END");
  assert.equal(field(summary, 'Sales', 'Days To Ship').formula, "DATEDIFF('day', ${Sales.Order Date}, ${Sales.Ship Date})");
  assert.deepEqual(unresolved(summary), []);
  // ATA drops these calculated columns (no placeholder); they are summary gaps
  const calcGaps = summary.gaps.filter((g) => g.item.startsWith('calc:')).map((g) => g.item).sort();
  assert.deepEqual(calcGaps, ['calc:Sales.Is Big', 'calc:Sales.Levenshtein', 'calc:Sales.Prev Revenue', 'calc:Sales.Region Share', 'calc:Sales.Revenue Rank', 'calc:Sales.Running Revenue']);
  assert.ok(summary.gaps.some((g) => g.severity === 'blocker' && /security/.test(g.english)));
  roundTrip(summary);
});

test('Spotfire e2e-sales: SN() -> COALESCE; an upload folder holding the export is found', async () => {
  const sources = JSON.parse(fs.readFileSync(FX('e2e-sales', 'sources.json'), 'utf8'));
  const upload = fs.mkdtempSync(path.join(os.tmpdir(), 'bim-spotfire-upload-'));
  try {
    fs.cpSync(FX('e2e-sales'), path.join(upload, 'export', 'e2e-sales'), { recursive: true });
    const { summary } = await spotfireToSummary(upload, { sources, name: 'E2E: Sales' });
    assert.equal(summary.source.object_name, 'E2E: Sales');
    assert.equal(metric(summary, 'Sum(SN(Revenue, 0))').formula, 'SUM(COALESCE(${Sales.Revenue}, 0))');
    assert.equal(field(summary, 'Sales', 'Net').formula, 'COALESCE(${Sales.Revenue}, 0) - COALESCE(${Sales.Cost}, 0)');
    assert.deepEqual(unresolved(summary), []);
    assert.equal(summary.pages.length, 2);
    roundTrip(summary);
  } finally { fs.rmSync(upload, { recursive: true, force: true }); }
});
