// node --test engine/tests/backend-quicksight.test.mjs
// The Amazon QuickSight backend (write/quicksight) over every compiler fixture: each summary is compiled by its
// frontend, then built; the definition must pass QsKit's validator, account for every summary item, and keep every
// visual on one dataset. A few translations are pinned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from '../compile.mjs';
import { summaryToQuickSight } from '../write/quicksight/build.mjs';
import { testData, converterTools } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bim-qs-'));

// every fixture input, as the sweep runs them: test-data/<tool>/converter/<input> (+ a sources.json next to it)
const inputs = converterTools().flatMap((tool) => fs.readdirSync(testData(tool, 'converter'))
  .filter((n) => n !== 'sources.json' && !n.endsWith('.csv'))
  .map((n) => {
    const app = testData(tool, 'converter', n);
    const src = [path.join(app, 'sources.json'), testData(tool, 'converter', 'sources.json')].find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
    return { tool, name: n, app, sources: src };
  }));

const summaries = new Map();
async function summaryOf(x) {
  const key = `${x.tool}/${x.name}`;
  if (!summaries.has(key)) {
    const run = path.join(tmp, `${x.tool}-${x.name.replace(/\W+/g, '_')}`);
    const err = console.error; console.error = () => {};
    try { await compile({ from: x.tool, to: 'quicksight', stage: 'summary', app: x.app, run, sources: x.sources, llm: 'off', 'write-extract': true }); } finally { console.error = err; }
    summaries.set(key, JSON.parse(fs.readFileSync(path.join(run, '02-summary', 'bi-summary.json'), 'utf8')));
  }
  return summaries.get(key);
}
const ids = (s) => [...s.tables, ...s.calculated_fields, ...s.metrics, ...(s.parameters || []), ...(s.filters || []), ...(s.security || []).map((r) => ({ id: r.id || 'security' })), ...s.pages.flatMap((p) => p.visuals)].map((x) => x.id);
const expr = (out, s, name) => out.items.find((i) => i.id === s.metrics.find((m) => m.name === name)?.id)?.target_expression;
const byName = (x) => inputs.find((i) => `${i.tool}/${i.name}` === x);

for (const x of inputs) {
  test(`QuickSight: ${x.tool}/${x.name} builds a valid definition that accounts for every summary item`, async () => {
    const s = await summaryOf(x);
    const { res, items } = summaryToQuickSight(s, { name: s.source.object_name });
    assert.deepEqual(res.validationErrors, [], 'QsKit validation');
    for (const [f, c] of Object.entries(res.files)) if (f.endsWith('.json')) assert.doesNotThrow(() => JSON.parse(c), f);
    assert.equal(res.entry, 'quicksight/analysis.json');
    assert.ok(res.files[res.entry]);
    const have = new Set(items.map((i) => i.id));
    assert.deepEqual(ids(s).filter((id) => !have.has(id)), [], 'every summary id is in the items');
    for (const i of items) assert.ok(['built', 'adapted', 'placeholder', 'skipped'].includes(i.status), `${i.id}: ${i.status}`);
    // a QuickSight visual reads one dataset
    const def = JSON.parse(res.files['quicksight/analysis.json']).Definition;
    for (const sh of def.Sheets) for (const v of sh.Visuals || []) {
      const used = new Set(JSON.stringify(v).match(/"DataSetIdentifier":"[^"]*"/g) || []);
      assert.ok(used.size <= 1, `${sh.Name}: a visual mixes datasets ${[...used].join(', ')}`);
    }
    // metrics with a formula are built unless the reason is said
    for (const m of s.metrics.filter((y) => y.formula)) {
      const it = items.find((i) => i.id === m.id);
      if (it.status === 'placeholder') assert.ok(it.note, `${m.name}: placeholder with no reason`);
    }
  });
}

test('QuickSight: metric filters, fixed grain, windows and time intelligence', async () => {
  const pbi = await summaryOf(byName('powerbi/complex-pbip'));
  const p = summaryToQuickSight(pbi, {});
  assert.equal(expr(p, pbi, 'Online Sales'), 'sum(ifelse({Channel} = "Online", {Amount}, NULL))');
  assert.equal(expr(p, pbi, 'Share of Total (part 1)'), 'min(sumOver({Amount}, [], PRE_FILTER))');
  assert.equal(expr(p, pbi, 'Region Rank'), 'denseRank([{Total Sales} DESC])');
  assert.equal(expr(p, pbi, 'Sales LY'), 'periodOverPeriodLastValue({Total Sales}, {Date}, YEAR, 1)');
  assert.match(expr(p, pbi, 'Big Orders'), /^sum\(ifelse\(\{Amount\} >= \$\{BigOrderThreshold\}, \{Row count \(1 per row\)\}, NULL\)\)$/);

  const domo = await summaryOf(byName('domo/beast-mode-matrix'));
  const d = summaryToQuickSight(domo, {});
  assert.equal(expr(d, domo, 'Fixed Filter None'), 'min(sumOver({Sales}, [{Region}], PRE_FILTER))'); // FIXED, ignoring filters
  assert.equal(expr(d, domo, 'Fixed By Region'), 'sum({Sales}, [{Region}])'); // FIXED, keeping selections: level-aware
  assert.equal(expr(d, domo, 'Fixed Total'), 'sumOver(sum({Sales}), [], POST_AGG_FILTER)');
  assert.equal(d.items.find((i) => i.id === domo.metrics.find((m) => m.name === 'Fixed Add City').id).status, 'placeholder'); // INCLUDE has no QuickSight form

  const tb = await summaryOf(byName('tableau/retail-joins.twb'));
  const t = summaryToQuickSight(tb, {});
  assert.equal(expr(t, tb, 'Running Revenue'), 'runningSum(sum({Revenue}), [{Order Date (Year)} ASC])');
  assert.equal(expr(t, tb, 'Revenue Rank'), 'rank([sum({Revenue}) DESC])');
  assert.equal(expr(t, tb, 'Selected Metric'), 'ifelse(${MetricChoice} = "Revenue", sum({Revenue}), sum({Units}))');
});

test('QuickSight: row-level functions, date parts and a dimension aggregated in a fact dataset', async () => {
  const qs = await summaryOf(byName('quicksight/complex-retail'));
  const out = summaryToQuickSight(qs, {});
  const cf = (n) => out.items.find((i) => i.id === qs.calculated_fields.find((c) => c.name === n)?.id)?.target_expression;
  assert.equal(cf('Order Quarter'), "truncDate('Q', {ORDER_DATE})");
  assert.equal(cf('Days To Ship'), "dateDiff(truncDate('DD', {ORDER_DATE}), truncDate('DD', {SHIP_DATE}), 'DD')");
  assert.equal(cf('Customer Label'), 'concat(concat(concat({CUSTOMER_NAME}, " ("), toString({CUSTOMER_KEY})), ")")');
  assert.equal(cf('Channel Group'), 'ifelse(in({ORDER_CHANNEL}, ["ONLINE", "APP"]), "Digital", ({ORDER_CHANNEL} = "STORE"), "Retail", "Other")');

  const lk = await summaryOf(byName('looker/complex-retail'));
  const l = summaryToQuickSight(lk, {});
  // Looker's measure over the explore's rows: products that have orders, each counted once (level-aware min per key)
  const avg = l.items.find((i) => i.id === lk.metrics.find((m) => m.name === 'Avg List Price').id);
  assert.match(avg.target_expression, /^avg\(min\(\{List Price\}, \[\{[^}]+\}\]\)\)$/);
  assert.equal(avg.status, 'adapted');
});

test('QuickSight: connections.json resolved at Pre-check repoints the datasets', async () => {
  const lk = await summaryOf(byName('looker/complex-retail'));
  const ds = lk.data_sources[0].id;
  const conns = { [ds]: { type: 'snowflake', host: 'acme.eu-west-1', database: 'SALES_DW', warehouse: 'BI_WH', complete: true } };
  const { res } = summaryToQuickSight(lk, { connections: conns });
  const needed = JSON.parse(res.files['quicksight/datasources-needed.json']).dataSources;
  assert.ok(needed.length && needed.every((n) => n.server === 'acme.eu-west-1' && n.database === 'SALES_DW'), JSON.stringify(needed));
  // incomplete entries change nothing
  const { res: same } = summaryToQuickSight(lk, { connections: { [ds]: { type: 'snowflake', complete: false, host: 'x' } } });
  assert.ok(JSON.parse(same.files['quicksight/datasources-needed.json']).dataSources.every((n) => n.server !== 'x'));
});

test('QuickSight: compile.mjs --to quicksight writes the build, plan and report', async () => {
  const run = path.join(tmp, 'cli-tableau');
  const err = console.error; console.error = () => {};
  let r;
  try { r = await compile({ from: 'tableau', to: 'quicksight', stage: 'all', app: testData('tableau', 'converter', 'retail-joins.twb'), run, llm: 'off', 'write-extract': true }); } finally { console.error = err; }
  assert.equal(r.code, 0);
  const out = path.join(run, '03-write-quicksight');
  assert.ok(fs.existsSync(path.join(out, 'build', 'quicksight', 'analysis.json')));
  assert.ok(fs.readdirSync(path.join(out, 'build', 'quicksight', 'datasets')).length >= 1);
  const wr = JSON.parse(fs.readFileSync(path.join(out, 'write-report.json'), 'utf8'));
  assert.equal(wr.target, 'quicksight');
  assert.match(fs.readFileSync(path.join(out, 'build-plan.md'), 'utf8'), /→ Amazon QuickSight/);
  assert.equal(r.report.write.entry, path.join(out, 'build', 'quicksight', 'analysis.json'));
});
