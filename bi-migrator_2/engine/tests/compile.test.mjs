// node --test "engine/tests/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { qlikToSummary } from '../read/qlik/direct/index.mjs';
import { summaryToPowerBi } from '../write/powerbi/build.mjs';
import { validateSummary } from '../summary/validate.mjs';
import { resolveResidue } from '../summary/fallback.mjs';
import { compile } from '../compile.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES = testData('qlik', 'samples');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bim-compile-'));
const sample = (n) => path.join(SAMPLES, n);
const metric = (s, name) => s.metrics.find((m) => m.name === name);
const measureDax = (res, name) => res.tmsl.model.tables.flatMap((t) => t.measures || []).find((m) => m.name === name || m.name === `${name} (measure)`)?.expression;
const flat = (d) => (Array.isArray(d) ? d.join('\n') : String(d));

// ------------------------------------------------------------------ lowering rules (sales-advanced sample)
const adv = qlikToSummary(sample('sales-advanced-unbuild'));
const advPbi = summaryToPowerBi(adv.summary, { name: 'Sales Advanced' });

test('plain aggregate -> neutral formula, exact', () => {
  const m = metric(adv.summary, 'Sales');
  assert.equal(m.formula, 'SUM(${Orders.AMOUNT})');
  assert.equal(m.confidence, 'exact');
});

test('set modifier `=` -> filter + ignore on that field -> overriding CALCULATE filter', () => {
  const m = metric(adv.summary, 'Sales East');
  assert.deepEqual(m.filters, ["${Targets.REGION} = 'East'"]);
  assert.deepEqual(m.grain.ignore_filters_on, ['Targets.REGION']);
  const dax = flat(measureDax(advPbi.res, 'Sales East'));
  assert.match(dax, /^CALCULATE\(SUM\('Orders'\[AMOUNT\]\), \(NOT ISBLANK\('Targets'\[REGION\]\) && 'Targets'\[REGION\] = "East"\)\)$/);
  assert.doesNotMatch(dax, /KEEPFILTERS|REMOVEFILTERS/);
});

test('set modifier `-=` -> NOT filter that intersects (KEEPFILTERS)', () => {
  const m = metric(adv.summary, 'Sales excl Other');
  assert.deepEqual(m.filters, ["NOT (${Targets.REGION} = 'Other')"]);
  assert.equal(m.grain, undefined);
  assert.match(flat(measureDax(advPbi.res, 'Sales excl Other')), /KEEPFILTERS\(NOT/);
});

test('{1<…>} ignores every selection', () => {
  const m = metric(adv.summary, 'Recent Sales');
  assert.deepEqual(m.grain.ignore_filters_on, ['*']);
  assert.deepEqual(m.filters, ['${Orders.ORDER_YEAR} >= 2022']);
  assert.match(flat(measureDax(advPbi.res, 'Recent Sales')), /REMOVEFILTERS\(\)/);
});

test('TOTAL inside a ratio -> hidden helper metric with keep_selections grain', () => {
  const m = metric(adv.summary, 'Share of Total');
  assert.equal(m.formula, 'SUM(${Orders.AMOUNT}) / ${metric:Share of Total (part 1)}');
  const h = metric(adv.summary, 'Share of Total (part 1)');
  assert.equal(h.hidden, true);
  assert.deepEqual(h.grain, { type: 'fixed', dimensions: [], keep_selections: true });
  assert.equal(flat(measureDax(advPbi.res, 'Share of Total (part 1)')), "CALCULATE(SUM('Orders'[AMOUNT]), ALLSELECTED())");
});

test('Avg(Aggr(Sum(X), D)) -> include grain, averaged', () => {
  const m = metric(adv.summary, 'Avg Customer Sales');
  assert.deepEqual(m.grain, { type: 'include', dimensions: ['Customers.CUSTOMER_ID'], aggregate: 'avg' });
  assert.equal(flat(measureDax(advPbi.res, 'Avg Customer Sales')), "AVERAGEX(VALUES('Customers'[CUSTOMER_ID]), CALCULATE(SUM('Orders'[AMOUNT])))");
});

test('$(=…) inside a set -> helper evaluated over the selections, hoisted into a VAR', () => {
  const m = metric(adv.summary, 'Sales LY');
  assert.equal(m.confidence, 'interpreted');
  assert.deepEqual(m.filters, ['${Orders.ORDER_YEAR} = ${metric:Sales LY (part 1)}']);
  assert.equal(metric(adv.summary, 'Sales LY (part 1)').formula, 'MAX(${Orders.ORDER_YEAR}) - 1');
  assert.match(flat(measureDax(advPbi.res, 'Sales LY')), /^VAR __v1 = \[Sales LY \(part 1\)\]\nRETURN CALCULATE/);
});

test('chart functions -> windows over the chart dimensions', () => {
  assert.equal(metric(adv.summary, 'Running Sales').window.type, 'running_total');
  assert.match(flat(measureDax(advPbi.res, 'Running Sales')), /^SUMX\(WINDOW\(1, ABS, 0, REL, ALLSELECTED\('Orders'\[ORDER_MONTH\], 'Orders'\[ORDER_MONTH \(sort\)\]\)/);
  assert.equal(metric(adv.summary, 'Rank').window.type, 'rank');
  assert.equal(metric(adv.summary, 'Share').formula, '${metric:Sales} / ${metric:Share (part 1)}'); // Column(1)
});

test('no faithful form -> unresolved + gap + residue, placeholder in the target', () => {
  for (const n of ['Sales Possible Segments', 'Top Segment']) {
    const m = metric(adv.summary, n);
    assert.equal(m.formula, null);
    assert.equal(m.confidence, 'unresolved');
    assert.ok(adv.summary.gaps.some((g) => g.item === m.id));
    assert.ok(adv.residue.some((r) => r.name === n));
    assert.equal(flat(measureDax(advPbi.res, n)), 'BLANK()');
  }
});

test('LOAD expressions: ApplyMap -> LOOKUP -> LOOKUPVALUE; Month() -> name + hidden sort field', () => {
  const region = adv.summary.calculated_fields.find((c) => c.name === 'REGION');
  assert.equal(region.formula, "LOOKUP(${Map - RegionMap.REGION_NAME}, ${Map - RegionMap.REGION_CODE}, ${Orders.REGION_CODE (source)}, 'Other')");
  const month = adv.summary.calculated_fields.find((c) => c.name === 'ORDER_MONTH');
  assert.equal(month.formula, 'MONTHNAME(${Orders.ORDER_DATE})');
  assert.equal(month.sort_by, 'ORDER_MONTH (sort)');
  const col = advPbi.res.tmsl.model.tables.find((t) => t.name === 'Orders').columns.find((c) => c.name === 'ORDER_MONTH');
  assert.equal(col.sortByColumn, 'ORDER_MONTH (sort)');
});

test('a measure named like a column of its table gets "(measure)", not "(2)"', () => {
  const names = advPbi.res.tmsl.model.tables.flatMap((t) => (t.measures || []).map((m) => m.name));
  assert.ok(names.includes('Target (measure)'));
  assert.ok(!names.some((n) => / \(\d+\)$/.test(n)));
});

test('derived calendar fields keep number types and guard empty dates', () => {
  const { summary } = qlikToSummary(sample('calendar-sheet-unbuild'));
  const year = summary.calculated_fields.find((c) => c.name === 'Order Date Year');
  assert.equal(year.type, 'integer');
  assert.equal(year.formula, 'CASE WHEN (${Orders.Order Date} IS NULL) THEN NULL ELSE YEAR(${Orders.Order Date}) END');
});

// ------------------------------------------------------------------ whole samples
for (const [name, want] of Object.entries({
  'retail-orders': { measures: 13, visuals: 40, relationships: 5, unresolved: 0 },
  'sales-advanced-unbuild': { measures: 21, visuals: 12, relationships: 2, unresolved: 2 },
  'calendar-sheet-unbuild': { measures: 2, visuals: 8, relationships: 0, unresolved: 0 },
  'corectl-country-unbuild': { measures: 1, visuals: 2, relationships: 0, unresolved: 0 },
  'crosstab-files-unbuild': { measures: 4, visuals: 4, relationships: 0, unresolved: 0 },
})) {
  test(`${name}: summary passes its checks and builds (counts match ATA's converter)`, () => {
    const { summary } = qlikToSummary(sample(name));
    const check = validateSummary(summary);
    assert.deepEqual(check.errors, []);
    assert.equal(check.counts.unresolved, want.unresolved);
    const { res, items } = summaryToPowerBi(summary, { name });
    assert.equal(res.summary.measures, want.measures);
    assert.equal(res.summary.visuals, want.visuals);
    assert.equal(res.summary.relationships, want.relationships);
    assert.ok(items.length >= summary.tables.length + summary.metrics.length + summary.calculated_fields.length);
  });
}

// ------------------------------------------------------------------ validation + fallback lane
test('validate rejects unknown references and unparsable formulas', () => {
  const s = structuredClone(adv.summary);
  metric(s, 'Sales').formula = 'SUM(${Orders.NOPE})';
  metric(s, 'Customers').formula = 'SUM(${Orders.AMOUNT}';
  const errs = validateSummary(s).errors.join('\n');
  assert.match(errs, /unknown reference\(s\): Orders.NOPE/);
  assert.match(errs, /metric Customers: does not parse/);
});

test('fallback cache: a valid cached answer resolves a residue item; an invalid one is rejected', async () => {
  const dir = tmp();
  const { summary, residue } = qlikToSummary(sample('sales-advanced-unbuild'));
  const top = residue.find((r) => r.name === 'Top Segment');
  const poss = residue.find((r) => r.name === 'Sales Possible Segments');
  // seed: one well-formed answer, one that references a column that doesn't exist
  const first = await resolveResidue(structuredClone(summary), residue, { mode: 'off', cacheDir: dir });
  assert.equal(first.cacheHits, 0);
  const keyFile = path.join(dir, 'fallback-cache.json');
  const { createHash } = await import('node:crypto');
  const { refUniverse } = await import('../summary/validate.mjs');
  const u = refUniverse(summary);
  const key = (r) => createHash('sha1').update(JSON.stringify([r.kind, String(r.source_expression).replace(/\s+/g, ' ').trim(), [...u.columns].filter((ref) => String(r.source_expression).toUpperCase().includes(ref.split('.').slice(1).join('.').toUpperCase())).sort()])).digest('hex');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(keyFile, JSON.stringify({
    [key(top)]: { formula: 'MAX(${Customers.SEGMENT})', english: 'stand-in answer for the test' },
    [key(poss)]: { formula: 'SUM(${Orders.NOT_A_COLUMN})' },
  }));
  const s2 = structuredClone(summary);
  const st = await resolveResidue(s2, residue, { mode: 'off', cacheDir: dir });
  assert.equal(st.cacheHits, 2);
  assert.equal(st.rejected, 1);
  assert.equal(metric(s2, 'Top Segment').confidence, 'interpreted');
  assert.ok(!s2.gaps.some((g) => g.item === metric(s2, 'Top Segment').id));
  assert.equal(metric(s2, 'Sales Possible Segments').confidence, 'unresolved');
  assert.deepEqual(validateSummary(s2).errors, []);
});

// ------------------------------------------------------------------ CLI stages + review gate
test('--stage summary stops for review; --stage write refuses without an approval', async () => {
  const run = tmp();
  const base = { from: 'qlik', to: 'powerbi', app: sample('corectl-country-unbuild'), run, 'cache-dir': tmp() };
  const r1 = await compile({ ...base, stage: 'summary' });
  assert.equal(r1.code, 0);
  assert.ok(fs.existsSync(path.join(run, '02-summary', 'bi-summary.json')));
  assert.ok(!fs.existsSync(path.join(run, '03-write-powerbi')));
  await assert.rejects(compile({ ...base, stage: 'write' }), /records no approval/);
  // the record BI Migrator's record_approval() appends
  fs.appendFileSync(path.join(run, '02-summary', 'review.md'), '\n\n## Approval (test)\n\n- **Status:** approved\n- **By:** test\n');
  const r2 = await compile({ ...base, stage: 'write' });
  assert.equal(r2.code, 0);
  assert.ok(fs.existsSync(r2.report.write.pbip));
  for (const f of ['build-plan.md', 'write-report.json', 'write-report.md']) assert.ok(fs.existsSync(path.join(run, '03-write-powerbi', f)), f);
});
