// Parity: source-tool chart data (CSV) vs Power BI DAX results, per visual.
// Canonical copy: shared/lib/powerbi/ (vendored into every *-to-powerbi plugin).
// Plan fields carry `sourceCaption` (the header the source tool exports).

export function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = []; let field = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; } else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  const [header = [], ...data] = rows;
  return data.map((r) => Object.fromEntries(header.map((h, k) => [h, r[k] ?? ''])));
}

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9%]+/g, '');
const AGG_WORD = { sum: ['sum', 'sum of'], avg: ['avg', 'average', 'average of'], min: ['min', 'minimum of'], max: ['max', 'maximum of'], cnt: ['cnt', 'count', 'count of'], ctd: ['ctd', 'countd', 'count distinct of', 'distinct count of'], med: ['median', 'median of'] };
const DATE_WORD = { yr: 'Year', qr: 'Quarter', mn: 'Month', dy: 'Day', wk: 'Week', wd: 'Weekday', tyr: 'Year', tqr: 'Quarter', tmn: 'Month', twk: 'Week', tdy: 'Day', mdy: 'Day', my: 'Month', qy: 'Quarter' };

function candidates(f, isMeasure) {
  const cap = f.sourceCaption || f.tableauCaption || f.sourceField || f.tableauField || '';
  const out = new Set([cap, f.column, f.measure].filter(Boolean));
  for (const d of (f.derivation || '').split(':')) {
    for (const w of AGG_WORD[d] || []) { out.add(`${w}(${cap})`); out.add(`${w} ${cap}`); }
    if (DATE_WORD[d]) { out.add(`${DATE_WORD[d]} of ${cap}`); out.add(`${DATE_WORD[d]}(${cap})`); }
  }
  if (isMeasure && f.measure) out.add(f.measure.replace(/^(Sum|Average|Min|Max|Count|Distinct Count|Median) of /, ''));
  return [...out].map(norm);
}

// Tableau "Measure Names / Measure Values" long format -> wide
function widen(rows) {
  const h = rows[0] ? Object.keys(rows[0]) : [];
  if (!h.includes('Measure Names') || !h.includes('Measure Values')) return rows;
  const dims = h.filter((x) => x !== 'Measure Names' && x !== 'Measure Values');
  const by = new Map();
  for (const r of rows) {
    const k = dims.map((d) => r[d]).join('\u0001');
    if (!by.has(k)) by.set(k, Object.fromEntries(dims.map((d) => [d, r[d]])));
    by.get(k)[r['Measure Names']] = r['Measure Values'];
  }
  return [...by.values()];
}

const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return v;
  const s = String(v).replace(/[$,%\s]/g, '').replace(/^\((.*)\)$/, '-$1');
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
};

function keyVal(v) {
  if (v === null || v === undefined || v === '' || v === 'Null' || v === '%null%') return '∅';
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return s.slice(0, 10);
  if (/^[A-Za-z]+ \d{4}$/.test(s) || /^\d{1,2}\/\d{1,2}\/\d{4}/.test(s)) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  const n = Number(s.replace(/,/g, ''));
  if (s !== '' && Number.isFinite(n)) return String(n);
  return s.toLowerCase();
}

function close(a, b, tol) {
  if (a === null || b === null) return a === b || (a === null && b === 0) || (b === null && a === 0);
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  const diff = Math.abs(a - b);
  return diff <= tol.abs || diff <= tol.rel * Math.max(Math.abs(a), Math.abs(b));
}

// plan: one parity-plan visual; tabRows: parsed CSV objects; pbiRows: executeQueries rows
export function compareVisual(plan, tabRows, pbiRows, tol = { abs: 0.01, rel: 1e-6 }) {
  tabRows = widen(tabRows);
  const tabHeaders = tabRows[0] ? Object.keys(tabRows[0]) : [];
  const pbiHeaders = pbiRows[0] ? Object.keys(pbiRows[0]) : [];
  const findTab = (f, isM) => { const c = candidates(f, isM); return tabHeaders.find((h) => c.includes(norm(h))); };
  const findPbi = (f, isM) => {
    if (isM) return pbiHeaders.find((h) => h === `[${f.measure}]` || h === f.measure);
    return pbiHeaders.find((h) => h === `${f.table}[${f.column}]` || h === `'${f.table}'[${f.column}]` || h.endsWith(`[${f.column}]`));
  };
  const dims = plan.dimensions.map((d) => ({ ...d, tab: findTab(d, false), pbi: findPbi(d, false) }));
  const meas = plan.measures.map((m) => ({ ...m, tab: findTab(m, true), pbi: findPbi(m, true) }));
  const unmatched = [...dims, ...meas].filter((f) => !f.tab || !f.pbi).map((f) => f.column || f.measure);
  if (!tabRows.length) return { verdict: 'NO_SOURCE_DATA', detail: 'the source tool returned no rows' };
  if (unmatched.length) return { verdict: 'UNMATCHED_COLUMNS', unmatched, tableauHeaders: tabHeaders, powerbiHeaders: pbiHeaders };

  const index = (rows, side) => {
    const m = new Map();
    for (const r of rows) {
      const k = dims.map((d) => keyVal(r[d[side]])).join(' | ');
      m.set(k, r);
    }
    return m;
  };
  const T = index(tabRows, 'tab');
  const P = index(pbiRows, 'pbi');
  const mismatches = []; const missing = []; const extra = [];
  for (const [k, tr] of T) {
    const pr = P.get(k);
    if (!pr) {
      if (meas.every((m) => num(tr[m.tab]) === null || num(tr[m.tab]) === 0)) continue;
      missing.push(k); continue;
    }
    for (const m of meas) {
      const a = num(tr[m.tab]); const b = num(pr[m.pbi]);
      const isPct = /%/.test(String(tr[m.tab] ?? '')) && b !== null && Math.abs(b) <= 1.5;
      if (!close(isPct ? a / 100 : a, b, tol)) mismatches.push({ key: k, measure: m.measure, tableau: tr[m.tab], powerbi: pr[m.pbi] });
    }
  }
  for (const [k, pr] of P) if (!T.has(k) && meas.some((m) => num(pr[m.pbi]) !== null && num(pr[m.pbi]) !== 0)) extra.push(k);
  const verdict = mismatches.length || missing.length || extra.length ? 'FAIL' : 'PASS';
  return { verdict, rows: { tableau: T.size, powerbi: P.size }, mismatches: mismatches.slice(0, 50), missing: missing.slice(0, 50), extra: extra.slice(0, 50), mismatchCount: mismatches.length, missingCount: missing.length, extraCount: extra.length };
}
