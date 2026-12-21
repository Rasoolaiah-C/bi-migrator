// Every case in test-data/<tool>/converter/ -> its BI summary (shared by backend tests). Cached per process.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testData, converterTools } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FE = {
  powerbi: ['powerbi/direct', 'powerbiToSummary'], looker: ['looker/via-powerbi', 'lookerToSummary'], tableau: ['tableau/via-powerbi', 'tableauToSummary'],
  thoughtspot: ['thoughtspot/via-powerbi', 'thoughtspotToSummary'], omni: ['omni/via-powerbi', 'omniToSummary'], mode: ['mode/via-powerbi', 'modeToSummary'],
  hex: ['hex/via-powerbi', 'hexToSummary'], metabase: ['metabase/via-powerbi', 'metabaseToSummary'], streamlit: ['streamlit/via-powerbi', 'streamlitToSummary'],
  domo: ['domo/via-powerbi', 'domoToSummary'], quicksight: ['quicksight/via-powerbi', 'quicksightToSummary'], sisense: ['sisense/via-powerbi', 'sisenseToSummary'],
  gooddata: ['gooddata/via-powerbi', 'gooddataToSummary'], microstrategy: ['microstrategy/via-powerbi', 'microstrategyToSummary'], spotfire: ['spotfire/via-powerbi', 'spotfireToSummary'],
};

export function fixtureInputs() {
  const out = [];
  for (const tool of converterTools()) {
    if (!FE[tool]) continue;
    const dir = testData(tool, 'converter');
    for (const name of fs.readdirSync(dir).sort()) {
      if (name === 'sources.json' || name.endsWith('.csv')) continue;
      const inp = path.join(dir, name);
      const src = [path.join(inp, 'sources.json'), path.join(dir, 'sources.json')].find((s) => fs.existsSync(s) && fs.statSync(s).isFile());
      out.push({ tool, name, input: inp, sources: src ? JSON.parse(fs.readFileSync(src, 'utf8')) : undefined });
    }
  }
  return out;
}

const cache = new Map();
export async function fixtureSummary({ tool, name, input, sources }) {
  const k = `${tool}/${name}`;
  if (!cache.has(k)) {
    const [mod, fn] = FE[tool];
    const f = (await import(`../read/${mod}/index.mjs`))[fn];
    cache.set(k, Promise.resolve(f(input, { sources })).then((r) => r.summary));
  }
  return cache.get(k);
}
