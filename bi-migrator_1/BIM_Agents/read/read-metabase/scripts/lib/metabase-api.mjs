// Metabase API (same env as the other read-metabase scripts): MB_BASE + MB_KEY (API key) or MB_SESSION /
// MB_USER + MB_PASS. Live intake (database metadata, dashboards, cards) and Metabase-side
// parity (/api/card/:id/query). Never prints credentials.

let session = process.env.MB_SESSION || null;
const base = () => { const b = process.env.MB_BASE; if (!b) throw new Error('MB_BASE is not set'); return b.replace(/\/+$/, ''); };

async function headers() {
  if (process.env.MB_KEY) return { 'x-api-key': process.env.MB_KEY };
  if (!session) {
    if (!process.env.MB_USER || !process.env.MB_PASS) throw new Error('set MB_KEY, MB_SESSION, or MB_USER + MB_PASS');
    const r = await fetch(`${base()}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: process.env.MB_USER, password: process.env.MB_PASS }) });
    if (!r.ok) throw new Error(`Metabase sign-in failed: HTTP ${r.status}`);
    session = (await r.json()).id;
  }
  return { 'x-metabase-session': session };
}

export async function mb(method, p, body) {
  const r = await fetch(`${base()}${p}`, { method, headers: { ...(await headers()), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) throw new Error(`Metabase ${method} ${p}: HTTP ${r.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

export const metadata = (dbId) => mb('GET', `/api/database/${dbId}/metadata`);
export const dashboard = (id) => mb('GET', `/api/dashboard/${id}`);
export const card = (id) => mb('GET', `/api/card/${id}`);

// card result -> rows keyed by column display name
export async function cardRows(id) {
  const j = await mb('POST', `/api/card/${id}/query`, {});
  const cols = (j.data?.cols || []).map((c) => c.display_name || c.name);
  return (j.data?.rows || []).map((r) => Object.fromEntries(r.map((v, k) => [cols[k], v])));
}
