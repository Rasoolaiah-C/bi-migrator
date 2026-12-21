// node --test "engine/tests/*.test.mjs"
// ThoughtSpot TML via ATA's thoughtspot-to-powerbi converter (read/thoughtspot/via-powerbi). Fixtures are copies of ATA's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { thoughtspotToSummary } from '../read/thoughtspot/via-powerbi/index.mjs';
import { roundTrip, metric, field, unresolved } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = (...p) => testData('thoughtspot', 'converter', ...p);
const SF = { '*': { class: 'snowflake', server: 'acct.snowflakecomputing.com', warehouse: 'WH', dbname: 'RETAIL', schema: 'PUBLIC' } };

test('ThoughtSpot complex-retail: formulas kept as source, same coverage as ATA', async () => {
  const { summary } = await thoughtspotToSummary(FX('complex-retail'), { sources: SF });
  assert.equal(summary.source.tool, 'thoughtspot');
  assert.equal(summary.source.object_type, 'liveboard');
  assert.equal(summary.source.object_name, 'Complex Retail Overview');
  const m = metric(summary, 'Completed Revenue');
  assert.equal(m.source_language, 'thoughtspot formula');
  assert.match(m.source_expression, /^sum_if \(/);
  assert.equal(m.formula, "SUM(CASE WHEN ((${ORDER_FACT.Order Status} = 'COMPLETE') OR (${ORDER_FACT.Order Status} = 'SHIPPED')) THEN ${ORDER_FACT.Net Revenue} END)");
  assert.equal(metric(summary, 'Order Count').formula, 'COUNT_DISTINCT(${ORDER_FACT.Order ID})');
  // row-level formulas become calculated fields that keep the ThoughtSpot formula too
  const cg = field(summary, 'ORDER_FACT', 'Channel Group');
  assert.equal(cg.source_language, 'thoughtspot formula');
  assert.equal(cg.formula, "CASE WHEN (${ORDER_FACT.Order Channel} IN ('EMAIL', 'SMS', 'APP')) THEN 'Digital' ELSE CASE WHEN (${ORDER_FACT.Order Channel} = 'STORE') THEN 'Retail' ELSE 'Other' END END");
  const st = summary.filters.find((f) => f.scope === 'visual' && f.field === 'ORDER_FACT.Order Status');
  assert.equal(st.condition, "${ORDER_FACT.Order Status} NOT IN ('cancelled')");
  // ATA's placeholders (parameters, window / LOD / rank functions, edit_distance) + unique_count_if
  // (ATA: COUNTROWS(FILTER(DISTINCT(SELECTCOLUMNS(...))))), which summary/daxlower.mjs doesn't lower yet
  assert.deepEqual(unresolved(summary).map((x) => x.name).sort(),
    ['Big Order', 'Edit Dist', 'Region Share', 'Revenue 3mo Avg', 'Revenue Local', 'Revenue Rank', 'Running Revenue']);
  assert.equal(summary.tables.length, 7);
  assert.equal(summary.pages.flatMap((p) => p.visuals).length, 17);
  roundTrip(summary);
});

test('ThoughtSpot e2e-sales (sources.json): fully lowered', async () => {
  const sources = JSON.parse(fs.readFileSync(FX('e2e-sales', 'sources.json'), 'utf8'));
  const { summary } = await thoughtspotToSummary(FX('e2e-sales'), { sources });
  assert.equal(summary.source.object_name, 'E2E Sales');
  assert.equal(metric(summary, 'Avg Ticket').formula, 'CASE WHEN ((COUNT(${ORDERS.Order ID}) IS NULL) OR (COUNT(${ORDERS.Order ID}) = 0)) THEN 0 ELSE (SUM(${ORDERS.Amount}) / COUNT(${ORDERS.Order ID})) END');
  assert.equal(metric(summary, 'Total Margin').source_expression, 'sum([ORDERS::AMOUNT] - [ORDERS::COST])');
  assert.equal(field(summary, 'ORDERS', 'Band').source_expression, 'if ( [ORDERS::AMOUNT] >= 100 ) then "High" else if ( [ORDERS::AMOUNT] in { 40 , 60 } ) then "Mid" else "Low"');
  assert.deepEqual(unresolved(summary), []);
  roundTrip(summary);
});

test('a join on two columns stays two column pairs, and every target builds it', async () => {
  const { summary } = await thoughtspotToSummary(FX('complex-retail'), { sources: SF });
  const rel = summary.relationships.find((r) => [r.to].flat()[0] === 'STORE_DIM.STORE_KEY');
  assert.deepEqual(rel.from, ['ORDER_FACT.ORDER_STORE_KEY', 'ORDER_FACT.Region Code']);
  assert.deepEqual(rel.to, ['STORE_DIM.STORE_KEY', 'STORE_DIM.REGION_CODE']);
  // the hidden concatenated keys ATA's converter needed for Power BI are gone from the summary
  assert.ok(!summary.calculated_fields.some((f) => / key$/.test(f.name)));
  const id = `rel:${rel.from}->${rel.to}`;
  const built = async (tool, fn) => (await import(`../write/${tool}/build.mjs`))[fn](summary, { name: 'Retail' });
  for (const [tool, fn] of [['powerbi', 'summaryToPowerBi'], ['tableau', 'summaryToTableau'], ['omni', 'summaryToOmni'], ['streamlit', 'summaryToStreamlit'], ['quicksight', 'summaryToQuickSight']]) {
    const { res, items } = await built(tool, fn);
    assert.equal(items.find((i) => i.id === id)?.status, 'built', tool);
    const text = Object.values(res.files).join('\n');
    if (tool === 'tableau') assert.match(text, /<expression op='AND'>\s*<expression op='='>\s*<expression op='\[ORDER_STORE_KEY\]' \/>/);
    if (tool === 'omni') assert.match(text, /order_store_key\} = \$\{store_dim\.store_key\} AND \$\{order_fact\.region_code\} = \$\{store_dim\.region_code\}/);
    if (tool === 'powerbi') assert.ok(res.files && /STORE_DIM key/.test(text) && /& \\?"\|\\?" &/.test(text));
  }
});
