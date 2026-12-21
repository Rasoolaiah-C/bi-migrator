// node --test "engine/tests/*.test.mjs"
// Tableau via ATA's tableau-to-powerbi converter (read/tableau/via-powerbi). Fixtures are copies of ATA's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { tableauToSummary } from '../read/tableau/via-powerbi/index.mjs';
import { roundTrip, metric, field, unresolved } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = (...p) => testData('tableau', 'converter', ...p);
const unresolvedNames = (s) => unresolved(s).map((x) => x.name).sort();

test('Tableau: joins, parameters, rank and visual filters; Tableau formulas kept as source', async () => {
  const { summary } = await tableauToSummary(FX('retail-joins.twb'));
  assert.equal(summary.source.tool, 'tableau');
  assert.equal(summary.source.object_type, 'workbook');
  assert.equal(summary.source.object_name, 'retail-joins');
  const aov = metric(summary, 'Avg Order Value');
  assert.equal(aov.source_language, 'tableau');
  assert.equal(aov.source_expression, 'SUM([REVENUE]) / COUNTD([ORDER_ID])');
  assert.equal(aov.formula, 'SUM(${ORDERS.Revenue}) / COUNT_DISTINCT(${ORDERS.ORDER_ID})');
  assert.deepEqual(metric(summary, 'Revenue Rank').window, { type: 'rank', order_by: ['PRODUCTS.Category'], partition_by: [], direction: 'desc' });
  assert.equal(field(summary, 'ORDERS', 'Order Size').source_language, 'tableau');
  assert.ok(summary.filters.some((f) => f.condition === "${CUSTOMERS.Segment} IN ('Consumer', 'Corporate')"));
  assert.equal(summary.relationships.length, 2);
  // FIXED LOD -> CALCULATE in a calculated column; RUNNING_SUM -> WINDOW: ATA translated both, summary/daxlower can't lower them yet.
  // Regex Code is ATA's BLANK() placeholder column (REGEXP_EXTRACT); FIXED LOD and RUNNING_SUM now lower
  assert.deepEqual(unresolvedNames(summary), ['Regex Code']);
  const rx = summary.calculated_fields.find((c) => c.name === 'Regex Code');
  assert.ok(summary.gaps.some((g) => g.item === rx.id), 'the placeholder column is unresolved with its own gap');
  roundTrip(summary);
});

test('Tableau: TOTAL() -> exclude grain; table calcs and SCRIPT_ left unresolved', async () => {
  const { summary } = await tableauToSummary(FX('weekly-behavior-monitor.twb'));
  const share = metric(summary, 'Revenue Share');
  assert.equal(share.source_expression, 'SUM([Net Revenue]) / TOTAL(SUM([Net Revenue]))');
  assert.equal(share.formula, 'SUM(${Master.Net Revenue}) / ${metric:Revenue Share (part 1)}');
  assert.deepEqual(metric(summary, 'Revenue Share (part 1)').grain, { type: 'exclude', dimensions: ['Master.Region'] });
  assert.equal(metric(summary, 'Script Revenue').source_expression, 'SCRIPT_REAL([Net Revenue])');
  // SCRIPT_REAL has no translation (ATA too); a moving median has no neutral window. FIXED LODs (Customer Revenue)
  // and LOOKUP(-1) week-over-week now lower to a per-row fixed grain and a lookup window.
  assert.deepEqual(unresolvedNames(summary), ['Script Revenue', 'Window Median']);
  assert.deepEqual(metric(summary, 'WoW Change % (part 1)').window.type, 'lookup');
  roundTrip(summary);
});

test('Tableau: groups -> CASE fields; an upload folder with several workbooks needs the workbook option', async () => {
  await assert.rejects(() => tableauToSummary(FX()), /3 workbooks/);
  const { summary } = await tableauToSummary(FX(), { workbook: 'group-fields.twb', name: 'Officers' });
  assert.equal(summary.source.object_name, 'Officers');
  assert.equal(field(summary, 'OFFICER_ACTIVITY', 'Officer Name (group)').formula,
    "CASE WHEN (${OFFICER_ACTIVITY.Officer Name} IN ('Alice', 'Bob')) THEN 'Team North' WHEN (${OFFICER_ACTIVITY.Officer Name} IN ('Carol')) THEN 'Carol' ELSE ${OFFICER_ACTIVITY.Officer Name} END");
  assert.equal(field(summary, 'OFFICER_ACTIVITY', 'Name Has Ali').source_expression, 'CONTAINS(UPPER([Officer Name (group)]), "ALI")');
  assert.deepEqual(unresolvedNames(summary), ['Name Search']);
  roundTrip(summary);
});

test('Tableau: a .twbx package in an upload folder is found and unzipped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bim-twbx-'));
  try {
    const twb = fs.readFileSync(FX('group-fields.twb'));
    fs.mkdirSync(path.join(dir, 'upload'));
    fs.writeFileSync(path.join(dir, 'upload', 'Officers.twbx'), makeZip([['Data/extract.hyper', Buffer.from('x')], ['Officers.twb', twb]]));
    const { summary } = await tableauToSummary(dir);
    assert.equal(summary.source.object_name, 'Officers');
    assert.deepEqual(unresolvedNames(summary), ['Name Search']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// a minimal deflate zip (as in ATA's converter tests)
function makeZip(entries) {
  const locals = []; const central = []; let off = 0;
  for (const [name, data] of entries) {
    const comp = deflateRawSync(data); const nb = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nb, comp); central.push(ch, nb); off += 30 + nb.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}
