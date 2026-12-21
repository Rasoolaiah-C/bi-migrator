// node --test engine/tests/frontend-domo-direct.test.mjs
// The direct Domo reader (read/domo/direct): cards / pages / Beast Modes / DataSets -> neutral summary, no Power BI
// model. Fixtures: test-data/domo/converter (copies of ATA's) and test-data/domo/direct/ops-review (raw card definitions,
// page stacks with a layout, no DataSet schema, a CSV landing, windows, nested FIXED, slicers ...).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { domoDirectToSummary } from '../read/domo/direct/index.mjs';
import { parseBeast, isAggregate, lowerRow, lowerMetric } from '../read/domo/direct/beast.mjs';
import { domoToSummary } from '../read/domo/via-powerbi/index.mjs';
import { validateSummary } from '../summary/validate.mjs';
import { Residue, render, tidy } from '../summary/neutral.mjs';
import { metric, field } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = (...p) => testData('domo', 'converter', ...p);
const DX = (...p) => testData('domo', 'direct', ...p);
const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const SF = { '*': { class: 'snowflake', server: 'acct', warehouse: 'WH', dbname: 'ANALYTICS', schema: 'PUBLIC' } };
const FIXTURES = [
  ['beast-mode-matrix', FX('beast-mode-matrix'), SF],
  ['e2e-sales', FX('e2e-sales'), json(FX('e2e-sales', 'sources.json'))],
  ['beast-mode-matrix (no sources)', FX('beast-mode-matrix'), {}],
  ['ops-review', DX('ops-review'), json(DX('ops-review', 'sources.json'))],
];
const BACKENDS = [['powerbi', 'summaryToPowerBi'], ['tableau', 'summaryToTableau'], ['quicksight', 'summaryToQuickSight'], ['streamlit', 'summaryToStreamlit'], ['omni', 'summaryToOmni']];
const items = (s) => [...s.metrics, ...s.calculated_fields];
const count = (s, c) => items(s).filter((x) => x.confidence === c).length;
const visuals = (s) => s.pages.flatMap((p) => p.visuals);
const byTitle = (s, t) => visuals(s).find((v) => v.title === t);
const T = 'Synthetic Beast Mode Matrix';

for (const [name, input, sources] of FIXTURES) {
  test(`domo-direct ${name}: valid summary, no DAX in it, every backend builds it, no more unresolved than the ATA route`, async () => {
    const { summary, residue } = await domoDirectToSummary(input, { sources });
    const check = validateSummary(summary);
    assert.deepEqual(check.errors, [], check.errors.slice(0, 5).join(' | '));
    assert.equal(summary.source.tool, 'domo');
    assert.equal(summary.source.object_type, 'page');
    // nothing passed through Power BI: Beast Mode / card text only, no DAX anywhere
    assert.ok(items(summary).every((x) => ['beast mode', 'domo card'].includes(x.source_language)), 'source languages');
    assert.doesNotMatch(JSON.stringify(summary), /CALCULATE\(|SUMX\(|DIVIDE\(|BLANK\(\)|ISBLANK\(|DISTINCTCOUNT|ALLSELECTED\(|'[A-Za-z _]+'\[/);
    for (const x of items(summary).filter((i) => i.confidence === 'unresolved')) {
      assert.ok(residue.some((r) => r.id === x.id), `${x.name} is in the residue`);
      assert.ok(summary.gaps.some((g) => g.item === x.id), `${x.name} has a gap`);
    }
    for (const r of residue) assert.ok(summary.gaps.some((g) => g.item === r.id), `residue ${r.name} has a gap`);
    for (const x of items(summary).filter((i) => i.confidence === 'interpreted')) assert.ok(x.notes, `${x.name} says why it is interpreted`);
    for (const [tool, fn] of BACKENDS) {
      const { res, items: built } = (await import(`../write/${tool}/build.mjs`))[fn](summary, { name: summary.source.object_name });
      assert.ok(Object.keys(res.files).length, `${tool} wrote files`);
      for (const m of summary.metrics) assert.ok(built.some((i) => i.id === m.id), `${tool} lists metric ${m.name}`);
    }
    const ata = (await domoToSummary(input, { sources })).summary;
    assert.ok(count(summary, 'unresolved') <= count(ata, 'unresolved'), `unresolved ${count(summary, 'unresolved')} vs ATA ${count(ata, 'unresolved')}`);
  });
}

test('domo-direct beast-mode-matrix: FIXED forms -> grain, windows -> window, MySQL functions exact, the rest residue', async () => {
  const { summary: s, residue } = await domoDirectToSummary(FX('beast-mode-matrix'), { sources: SF });
  const c = (x) => `${T}.${x}`;
  assert.deepEqual(metric(s, 'Fixed By Region').grain, { type: 'fixed', dimensions: [c('Region')], keep_selections: true });
  assert.deepEqual(metric(s, 'Fixed Total').grain, { type: 'fixed', dimensions: [], keep_selections: true });
  assert.deepEqual(metric(s, 'Fixed Filter None').grain, { type: 'fixed', dimensions: [c('Region')], ignore_filters_on: ['*'] });
  assert.deepEqual(metric(s, 'Fixed Filter Deny').grain, { type: 'fixed', dimensions: [c('Region')], keep_selections: true, ignore_filters_on: [c('State')] });
  const allow = metric(s, 'Fixed Filter Allow');
  assert.equal(allow.confidence, 'interpreted');
  assert.ok(!allow.grain.ignore_filters_on.includes(c('Category')) && allow.grain.ignore_filters_on.includes(c('State')));
  assert.deepEqual(metric(s, 'Fixed Remove Category').grain, { type: 'exclude', dimensions: [c('Category')] });
  assert.deepEqual(metric(s, 'Fixed Add City').grain, { type: 'include', dimensions: [c('City')], aggregate: 'max' });
  assert.equal(metric(s, 'Fixed Add City').formula, `SUM(\${${c('Sales')}})`);
  // FIXED inside a larger formula -> a hidden helper metric
  assert.equal(metric(s, 'Fixed Percent Total').formula, `100 * (SUM(\${${c('Sales')}}) / \${metric:Fixed Percent Total (part 1)})`);
  assert.ok(metric(s, 'Fixed Percent Total (part 1)').hidden);
  assert.deepEqual(metric(s, 'Window Running Sum').window, { type: 'running_total', order_by: [c('Date')], partition_by: [] });
  assert.deepEqual(metric(s, 'Window Lag').window, { type: 'lookup', offset: -1, order_by: [c('Date')], partition_by: [] });
  assert.deepEqual(metric(s, 'Window Lead').window.offset, 1);
  assert.deepEqual(metric(s, 'Window Rank').window, { type: 'rank', order_by: [c('Region')], partition_by: [], direction: 'desc' });
  assert.equal(field(s, T, 'Date Dayofweek').formula, `DAYOFWEEK(\${${c('Date')}}) + 1`);
  assert.equal(field(s, T, 'Date Weekday Legacy').formula, `MOD((DAYOFWEEK(\${${c('Date')}}) + 6), 7)`);
  assert.equal(field(s, T, 'Aggregate Floor').formula, `FLOOR(\${${c('Value')}})`);
  assert.equal(field(s, T, 'Date Datediff').formula, `DATEDIFF('day', \${${c('Start_Date')}}, \${${c('End_Date')}})`);
  assert.equal(field(s, T, 'Logic Like Single').formula, `CASE WHEN (LOWER(\${${c('Text_Value')}}) LIKE LOWER('_eta%')) THEN 'Match' ELSE 'Other' END`);
  assert.match(field(s, T, 'Date Str To Date').formula, /SPLIT_PART/);
  assert.equal(field(s, T, 'Comment Dash Case').formula, field(s, T, 'Date Curdate Case').formula);
  assert.equal(metric(s, 'Aggregate Approx Count Distinct').confidence, 'interpreted');
  // only what has no neutral form is left (ATA's route leaves 8)
  assert.deepEqual(items(s).filter((x) => x.confidence === 'unresolved').map((x) => x.name).sort(), ['Aggregate Sum Distinct', 'Unsupported Convert Tz', 'Window Ntile']);
  assert.equal(residue.length, 3);
  // blocked Beast Modes and the dataset map are read too
  assert.ok(s.gaps.some((g) => /Window Percent Rank/.test(g.english) && /blocked/.test(g.english)));
  assert.deepEqual([s.tables[0].physical.database, s.tables[0].physical.schema, s.tables[0].physical.table], ['CORPUS', 'DOMO', 'BEAST_MODE_MATRIX']);
  // NOT_EQUALS (the "operator" key) excludes
  const f = s.filters.find((x) => x.field === c('State'));
  assert.equal(f.condition, `\${${c('State')}} <> 'CA'`);
  assert.equal(f.exclude, true);
  // the unresolved field still shows on its card
  assert.ok(byTitle(s, '_TEMP BM 36 Unsupported Convert Tz').fields.values.includes(c('Unsupported Convert Tz')));
});

test('domo-direct e2e-sales: aggregate Beast Mode -> metric, row Beast Mode -> field, cards -> visuals on the grid', async () => {
  const { summary: s } = await domoDirectToSummary(FX('e2e-sales'), { sources: json(FX('e2e-sales', 'sources.json')) });
  assert.equal(s.source.object_name, 'E2E Sales');
  assert.equal(metric(s, 'Margin Pct').formula, 'CASE WHEN (SUM(${Sales.amount}) = 0) THEN 0 ELSE (SUM(${Sales.profit}) / SUM(${Sales.amount})) END');
  assert.equal(field(s, 'Sales', 'Days Open').formula, "DATEDIFF('day', ${Sales.created_at}, ${Sales.closed_at})");
  assert.equal(field(s, 'Sales', 'Days Open').source_expression, 'DATEDIFF(`closed_at`, `created_at`)');
  assert.equal(field(s, 'Sales', 'created_at (Month)').formula, "DATE_TRUNC('month', ${Sales.created_at})");
  assert.equal(metric(s, 'Distinct Amounts').formula, 'COUNT_DISTINCT(${Sales.amount})');
  assert.equal(byTitle(s, 'Total Amount').kind, 'kpi');
  assert.deepEqual(byTitle(s, 'By Region').fields, { x: ['Sales.region'], y: ['metric:Amount'], color: ['Sales.channel'] });
  assert.deepEqual(byTitle(s, 'By Region').position, { col: 3, row: 0, width: 9, height: 8 });
  assert.equal(s.filters[0].condition, "${Sales.channel} <> 'phone'");
  assert.deepEqual(s.tables[0].physical.load[0].relation, { kind: 'table', database: 'e2e', schema: 'main', table: 'sales' });
  assert.equal(count(s, 'unresolved'), 0);
  assert.equal(s.parity_checks.length, 4);
});

test('domo-direct ops-review: raw definitions, page stacks, CSV, inferred schema, windows, slicers, top N, gaps', async () => {
  const { summary: s, residue } = await domoDirectToSummary(DX('ops-review'), { sources: json(DX('ops-review', 'sources.json')) });
  const D = 'DataSet ds-orders';
  assert.deepEqual(s.pages.map((p) => p.name), ['Ops Review', 'Other cards']);
  assert.ok(s.gaps.some((g) => g.item === `table:${D}` && /no schema/.test(g.english)));
  assert.deepEqual(s.tables[0].physical.load[0], { kind: 'file', data_source: 'ds-1', relation: { kind: 'table', table: 'orders.csv' } });
  // stacks layout (60 wide) -> 12 columns
  assert.deepEqual(byTitle(s, 'Weekly Revenue').position, { col: 0, row: 0, width: 6, height: 5 });
  assert.deepEqual(byTitle(s, 'Running Revenue').position.width, 12);
  // Sunday weeks, card formula with a nested FIXED
  assert.equal(field(s, D, 'order_date (Week)').formula, `DATEADD('day', (-DAYOFWEEK(\${${D}.order_date})), DATE_TRUNC('day', \${${D}.order_date}))`);
  assert.equal(metric(s, 'Rev Share').formula, `(100 * SUM(\${${D}.revenue})) / \${metric:Rev Share (part 1)}`);
  assert.equal(field(s, D, 'Price Band').formula, `CASE WHEN (COALESCE(\${${D}.discount}, 0) > 0.1) THEN 'Discounted' ELSE 'Full price' END`);
  assert.equal(field(s, D, 'Order Month').formula, `CONCAT(CAST(YEAR(\${${D}.order_date}) AS TEXT), '-', RIGHT(CONCAT('0', CAST(MONTH(\${${D}.order_date}) AS TEXT)), 2))`);
  assert.deepEqual(metric(s, 'Total Revenue All').grain, { type: 'fixed', dimensions: [], keep_selections: true });
  assert.deepEqual(metric(s, 'Revenue Rank').window, { type: 'dense_rank', order_by: [`${D}.order_date (Month)`], partition_by: [], direction: 'desc' });
  // summary number -> KPI, slicer -> page filter control, sort + limit -> top N, pattern / between filters
  assert.equal(byTitle(s, 'Total Revenue').kind, 'kpi');
  assert.ok(s.filters.some((f) => f.scope === 'page' && f.field === `${D}.region` && f.control.kind === 'multi_select'));
  assert.ok(visuals(s).some((v) => v.kind === 'filter_control'));
  assert.deepEqual(byTitle(s, 'Top Regions').top_n, { n: 5, by: 'metric:Region Revenue', field: `${D}.region` });
  const conds = s.filters.filter((f) => f.scope === 'visual').map((f) => f.condition);
  assert.ok(conds.includes(`\${${D}.qty} > 5`));
  assert.ok(conds.includes(`LOWER(\${${D}.region}) LIKE LOWER('%west%')`));
  assert.ok(conds.includes(`(\${${D}.order_date} >= CAST('2024-01-01' AS DATE)) AND (\${${D}.order_date} <= CAST('2024-12-31' AS DATE))`));
  assert.equal(byTitle(s, 'Notes').kind, 'text');
  assert.equal(byTitle(s, 'Revenue Flow').kind, 'table');
  assert.equal(s.interactions[0].kind, 'drill_down');
  for (const re of [/date range \(LAST_N_DAYS\)/, /conditional formatting/, /card 299 isn't in the export/, /badge_sankey/]) assert.ok(s.gaps.some((g) => re.test(g.english)), String(re));
  assert.deepEqual(residue.map((r) => r.name).sort(), ['Bad TZ', 'Pipe Concat']);
});

test('domo-direct: extract items are tied to summary items or listed as gaps', async () => {
  const extract = { tables: [{ id: 'ds-sales', name: 'Sales' }], calculations: [{ id: 'calc-1', name: 'Margin Pct' }, { id: 'calc-x', name: 'Gone' }], pages: [{ id: 'p1', name: 'E2E Sales', visuals: [{ id: 'zz', title: 'Nowhere' }] }] };
  const { summary: s } = await domoDirectToSummary(FX('e2e-sales'), { sources: json(FX('e2e-sales', 'sources.json')), extract });
  assert.ok(s.gaps.some((g) => g.item === 'calc-x'));
  assert.ok(s.gaps.some((g) => g.item === 'zz'));
  assert.ok(!s.gaps.some((g) => ['ds-sales', 'calc-1', 'p1'].includes(g.item)));
  assert.deepEqual(validateSummary(s).errors, []);
});

test('domo-direct beast.mjs: parsing and lowering units', () => {
  const cols = { amount: 'number', d: 'date', r: 'text' };
  const env = { ref: (n) => { if (!cols[n]) throw new Residue(`no ${n}`); return { kind: 'col', ref: `T.${n}`, type: cols[n] }; }, columns: () => Object.keys(cols).map((c) => `T.${c}`), helper: () => 'H', cardDims: () => [] };
  const row = (sql) => tidy(render(lowerRow(parseBeast(sql), env).ast));
  assert.equal(row("IF(`amount` > 1, 'a', 'b')"), "CASE WHEN (${T.amount} > 1) THEN 'a' ELSE 'b' END");
  assert.equal(row('DATE_SUB(`d`, INTERVAL 2 WEEK)'), "DATEADD('week', -2, ${T.d})");
  assert.equal(row('/* x */ LAST_DAY(`d`) # y'), "DATEADD('day', -1, DATEADD('month', 1, DATE_TRUNC('month', ${T.d})))");
  assert.throws(() => row("`r` || 'x'"), Residue);
  assert.throws(() => row('SUM(`amount`)'), Residue);
  assert.throws(() => row("DATE_FORMAT(`d`, '%j')"), Residue);
  const w = parseBeast('LAG(SUM(`amount`), 2) OVER (PARTITION BY `r` ORDER BY `d`)');
  assert.equal(w.kind, 'window');
  assert.ok(isAggregate(w));
  assert.deepEqual(lowerMetric(w, env).window, { type: 'lookup', offset: -2, order_by: ['T.d'], partition_by: ['T.r'] });
  assert.throws(() => parseBeast('1 + SUM(`amount`) OVER ()'), Residue);
  assert.throws(() => lowerMetric(parseBeast('SUM(DISTINCT `amount`)'), env), Residue);
});

test('domo-direct: a folder with no Domo content is an error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bim-domo-direct-'));
  try {
    fs.writeFileSync(path.join(dir, 'x.json'), '{"hello": 1}');
    await assert.rejects(() => domoDirectToSummary(dir), /no Domo cards/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
