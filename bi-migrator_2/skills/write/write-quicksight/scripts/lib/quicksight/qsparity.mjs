// Parity: source-tool numbers vs Amazon Quick Sight numbers, per visual.
// Canonical copy: shared/lib/quicksight/ (vendored into every *-to-quicksight plugin).
//
// Quick Sight has no API that runs a visual's query, so the Quick Sight side is each visual's
// "Export to CSV" (the converter publishes dashboards with CSV export on), saved as
// <VisualId>.csv. The source side is the source tool's own result for the same visual (CSV or
// query rows). Each plan entry lists header candidates for both sides:
//   { visualId, dims: [{ sourceCaption, derivation, src: [..], qs: [..] }], measures: [same] }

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

export const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9%]+/g, '');
const AGG_WORDS = ['sum', 'sum of', 'avg', 'average', 'average of', 'avg.', 'min', 'min.', 'minimum', 'minimum of', 'max', 'max.', 'maximum', 'maximum of', 'count', 'count of', 'cnt', 'countd', 'count distinct', 'count distinct of', 'distinct count', 'distinct count of', 'distinct_count', 'median', 'median of'];
const DATE_WORDS = { yr: 'Year', qr: 'Quarter', mn: 'Month', dy: 'Day', wk: 'Week', wd: 'Weekday', tyr: 'Year', tqr: 'Quarter', tmn: 'Month', twk: 'Week', tdy: 'Day', mdy: 'Day', my: 'Month', qy: 'Quarter', year: 'Year', quarter: 'Quarter', month: 'Month', day: 'Day', week: 'Week' };

// header candidates: explicit list + aggregation / date-part wrappings of the caption
export function candidates(f, side) {
  const base = [...(f[side] || [])];
  const cap = f.sourceCaption || '';
  if (cap) base.push(cap);
  const out = new Set(base.map(norm));
  for (const b of base) {
    for (const w of AGG_WORDS) { out.add(norm(`${w}(${b})`)); out.add(norm(`${w} ${b}`)); out.add(norm(`${b} (${w})`)); }
    for (const d of String(f.derivation || '').split(':')) if (DATE_WORDS[d]) { out.add(norm(`${DATE_WORDS[d]} of ${b}`)); out.add(norm(`${DATE_WORDS[d]}(${b})`)); out.add(norm(`${b} (${DATE_WORDS[d]})`)); }
  }
  out.delete('');
  return out;
}

// Tableau "Measure Names / Measure Values" long format -> wide
export function widen(rows) {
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

export const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return v;
  const s = String(v).trim().replace(/[$€£,%\s]/g, '').replace(/^\((.*)\)$/, '-$1');
  if (s === '' || /^(null|n\/a|-)$/i.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
};

const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export function keyVal(v) {
  if (v === null || v === undefined || v === '' || v === 'Null' || v === '%null%' || v === 'null' || v === '(empty)') return '∅';
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}([T ]|$)/.test(s)) return s.slice(0, 10);
  if (/^\d{1,2}\/\d{1,2}\/\d{4}/.test(s) || (/[A-Za-z]{3,}/.test(s) && /\b\d{4}\b/.test(s) && !/[^A-Za-z0-9 ,.]/.test(s))) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return iso(d);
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

// srcRows / qsRows: arrays of objects (CSV rows or query rows)
export function compareVisual(plan, srcRows, qsRows, tol = { abs: 0.01, rel: 1e-6 }) {
  srcRows = widen(srcRows);
  const sh = srcRows[0] ? Object.keys(srcRows[0]) : [];
  const qh = qsRows[0] ? Object.keys(qsRows[0]) : [];
  const fields = [...plan.dims.map((d) => ({ ...d, isM: false })), ...plan.measures.map((m) => ({ ...m, isM: true }))];
  const usedS = new Set(); const usedQ = new Set();
  const find = (heads, used, f, side) => { const c = candidates(f, side); const h = heads.find((x) => !used.has(x) && c.has(norm(x))); if (h) used.add(h); return h; };
  for (const f of fields) { f.s = find(sh, usedS, f, 'src'); f.q = find(qh, usedQ, f, 'qs'); }
  let byPosition = false;
  if (fields.some((f) => !f.q) && qh.length === fields.length) {
    // Quick Sight exports the field wells in order: fall back to position, and say so
    fields.forEach((f, k) => { f.q = qh[k]; });
    byPosition = true;
  }
  if (!srcRows.length) return { verdict: 'NO_SOURCE_DATA', detail: 'the source tool returned no rows' };
  if (!qsRows.length) return { verdict: 'NO_TARGET_DATA', detail: 'the Quick Sight export has no rows' };
  const unmatched = fields.filter((f) => !f.s || !f.q).map((f) => `${f.sourceCaption || f.qs?.[0]}${!f.s ? ' (source)' : ''}${!f.q ? ' (Quick Sight)' : ''}`);
  if (unmatched.length) return { verdict: 'UNMATCHED_COLUMNS', unmatched, sourceHeaders: sh, quicksightHeaders: qh };
  const dims = fields.filter((f) => !f.isM); const meas = fields.filter((f) => f.isM);
  const index = (rows, side) => {
    const m = new Map();
    for (const r of rows) {
      const k = dims.map((d) => keyVal(r[d[side]])).join(' | ');
      if (m.has(k) && meas.length) { const prev = m.get(k); for (const x of meas) prev[x[side]] = String((num(prev[x[side]]) || 0) + (num(r[x[side]]) || 0)); } else m.set(k, { ...r });
    }
    return m;
  };
  const S = index(srcRows, 's'); const Q = index(qsRows, 'q');
  const mismatches = []; const missing = []; const extra = [];
  for (const [k, sr] of S) {
    const qr = Q.get(k);
    if (!qr) { if (meas.length && meas.every((m) => !num(sr[m.s]))) continue; missing.push(k); continue; }
    for (const m of meas) {
      const a = num(sr[m.s]); const b = num(qr[m.q]);
      const pctA = /%/.test(String(sr[m.s] ?? '')); const pctB = /%/.test(String(qr[m.q] ?? ''));
      const A = pctA && !pctB && b !== null && Math.abs(b) <= 1.5 ? a / 100 : a;
      const B = pctB && !pctA && a !== null && Math.abs(a) <= 1.5 ? b / 100 : b;
      if (!close(A, B, tol)) mismatches.push({ key: k, measure: m.sourceCaption || m.q, source: sr[m.s], quicksight: qr[m.q] });
    }
  }
  for (const [k, qr] of Q) if (!S.has(k) && (!meas.length || meas.some((m) => num(qr[m.q])))) extra.push(k);
  const verdict = mismatches.length || missing.length || extra.length ? 'FAIL' : 'PASS';
  return { verdict, byPosition, rows: { source: S.size, quicksight: Q.size }, mismatches: mismatches.slice(0, 50), missing: missing.slice(0, 50), extra: extra.slice(0, 50), mismatchCount: mismatches.length, missingCount: missing.length, extraCount: extra.length };
}

export function parityReportMd(title, results) {
  const counts = results.reduce((m, x) => ({ ...m, [x.verdict]: (m[x.verdict] || 0) + 1 }), {});
  const md = [`# Parity report (${title})`, '', `Verdicts: ${Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(' · ')}`, '', '| Page | Visual | Id | Verdict | Detail |', '|---|---|---|---|---|'];
  for (const x of results) {
    const detail = x.verdict === 'FAIL' ? `${x.mismatchCount} value mismatches, ${x.missingCount} missing rows, ${x.extraCount} extra rows — e.g. ${JSON.stringify(x.mismatches[0] || x.missing[0] || x.extra[0])}`
      : x.verdict === 'UNMATCHED_COLUMNS' ? `could not match: ${x.unmatched.join(', ')} (source headers: ${x.sourceHeaders.join(', ')}; Quick Sight headers: ${x.quicksightHeaders.join(', ')})`
        : x.verdict === 'PASS' ? `${x.rows.source} rows${x.byPosition ? ' (Quick Sight columns matched by position)' : ''}` : x.detail || '';
    md.push(`| ${x.page || ''} | ${String(x.worksheet || x.title || '').replace(/\|/g, '\\|')} | ${x.visualId} | ${x.verdict} | ${String(detail).replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`);
  }
  return { counts, md: md.join('\n') + '\n' };
}
