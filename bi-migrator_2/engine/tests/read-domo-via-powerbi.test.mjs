// node --test engine/tests/read-domo-via-powerbi.test.mjs
// Domo through ATA's domo-to-powerbi converter (read/domo/via-powerbi). Fixtures are copies of ATA's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { domoToSummary } from '../read/domo/via-powerbi/index.mjs';
import { roundTrip, metric, field, unresolved } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = (...p) => testData('domo', 'converter', ...p);
const SF = { '*': { class: 'snowflake', server: 'acct', warehouse: 'WH', dbname: 'ANALYTICS', schema: 'PUBLIC' } };
const T = 'Synthetic Beast Mode Matrix';

test('Domo beast-mode-matrix: Beast Modes keep their text; FIXED forms lower to grain', async () => {
  const { summary } = await domoToSummary(FX('beast-mode-matrix'), { sources: SF });
  assert.equal(summary.source.tool, 'domo');
  const rc = metric(summary, 'Fixed Remove Category');
  assert.equal(rc.source_language, 'beast mode');
  assert.equal(rc.source_expression, 'AVG(AVG(`Unit_Price`) FIXED (REMOVE `Category`))');
  assert.deepEqual(rc.grain, { type: 'view', ignore_filters_on: [`${T}.Category`] });
  assert.deepEqual(metric(summary, 'Fixed Add City').grain, { type: 'include', dimensions: [`${T}.City`], aggregate: 'max' });
  const b = field(summary, T, 'Logic Between');
  assert.equal(b.source_language, 'beast mode');
  assert.equal(b.formula, `CASE WHEN ((\${${T}.Value} >= 10) AND (\${${T}.Value} <= 20)) THEN 'Mid' ELSE 'Other' END`);
  // ATA's own placeholders (windows, CONVERT_TZ, LIKE with _) ...
  const ata = ['Logic Like Single', 'Unsupported Convert Tz', 'Window Lag', 'Window Lead', 'Window Ntile', 'Window Rank', 'Window Running Sum'];
  // ... plus what ATA translated but summary/daxlower.mjs can't lower yet (FIXED BY -> VALUES(), SUM(DISTINCT),
  // DATEVALUE, EOMONTH, FORMAT "yyyy-MM"). Shrink this list as the lowering learns them.
  const lowering = ['Aggregate Sum Distinct']; // SUM(DISTINCT x): no neutral form
  assert.deepEqual(unresolved(summary).map((x) => x.name).sort(), [...ata, ...lowering].sort());
  roundTrip(summary);
});

test('Domo e2e-sales: aggregate Beast Mode -> metric, row Beast Mode -> calculated field', async () => {
  const sources = JSON.parse(fs.readFileSync(FX('e2e-sales', 'sources.json'), 'utf8'));
  const { summary } = await domoToSummary(FX('e2e-sales'), { sources });
  const mp = metric(summary, 'Margin Pct');
  assert.equal(mp.source_language, 'beast mode');
  assert.equal(mp.formula, 'CASE WHEN (SUM(${Sales.amount}) = 0) THEN 0 ELSE (SUM(${Sales.profit}) / SUM(${Sales.amount})) END');
  const d = field(summary, 'Sales', 'Days Open');
  assert.equal(d.source_expression, 'DATEDIFF(`closed_at`, `created_at`)');
  assert.equal(d.formula, "DATEDIFF('day', ${Sales.created_at}, ${Sales.closed_at})");
  assert.deepEqual(unresolved(summary).map((x) => x.name), []);
  roundTrip(summary);
});
