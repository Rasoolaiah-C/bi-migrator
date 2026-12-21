// IBM Cognos Analytics -> bi-summary.json, read directly: no Power BI model, no DAX in between.
//
//   const { summary, residue } = await cognosDirectToSummary(input, { sources, name, extract, dialect });
//
//   input     a file or a folder (searched recursively), or a .zip export holding any of:
//               *.module.json / data module JSON    model.mjs readDataModule
//               Framework Manager model.xml         model.mjs readFrameworkManager
//               report specification XML            report.mjs readReport (read against the models above)
//               a print-layout blueprint JSON       pages of positioned text + a gap (pixel layout)
//   sources   { '<use spec id | file name | FM data source | *>': { class, server, dbname, schema, warehouse } }:
//             where a Cognos data source / uploaded file really lives (else file / unknown sources + gaps)
//   dialect   the warehouse class to assume for a Cognos data source the export doesn't describe
//
// Expressions (calculations, data items, filters) go through expr.mjs (Cognos syntax tree) and lower.mjs
// (neutral formula + grain / window). residue[] lists what has no faithful neutral form; each is already in
// the summary as an `unresolved` item with a gap, for summary/fallback.mjs.

import fs from 'node:fs';
import path from 'node:path';
import { parseXml } from './xml.mjs';
import { readZip } from './zip.mjs';
import { Reader, lc, hash, slug } from './core.mjs';
import { readDataModule, readFrameworkManager, isFrameworkManager } from './model.mjs';
import { readReport, isReport } from './report.mjs';

const ACCEPT = /\.(xml|json|zip)$/i;

function filesUnder(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p)); else if (ACCEPT.test(e.name)) out.push(path.resolve(p));
  }
  return out.sort();
}

// [{ name, text }] from the input
export function cognosFiles(input) {
  if (!fs.existsSync(input)) throw new Error(`cognos: ${input} not found`);
  const files = fs.statSync(input).isDirectory() ? filesUnder(input) : [path.resolve(input)];
  const out = [];
  for (const f of files) {
    if (/\.zip$/i.test(f)) { for (const e of readZip(fs.readFileSync(f))) if (/\.(xml|json)$/i.test(e.name)) out.push({ name: `${f}!${e.name}`, text: e.data.toString('utf8') }); }
    else out.push({ name: f, text: fs.readFileSync(f, 'utf8') });
  }
  return out;
}

export async function cognosDirectToSummary(input, { sources, name: forcedName, extract, dialect } = {}) {
  const R = new Reader({ sources, dialect });
  const files = cognosFiles(input);
  const modules = []; const fms = []; const reports = []; const blueprints = []; const ignored = [];
  for (const f of files) {
    const t = f.text.replace(/^﻿/, '').trimStart();
    if (t.startsWith('{') || t.startsWith('[')) {
      let j; try { j = JSON.parse(t); } catch { ignored.push(f.name); continue; }
      if (j && (j.querySubject || j.useSpec)) modules.push([j, f.name]);
      else if (j && Array.isArray(j.pages) && j.pages.some((p) => p.blocks || p.tableBox || p.imageBox)) blueprints.push([j, f.name]);
      else ignored.push(f.name);
    } else if (t.startsWith('<')) {
      const root = parseXml(t);
      if (isFrameworkManager(root)) fms.push([root, f.name]);
      else if (isReport(root)) reports.push([root, f.name]);
      else ignored.push(f.name);
    } else ignored.push(f.name);
  }
  if (!modules.length && !fms.length && !reports.length && !blueprints.length) throw new Error(`cognos: no data module, Framework Manager model, report specification or print layout under ${input}`);
  for (const f of ignored) R.note(`Not a Cognos object this reader knows, skipped: ${path.basename(f)}.`);

  // models first (reports resolve against them), then their calculations, then reports
  for (const [j, f] of modules) readDataModule(R, j, f);
  for (const [root, f] of fms) readFrameworkManager(R, root, f);
  for (const def of R.calcDefs) R.lowerCalc(def);
  for (const [root, f] of reports) readReport(R, root, f);
  for (const [j, f] of blueprints) readBlueprint(R, j, f);

  for (const t of R.inferred) R.gap(`table:${t}`, `Table ${t} is inferred from the report's references: the data module or package behind it wasn't in the upload, so its column types are guessed and its physical table and connection are unknown.`, 'degraded', 'Upload the data module (.module.json) or the Framework Manager model with the report, or point the table at the warehouse at Pre-check.');
  if (R.reports.length > 1) for (const rep of R.reports) for (const p of rep.pages) p.name = `${rep.name} - ${p.name}`;

  // parameters: a type for every one, defaults in that type
  const params = [];
  for (const p of R.params.values()) {
    const type = p.type || 'text';
    const num = type === 'number' || type === 'integer';
    const conv = (v) => (num && /^-?\d+(\.\d+)?$/.test(String(v)) ? Number(v) : v);
    const out = { id: p.id, name: p.name, english: p.english || `Prompt ${p.name}: asked for when the report runs.`, type, ...(p.default !== undefined ? { default: conv(p.default) } : {}), allowed: p.allowed ? { ...p.allowed, ...(p.allowed.values ? { values: p.allowed.values.map(conv) } : {}) } : { kind: 'any' }, used_by: p.used_by, source_ref: p.source_ref };
    if (p.multi) R.gap(`parameter:${p.name}`, `Prompt ${p.name} takes several values; the parameter here takes one.`, 'degraded');
    params.push(out);
  }

  const name = forcedName || (R.reports.length === 1 ? R.reports[0].name : R.models[0]?.name || R.reports[0]?.name || path.basename(String(input)).replace(/\.(xml|json|zip)$/i, ''));
  const objectType = R.reports.length ? 'report' : R.models.some((m) => m.kind === 'framework_manager') ? 'framework_manager_model' : R.models.length ? 'data_module' : 'report_layout';
  const visible = R.metrics.filter((m) => !m.hidden).length;
  const summary = {
    summary_version: '1.0',
    source: { tool: 'cognos', object_type: objectType, object_name: name, extract: files.length === 1 ? files[0].name : path.resolve(String(input)) },
    purpose: { english: `IBM Cognos ${objectType.replace(/_/g, ' ')} "${name}": ${R.pages.length} page(s)${R.pages.length ? ` (${R.pages.map((p) => p.name).slice(0, 8).join(', ')})` : ''} over ${R.tables.length} table(s), with ${visible} metric(s).`, audience: '' },
    data_sources: R.dataSources,
    tables: R.tables,
    relationships: R.relationships,
    calculated_fields: R.calcFields,
    metrics: R.metrics,
    parameters: params,
    filters: R.filters,
    pages: R.pages,
    interactions: R.interactions,
    security: R.security,
    parity_checks: R.parity,
    gaps: R.gaps,
    open_questions: R.openQuestions,
    review_notes: R.notes,
  };
  if (extract) reconcile(summary, extract);
  return { summary, residue: R.residue };
}

// a print-layout blueprint (pixel positions on a printed page): its text blocks become text visuals; the
// layout itself (absolute positions, watermarks, emblems, image boxes, page furniture) has no neutral form
function readBlueprint(R, j, file) {
  const label = path.basename(file).replace(/\.json$/i, '');
  const W = 768; // a printed page at 96 dpi, less margins
  const furniture = new Set();
  for (const pg of j.pages || []) {
    const pname = pg.name || `Page ${j.pages.indexOf(pg) + 1}`;
    const page = { id: `p-${slug(label)}-${slug(pname)}-${hash(label, pname)}`, name: pname, english: '', visuals: [], source_ref: `${label}/${pname}` };
    for (const [i, b] of (pg.blocks || []).entries()) {
      if (!String(b.body || '').trim()) continue;
      const col = Math.max(0, Math.min(11, Math.round((b.x / W) * 12)));
      page.visuals.push({ id: `v-${slug(pname)}-text-${hash(label, pname, i)}`, title: '', kind: 'text', english: 'Text block.', fields: {}, text: String(b.body), position: { col, row: Math.max(0, Math.round(b.y / 40)), width: Math.max(1, Math.min(12 - col, Math.round((b.width / W) * 12))), height: Math.max(1, Math.round(b.height / 40)) }, source_ref: `${label}/${pname}/block ${i + 1}` });
    }
    for (const k of ['emblem', 'watermark', 'imageBox', 'tableBox']) if (pg[k]) furniture.add(k);
    if (pg.sourcePage) R.note(`Print layout ${label}: page ${pname} places the data of report page "${pg.sourcePage}"${pg.tableTitle ? ` under the title "${pg.tableTitle}"` : ''}.`);
    if (!page.visuals.length) { R.gap(`page:${label}/${pname}`, `Print layout ${label}: page ${pname} has no text blocks; not migrated.`, 'cosmetic'); continue; }
    page.english = `Printed page ${pname}: ${page.visuals.length} text block(s)${pg.position ? ` (${pg.position}${pg.afterPage ? ` ${pg.afterPage}` : ''})` : ''}.`;
    R.pages.push(page);
  }
  if (j.footer) furniture.add('footer with page numbers');
  R.models.push({ kind: 'print_layout', name: label });
  R.gap(`print-layout:${label}`, `Print layout ${label} is a pixel-perfect printed document (${[...furniture].join(', ') || 'absolute positions'}); only its text blocks are carried, on the 12-column grid. Watermarks, emblems, image boxes, fixed page sizes and page-number footers have no neutral form.`, 'degraded', 'Rebuild the printed version with the target\'s paginated-report tool (e.g. Power BI Report Builder) if it is needed.');
}

// every item a Read agent's 01-read/source-extract.json lists is accounted for in the summary
function reconcile(s, ex) {
  const text = JSON.stringify(s);
  const seen = (id) => text.includes(JSON.stringify(String(id)).slice(1, -1));
  const tag = (item, id) => { if (item) { (item.source_refs ||= []).push(String(id)); return true; } return false; };
  const byName = (list, n, key = 'name') => list.find((x) => lc(x[key]) === lc(n));
  const lost = (id, what) => s.gaps.push({ item: String(id), english: `Source ${what} has no counterpart in this summary.`, severity: 'degraded', suggestion: 'Rebuild it by hand if it matters, or sign the gap off.' });
  const visuals = s.pages.flatMap((p) => p.visuals);
  for (const t of ex.tables || []) if (!seen(t.id) && !tag(byName(s.tables, t.name), t.id)) lost(t.id, `table ${t.name}`);
  for (const c of ex.calculations || []) if (!seen(c.id) && !tag(byName(s.metrics, c.name) || byName(s.calculated_fields, c.name), c.id)) lost(c.id, `calculation ${c.name}`);
  for (const p of ex.parameters || []) if (!seen(p.id) && !tag(byName(s.parameters || [], p.name), p.id)) lost(p.id, `parameter ${p.name}`);
  for (const f of ex.filters || []) if (!seen(f.id)) lost(f.id, `filter ${f.name || f.id}`);
  for (const pg of ex.pages || []) {
    if (!seen(pg.id) && !tag(byName(s.pages, pg.name || pg.title), pg.id)) lost(pg.id, `page ${pg.name || pg.title || pg.id}`);
    for (const v of pg.visuals || []) if (!seen(v.id) && !tag(byName(visuals, v.title || v.name, 'title'), v.id)) lost(v.id, `visual ${v.title || v.name || v.id}`);
  }
}
