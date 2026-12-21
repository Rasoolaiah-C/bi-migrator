// The fallback lane: the only place a model is called, and only for what the frontend left.
//
//   const r = await resolveResidue(summary, residue, { mode: 'off' | 'claude', cacheDir, model, agentsDir });
//
// - Content-addressed cache: key = sha1(kind, normalised source expression, the summary refs
//   it can bind to). The same Qlik expression in fifty apps costs one call, ever.
// - mode 'claude': uncached items go to `claude -p` in batches, no tools, structured output.
// - Every answer is checked before it is used: the formula must parse with the neutral parser
//   and every ${ref} must exist in the summary. Anything else stays unresolved with its gap.
// - Accepted answers are `interpreted` (never `exact`) and listed in review_notes.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { checkFormula, refUniverse } from './validate.mjs';

const BATCH = 8;
const PARALLEL = 4;

const SCHEMA = {
  type: 'object', required: ['items'],
  properties: { items: { type: 'array', items: { type: 'object', required: ['id', 'formula'], properties: {
    id: { type: 'string' }, formula: { type: ['string', 'null'] }, english: { type: 'string' },
    filters: { type: 'array', items: { type: 'string' } },
    grain: { type: 'object' }, window: { type: 'object' }, reason: { type: 'string' } } } } },
};

export async function resolveResidue(summary, residue, { mode = 'off', cacheDir, model = 'sonnet', agentsDir, claude = 'claude', log = () => {} } = {}) {
  const stats = { items: residue.length, cacheHits: 0, modelResolved: 0, rejected: 0, unresolved: 0, calls: 0, costUsd: 0 };
  if (!residue.length) return stats;
  const dir = cacheDir || path.join(os.homedir(), '.bi-migrator', 'compile-cache');
  const file = path.join(dir, 'fallback-cache.json');
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* empty */ }
  const universe = refUniverse(summary);
  const keyOf = (r) => createHash('sha1').update(JSON.stringify([r.kind, String(r.source_expression).replace(/\s+/g, ' ').trim(), bindable(r, universe)])).digest('hex');

  const pending = [];
  for (const r of residue) {
    const hit = cache[keyOf(r)];
    if (hit) { stats.cacheHits++; apply(summary, r, hit, universe, stats, 'cache'); } else pending.push(r);
  }

  if (mode === 'claude' && pending.length) {
    const rules = readRules(agentsDir);
    const batches = [];
    for (let i = 0; i < pending.length; i += BATCH) batches.push(pending.slice(i, i + BATCH));
    const run = async (b) => {
      const t0 = Date.now();
      try {
        const { obj, cost } = await callClaude(claude, model, prompt(summary, b, rules), SCHEMA);
        stats.calls++; stats.costUsd += cost;
        log(`fallback: ${b.length} item(s) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        for (const ans of obj.items || []) {
          const r = b.find((x) => x.id === ans.id);
          if (!r) continue;
          const ok = apply(summary, r, ans, universe, stats, 'model');
          // cache validated answers, and "no faithful translation" verdicts so they aren't asked again
          if (ok || ans.formula === null) cache[keyOf(r)] = { ...ans, id: undefined, at: new Date().toISOString(), model };
        }
      } catch (e) { log(`fallback: batch failed: ${e.message}`); }
    };
    for (let i = 0; i < batches.length; i += PARALLEL) await Promise.all(batches.slice(i, i + PARALLEL).map(run));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(cache, null, 1));
  }
  stats.unresolved = residue.filter((r) => findItem(summary, r)?.confidence === 'unresolved').length;
  return stats;
}

// patch one summary item from an answer, after checking it
function apply(summary, r, ans, universe, stats, via) {
  if (!ans || ans.formula === null || ans.formula === undefined) return false;
  const item = findItem(summary, r);
  if (!item) return false;
  const mode = r.kind === 'metric' ? 'measure' : 'row';
  const problems = [checkFormula(ans.formula, universe, mode), ...(ans.filters || []).map((f) => checkFormula(f, universe, 'row'))].filter(Boolean);
  if (problems.length) { stats.rejected++; (summary.review_notes ||= []).push(`fallback answer for ${r.name} rejected: ${problems[0]}`); return false; }
  item.formula = ans.formula;
  if (ans.filters?.length) item.filters = ans.filters;
  if (ans.grain && r.kind === 'metric') item.grain = ans.grain;
  if (ans.window && r.kind === 'metric') item.window = ans.window;
  item.english = ans.english || item.english;
  item.confidence = 'interpreted';
  item.notes = `formula proposed by the fallback lane (${via}); original could not be lowered automatically: ${r.reason}`;
  summary.gaps = summary.gaps.filter((g) => g.item !== r.id);
  (summary.review_notes ||= []).push(`${r.kind === 'metric' ? 'Metric' : 'Field'} "${r.name}": formula from the fallback lane (${via}) — check it at review.`);
  if (via === 'model') stats.modelResolved++;
  return true;
}

function findItem(summary, r) {
  return r.kind === 'metric' ? summary.metrics.find((m) => m.id === r.id) : summary.calculated_fields.find((c) => c.id === r.id);
}

// the refs a residue item could bind to: columns whose name appears in its expression
function bindable(r, universe) {
  const text = String(r.source_expression).toUpperCase();
  return [...universe.columns].filter((ref) => text.includes(ref.split('.').slice(1).join('.').toUpperCase())).sort();
}

function readRules(agentsDir) {
  try { return fs.readFileSync(path.join(agentsDir, 'contracts', 'neutral-formula.md'), 'utf8'); } catch { return ''; }
}

function prompt(summary, items, rules) {
  const tables = summary.tables.map((t) => `- ${t.name}: ${t.columns.map((c) => `${c.name} (${c.type})`).join(', ')}`).join('\n');
  const calcs = summary.calculated_fields.filter((c) => c.formula).map((c) => `- ${c.table}.${c.name} (${c.type})`).join('\n');
  const mets = summary.metrics.filter((m) => m.formula).map((m) => `- metric:${m.name}`).join('\n');
  return [
    `Translate each ${summary.source.tool} expression below into the neutral formula language. Reply with one entry per id.`,
    'Rules: use ${Table.Column} / ${metric:Name} references exactly as listed; put metric filters, grain and windows in their structured fields, not in the formula;',
    'set "formula": null with a short "reason" when there is no faithful translation. Never approximate.',
    '', '## Neutral formula language', rules, '', '## Columns', tables, calcs ? `\n## Calculated fields\n${calcs}` : '', mets ? `\n## Metrics\n${mets}` : '',
    '', '## Items', JSON.stringify(items.map((r) => ({ id: r.id, kind: r.kind, name: r.name, table: r.table, expression: r.source_expression, why_not_automatic: r.reason, chart_dimensions: r.chart?.dims })), null, 1),
  ].join('\n');
}

// on Windows find claude.exe on PATH (the npm claude.cmd shim needs a shell)
function resolveExe(exe) {
  if (process.platform !== 'win32' || path.extname(exe)) return exe;
  for (const d of String(process.env.PATH || '').split(path.delimiter)) {
    const p = path.join(d, `${exe}.exe`);
    if (d && fs.existsSync(p)) return p;
  }
  return exe;
}

function callClaude(exe, model, input, schema) {
  return new Promise((resolve, reject) => {
    const args = ['-p', '--output-format', 'json', '--model', model, '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--json-schema', JSON.stringify(schema)];
    // no shell: the JSON schema argument must reach claude unmangled (cmd.exe would re-quote it)
    const p = spawn(resolveExe(exe), args, { shell: false, windowsHide: true });
    let out = ''; let err = '';
    const timer = setTimeout(() => { p.kill(); reject(new Error('timed out')); }, 240_000);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', () => {
      clearTimeout(timer);
      try {
        const res = JSON.parse(out || '{}');
        if (res.is_error) return reject(new Error(String(res.result).slice(0, 300)));
        let obj = res.structured_output;
        if (!obj) { const m = /\{[\s\S]*\}/.exec(String(res.result || '')); obj = m ? JSON.parse(m[0]) : {}; }
        resolve({ obj, cost: Number(res.total_cost_usd || 0) });
      } catch { reject(new Error((err || out || 'no output').slice(0, 300))); }
    });
    p.stdin.end(input);
  });
}
