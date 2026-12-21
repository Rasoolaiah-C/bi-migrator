// node --test BIM_Agents/compile/tests/
// The direct Tableau reader (frontends/tableau-direct): .twb/.twbx -> Tableau syntax tree -> neutral summary,
// with no Power BI model in between. Every Tableau fixture must pass the summary checks, build through every
// backend, and be at least as good as the ATA route (more exact, no more unresolved).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { tableauDirectToSummary } from '../frontends/tableau-direct/index.mjs';
import { tableauToSummary } from '../frontends/tableau/index.mjs';
import { parseCalc } from '../frontends/tableau-direct/calc.mjs';
import { validateSummary } from '../core/validate.mjs';
import { compile } from '../compile.mjs';
import { metric, field } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, 'fixtures');
const WORKBOOKS = [
  ...fs.readdirSync(path.join(FIX, 'tableau')).map((f) => path.join(FIX, 'tableau', f)),
  ...fs.readdirSync(path.join(HERE, 'fixtures-tableau-direct')).map((f) => path.join(HERE, 'fixtures-tableau-direct', f)),
].filter((f) => /\.twbx?$/.test(f));
const FEATURES = path.join(HERE, 'fixtures-tableau-direct', 'direct-features.twb');
const BACKENDS = [['powerbi', 'summaryToPowerBi'], ['tableau', 'summaryToTableau'], ['quicksight', 'summaryToQuickSight'], ['streamlit', 'summaryToStreamlit'], ['omni', 'summaryToOmni']];
const ids = (s) => [...s.tables, ...s.calculated_fields, ...s.metrics, ...(s.parameters || []), ...(s.filters || []), ...s.pages.flatMap((p) => p.visuals)].map((x) => x.id);
const counts = (s) => validateSummary(s).counts;

const read = new Map();
const direct = (wb) => { if (!read.has(wb)) read.set(wb, tableauDirectToSummary(wb)); return read.get(wb); };
// known writer bug (backends/tableau, not this reader): its sheet builder passes a free-entry parameter to ATA's
// paramColumnEl, which expects a list or range. The ATA route never produced one (it froze them into measures).

for (const wb of WORKBOOKS) {
  test(`direct reader: ${path.basename(wb)} passes the checks and is no worse than the ATA route`, async () => {
    const { summary, residue } = await direct(wb);
    const check = validateSummary(summary);
    assert.deepEqual(check.errors, [], check.errors.slice(0, 5).join(' | '));
    assert.equal(summary.source.tool, 'tableau');
    // no Power BI vocabulary leaks in (the point of reading directly)
    assert.doesNotMatch(JSON.stringify(summary), /CALCULATE\(|ALLEXCEPT|SELECTEDVALUE|power_query|dax_table|Param - /);
    for (const r of residue) assert.ok(summary.gaps.some((g) => g.item === r.id), `residue ${r.name} has a gap`);
    const ata = (await tableauToSummary(wb)).summary;
    const d = counts(summary); const a = counts(ata);
    assert.ok(d.exact >= a.exact, `exact: direct ${d.exact} < ATA ${a.exact}`);
    assert.ok(d.unresolved <= a.unresolved, `unresolved: direct ${d.unresolved} > ATA ${a.unresolved}`);
    assert.equal(d.tables, a.tables);
    assert.equal(d.pages, a.pages);
  });
  for (const [tool, fn] of BACKENDS) {
    const { summary } = await direct(wb);
    test(`direct reader: ${path.basename(wb)} builds through ${tool} with every summary item accounted for`, async () => {
      const { items } = (await import(`../backends/${tool}/build.mjs`))[fn](summary, { name: summary.source.object_name });
      const have = new Set(items.map((i) => i.id));
      const missing = ids(summary).filter((i) => !have.has(i));
      assert.deepEqual(missing, [], `${tool}: summary items missing from the build: ${missing.slice(0, 5).join(', ')}`);
    });
  }
}

test('formulas: FIXED, INCLUDE, filtered aggregate, running total, COUNTD, ZN, DATETRUNC, parameter, IIF, string +', async () => {
  const { summary: s } = await tableauDirectToSummary(FEATURES);
  const fixed = metric(s, 'Customer Sales (per Customer)');
  assert.deepEqual([fixed.formula, fixed.grain, fixed.hidden], ['SUM(${Orders.Sales})', { type: 'fixed', dimensions: ['Orders.Customer'] }, true]);
  assert.equal(field(s, 'Orders', 'Customer Sales').formula, '${metric:Customer Sales (per Customer)}');
  const inc = metric(s, 'Avg Customer Sales');
  assert.deepEqual([inc.formula, inc.grain, inc.confidence], ['SUM(${Orders.Sales})', { type: 'include', dimensions: ['Orders.Customer'], aggregate: 'avg' }, 'exact']);
  assert.deepEqual([metric(s, 'EU Sales').formula, metric(s, 'EU Sales').filters], ['SUM(${Orders.Sales})', ["${Orders.Region} = 'EU'"]]);
  const run = metric(s, 'Running Sales');
  assert.deepEqual(run.window, { type: 'running_total', order_by: ['Orders.Order Date (Month Start)'], partition_by: [] });
  assert.equal(field(s, 'Orders', 'Order Date (Month Start)').formula, "DATE_TRUNC('month', ${Orders.Order Date})");
  assert.equal(metric(s, 'Customers').formula, 'COUNT_DISTINCT(${Orders.Customer})');
  assert.equal(field(s, 'Orders', 'Clean Sales').formula, 'COALESCE(${Orders.Sales}, 0)');
  assert.equal(field(s, 'Orders', 'Order Month').formula, "DATE_TRUNC('month', ${Orders.Order Date})");
  assert.equal(metric(s, 'Above Target').formula, 'SUM(${Orders.Sales}) > ${param:Sales Target}');
  const p = s.parameters.find((x) => x.name === 'Sales Target');
  assert.deepEqual([p.type, p.default, p.allowed, p.used_by], ['number', 100, { kind: 'range', min: 0, max: 1000, step: 10 }, ['Above Target']]);
  // IIF keeps Tableau's NULL when the test is NULL (no ELSE)
  assert.equal(field(s, 'Orders', 'Size').formula, "CASE WHEN (${Orders.Sales} > 100) THEN 'Big' WHEN (NOT (${Orders.Sales} > 100)) THEN 'Small' END");
  assert.equal(field(s, 'Orders', 'Store Label').formula, "((${Stores.Store Name} || ' (') || ${Orders.Region}) || ')'");
  assert.ok(s.interactions.some((i) => i.kind === 'cross_filter'), 'the filter action is an interaction');
  assert.ok(s.filters.some((f) => f.scope === 'page' && f.control.kind === 'multi_select'), 'the filter card is a page filter');
});

test('a relationship on two columns stays one relationship with both column pairs', async () => {
  const { summary: s } = await tableauDirectToSummary(FEATURES);
  assert.deepEqual(s.relationships.map((r) => [r.from, r.to]), [[['Orders.STORE_ID', 'Orders.Region'], ['Stores.STORE_ID', 'Stores.REGION']]]);
  const { res, items } = (await import('../backends/tableau/build.mjs')).summaryToTableau(s, { name: 'x' });
  assert.equal(items.find((i) => i.kind === 'relationship').status, 'built');
  assert.match(Object.values(res.files).join('\n'), /<expression op='AND'>/);
});

test('table calculations, LODs and residue on the complex fixture', async () => {
  const { summary: s, residue } = await tableauDirectToSummary(path.join(HERE, 'fixtures-tableau-direct', 'complex-retail.twb'));
  assert.deepEqual(metric(s, 'Sales Rank').window, { type: 'dense_rank', order_by: ['Customers.Region'], partition_by: [], direction: 'desc' });
  assert.deepEqual(metric(s, 'Category Sales').grain, { type: 'exclude', dimensions: ['Products.Subcategory'] });
  assert.equal(metric(s, 'Share of Total').formula, 'SUM(${Orders.Sales}) / ${metric:Share of Total (part 1)}');
  assert.deepEqual(metric(s, 'Share of Total (part 1)').grain, { type: 'exclude', dimensions: ['Orders.Order Date (Week Start)'] });
  assert.equal(metric(s, 'WoW Change (part 1)').window.type, 'lookup');
  // a free-entry date parameter is a parameter, not a frozen value
  assert.equal(field(s, 'Orders', 'Days Since As Of').formula, "DATEDIFF('day', ${Orders.Order Date}, ${param:As Of Date})");
  assert.equal(field(s, 'Products', 'Product Family').formula, "CASE WHEN CONTAINS(${Products.Product Name}, 'Pro') THEN SPLIT_PART(${Products.Product Name}, ' ', 1) ELSE ${Products.Category} END");
  assert.equal(field(s, 'Orders', 'Sales (bin)').formula, 'FLOOR((${Orders.Sales} / 250)) * 250');
  // no faithful neutral form -> residue + gap, never an approximation
  const names = residue.map((r) => r.name).sort();
  assert.deepEqual(names, ['Name Matches', 'Prior Period Sales', 'Raw SQL Sales', 'Row Index', 'Sales 3M Avg', 'Script Score']);
});

test('the formula parser: ELSE IF, CASE with several values, qualified fields, comments, dates', () => {
  assert.equal(parseCalc('IF [a] > 1 THEN 1 ELSE IF [a] > 0 THEN 2 ELSE 3 END').branches.length, 2);
  assert.equal(parseCalc('IF [a] > 1 THEN 1 ELSE IF [a] > 0 THEN 2 ELSE 3 END END').else.t, 'if');
  assert.deepEqual(parseCalc("CASE [r] WHEN 'a', 'b' THEN 1 END").whens[0][0].map((x) => x.v), ['a', 'b']);
  assert.deepEqual(parseCalc('[Parameters].[Parameter 1] // note').ds, 'Parameters');
  assert.equal(parseCalc('#2024-12-31#').t, 'date');
  assert.equal(parseCalc('{FIXED [c], [d] : SUM([s])}').dims.length, 2);
});

// a .twbx is a zip holding the .twb (stored, no compression, is enough for the reader)
function zip(entries) {
  const parts = []; const central = []; let off = 0;
  for (const [name, data] of entries) {
    const n = Buffer.from(name); const raw = deflateRawSync(data);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(raw.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(8, 10);
    c.writeUInt32LE(raw.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    parts.push(local, n, raw); central.push(c, n); off += 30 + n.length + raw.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, end]);
}

test('a .twbx package reads like its .twb, and compile.mjs uses the direct reader end to end', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-direct-'));
  const twbx = path.join(dir, 'Features.twbx');
  fs.writeFileSync(twbx, zip([['Features.twb', fs.readFileSync(FEATURES)], ['Data/readme.txt', Buffer.from('packaged data')]]));
  const { summary } = await tableauDirectToSummary(twbx);
  assert.equal(summary.source.object_name, 'Features');
  assert.equal(validateSummary(summary).counts.exact, validateSummary((await tableauDirectToSummary(FEATURES)).summary).counts.exact);
  const run = path.join(dir, 'run');
  const { code, report } = await compile({ from: 'tableau', to: 'powerbi', app: twbx, run, stage: 'all', 'write-extract': true });
  assert.equal(code, 0, JSON.stringify(report.summary?.errors));
  assert.equal(report.reader.used, 'direct');
  assert.ok(fs.existsSync(path.join(run, '01-read', 'source-extract.json')));
  const ata = await compile({ from: 'tableau', to: 'powerbi', app: twbx, run: path.join(dir, 'run-ata'), stage: 'summary', reader: 'ata' });
  assert.equal(ata.report.reader.used, 'ata');
});
