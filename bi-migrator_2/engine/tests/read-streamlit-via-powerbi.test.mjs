// node --test engine/tests/read-streamlit-via-powerbi.test.mjs
// Streamlit through ATA's streamlit-to-powerbi converter (read/streamlit/via-powerbi; the Python is read statically,
// never run). Fixtures are copies of ATA's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { streamlitToSummary, locateApp } from '../read/streamlit/via-powerbi/index.mjs';
import { roundTrip, metric, field, unresolved } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = (...p) => testData('streamlit', 'converter', ...p);
const SF = { '*': { class: 'snowflake', server: 'acct', warehouse: 'WH', dbname: 'DEMO_DB' } };

test('Streamlit complex-retail: pandas ratios keep their Python, multipage app, row filter stays a gap', async () => {
  const { summary } = await streamlitToSummary(FX('complex-retail'), { sources: SF });
  assert.equal(summary.source.tool, 'streamlit');
  assert.equal(summary.source.object_type, 'app');
  const m = metric(summary, 'Sum of NET_REVENUE / Distinct count of ORDER_ID');
  assert.equal(m.source_language, 'python');
  assert.match(m.source_expression, /df\["NET_REVENUE"\]\.sum\(\)/);
  assert.equal(m.formula, '${metric:Sum of NET_REVENUE} / ${metric:Distinct count of ORDER_ID}');
  assert.equal(field(summary, 'orders', 'ORDER_DATE (W)').formula, "DATE_TRUNC('week', ${orders.ORDER_DATE})");
  assert.equal(summary.pages.length, 2);
  assert.ok(summary.gaps.some((g) => /row filter df = df\[df\["IS_BIG"\]\]/.test(g.english)));
  assert.deepEqual(unresolved(summary).map((x) => x.name), []);
  roundTrip(summary);
});

test('Streamlit e2e-app: the entry script or an upload folder holding the app are accepted too', async () => {
  const sources = JSON.parse(fs.readFileSync(FX('e2e-app', 'sources.json'), 'utf8'));
  const { summary } = await streamlitToSummary(FX('e2e-app', 'streamlit_app.py'), { sources });
  assert.equal(summary.source.object_name, 'E2E Sales');
  assert.equal(metric(summary, 'Distinct count of order_id').formula, 'COUNT_DISTINCT(${orders.order_id})');
  assert.equal(field(summary, 'orders', 'month').formula, 'DATE(YEAR(${orders.created_at}), MONTH(${orders.created_at}), 1)');
  assert.deepEqual(unresolved(summary).map((x) => x.name), []);
  roundTrip(summary);
  assert.equal(locateApp(FX()).dir, FX('complex-retail')); // shallowest folder with an entry script
});
