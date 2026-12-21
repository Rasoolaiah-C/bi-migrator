#!/usr/bin/env node
// Render check: open the converted project in Power BI Desktop (Windows), refresh it, run
// every visual's query and flag visuals that would look wrong (no data, a one-point date
// axis, hundreds of unlimited categories, dates stored as text, refresh/measure errors).
// It needs no screenshots of the source report; page screenshots are taken for review.
//
//   node scripts/desktop-check.mjs --work <WORK> [--no-screenshots] [--timeout 240]
//
// Reads <WORK>/pbip/*.pbip and <WORK>/parity-plan.json (written by migrate.mjs).
// Writes <WORK>/desktop-check.json, <WORK>/desktop-check.md, <WORK>/desktop-check/page-N.png.
// Exit: 0 no problems · 1 problems found · 3 Power BI Desktop not available · 2 usage error.

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from './lib/powerbi/args.mjs';
import { findDesktop, runDesktop, assessVisuals, findingsMarkdown } from './lib/powerbi/desktop.mjs';

const a = parseArgs(process.argv.slice(2));
if (!a.work) { console.error('usage: node scripts/desktop-check.mjs --work <WORK> [--no-screenshots] [--timeout 240]'); process.exit(2); }
const work = path.resolve(a.work);
const pbipDir = path.join(work, 'pbip');
const planFile = path.join(work, 'parity-plan.json');
if (!fs.existsSync(pbipDir) || !fs.existsSync(planFile)) { console.error(`${work} has no pbip/ or parity-plan.json — run scripts/migrate.mjs first`); process.exit(2); }

const exe = findDesktop();
if (!exe) {
  const msg = 'Power BI Desktop is not installed here (Windows only) — skipped. Open the .pbip in Desktop yourself, or publish and run scripts/parity.mjs.';
  fs.writeFileSync(path.join(work, 'desktop-check.json'), JSON.stringify({ available: false, detail: msg }, null, 2));
  console.log(msg);
  process.exit(3);
}

const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
const visuals = (plan.visuals || []).filter((v) => v.dax && (!v.kind || v.kind === 'chart'));
const queries = visuals.map((v) => ({ id: v.visualId, dax: v.dax }));
const shotDir = a['no-screenshots'] ? null : path.join(work, 'desktop-check');
if (shotDir) fs.rmSync(shotDir, { recursive: true, force: true });

const run = runDesktop({ exe, pbipDir, queries, screenshotDir: shotDir, timeoutSec: Number(a.timeout) || 240, log: (m) => console.log(m) });
const findings = assessVisuals(visuals, run);
const out = { available: true, at: new Date().toISOString(), ok: run.ok, version: run.version, error: run.error, model: run.model, findings, screenshots: run.screenshots, visuals: run.results?.map((r) => ({ id: r.id, rowCount: r.rowCount, error: r.error })) };
fs.writeFileSync(path.join(work, 'desktop-check.json'), JSON.stringify(out, null, 2));
fs.writeFileSync(path.join(work, 'desktop-check.md'), findingsMarkdown(findings, run));

const fails = findings.filter((f) => f.level === 'fail');
console.log(`${run.ok ? 'checked' : 'could not check'}: ${fails.length} problem(s), ${findings.length - fails.length} warning(s) — see ${path.join(work, 'desktop-check.md')}`);
for (const f of findings) console.log(`  ${f.level.padEnd(4)} ${f.page ? `${f.page} / ` : ''}${f.visual}: ${f.detail}`);
process.exit(fails.length || !run.ok ? 1 : 0);
