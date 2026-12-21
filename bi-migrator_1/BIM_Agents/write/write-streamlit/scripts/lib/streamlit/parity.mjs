// Streamlit side of the parity gate: the CSVs the generated app's parity_export.py writes
// (<element id>.csv, headers = the query's column names), reshaped for powerbi/parity.mjs.
// Canonical copy: shared/lib/streamlit/ (vendored into every *-to-streamlit plugin).

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// <dir>/<eid>.csv -> text | { error } | null
export function readElementCsv(dir, eid) {
  const p = path.join(dir, `${eid}.csv`);
  if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
  const e = path.join(dir, `${eid}.error.txt`);
  if (fs.existsSync(e)) return { error: fs.readFileSync(e, 'utf8').split('\n')[0] };
  return null;
}

// Run the app's parity_export.py (same .streamlit/secrets.toml as the app) into outDir.
export function runExport(appDir, outDir, python) {
  const cands = python ? [python] : process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
  const bin = cands.find((c) => spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0);
  if (!bin) throw new Error('no python on PATH to run parity_export.py — run it yourself and pass --streamlit-csv-dir');
  if (!fs.existsSync(path.join(appDir, '.streamlit', 'secrets.toml'))) throw new Error(`${appDir}/.streamlit/secrets.toml is missing — copy secrets.toml.example and fill in the warehouse login first`);
  const r = spawnSync(bin, [path.join(appDir, 'parity_export.py'), '--out', outDir], { cwd: appDir, encoding: 'utf8' });
  if (r.status !== 0 && !fs.existsSync(outDir)) throw new Error(`parity_export.py failed: ${(r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' ')}`);
  return outDir;
}

// Streamlit rows keyed the way compareVisual reads its "target" side:
// dimensions as `streamlit[<column>]`, measures as `[<measure>]`.
export function asTargetRows(plan, rows) {
  return rows.map((r) => {
    const o = {};
    for (const d of plan.dimensions) o[`${d.table}[${d.column}]`] = tableauDisplay(d.derivation, r[d.target]);
    for (const m of plan.measures) o[`[${m.measure}]`] = r[m.target];
    return o;
  });
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// A date-part value from SQL, written the way Tableau's view data shows it.
export function tableauDisplay(deriv, v) {
  if (v === undefined || v === null || v === '') return v;
  const n = Number(v);
  const d = /^\d{4}-\d{2}-\d{2}/.test(String(v)) ? String(v).slice(0, 10) : null;
  switch (deriv) {
    case 'mn': return Number.isInteger(n) && n >= 1 && n <= 12 ? MONTHS[n - 1] : v;
    case 'qr': return Number.isInteger(n) ? `Q${n}` : v;
    case 'wd': return Number.isInteger(n) && n >= 1 && n <= 7 ? DAYS[n - 1] : v;
    case 'tyr': return d ? d.slice(0, 4) : v;
    case 'tqr': case 'qy': return d ? `Q${Math.floor((Number(d.slice(5, 7)) - 1) / 3) + 1} ${d.slice(0, 4)}` : v;
    case 'tmn': case 'my': return d ? `${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}` : v;
    default: return v;
  }
}
