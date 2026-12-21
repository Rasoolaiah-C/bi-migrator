// node --test "engine/tests/*.test.mjs"
// The direct Spotfire reader (read/spotfire/direct): manifest + source map -> Spotfire syntax tree -> neutral summary,
// with no Power BI model in between. Fixtures: test-data/spotfire/converter (ATA's) and test-data/spotfire/direct.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spotfireDirectToSummary } from '../read/spotfire/direct/index.mjs';
import { parseExpr, splitAxis } from '../read/spotfire/direct/expr.mjs';
import { spotfireToSummary } from '../read/spotfire/via-powerbi/index.mjs';
import { validateSummary } from '../summary/validate.mjs';
import { summaryToExtract } from '../summary/extract.mjs';
import { metric, field } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = (...p) => testData('spotfire', 'converter', ...p);
const DX = (...p) => testData('spotfire', 'direct', ...p);
const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const SF = { '*': { class: 'snowflake', server: 'acct', warehouse: 'WH', dbname: 'DB' } };
const FIXTURES = [
  ['complex-retail', FX('complex-retail'), SF, true],
  ['e2e-sales', FX('e2e-sales'), json(FX('e2e-sales', 'sources.json')), true],
  ['complex-retail (no sources)', FX('complex-retail'), {}, true],
  ['over-features', DX('over-features'), json(DX('over-features', 'sources.json')), false],
];
const BACKENDS = [['powerbi', 'summaryToPowerBi'], ['tableau', 'summaryToTableau'], ['quicksight', 'summaryToQuickSight'], ['streamlit', 'summaryToStreamlit'], ['omni', 'summaryToOmni']];
const count = (s, c) => [...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === c).length;
// the ATA route drops a calculated column it can't translate (a `calc:` gap, no item): that counts as unresolved too
const ataUnresolved = (s) => count(s, 'unresolved') + s.gaps.filter((g) => /^calc:/.test(g.item) && ![...s.metrics, ...s.calculated_fields].some((x) => `calc:${x.table}.${x.name}` === g.item && x.formula)).length;
const visuals = (s) => s.pages.flatMap((p) => p.visuals);
const byTitle = (s, t) => visuals(s).find((v) => v.title === t);
const ids = (s) => [...s.tables, ...s.calculated_fields, ...s.metrics, ...(s.parameters || []), ...(s.filters || []), ...s.pages.flatMap((p) => p.visuals)].map((x) => x.id);

for (const [name, input, sources, compareAta] of FIXTURES) {
  test(`spotfire-direct ${name}: valid summary, no DAX in it, every backend builds it, no more unresolved than the ATA route`, async () => {
    const { summary, residue } = await spotfireDirectToSummary(input, { sources });
    const check = validateSummary(summary);
    assert.deepEqual(check.errors, [], check.errors.slice(0, 5).join(' | '));
    assert.equal(summary.source.tool, 'spotfire');
    assert.equal(summary.source.object_type, 'analysis');
    assert.ok([...summary.metrics, ...summary.calculated_fields].every((x) => x.source_language === 'spotfire'));
    assert.doesNotMatch(JSON.stringify(summary), /CALCULATE\(|SUMX\(|DIVIDE\(|BLANK\(\)|COUNTROWS\(|ISBLANK|SWITCH\(TRUE|WEEKDAY\(/);
    for (const x of [...summary.metrics, ...summary.calculated_fields].filter((i) => i.confidence === 'unresolved')) {
      assert.ok(residue.some((r) => r.id === x.id), `${x.name} is in the residue`);
      assert.ok(summary.gaps.some((g) => g.item === x.id), `${x.name} has a gap`);
    }
    assert.equal(residue.length, count(summary, 'unresolved'));
    for (const x of [...summary.metrics, ...summary.calculated_fields].filter((i) => i.confidence === 'interpreted')) assert.ok(x.notes, `${x.name} says why it is interpreted`);
    for (const p of summary.pages) assert.ok(summary.parity_checks.some((pc) => p.visuals.some((v) => v.id === pc.source_ref)), `page ${p.name} has a parity check`);
    for (const [tool, fn] of BACKENDS) {
      const { res, items } = (await import(`../write/${tool}/build.mjs`))[fn](summary, { name: summary.source.object_name });
      assert.ok(Object.keys(res.files).length, `${tool} wrote files`);
      const have = new Set(items.map((i) => i.id));
      const missing = ids(summary).filter((i) => !have.has(i));
      assert.deepEqual(missing, [], `${tool}: summary items missing from the build: ${missing.slice(0, 5).join(', ')}`);
    }
    if (compareAta) {
      const ata = (await spotfireToSummary(input, { sources })).summary;
      assert.ok(count(summary, 'unresolved') <= ataUnresolved(ata), `unresolved ${count(summary, 'unresolved')} vs ATA ${ataUnresolved(ata)}`);
      assert.equal(summary.tables.length, ata.tables.length);
      assert.equal(summary.pages.length, ata.pages.length);
    }
  });
}

test('spotfire-direct complex-retail: calculated columns, document property, cross-table metric, visuals, filters, gaps', async () => {
  const { summary: s } = await spotfireDirectToSummary(FX('complex-retail'), { sources: SF });
  assert.equal(s.source.object_name, 'Complex Retail');
  assert.equal(metric(s, 'Sum(Profit) / Sum(Revenue)').formula, 'SUM(${Sales.Profit}) / SUM(${Sales.Revenue})');
  assert.equal(field(s, 'Sales', 'Size Band').formula, "CASE WHEN (${Sales.Revenue} >= 1000) THEN 'Large' WHEN (${Sales.Revenue} >= 100) THEN 'Medium' ELSE 'Small' END");
  assert.equal(field(s, 'Sales', 'Days To Ship').formula, "DATEDIFF('day', ${Sales.Order Date}, ${Sales.Ship Date})");
  assert.equal(field(s, 'Sales', 'Order Month').formula, "DATE_TRUNC('month', ${Sales.Order Date})");
  // ${BigThreshold} (a number property) -> a parameter reference (the ATA route dropped the column)
  assert.equal(field(s, 'Sales', 'Is Big').formula, '${Sales.Revenue} >= ${param:BigThreshold}');
  assert.deepEqual(s.parameters.find((p) => p.name === 'BigThreshold').used_by, ['Is Big']);
  assert.deepEqual(s.parameters.find((p) => p.name === 'Currency').allowed, { kind: 'list', values: ['USD', 'EUR'] });
  // a metric over a related table, through the composite (Region, Order Year) relation the ATA route dropped
  assert.equal(metric(s, 'Sum(Revenue) / Sum(Targets.Target Revenue)').formula, 'SUM(${Sales.Revenue}) / SUM(${Targets.Target Revenue})');
  assert.ok(s.relationships.some((r) => Array.isArray(r.from) && r.from.join() === 'Sales.Region,Sales.Order Year'));
  // the cross-row calculated columns and EditDistance stay unresolved, with no orphan helper metrics
  assert.deepEqual(s.calculated_fields.filter((c) => !c.formula).map((c) => c.name).sort(), ['Levenshtein', 'Prev Revenue', 'Region Share', 'Revenue Rank', 'Running Revenue']);
  assert.ok(!s.metrics.some((m) => /^Region Share/.test(m.name)));
  // visuals: heat map, box plot, filled and point maps, KPI comparison (unresolved), mod -> gap
  assert.deepEqual(byTitle(s, 'Orders heatmap').fields, { x: ['Sales.Channel'], y: ['Sales.Region'], color: ['metric:Row Count (Sales)'] });
  assert.deepEqual(byTitle(s, 'Revenue distribution').fields, { x: ['Sales.Region'], y: ['Sales.Revenue'] });
  assert.equal(byTitle(s, 'Revenue by State').kind, 'map_filled');
  assert.deepEqual(byTitle(s, 'Store points').fields, { x: ['Sales.Longitude'], y: ['Sales.Latitude'], size: ['metric:Sum(Revenue)'] });
  assert.equal(byTitle(s, 'Revenue by Region and Quarter').kind, 'pivot');
  assert.deepEqual(byTitle(s, 'Revenue by Region and Channel').sort, [{ by: 'metric:Sum(Revenue)', direction: 'desc' }]);
  assert.equal(metric(s, 'Sum(Revenue) OVER (PreviousPeriod(Axis.X))').confidence, 'unresolved');
  assert.ok(!byTitle(s, 'Flow'));
  assert.ok(s.gaps.some((g) => g.item === 'visual:mod-sankey'));
  // filters: scheme selections -> report-wide controls with defaults; page panel -> page controls; visual filter -> condition
  const F = (field, scope) => s.filters.find((f) => f.field === field && f.scope === scope);
  assert.deepEqual(F('Sales.Region', 'global').control, { kind: 'multi_select', default: ['West', 'East'] });
  assert.deepEqual(F('Sales.Order Date', 'page').control, { kind: 'date_range', default: { min: '2025-01-01', max: '2025-12-31' } });
  assert.equal(F('Sales.Status', 'visual').condition, "${Sales.Status} NOT IN ('TEST')");
  // automation, bookmarks, security
  for (const item of ['script:refresh', 'datafunction:forecast', 'bookmark:west', 'relation:sales-sales', 'filtering-scheme:exec']) assert.ok(s.gaps.some((g) => g.item === item), item);
  assert.ok(s.gaps.some((g) => g.item === 'security' && g.severity === 'blocker'));
});

test('spotfire-direct e2e-sales: SN() -> COALESCE, All([Axis.X]) -> a share of the visual total, an upload folder holding the export', async () => {
  const upload = fs.mkdtempSync(path.join(os.tmpdir(), 'bim-spotfire-direct-'));
  try {
    fs.cpSync(FX('e2e-sales'), path.join(upload, 'export', 'e2e-sales'), { recursive: true });
    const { summary: s } = await spotfireDirectToSummary(upload, { sources: json(FX('e2e-sales', 'sources.json')), name: 'E2E: Sales' });
    assert.equal(s.source.object_name, 'E2E: Sales');
    assert.equal(metric(s, 'Sum(SN(Revenue, 0))').formula, 'SUM(COALESCE(${Sales.Revenue}, 0))');
    assert.equal(field(s, 'Sales', 'Net').formula, 'COALESCE(${Sales.Revenue}, 0) - COALESCE(${Sales.Cost}, 0)');
    const share = metric(s, 'Sum(Revenue) / Sum(Revenue) OVER (All(Axis.X))');
    const [, total] = /\$\{metric:([^}]+)\}/.exec(share.formula);
    assert.deepEqual([metric(s, total).formula, metric(s, total).grain, metric(s, total).hidden], ['SUM(${Sales.Revenue})', { type: 'fixed', dimensions: [], keep_selections: true }, true]);
    assert.equal(field(s, 'Sales', 'Order Date (year)').formula, 'YEAR(${Sales.Order Date})');
    assert.equal(s.tables.find((t) => t.name === 'Customers').physical.table, 'CUSTOMERS');
    assert.ok(s.review_notes.some((n) => /embedded data/.test(n)));
    assert.equal(s.pages.length, 2);
  } finally { fs.rmSync(upload, { recursive: true, force: true }); }
});

test('spotfire-direct over-features: OVER navigation -> windows and grains, document properties, relations, residue', async () => {
  const { summary: s } = await spotfireDirectToSummary(DX('over-features'), { sources: json(DX('over-features', 'sources.json')) });
  const month = 'Orders.Order Date (month)';
  assert.equal(s.calculated_fields.filter((c) => c.formula === "DATE_TRUNC('month', ${Orders.Order Date})" && c.name !== 'Order Month').length, 1, 'one derived month field for both spellings');
  assert.deepEqual(metric(s, 'Sum(Sales) OVER (AllPrevious(Axis.X))').window, { type: 'running_total', order_by: [month], partition_by: [] });
  const prev = metric(s, 'Sum(Sales) - Sum(Sales) OVER (Previous(Axis.X))');
  const helper = metric(s, /\$\{metric:([^}]+)\}/.exec(prev.formula)[1]);
  assert.deepEqual(helper.window, { type: 'lookup', order_by: [month], partition_by: [], offset: -1 });
  const parent = metric(s, /\$\{metric:([^}]+)\}/.exec(metric(s, 'Sum(Sales) / Sum(Sales) OVER (Parent(Axis.X))').formula)[1]);
  assert.deepEqual(parent.grain, { type: 'fixed', dimensions: ['Orders.Region'], keep_selections: true });
  assert.deepEqual(metric(s, 'Sum(Sales) OVER (Intersect(Axis.Color, AllPrevious(Axis.X)))').window, { type: 'running_total', order_by: [month], partition_by: ['Orders.Category'] });
  assert.deepEqual(metric(s, 'Avg(Sales) OVER (LastPeriods(3, Axis.X))').window, { type: 'moving_average', order_by: [month], partition_by: [], frame: { preceding: 2, following: 0 } });
  // calculated column aggregates: over the whole table / per the OVER columns, before filtering
  const share = field(s, 'Orders', 'Region Share Of Total');
  const [a, b] = [...share.formula.matchAll(/\$\{metric:([^}]+)\}/g)].map((m) => metric(s, m[1]).grain);
  assert.deepEqual([a, b], [{ type: 'fixed', dimensions: ['Orders.Region'] }, { type: 'fixed', dimensions: [] }]);
  assert.equal(field(s, 'Orders', 'Above Target').formula, '${Orders.Sales} > ${param:Target}');
  assert.equal(field(s, 'Orders', 'Order Quarter Text').formula, "'Q' || CAST(QUARTER(${Orders.Order Date}) AS TEXT)");
  assert.equal(field(s, 'Orders', 'Note Head').formula, 'SUBSTR(${Orders.Note}, 1, 3)');
  // no neutral form: text substitution of a string property, AllNext, THEN, a syntax error
  const un = [...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === 'unresolved').map((x) => x.name).sort();
  assert.deepEqual(un, ['Broken', 'Prefixed', 'Sum(Sales) OVER (AllNext(Axis.X))', 'Sum(Sales) THEN Value / Sum(Value) OVER (All(Axis.X))']);
  // relations: OneToMany is turned round; ManyToMany kept as many_to_many; custom SQL from the source map
  assert.ok(s.relationships.some((r) => r.from === 'Orders.Store ID' && r.to === 'Stores.Store ID' && r.cardinality === 'many_to_one'));
  assert.ok(s.relationships.some((r) => r.cardinality === 'many_to_many'));
  assert.match(s.tables.find((t) => t.name === 'Tags').physical.sql, /region_tags/);
  assert.ok(s.gaps.some((g) => g.item === 'table:Upload'));
  // filters and visuals
  assert.deepEqual(s.filters.find((f) => f.scope === 'global').control, { kind: 'single_select', default: ['Tech'] });
  assert.equal(s.filters.find((f) => f.source_ref === 'filter:moving.expr').condition, "(${Orders.Sales} >= 10) AND (${Orders.Region} <> 'Test')");
  assert.match(s.filters.find((f) => f.source_ref === 'filter:thenexpr.date').condition, /CAST\('2025-06-30' AS DATE\)/);
  assert.deepEqual(byTitle(s, 'By store').fields.x, ['Stores.Store Name']);
  assert.ok(s.gaps.some((g) => g.item === 'visual:trellis'));
  assert.equal(byTitle(s, 'Profile').kind, 'table');
  assert.ok(s.gaps.some((g) => g.item === 'visual:parallel'));
});

test('spotfire-direct: every item of a source extract is accounted for', async () => {
  const { summary } = await spotfireDirectToSummary(FX('complex-retail'), { sources: SF });
  const { extract } = summaryToExtract(summary);
  extract.calculations.push({ id: 'calc:not-there', name: 'Ghost', kind: 'row', expression: '[X]', language: 'spotfire' });
  const { summary: s } = await spotfireDirectToSummary(FX('complex-retail'), { sources: SF, extract });
  assert.ok(s.gaps.some((g) => g.item === 'calc:not-there'));
  assert.equal(s.gaps.length, summary.gaps.length + 1);
  assert.deepEqual(validateSummary(s).errors, []);
});

test('spotfire-direct expressions: OVER, [Table].[Col], strings, axis splitting', () => {
  assert.deepEqual(parseExpr('Sum([A]) OVER (Intersect([Axis.Color], Previous([Axis.X])))').t, 'over');
  assert.deepEqual(parseExpr('[T].[C]'), { t: 'col', table: 'T', name: 'C' });
  assert.deepEqual(parseExpr("'it''s'"), { t: 'str', v: "it's" });
  assert.deepEqual(splitAxis('<[A] NEST [B]>').map((p) => p.text), ['[A]', '[B]']);
  assert.deepEqual(splitAxis('Sum([A]), Concatenate("a, b", [C])').map((p) => p.text), ['Sum([A])', 'Concatenate("a, b", [C])']);
  assert.throws(() => parseExpr('Sum([A]'), /expected/);
});

test('spotfire-direct: no manifest is an error', async () => {
  await assert.rejects(() => spotfireDirectToSummary(FX('e2e-sales', 'sources.json')), /no Spotfire manifest/);
});
