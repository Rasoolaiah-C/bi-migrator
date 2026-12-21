// Omni input -> { views, topics, relationships, model, dashboards, gaps, root }.
//
// Model files (*.view, *.topic, relationships.yaml, model.yaml, or the /models/:id/yaml JSON) and dashboard exports
// in ATA's shape (`{ document, dashboard: { queryPresentations, metadata }, filterConfig }`) are read by ATA's own
// loader (read/omni/via-powerbi/vendor/omni.mjs loadOmni, unchanged; only its loading half is used, never its Power BI
// converter). Two more dashboard document shapes Omni produces are read here and normalised to ATA's:
//   - the document import / export (`dashboard.queryPresentationCollection.queryPresentationCollectionMemberships`)
//   - the v2 document (`{ name, queryPresentations: { data: { id: {...} } } }`)

import fs from 'node:fs';
import path from 'node:path';
import { loadOmni } from '../via-powerbi/vendor/omni.mjs';

function walk(p, out = []) {
  const st = fs.statSync(p);
  if (st.isFile()) { out.push(p); return out; }
  for (const f of fs.readdirSync(p)) if (!f.startsWith('.') && f !== 'node_modules') walk(path.join(p, f), out);
  return out;
}

// another dashboard document shape -> ATA's ({ document, dashboard: { queryPresentations, metadata }, filterConfig })
export function normaliseDashboard(j, file) {
  if (j?.dashboard?.queryPresentations) return null; // ATA's loader reads it
  const coll = j?.dashboard?.queryPresentationCollection;
  if (coll && Array.isArray(coll.queryPresentationCollectionMemberships)) {
    const qps = coll.queryPresentationCollectionMemberships.map((m) => m.queryPresentation).filter(Boolean);
    return {
      file, document: { name: j.document?.name || j.name || file, identifier: j.document?.identifier || j.identifier || file },
      dashboard: { queryPresentations: qps.map(qpOf), metadata: j.dashboard.metadata || {} },
      filterConfig: j.filterConfig || coll.filterConfig || j.dashboard.filterConfig || {},
    };
  }
  if (j?.queryPresentations?.data && typeof j.queryPresentations.data === 'object') {
    const qps = Object.entries(j.queryPresentations.data).map(([id, q]) => ({ id, ...q }));
    return {
      file, v2: true, document: { name: j.name || file, identifier: j.identifier || j.name || file },
      dashboard: { queryPresentations: qps.map(qpOf), metadata: j.metadata || {} },
      filterConfig: j.filterConfig || {},
    };
  }
  return null;
}

const qpOf = (q) => ({ ...q, id: String(q.id ?? q.miniUuid ?? q.queryIdentifierMapKey ?? ''), visConfig: q.visConfig || q.query?.visConfig || {} });

export function loadProject(input) {
  const root = path.resolve(input);
  const proj = loadOmni([root]);
  proj.root = root;
  // the other document shapes (a v2 document is the same dashboard as its import document: read once)
  const extra = [];
  for (const f of walk(root).filter((x) => /\.json$/i.test(x))) {
    let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    const d = normaliseDashboard(j, path.basename(f));
    if (d) extra.push(d);
  }
  const names = new Set(proj.dashboards.map((d) => d.document?.name));
  for (const d of extra.filter((x) => !x.v2)) if (!names.has(d.document.name)) { names.add(d.document.name); proj.dashboards.push(d); }
  for (const d of extra.filter((x) => x.v2)) if (!names.has(d.document.name)) { names.add(d.document.name); proj.dashboards.push(d); }
  // a view's schema folder only counts when the view isn't directly in the input folder
  for (const v of proj.views.values()) {
    const inRoot = path.isAbsolute(String(v.file)) ? path.dirname(v.file) === root : v.schemaDir === '.';
    v.folderSchema = inRoot || v.schemaDir === '.' ? undefined : v.schemaDir;
  }
  return proj;
}
