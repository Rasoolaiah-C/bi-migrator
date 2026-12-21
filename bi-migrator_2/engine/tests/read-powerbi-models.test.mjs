// node --test "engine/tests/*.test.mjs"
// Frontends that end in a Power BI model (summary/pbimodel.mjs + summary/daxlower.mjs): the Power BI source itself
// and ATA's <source>-to-powerbi converters (read/via-powerbi-runner.mjs). Fixtures are copies of ATA's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { powerbiToSummary } from '../read/powerbi/direct/index.mjs';
import { lookerToSummary } from '../read/looker/via-powerbi/index.mjs';
import { roundTrip } from './helpers.mjs';
import { testData } from './test-data.mjs';
import { summaryToPowerBi } from '../write/powerbi/build.mjs';
import { DaxLowering } from '../summary/daxlower.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = (tool, ...p) => testData(tool, 'converter', ...p);
const metric = (s, name) => s.metrics.find((m) => m.name === name);
const field = (s, table, name) => s.calculated_fields.find((c) => c.table === table && c.name === name);
const measureDax = (res, name) => res.tmsl.model.tables.flatMap((t) => t.measures || []).find((m) => m.name === name || m.name === `${name} (measure)`)?.expression;

// ------------------------------------------------------------------ DAX -> neutral lowering
const tiny = new DaxLowering({
  tables: [
    { name: 'Sales', columns: [{ name: 'Amount' }, { name: 'Region' }, { name: 'Status' }, { name: 'OrderDate' }], measures: [{ name: 'Total' }] },
    { name: 'Date', columns: [{ name: 'Date' }, { name: 'Year' }] },
  ],
  relationships: [{ fromTable: 'Sales', toTable: 'Date' }],
});

test('CALCULATE boolean filter replaces the column filter; KEEPFILTERS intersects', () => {
  const a = tiny.measure('CALCULATE(SUM(Sales[Amount]), Sales[Region] = "East")', { name: 'East' });
  assert.equal(a.formula, 'SUM(${Sales.Amount})');
  assert.deepEqual(a.filters, ["${Sales.Region} = 'East'"]);
  assert.deepEqual(a.grain.ignore_filters_on, ['Sales.Region']);
  const b = tiny.measure('CALCULATE([Total], KEEPFILTERS(Sales[Status] IN {"A", "B"}))', { name: 'AB' });
  assert.equal(b.formula, '${metric:Total}');
  assert.deepEqual(b.filters, ["${Sales.Status} IN ('A', 'B')"]);
  assert.equal(b.grain, undefined);
});

test('ATA sqlexpr NULL guards are dropped (the neutral language already has SQL NULL semantics)', () => {
  const a = tiny.measure('CALCULATE(SUM(Sales[Amount]), KEEPFILTERS(NOT ISBLANK(Sales[Status]) && Sales[Status] IN {"X"}))', { name: 'X' });
  assert.deepEqual(a.filters, ["${Sales.Status} IN ('X')"]);
  const r = tiny.row('IF(ISBLANK(Sales[Amount]) || ISBLANK(Sales[Status]), BLANK(), Sales[Amount] * 2)', { table: 'Sales' });
  assert.equal(r.notes.length, 0);
});

test('ALL / ALLEXCEPT / ALLSELECTED -> grain; a CALCULATE inside DIVIDE -> hidden helper', () => {
  const a = tiny.measure('DIVIDE([Total], CALCULATE([Total], ALL(Sales)))', { name: 'Share' });
  assert.equal(a.formula, '${metric:Total} / ${metric:Share (part 1)}');
  assert.deepEqual(a.helpers[0].grain, { type: 'view', ignore_filters_on: ['*'] });
  const b = tiny.measure('CALCULATE([Total], ALLEXCEPT(Sales, Sales[Region]))', { name: 'Per region' });
  assert.deepEqual(b.grain, { type: 'fixed', dimensions: ['Sales.Region'] });
  const c = tiny.measure('CALCULATE([Total], ALLSELECTED())', { name: 'Visible total' });
  assert.deepEqual(c.grain, { type: 'fixed', dimensions: [], keep_selections: true });
});

test('time intelligence -> structured field', () => {
  assert.deepEqual(tiny.measure('TOTALYTD([Total], Date[Date])').time_intelligence, { type: 'ytd', date: 'Date.Date' });
  assert.deepEqual(tiny.measure('CALCULATE([Total], SAMEPERIODLASTYEAR(Date[Date]))').time_intelligence, { type: 'prior_year', date: 'Date.Date' });
  assert.deepEqual(tiny.measure('CALCULATE([Total], DATESINPERIOD(Date[Date], MAX(Date[Date]), -3, MONTH))').time_intelligence, { type: 'rolling', date: 'Date.Date', n: 3, unit: 'month' });
});

test('iterator over VALUES -> include grain; RANKX -> window', () => {
  const a = tiny.measure('AVERAGEX(VALUES(Sales[Region]), [Total])', { name: 'Avg per region' });
  assert.deepEqual(a.grain, { type: 'include', dimensions: ['Sales.Region'], aggregate: 'avg' });
  const b = tiny.measure('RANKX(ALL(Sales[Region]), [Total])', { name: 'Rank' });
  assert.deepEqual(b.window, { type: 'rank', order_by: ['Sales.Region'], partition_by: [], direction: 'desc' });
});

test('no faithful equivalent -> Residue, never a guess', () => {
  assert.throws(() => tiny.measure('CALCULATE([Total], USERELATIONSHIP(Sales[OrderDate], Date[Date]))'), /USERELATIONSHIP/);
  assert.throws(() => tiny.measure('CONCATENATEX(VALUES(Sales[Region]), Sales[Region], ", ")'), /CONCATENATEX/);
});

// ------------------------------------------------------------------ Power BI source
test('Power BI: filter-context fixture lowers fully and builds back', () => {
  const { summary } = powerbiToSummary(FX('powerbi', 'fixture_03_filter_context.bim'));
  assert.equal(summary.metrics.filter((m) => m.confidence === 'unresolved').length, 0);
  assert.deepEqual(metric(summary, 'Sick Hours').filters, ["${ABSENCE_RECORDS.ABSENCE_TYPE} = 'Sick'"]);
  roundTrip(summary);
});

test('Power BI: DAX date table -> generated SQL table + calculated fields; time intelligence builds', () => {
  const { summary } = powerbiToSummary(FX('powerbi', 'fixture_02_time_intelligence.bim'));
  const dd = summary.tables.find((t) => t.name === 'DimDate');
  assert.match(dd.physical.sql, /GENERATOR\(ROWCOUNT => 3287\)/);
  assert.equal(field(summary, 'DimDate', 'Month').formula, 'MONTHNAME(${DimDate.Date})');
  assert.equal(field(summary, 'DimDate', 'Month').sort_by, 'MonthNo');
  assert.deepEqual(metric(summary, 'YTD Absence Hours').time_intelligence, { type: 'ytd', date: 'DimDate.Date' });
  const out = roundTrip(summary);
  assert.match(measureDax(out.res, 'YTD Absence Hours'), /DATESYTD\('DimDate'\[Date\]\)/);
});

test('Power BI: PBIP project with report pages, slicers, RLS and parameters', () => {
  const { summary } = powerbiToSummary(FX('powerbi', 'complex-pbip'));
  assert.ok(summary.pages.length >= 3 && summary.pages.flatMap((p) => p.visuals).length > 20);
  assert.ok(summary.security.length >= 1);
  assert.ok(summary.parity_checks.length > 10);
  roundTrip(summary);
});

// ------------------------------------------------------------------ an ATA converter (Looker)
test('Looker via ATA: LookML expressions kept as source, same coverage as ATA', async () => {
  const sources = JSON.parse(fs.readFileSync(FX('looker', 'sources.json'), 'utf8'));
  const { summary } = await lookerToSummary(FX('looker', 'complex-retail'), { sources });
  assert.equal(summary.source.tool, 'looker');
  const m = metric(summary, 'Completed Revenue');
  assert.equal(m.source_language, 'lookml');
  assert.deepEqual(m.filters, ["${Order Fact.Order Status} IN ('COMPLETE', 'SHIPPED')"]);
  assert.deepEqual(metric(summary, 'Customer Count').filter_tables, ['Order Fact']);
  assert.equal(field(summary, 'Order Fact', 'Order Week').formula, "DATE_TRUNC('week', ${Order Fact.Order Raw})");
  // only what ATA itself left untranslated (Liquid, parameters, a cross-view column) + string aggregation
  assert.deepEqual(summary.metrics.filter((x) => x.confidence === 'unresolved').map((x) => x.name).sort(), ['Big Order Count', 'Channels List', 'Revenue Yoy Pct', 'Selected Metric']);
  roundTrip(summary);
});

// ------------------------------------------------------------------ BI Migrator's connections.json at build time
test('connections.json (resolved at Pre-check) repoints the model at the real warehouse', async () => {
  const sources = { '*': { class: 'snowflake', server: '<server>', dbname: 'RETAIL' } }; // the export named no server
  const { summary } = await lookerToSummary(FX('looker', 'complex-retail'), { sources });
  const ds = summary.data_sources[0];
  const resolved = { [ds.id]: { type: 'snowflake', host: 'acme.eu-west-1', database: 'RETAIL', warehouse: 'BI_WH', complete: true, from: 'your Snowflake_DW connection' } };
  const pq = (out) => out.res.tmsl.model.tables.flatMap((t) => (t.partitions || []).map((p) => [].concat(p.source.expression).join('\n'))).join('\n');
  const before = pq(roundTrip(summary));
  assert.doesNotMatch(before, /acme\.eu-west-1/);
  const after = pq(summaryToPowerBi(summary, { name: 'Retail', connections: resolved }));
  assert.match(after, /Snowflake\.Databases\("acme\.eu-west-1", "BI_WH"\)/);
  // not complete -> the summary's own details stay
  const kept = pq(summaryToPowerBi(summary, { name: 'Retail', connections: { [ds.id]: { ...resolved[ds.id], complete: false } } }));
  assert.equal(kept, before);
});
