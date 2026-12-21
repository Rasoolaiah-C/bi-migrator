// Streamlit app (Python source folder) -> bi-summary.json, through ATA's streamlit-to-powerbi converter.
//
//   const { summary, residue } = await streamlitToSummary(input, { sources, name, dialect, entry, extract });
//
// `input`: the app folder (streamlit_app.py / app.py / main.py / Home.py, pages/, sql/, lib/ ...), the entry
// .py file itself, or an upload folder holding the app in a sub-folder (the shallowest folder with one of
// those entry files is taken). The Python is read statically by ATA's JavaScript reader: it is never executed,
// so no Python runtime is needed. `sources` maps st.connection names (or "*") to warehouses, the same file as
// ATA's --sources; `entry` overrides the entry script (relative to the app folder).
// Formula language: Python (pandas groupby / st.metric / chart patterns); SQL loaders become SQL tables.
// vendor/ = ATA/plugins/streamlit-to-powerbi/skills/streamlit-to-powerbi/scripts/lib/ (unchanged; testkit.mjs left out).

import fs from 'node:fs';
import path from 'node:path';
import { convertStreamlit } from './vendor/streamlit.mjs';
import { ataToSummary, filesUnder } from '../../via-powerbi-runner.mjs';

const ENTRIES = ['streamlit_app.py', 'app.py', 'main.py', 'Home.py'];

// -> { dir, entry }: the app folder and, when it has to be said, the entry script
export function locateApp(input, entry) {
  if (!fs.statSync(input).isDirectory()) return { dir: path.dirname(input), entry: entry || path.basename(input) };
  if (entry || ENTRIES.some((f) => fs.existsSync(path.join(input, f)))) return { dir: input, entry };
  const depth = (f) => f.split(path.sep).length;
  const hits = filesUnder(input).filter((f) => ENTRIES.includes(path.basename(f)))
    .sort((a, b) => depth(a) - depth(b) || ENTRIES.indexOf(path.basename(a)) - ENTRIES.indexOf(path.basename(b)));
  return { dir: hits.length ? path.dirname(hits[0]) : input };
}

export const spec = {
  tool: 'streamlit', language: 'python', objectType: 'app',
  convert: (input, opts) => {
    const app = locateApp(input, opts.entry);
    return convertStreamlit(app.dir, { sources: opts.sources || {}, dialect: opts.dialect, entry: app.entry, name: opts.name });
  },
};

export const streamlitToSummary = (input, opts = {}) => ataToSummary(spec, input, opts);
