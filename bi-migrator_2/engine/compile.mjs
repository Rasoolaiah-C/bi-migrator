#!/usr/bin/env node
// Compile a BI migration route through the hub with no agent session:
//   source export --reader (read/)--> bi-summary.json --writer (write/)--> target project
//
//   node engine/compile.mjs --from qlik --to powerbi --app <export dir> --run <run dir>
//        [--stage summary|write|all] [--sources sources.json] [--data-folder PATH] [--name NAME]
//        [--llm off|claude] [--model sonnet] [--cache-dir DIR] [--skip-review-gate] [--write-extract] [--connections connections.json]
//
// --write-extract  (summary stage, no 01-read/source-extract.json yet) also writes the extract + read-notes.md
//                  from what the frontend read, so no Read agent is needed
// --connections    (write stage) BI Migrator's connections.json: where each data source really is (server, database,
//                  schema, warehouse; never secrets), over what the summary carries
//
// --stage summary  writes 02-summary/ (bi-summary.json/.md, review.md) and stops for review
// --stage write    builds 03-write-<target>/ from an approved 02-summary/bi-summary.json
// --stage all      both, as an unapproved draft build (default; for trying it out)
//
// Output follows the run-folder layout BI Migrator already uses, plus compile-report.json
// (timings per phase, counts, fallback stats). Exit: 0 ok · 1 error · 2 usage · 4 summary checks failed

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './lib/powerbi/args.mjs';
import { safeName, migrationReportMd } from './lib/powerbi/kit.mjs';
import { validateSummary } from './summary/validate.mjs';
import { resolveResidue } from './summary/fallback.mjs';
import { summaryMd, reviewMd, buildPlanMd, writeReport, writeReportMd } from './summary/render.mjs';

// The skills folder (contracts and summarizer rules for the fallback lane): BIM_SKILLS_DIR, else ../skills.
const SKILLS = process.env.BIM_SKILLS_DIR ? path.resolve(process.env.BIM_SKILLS_DIR) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills');
// Source tool (capability-matrix read key) -> reader. Readers live in read/<tool>/direct/ (the tool's own files
// -> neutral summary; qlik and powerbi have only this one) and read/<tool>/via-powerbi/ (ATA's <source>-to-powerbi
// converter, whose Power BI model is read back by read/via-powerbi-runner.mjs).
const fe = (dir, fn) => () => import(`./read/${dir}/index.mjs`).then((m) => m[fn]);
const FRONTENDS = {
  qlik: fe('qlik/direct', 'qlikToSummary'),
  powerbi: fe('powerbi/direct', 'powerbiToSummary'),
  looker: fe('looker/via-powerbi', 'lookerToSummary'),
  tableau: fe('tableau/via-powerbi', 'tableauToSummary'),
  thoughtspot: fe('thoughtspot/via-powerbi', 'thoughtspotToSummary'),
  omni: fe('omni/via-powerbi', 'omniToSummary'),
  mode: fe('mode/via-powerbi', 'modeToSummary'),
  hex: fe('hex/via-powerbi', 'hexToSummary'),
  metabase: fe('metabase/via-powerbi', 'metabaseToSummary'),
  streamlit: fe('streamlit/via-powerbi', 'streamlitToSummary'),
  domo: fe('domo/via-powerbi', 'domoToSummary'),
  quicksight: fe('quicksight/via-powerbi', 'quicksightToSummary'),
  sisense: fe('sisense/via-powerbi', 'sisenseToSummary'),
  gooddata: fe('gooddata/via-powerbi', 'gooddataToSummary'),
  microstrategy: fe('microstrategy/via-powerbi', 'microstrategyToSummary'),
  spotfire: fe('spotfire/via-powerbi', 'spotfireToSummary'),
};
// Direct readers: the tool's own files -> its syntax tree -> neutral, with no other tool's model in between
// (the way read/qlik/direct works). Where a tool has one, it is used first; the route above (ATA converter ->
// Power BI model -> summary) stays as the fallback until the direct reader covers everything it does.
//   --reader auto (default: direct when there is one, else / on failure the route above) | direct | ata
const DIRECT = {
  tableau: { dir: 'tableau/direct', fn: 'tableauDirectToSummary' },
  looker: { dir: 'looker/direct', fn: 'lookerDirectToSummary' },
  thoughtspot: { dir: 'thoughtspot/direct', fn: 'thoughtspotDirectToSummary' },
  quicksight: { dir: 'quicksight/direct', fn: 'quicksightDirectToSummary' },
  omni: { dir: 'omni/direct', fn: 'omniDirectToSummary' },
  mode: { dir: 'mode/direct', fn: 'modeDirectToSummary' },
  hex: { dir: 'hex/direct', fn: 'hexDirectToSummary' },
  metabase: { dir: 'metabase/direct', fn: 'metabaseDirectToSummary' },
  streamlit: { dir: 'streamlit/direct', fn: 'streamlitDirectToSummary' },
  domo: { dir: 'domo/direct', fn: 'domoDirectToSummary' },
  sisense: { dir: 'sisense/direct', fn: 'sisenseDirectToSummary' },
  gooddata: { dir: 'gooddata/direct', fn: 'gooddataDirectToSummary' },
  microstrategy: { dir: 'microstrategy/direct', fn: 'microstrategyDirectToSummary' },
  spotfire: { dir: 'spotfire/direct', fn: 'spotfireDirectToSummary' },
  // Cognos has only a direct reader (no ATA converter route to fall back to)
  cognos: { dir: 'cognos/direct', fn: 'cognosDirectToSummary' },
};
// Every source the compiler can read: through its direct reader and/or the ATA route.
export const FRONTEND_TOOLS = [...new Set([...Object.keys(FRONTENDS), ...Object.keys(DIRECT)])];
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const hasDirect = (tool) => !!DIRECT[tool] && fs.existsSync(path.join(HERE, 'read', DIRECT[tool].dir, 'index.mjs'));

async function readSource(a, opts, report) {
  const app = path.resolve(a.app);
  const mode = a.reader || 'auto';
  const viaAta = async (why) => {
    if (!FRONTENDS[a.from]) throw new Error(why ? `the direct ${a.from} reader failed: ${why}` : `no reader for '${a.from}'`);
    const res = await (await FRONTENDS[a.from]())(app, opts);
    report.reader = { used: 'ata', ...(why ? { direct_failed: why } : {}) };
    return res;
  };
  if (mode === 'ata' || !hasDirect(a.from)) {
    if (mode === 'direct') throw new Error(`no direct reader for '${a.from}'`);
    return viaAta();
  }
  try {
    const { dir, fn } = DIRECT[a.from];
    const res = await (await import(`./read/${dir}/index.mjs`))[fn](app, opts);
    const check = validateSummary(res.summary);
    if (!check.ok) throw new Error(`summary checks failed: ${check.errors.slice(0, 3).join('; ')}`);
    report.reader = { used: 'direct' };
    return res;
  } catch (e) {
    if (mode === 'direct') throw e;
    console.error(`fallback: the direct ${a.from} reader failed (${String(e.message || e).slice(0, 300)}); using the ATA route`);
    return viaAta(String(e.message || e).slice(0, 500));
  }
}
// Target (capability-matrix write key) -> backend. Every backend has the same contract:
//   backend(summary, { name, connections }) -> { res, items }
//   res   = { name, files: { 'rel/path': content }, gaps: [{ kind, detail, table?, page?, title?, field? }], warnings: [],
//             parityPlan: [], summary: { tables, measures, relationships, pages, visuals }, entry: 'rel/path of the main file',
//             label: 'Tableau', nextSteps: [..], reportMd?: '…' }
//   items = [{ id, kind, status: built|adapted|placeholder|skipped, target_name, target_expression?, note? }] (every summary id)
const be = (tool, fn) => () => import(`./write/${tool}/build.mjs`).then((m) => m[fn]);
const BACKENDS = {
  powerbi: be('powerbi', 'summaryToPowerBi'),
  tableau: be('tableau', 'summaryToTableau'),
  quicksight: be('quicksight', 'summaryToQuickSight'),
  streamlit: be('streamlit', 'summaryToStreamlit'),
  omni: be('omni', 'summaryToOmni'),
};
export const BACKEND_TOOLS = Object.keys(BACKENDS);

const timings = {};
const timed = async (label, fn) => { const t0 = performance.now(); try { return await fn(); } finally { timings[label] = Math.round(performance.now() - t0); } };
const writeJson = (p, o) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o, null, 2) + '\n'); };
const writeText = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };

export async function compile(a) {
  const run = path.resolve(a.run);
  const stage = a.stage || 'all';
  const summaryPath = path.join(run, '02-summary', 'bi-summary.json');
  const report = { route: `${a.from} -> bi-summary -> ${a.to}`, stage, started: new Date().toISOString() };
  let summary; let check;

  if (stage === 'summary' || stage === 'all') {
    if (!FRONTENDS[a.from] && !hasDirect(a.from)) throw new Error(`no compiler frontend for '${a.from}' (have: ${FRONTEND_TOOLS.filter((t) => FRONTENDS[t] || hasDirect(t)).join(', ')})`);
    const sources = a.sources ? JSON.parse(fs.readFileSync(a.sources, 'utf8')) : undefined;
    // BI Migrator's 01-read/source-extract.json, when there is one: every item in it gets accounted for
    const exPath = a.extract || path.join(run, '01-read', 'source-extract.json');
    const extract = fs.existsSync(exPath) ? JSON.parse(fs.readFileSync(exPath, 'utf8')) : undefined;
    const feOpts = { sources, dataFolder: a['data-folder'], name: a.name, extract };
    const fe = await timed('frontend', () => readSource(a, feOpts, report));
    summary = fe.summary;
    // the write stages take the compiled path only for a summary the compiler wrote (an agent rewrite drops this)
    summary.generated_by = { tool: 'bim-compile', route: `${a.from}->${a.to}`, at: new Date().toISOString() };
    report.fallback = await timed('fallback', () => resolveResidue(summary, fe.residue, { mode: a.llm || 'off', model: a.model || 'sonnet', claude: a['claude-bin'] || 'claude', cacheDir: a['cache-dir'], agentsDir: SKILLS, log: (m) => console.error(m) }));
    check = await timed('validate', () => validateSummary(summary));
    await timed('render-summary', () => {
      writeJson(summaryPath, summary);
      writeText(path.join(run, '02-summary', 'bi-summary.md'), summaryMd(summary, check));
      const rv = path.join(run, '02-summary', 'review.md');
      if (!fs.existsSync(rv)) writeText(rv, reviewMd(summary));
    });
    report.summary = { path: summaryPath, ...check };
    if (!check.ok) { report.status = 'summary_checks_failed'; finish(run, report); return { code: 4, report }; }
    // no Read agent ran: the compiler writes the extract from what its frontend read (ids = the summary's source_refs)
    if (a['write-extract'] && !extract) {
      const { summaryToExtract } = await import('./summary/extract.mjs');
      const { extract: ex, notes } = summaryToExtract(summary, { reader: `bim-compile (${a.from} frontend)` });
      writeJson(exPath, ex);
      writeText(path.join(path.dirname(exPath), 'read-notes.md'), notes);
      report.extract = { path: exPath, tables: ex.tables.length, calculations: ex.calculations.length };
    }
  }

  if (stage === 'write' || stage === 'all') {
    summary ||= JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    if (stage === 'write' && !a['skip-review-gate']) {
      const rv = path.join(run, '02-summary', 'review.md');
      // same rule as BI Migrator's bim-verify summary_approved() (server/bim_mcp/verify/core.py APPROVED)
      const APPROVED = /^\s*(?:[-*]\s*)?(?:\*\*)?(?:status|decision)(?:\*\*)?\s*:\s*(?:\*\*)?\s*approved\b/im;
      if (!fs.existsSync(rv) || !APPROVED.test(fs.readFileSync(rv, 'utf8'))) throw new Error('02-summary/review.md records no approval; approve the summary first (or pass --skip-review-gate for a draft)');
    }
    if (!BACKENDS[a.to]) throw new Error(`no compiler backend for '${a.to}' (have: ${Object.keys(BACKENDS).join(', ')})`);
    const backend = await BACKENDS[a.to]();
    const name = safeName(a.name || summary.source.object_name);
    // BI Migrator's connections.json (resolved at Pre-check): where each data source really is
    const connections = a.connections && fs.existsSync(a.connections) ? JSON.parse(fs.readFileSync(a.connections, 'utf8')).dataSources : undefined;
    const { res, items } = await timed('backend', () => backend(summary, { name, connections }));
    const out = path.join(run, `03-write-${a.to}`);
    const target = { key: a.to, label: res.label || a.to, nextSteps: res.nextSteps };
    await timed('write-files', () => {
      writeText(path.join(out, 'build-plan.md'), buildPlanMd(summary, items, target));
      // the project goes straight into build/ (where BI Migrator opens <name>.pbip / the reviewer downloads it); reports sit next to build/
      fs.rmSync(path.join(out, 'build'), { recursive: true, force: true });
      for (const [rel, content] of Object.entries(res.files)) writeText(path.join(out, 'build', rel), content);
      writeJson(path.join(out, 'gaps.json'), { gaps: res.gaps, warnings: res.warnings });
      writeJson(path.join(out, 'parity-plan.json'), { model: res.name, visuals: res.parityPlan || [] });
      writeText(path.join(out, 'migration-report.md'), res.reportMd || (a.to === 'powerbi' ? migrationReportMd(res, { tool: 'BI summary', source: summaryPath }) : `# Migration report: ${res.label || a.to}\n\nSee write-report.md.\n`));
      const wr = writeReport(summary, items, res, summaryPath, target);
      writeJson(path.join(out, 'write-report.json'), wr);
      writeText(path.join(out, 'write-report.md'), writeReportMd(wr, target));
      const entry = path.join(out, 'build', res.entry || `${name}.pbip`);
      report.write = { target: a.to, entry, ...(a.to === 'powerbi' ? { pbip: entry } : {}), counts: wr.counts, model: res.summary, draft: stage === 'all' };
    });
  }
  report.status = 'ok';
  finish(run, report);
  return { code: 0, report };
}

function finish(run, report) {
  report.timings_ms = { ...timings, total: Object.values(timings).reduce((x, y) => x + y, 0) };
  writeJson(path.join(run, 'compile-report.json'), report);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const a = parseArgs(process.argv.slice(2));
  if (a.help || !a.from || !a.to || !a.run || (a.stage !== 'write' && !a.app)) {
    console.error('usage: node compile.mjs --from qlik --to powerbi --app EXPORT_DIR --run RUN_DIR [--stage summary|write|all] [--sources FILE] [--data-folder PATH] [--name NAME] [--llm off|claude] [--model sonnet] [--cache-dir DIR] [--skip-review-gate] [--reader auto|direct|ata]');
    process.exit(2);
  }
  compile(a).then(({ code, report }) => {
    const s = report.summary; const w = report.write;
    console.log(JSON.stringify({ status: report.status, timings_ms: report.timings_ms, summary: s && { ok: s.ok, counts: s.counts, errors: s.errors.slice(0, 10) }, fallback: report.fallback, write: w }, null, 2));
    process.exit(code);
  }).catch((e) => { console.error(`error: ${e.stack || e.message}`); process.exit(1); });
}
