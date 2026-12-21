// Every fixture under tests/fixtures/<tool>/ -> its BI summary (shared by backend tests). Cached per process.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, 'fixtures');
const FE = {
  powerbi: ['powerbi', 'powerbiToSummary'], looker: ['looker', 'lookerToSummary'], tableau: ['tableau', 'tableauToSummary'],
  thoughtspot: ['thoughtspot', 'thoughtspotToSummary'], omni: ['omni', 'omniToSummary'], mode: ['mode', 'modeToSummary'],
  hex: ['hex', 'hexToSummary'], metabase: ['metabase', 'metabaseToSummary'], streamlit: ['streamlit', 'streamlitToSummary'],
  domo: ['domo', 'domoToSummary'], quicksight: ['quicksight', 'quicksightToSummary'], sisense: ['sisense', 'sisenseToSummary'],
  gooddata: ['gooddata', 'gooddataToSummary'], microstrategy: ['microstrategy', 'microstrategyToSummary'], spotfire: ['spotfire', 'spotfireToSummary'],
};

export function fixtureInputs() {
  const out = [];
  for (const tool of fs.readdirSync(FIX).sort()) {
    if (!FE[tool]) continue;
    const dir = path.join(FIX, tool);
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
    const f = (await import(`../frontends/${mod}/index.mjs`))[fn];
    cache.set(k, Promise.resolve(f(input, { sources })).then((r) => r.summary));
  }
  return cache.get(k);
}
