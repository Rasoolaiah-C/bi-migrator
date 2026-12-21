// LookML reader: .model.lkml / .view.lkml / .explore.lkml text -> plain objects.
//
//   key: value            scalars (yes/no stay strings, numbers stay strings)
//   key: [a, "b", k: v]   lists (k: v pairs become { k: v } objects)
//   key: name { ... }     named blocks -> obj[key] = [{ $name: name, ... }, ...]
//   key: { ... }          anonymous blocks -> obj[key] = [{ ... }, ...]
//   sql*: ... ;;          raw text up to ;; (sql, sql_on, sql_table_name, html, expression, ...)
//
// Repeated scalar keys keep every value in obj.$all[key] (include:, allowed_value: ...).

const RAW_KEY = /^(sql\w*|html|expression|link_html|sql_preamble)$/;

export function parseLookml(text, file = '') {
  const s = String(text).replace(/\r\n?/g, '\n');
  let i = 0;
  const err = (m) => { const line = s.slice(0, i).split('\n').length; throw new Error(`${file}:${line}: ${m}`); };
  const ws = () => {
    for (;;) {
      while (i < s.length && /[\s,]/.test(s[i])) i++;
      if (s[i] === '#') { while (i < s.length && s[i] !== '\n') i++; continue; }
      break;
    }
  };
  const ident = () => {
    const m = /^[+]?[A-Za-z0-9_.\-$*/\\+]+/.exec(s.slice(i));
    if (!m) return null;
    i += m[0].length;
    return m[0];
  };
  const str = () => {
    const q = s[i++]; let v = '';
    while (i < s.length && s[i] !== q) { if (s[i] === '\\' && i + 1 < s.length) { v += s[i + 1]; i += 2; continue; } v += s[i++]; }
    i++;
    return v;
  };
  const raw = () => {
    const j = s.indexOf(';;', i);
    if (j < 0) err('unterminated ;; block');
    const v = s.slice(i, j).trim();
    i = j + 2;
    return v;
  };
  const value = () => {
    ws();
    const c = s[i];
    if (c === '"' || c === "'") return str();
    if (c === '[') {
      i++; const arr = [];
      for (;;) {
        ws();
        if (s[i] === ']') { i++; break; }
        if (i >= s.length) err('unterminated list');
        const save = i;
        const k = s[i] === '"' ? null : ident();
        ws();
        if (k && s[i] === ':' && s[i + 1] !== ':') { i++; const v = value(); arr.push({ [k]: v }); continue; }
        i = save;
        if (s[i] === '{') { i++; arr.push(block()); continue; }
        arr.push(s[i] === '"' || s[i] === "'" ? str() : ident() ?? err(`bad list item near '${s.slice(i, i + 20)}'`));
      }
      return arr;
    }
    if (c === '{') { i++; return block(); }
    const v = ident();
    if (v === null) err(`expected a value near '${s.slice(i, i + 20)}'`);
    return v;
  };
  const put = (obj, k, v, asList) => {
    if (asList) { (obj[k] ||= []).push(v); return; }
    if (k in obj) { obj.$all ||= {}; obj.$all[k] ||= [obj[k]]; obj.$all[k].push(v); }
    obj[k] = v;
  };
  function block(top = false) {
    const obj = {};
    for (;;) {
      ws();
      if (i >= s.length) { if (!top) err('unterminated block'); return obj; }
      if (s[i] === '}') { if (top) err('unexpected }'); i++; return obj; }
      const k = ident();
      if (!k) err(`expected a key near '${s.slice(i, i + 30)}'`);
      ws();
      if (s[i] !== ':') err(`expected ':' after ${k}`);
      i++;
      if (RAW_KEY.test(k)) {
        // sql_trigger_value / sql_table_name etc. — raw up to ;;
        put(obj, k, raw());
        continue;
      }
      ws();
      if (s[i] === '{') { i++; put(obj, k, block(), true); continue; }
      const v = value();
      ws();
      if (s[i] === '{' && typeof v === 'string') { i++; const b = block(); b.$name = v; put(obj, k, b, true); continue; }
      put(obj, k, v);
    }
  }
  return block(true);
}

// Looker filter-expression strings ("a,b", "-x", ">=10", "NULL", "%foo%", "[1,5]")
// -> { include } | { exclude } | { range } | { contains } | null (unsupported)
export function parseLookerFilter(expr, type = 'string') {
  const e = String(expr ?? '').trim();
  if (!e || e === '%') return { all: true };
  if (type === 'yesno') return /^yes$/i.test(e) ? { include: ['Yes'] } : /^no$/i.test(e) ? { include: ['No'] } : null;
  if (type === 'number') {
    const br = /^([\[(])\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*([\])])$/.exec(e);
    if (br) return br[1] === '(' ? null : { range: { min: br[2], max: br[3], ...(br[4] === ')' ? { maxExclusive: true } : {}) } };
    const parts = e.split(/\s*,\s*|\s+OR\s+/i);
    const vals = []; let range = null;
    for (const p of parts) {
      let m;
      if (/^-?\d+(\.\d+)?$/.test(p)) vals.push(p);
      else if ((m = /^(>=|<=|>|<)\s*(-?\d+(?:\.\d+)?)$/.exec(p)) && parts.length === 1) {
        range = m[1].startsWith('>') ? { min: m[2], minExclusive: m[1] === '>' } : { max: m[2], maxExclusive: m[1] === '<' };
      } else if ((m = /^\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]$/.exec(p)) && parts.length === 1) range = { min: m[1], max: m[2] };
      else if ((m = /^(>=|>)\s*(-?\d+(?:\.\d+)?)\s+AND\s+(<=|<)\s*(-?\d+(?:\.\d+)?)$/i.exec(p)) && parts.length === 1) range = { min: m[2], minExclusive: m[1] === '>', max: m[4], maxExclusive: m[3] === '<' };
      else if (/^NULL$/i.test(p)) vals.push(null);
      else if (/^NOT NULL$/i.test(p) && parts.length === 1) return { notNull: true };
      else if (/^-NULL$/i.test(p) && parts.length === 1) return { notNull: true };
      else if ((m = /^(?:NOT\s+|<>|!=)\s*(-?\d+(?:\.\d+)?)$/i.exec(p)) && parts.length === 1) return { exclude: [m[1]] };
      else return null;
    }
    if (range) return range.minExclusive ? null : { range };
    return { include: vals };
  }
  // string: comma list, -x excludes, %x% contains, NULL / EMPTY
  const parts = splitCsv(e);
  const inc = []; const exc = [];
  for (const p of parts) {
    if (/^-?NULL$/i.test(p)) { (p.startsWith('-') ? exc : inc).push(null); continue; }
    if (/^-?EMPTY$/i.test(p)) { (p.startsWith('-') ? exc : inc).push(''); continue; }
    if (/[%_]/.test(p.replace(/\\[%_]/g, ''))) return null;
    if (p.startsWith('-')) exc.push(unescape(p.slice(1))); else inc.push(unescape(p));
  }
  if (inc.length && exc.length) return null;
  return inc.length ? { include: inc } : { exclude: exc };
}

function unescape(s) { return s.replace(/\^(.)/g, '$1').replace(/\\(.)/g, '$1'); }
function splitCsv(e) {
  const out = []; let cur = ''; let q = false;
  for (let k = 0; k < e.length; k++) {
    const c = e[k];
    if (c === '^' && k + 1 < e.length) { cur += c + e[++k]; continue; }
    if (c === '"') { q = !q; continue; }
    if (c === ',' && !q) { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  out.push(cur.trim());
  return out.filter((x) => x !== '');
}
