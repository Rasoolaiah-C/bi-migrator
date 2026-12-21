// Dependency-free YAML reader for BI export files (LookML dashboards, ThoughtSpot
// TML, Omni / Hex exports): block mappings and sequences, flow [..] / {..}, quoted and
// plain scalars (multi-line plain scalars fold), block scalars | |- > >-, comments,
// several documents (parseYamlAll). No anchors / aliases / tags (tags are ignored).
// Canonical copy: shared/lib/powerbi/ (vendored into every *-to-powerbi plugin).

export function parseYaml(text) { return parseYamlAll(text)[0] ?? null; }

export function parseYamlAll(text) {
  const docs = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/^---[ \t]*(?:#.*)?$/m);
  const out = [];
  for (const d of docs) {
    const lines = d.split('\n').map((raw, n) => ({ raw, n, indent: raw.match(/^ */)[0].length, text: stripComment(raw).trimEnd() }));
    const p = new Parser(lines);
    p.skipBlank();
    if (p.i >= lines.length) { if (out.length || docs.length === 1) out.push(null); continue; }
    out.push(p.block(lines[p.i].indent));
  }
  return out.length ? out : [null];
}

function stripComment(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) { if (q === "'" && s[i + 1] === "'") { i++; continue; } q = null; } else if (c === '\\' && q === '"') i++; continue; }
    if ((c === '"' || c === "'") && (i === 0 || /[\s:\-\[{,]/.test(s[i - 1]))) q = c;
    else if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i);
  }
  return s;
}

class Parser {
  constructor(lines) { this.L = lines; this.i = 0; }
  skipBlank() { while (this.i < this.L.length && !this.L[this.i].text.trim()) this.i++; }
  cur() { this.skipBlank(); return this.L[this.i]; }

  block(indent) {
    const l = this.cur();
    if (!l) return null;
    const t = l.text.slice(l.indent);
    if (t === '-' || t.startsWith('- ')) return this.seq(l.indent);
    if (keyMatch(t)) return this.map(l.indent);
    return this.plainMulti(indent);
  }

  seq(indent) {
    const arr = [];
    for (;;) {
      const l = this.cur();
      if (!l || l.indent !== indent) break;
      const t = l.text.slice(indent);
      if (!(t === '-' || t.startsWith('- '))) break;
      const rest = t.slice(1).replace(/^ +/, '');
      const off = indent + (t.length - t.slice(1).replace(/^ +/, '').length);
      if (!rest) { this.i++; const n = this.cur(); arr.push(n && n.indent > indent ? this.block(n.indent) : null); continue; }
      // "- key: v" opens an inline mapping whose keys sit at column `off`
      if (keyMatch(rest) && !/^["'[{]/.test(rest)) {
        this.L[this.i] = { ...l, indent: off, text: ' '.repeat(off) + rest };
        arr.push(this.map(off));
        continue;
      }
      if (rest === '-' || rest.startsWith('- ')) {
        this.L[this.i] = { ...l, indent: off, text: ' '.repeat(off) + rest };
        arr.push(this.seq(off));
        continue;
      }
      this.i++;
      arr.push(this.valueAfter(rest, indent));
    }
    return arr;
  }

  map(indent) {
    const obj = {};
    for (;;) {
      const l = this.cur();
      if (!l || l.indent !== indent) break;
      const t = l.text.slice(indent);
      const km = keyMatch(t);
      if (!km) break;
      const key = km.key; const rest = km.rest;
      this.i++;
      if (rest === '') {
        const n = this.cur();
        if (n && (n.indent > indent || (n.indent === indent && /^- |^-$/.test(n.text.slice(indent))))) obj[key] = this.block(n.indent);
        else obj[key] = null;
      } else obj[key] = this.valueAfter(rest, indent);
    }
    return obj;
  }

  // scalar / flow / block scalar that starts on the current line after "key:" or "- "
  valueAfter(rest, indent) {
    const bs = /^([|>])([+-]?)(\d*)\s*$/.exec(rest);
    if (bs) return this.blockScalar(bs[1], bs[2], indent);
    rest = rest.replace(/^!\S+\s*/, '');
    if (rest[0] === '[' || rest[0] === '{') {
      let src = rest;
      while (!balanced(src) && this.i < this.L.length) src += ' ' + this.L[this.i++].text.trim();
      return new Flow(src).value();
    }
    if (rest[0] === '"' || rest[0] === "'") {
      let src = rest;
      while (!closedQuote(src) && this.i < this.L.length) src += '\n' + this.L[this.i++].raw.trim();
      return quoted(src.trim());
    }
    // plain scalar continued on deeper-indented lines
    let s = rest;
    while (this.i < this.L.length) {
      const n = this.L[this.i];
      if (!n.text.trim()) { const k = this.peekNonBlank(); if (k && k.indent > indent && !keyMatch(k.text.slice(k.indent))) { this.i++; s += '\n'; continue; } break; }
      if (n.indent <= indent || keyMatch(n.text.slice(n.indent)) || /^- /.test(n.text.slice(n.indent))) break;
      s += ' ' + n.text.trim(); this.i++;
    }
    return scalar(s.replace(/ ?\n ?/g, '\n').trim());
  }

  peekNonBlank() { let j = this.i; while (j < this.L.length && !this.L[j].text.trim()) j++; return this.L[j]; }

  plainMulti(indent) {
    const parts = [];
    while (this.i < this.L.length) { const n = this.L[this.i]; if (n.text.trim() && n.indent < indent) break; parts.push(n.text.trim()); this.i++; }
    return scalar(parts.join(' ').trim());
  }

  blockScalar(style, chomp, indent) {
    const lines = [];
    let base = null;
    while (this.i < this.L.length) {
      const n = this.L[this.i];
      if (n.raw.trim() === '') { lines.push(''); this.i++; continue; }
      if (n.indent <= indent) break;
      if (base === null) base = n.indent;
      if (n.indent < base) break;
      lines.push(n.raw.slice(base)); this.i++;
    }
    while (lines.length && lines[lines.length - 1] === '' ) lines.pop();
    let s;
    if (style === '|') s = lines.join('\n');
    else s = lines.reduce((acc, x, k) => (k === 0 ? x : acc + (x === '' ? '\n' : (acc.endsWith('\n') ? '' : ' ')) + x), '');
    return chomp === '-' ? s : s + '\n';
  }
}

function keyMatch(t) {
  let m = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*:(?:\s+(.*)|$)/.exec(t);
  if (m) return { key: quoted(m[1]), rest: (m[2] || '').trim() };
  m = /^([^\s"'\[\]{},#&*!|>%@`-][^:#]*?|-[^\s:][^:#]*?)\s*:(?:\s+(.*)|$)/.exec(t);
  if (m) return { key: m[1].trim(), rest: (m[2] || '').trim() };
  return null;
}

function balanced(s) {
  let d = 0; let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '\\' && q === '"') i++; else if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c; else if (c === '[' || c === '{') d++; else if (c === ']' || c === '}') d--;
  }
  return d <= 0;
}

function closedQuote(s) {
  const q = s[0];
  for (let i = 1; i < s.length; i++) {
    if (q === '"' && s[i] === '\\') { i++; continue; }
    if (s[i] === q) { if (q === "'" && s[i + 1] === "'") { i++; continue; } return true; }
  }
  return false;
}

function quoted(s) {
  if (s[0] === "'") return s.slice(1, s.lastIndexOf("'")).replace(/''/g, "'").replace(/\n\s*/g, ' ');
  const body = s.slice(1, s.lastIndexOf('"')).replace(/\n\s*/g, ' ');
  return body.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (_, e) => {
    if (e[0] === 'u' || e[0] === 'x') return String.fromCharCode(parseInt(e.slice(1), 16));
    return { n: '\n', t: '\t', r: '\r', '0': '\0', '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f' }[e] ?? e;
  });
}

export function scalar(s) {
  if (s === '' || s === '~' || s === 'null' || s === 'Null' || s === 'NULL') return null;
  if (/^(true|True|TRUE)$/.test(s)) return true;
  if (/^(false|False|FALSE)$/.test(s)) return false;
  if (/^[-+]?\d+$/.test(s) && Math.abs(Number(s)) <= Number.MAX_SAFE_INTEGER && !/^[-+]?0\d/.test(s)) return Number(s);
  if (/^[-+]?(\d+\.\d*|\.\d+|\d+)([eE][-+]?\d+)?$/.test(s) && !/^[-+]?0\d/.test(s)) return Number(s);
  return s;
}

class Flow {
  constructor(s) { this.s = s; this.i = 0; }
  ws() { while (/\s/.test(this.s[this.i] || '')) this.i++; }
  value() {
    this.ws();
    const c = this.s[this.i];
    if (c === '[') {
      this.i++; const arr = [];
      for (;;) { this.ws(); if (this.s[this.i] === ']') { this.i++; break; } if (this.i >= this.s.length) break; arr.push(this.value()); this.ws(); if (this.s[this.i] === ',') this.i++; }
      return arr;
    }
    if (c === '{') {
      this.i++; const obj = {};
      for (;;) {
        this.ws(); if (this.s[this.i] === '}') { this.i++; break; } if (this.i >= this.s.length) break;
        const k = this.atom(true); this.ws();
        let v = null;
        if (this.s[this.i] === ':') { this.i++; v = this.value(); }
        obj[k] = v; this.ws(); if (this.s[this.i] === ',') this.i++;
      }
      return obj;
    }
    return this.atom(false);
  }
  atom(isKey) {
    this.ws();
    const c = this.s[this.i];
    if (c === '"' || c === "'") {
      let j = this.i + 1;
      for (; j < this.s.length; j++) { if (c === '"' && this.s[j] === '\\') { j++; continue; } if (this.s[j] === c) { if (c === "'" && this.s[j + 1] === "'") { j++; continue; } break; } }
      const v = quoted(this.s.slice(this.i, j + 1)); this.i = j + 1; return v;
    }
    let j = this.i;
    while (j < this.s.length && !/[,\]}]/.test(this.s[j]) && !(isKey && this.s[j] === ':' && /[\s,\]}]|$/.test(this.s[j + 1] || ''))) {
      j++;
    }
    const raw = this.s.slice(this.i, j).trim(); this.i = j;
    return isKey ? raw : scalar(raw);
  }
}
