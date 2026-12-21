// node --test "engine/tests/*.test.mjs"
// The direct MicroStrategy reader (read/microstrategy/direct): export -> expression trees -> neutral summary,
// no Power BI model. Fixtures: test-data/microstrategy/converter (bundle, e2e-sales: copies of ATA's) and
// test-data/microstrategy/direct (levels, conditionality, OLAP, Apply*, filters, selectors, prompts; reports only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { microstrategyDirectToSummary } from '../read/microstrategy/direct/index.mjs';
import { parseExpr, tokensText, parseLevel } from '../read/microstrategy/direct/expr.mjs';
import { microstrategyToSummary } from '../read/microstrategy/via-powerbi/index.mjs';
import { validateSummary } from '../summary/validate.mjs';
import { metric, field } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = (...p) => testData('microstrategy', 'converter', ...p);
const DX = (...p) => testData('microstrategy', 'direct', ...p);
const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const SF = { '*': { class: 'snowflake', server: 'acct', warehouse: 'WH', dbname: 'DEMO_DB' } };
const FIXTURES = [
  ['bundle', FX('bundle.json'), SF],
  ['e2e-sales', FX('e2e-sales'), json(FX('e2e-sales', 'sources.json'))],
  ['bundle (no sources)', FX('bundle.json'), {}],
  ['levels-filters', DX('levels-filters'), json(DX('levels-filters', 'sources.json'))],
  ['reports-only', DX('reports-only'), json(DX('reports-only', 'sources.json'))],
];
const BACKENDS = [['powerbi', 'summaryToPowerBi'], ['tableau', 'summaryToTableau'], ['quicksight', 'summaryToQuickSight'], ['streamlit', 'summaryToStreamlit'], ['omni', 'summaryToOmni']];
const count = (s, c) => [...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === c).length;
const visuals = (s) => s.pages.flatMap((p) => p.visuals);
const byTitle = (s, t) => visuals(s).find((v) => v.title === t);

for (const [name, input, sources] of FIXTURES) {
  test(`microstrategy-direct ${name}: valid summary, no DAX in it, every backend builds it, no more unresolved than the ATA route`, async () => {
    const { summary, residue } = await microstrategyDirectToSummary(input, { sources });
    const check = validateSummary(summary);
    assert.deepEqual(check.errors, [], check.errors.slice(0, 5).join(' | '));
    assert.equal(summary.source.tool, 'microstrategy');
    assert.ok([...summary.metrics, ...summary.calculated_fields].every((x) => x.source_language === 'microstrategy'));
    assert.doesNotMatch(JSON.stringify(summary), /CALCULATE\(|SUMX\(|DIVIDE\(|BLANK\(\)|ISBLANK\(|DISTINCTCOUNT|COUNTROWS\(|'[A-Z_]+'\[/);
    for (const x of [...summary.metrics, ...summary.calculated_fields].filter((i) => i.confidence === 'unresolved')) {
      assert.ok(residue.some((r) => r.id === x.id), `${x.name} is in the residue`);
      assert.ok(summary.gaps.some((g) => g.item === x.id), `${x.name} has a gap`);
    }
    for (const r of residue) assert.ok(summary.gaps.some((g) => g.item === r.id), `residue ${r.name} has a gap`);
    for (const x of [...summary.metrics, ...summary.calculated_fields].filter((i) => i.confidence === 'interpreted')) assert.ok(x.notes, `${x.name} says why it is interpreted`);
    for (const [tool, fn] of BACKENDS) {
      const { res, items } = (await import(`../write/${tool}/build.mjs`))[fn](summary, { name: summary.source.object_name });
      assert.ok(Object.keys(res.files).length, `${tool} wrote files`);
      for (const m of summary.metrics) assert.ok(items.some((i) => i.id === m.id), `${tool} lists metric ${m.name}`);
    }
    const ata = (await microstrategyToSummary(input, { sources })).summary;
    assert.ok(count(summary, 'unresolved') <= count(ata, 'unresolved'), `unresolved ${count(summary, 'unresolved')} vs ATA ${count(ata, 'unresolved')}`);
  });
}

test('microstrategy-direct bundle: tables, joins from the tables\' attribute lists, metrics, chapters -> pages, filters and selectors', async () => {
  const { summary: s } = await microstrategyDirectToSummary(FX('bundle.json'), { sources: SF });
  assert.equal(s.source.object_type, 'dossier');
  assert.equal(s.source.object_name, 'Orders Performance Overview');
  assert.equal(metric(s, 'Units Sold').formula, 'SUM(${ORDER_FACT.QUANTITY_ORDERED})');
  assert.equal(metric(s, 'Order Count').formula, 'COUNT_DISTINCT(${ORDER_FACT.ORDER_ID})');
  const pm = metric(s, 'Profit Margin Pct');
  assert.equal(pm.formula, '${metric:Total Gross Profit} / ${metric:Total Net Revenue}');
  assert.equal(pm.source_expression, '{Total Gross Profit} / {Total Net Revenue}');
  assert.deepEqual(s.relationships.map((r) => `${r.from} -> ${r.to}`).sort(), ['ORDER_FACT.ORDER_DATE_KEY -> DATE_DIM.DATE_KEY', 'ORDER_FACT.ORDER_STORE_KEY -> STORE_DIM.STORE_KEY', 'ORDER_FACT.PRODUCT_KEY -> PRODUCT_DIM.PRODUCT_KEY']);
  assert.ok(s.relationships.every((r) => r.join === 'inner' && r.cardinality === 'many_to_one'));
  // Month shows its report display form (DESC: MONTH_NAME), named after the attribute
  const month = s.tables.find((t) => t.name === 'DATE_DIM').columns.find((c) => c.name === 'Month');
  assert.equal(month.physical_name, 'MONTH_NAME');
  assert.equal(s.tables.find((t) => t.name === 'ORDER_FACT').physical.schema, 'DEMO');
  assert.deepEqual(s.pages.map((p) => p.name), ['Revenue by Region and Category', 'Monthly Revenue Trend', 'Channel Performance']);
  assert.equal(s.filters.find((f) => f.field === 'STORE_DIM.Region').scope, 'page');
  const year = s.filters.find((f) => f.field === 'DATE_DIM.Year');
  assert.equal(year.scope, 'visual');
  assert.deepEqual(year.applies_to, [byTitle(s, 'Monthly Revenue Trend').id]);
  assert.ok(s.gaps.some((g) => /Panel Selector 1/.test(g.english)));
  assert.equal(s.parity_checks.length, 3);
  assert.equal(count(s, 'unresolved'), 0);
});

test('microstrategy-direct levels-filters: level -> grain, conditionality -> metric filters, OLAP -> window, Apply* -> residue', async () => {
  const { summary: s, residue } = await microstrategyDirectToSummary(DX('levels-filters'), { sources: json(DX('levels-filters', 'sources.json')) });
  assert.deepEqual(metric(s, 'Region Total').grain, { type: 'exclude', dimensions: ['STORE_DIM.Region'] });
  assert.deepEqual(metric(s, 'Level by dimty').grain, { type: 'exclude', dimensions: ['STORE_DIM.Region'] });
  assert.equal(metric(s, 'Level by dimty').confidence, 'exact');
  assert.deepEqual(metric(s, 'Category Revenue').grain, { type: 'fixed', dimensions: ['PRODUCT_DIM.Category'], keep_selections: true });
  assert.deepEqual(metric(s, 'Grand Total').grain, { type: 'fixed', dimensions: [], keep_selections: true });
  assert.deepEqual(metric(s, 'Ignore Category').grain.ignore_filters_on, ['PRODUCT_DIM.Category']);
  // a level on part of a metric -> a hidden helper metric
  assert.equal(metric(s, 'Share of Region').formula, 'SUM(${ORDER_FACT.NET_REVENUE}) / ${metric:Share of Region (part 1)}');
  assert.deepEqual(metric(s, 'Share of Region (part 1)').grain, { type: 'exclude', dimensions: ['STORE_DIM.Store'] });
  assert.ok(metric(s, 'Share of Region (part 1)').hidden);
  // conditionality: text <[Filter]> and the structured conditionality.filter
  assert.deepEqual(metric(s, 'Online Revenue').filters, ["${ORDER_FACT.Channel} = 'ONLINE'"]);
  assert.deepEqual(metric(s, 'East Revenue').filters, ["${STORE_DIM.Region} IN ('East', 'Northeast')"]);
  assert.deepEqual(metric(s, 'East Revenue').grain, { type: 'view', ignore_filters_on: ['STORE_DIM.Region'] });
  // OLAP
  assert.deepEqual(metric(s, 'Running Revenue').window, { type: 'running_total', order_by: ['STORE_DIM.Region'], partition_by: [] });
  assert.equal(metric(s, 'Revenue Rank').window.direction, 'desc');
  // attributes in aggregates are read on the fact table; facts and forms with expressions -> calculated fields
  assert.equal(metric(s, 'Store Count').formula, 'COUNT_DISTINCT(${ORDER_FACT.ORDER_STORE_KEY})');
  assert.equal(field(s, 'ORDER_FACT', 'Margin').formula, '${ORDER_FACT.NET_REVENUE} - ${ORDER_FACT.COST}');
  assert.equal(metric(s, 'Gross Margin').formula, 'SUM(${ORDER_FACT.Margin})');
  assert.equal(field(s, 'STORE_DIM', 'Store Label').formula, "(${STORE_DIM.Store} || ' - ') || ${STORE_DIM.Region}");
  assert.equal(metric(s, 'Safe Ratio').formula, 'CASE WHEN (SUM(${ORDER_FACT.QTY}) = 0) THEN 0 ELSE (COALESCE(SUM(${ORDER_FACT.NET_REVENUE}), 0) / SUM(${ORDER_FACT.QTY})) END');
  assert.equal(metric(s, 'Big Order Revenue').formula, 'SUM(CASE WHEN (${ORDER_FACT.NET_REVENUE} > 100) THEN ${ORDER_FACT.NET_REVENUE} ELSE 0 END)');
  // no faithful neutral form -> unresolved + gap + residue
  assert.deepEqual(residue.map((r) => r.name).sort(), ['Absolute Region', 'Raw SQL Metric', 'Region Share', 'Store Code']);
  assert.equal(field(s, 'STORE_DIM', 'Store Code').confidence, 'unresolved');
  // report filter on a dataset -> a visual filter; one with a metric qualification -> a gap
  const rf = s.filters.find((f) => /report filter/.test(f.english));
  assert.equal(rf.condition, "${ORDER_FACT.Channel} IN ('ONLINE', 'STORE')");
  assert.deepEqual(rf.applies_to, [byTitle(s, 'Stores').id]);
  assert.ok(s.gaps.some((g) => /metric qualification/.test(g.english)));
  // selectors, visual kinds, prompts
  const sel = s.filters.find((f) => f.field === 'ORDER_FACT.Channel' && f.condition === null);
  assert.equal(sel.control.kind, 'single_select');
  assert.equal(byTitle(s, 'Share Pie').kind, 'donut');
  assert.equal(byTitle(s, 'Network').kind, 'table');
  assert.ok(s.gaps.some((g) => /network visualization/.test(g.english)));
  assert.ok(s.gaps.some((g) => /Metric Picker/.test(g.english) && /metric/.test(g.english)));
  assert.deepEqual(s.parameters.map((p) => [p.name, p.type, p.default, p.allowed]), [['Min Revenue', 'number', 100, { kind: 'range', min: 0, max: 1000 }]]);
  assert.ok(s.gaps.some((g) => g.item === 'prompt:Pick Objects'));
});

test('microstrategy-direct reports-only: each report -> a page, column attributes -> a pivot, filters read from a separate file', async () => {
  const { summary: s } = await microstrategyDirectToSummary(DX('reports-only'), { sources: json(DX('reports-only', 'sources.json')) });
  assert.equal(s.source.object_type, 'report');
  assert.deepEqual(s.pages.map((p) => p.name), ['Regional', 'Stores']);
  assert.deepEqual(byTitle(s, 'Regional').fields, { rows: ['STORE_DIM.Region'], columns: ['PRODUCT_DIM.Category'], values: ['metric:Revenue Total', 'metric:Orders'] });
  assert.deepEqual(metric(s, 'Online Revenue').filters, ["${ORDER_FACT.Channel} = 'ONLINE'"]);
});

test('microstrategy-direct: expression parser (tokens, levels, conditionality, parameters)', () => {
  const { text, hints } = tokensText([
    { type: 'function', value: 'Count' }, { type: 'character', value: '<' }, { type: 'identifier', value: 'Distinct' }, { type: 'function', value: '=' }, { type: 'boolean', value: 'True' }, { type: 'character', value: '>' },
    { type: 'character', value: '(' }, { type: 'object_reference', value: '[Order Id Fact]', target: { subType: 'fact', name: 'Order Id Fact', objectId: 'F' } }, { type: 'character', value: ')' },
    { type: 'character', value: '{' }, { type: 'character', value: '~' }, { type: 'character', value: '}' }, { type: 'end_of_text', value: '' },
  ]);
  assert.equal(hints.get('order id fact').subType, 'fact');
  const t = parseExpr(text);
  assert.equal(t.t, 'lvl'); assert.equal(t.report, true); assert.equal(t.e.fn, 'Count'); assert.equal(t.e.params.distinct, 'True');
  const c = parseExpr('Sum(Revenue) {~+, !Region} <[East]; @1; ->');
  assert.equal(c.t, 'cond'); assert.equal(c.filter, 'East'); assert.deepEqual(c.e.units, [{ name: 'Region', grouping: 'none', filtering: 'none' }]);
  assert.equal(parseExpr('Sum(A) < Sum(B)').op, '<');
  assert.deepEqual(parseLevel('Year*, <|Month+').units, [{ name: 'Year', grouping: 'standard', filtering: 'ignore' }, { name: 'Month', grouping: 'beginning_lookup', filtering: 'standard' }]);
});

test('microstrategy-direct: every extract item is tied to a summary item or listed as a gap', async () => {
  const extract = { tables: [{ id: 'x-t1', name: 'ORDER_FACT' }], calculations: [{ id: 'x-c1', name: 'Units' }, { id: 'x-c2', name: 'Not There', kind: 'metric' }], pages: [{ id: 'x-p1', name: 'Regional', visuals: [{ id: 'x-v1', title: 'Revenue Bars' }] }], filters: [{ id: 'x-f1', name: 'Lost filter' }] };
  const { summary: s } = await microstrategyDirectToSummary(FX('e2e-sales'), { sources: json(FX('e2e-sales', 'sources.json')), extract });
  assert.deepEqual(s.tables.find((t) => t.name === 'ORDER_FACT').source_refs, ['x-t1']);
  assert.deepEqual(metric(s, 'Units').source_refs, ['x-c1']);
  assert.deepEqual(byTitle(s, 'Revenue Bars').source_refs, ['x-v1']);
  assert.ok(s.gaps.some((g) => g.item === 'x-c2'));
  assert.ok(s.gaps.some((g) => g.item === 'x-f1'));
  assert.deepEqual(validateSummary(s).errors, []);
});

test('microstrategy-direct: no export is an error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bim-mstr-direct-'));
  try {
    fs.writeFileSync(path.join(dir, 'x.json'), '{"hello": 1}');
    await assert.rejects(() => microstrategyDirectToSummary(dir), /no MicroStrategy export/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
