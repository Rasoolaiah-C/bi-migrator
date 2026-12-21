// A small XML reader for Cognos files (report specifications, Framework Manager model.xml) that keeps mixed
// content in order: an FM <expression> interleaves text with <refobj> / <refobjViaShortcut> elements, and the
// expression is only readable with both in sequence.
//
//   const root = parseXml(text);       // { name: '#document', attrs, children, nodes, text }
//   node.children  elements only        node.nodes  elements and text strings, in document order
//   node.text      all direct text, concatenated
//
// Namespace prefixes are dropped from element names (Cognos writes default namespaces only).

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeEntities(s) {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    return e in ENTITIES ? ENTITIES[e] : m;
  });
}

export function parseXml(src) {
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
  const root = { name: '#document', attrs: {}, children: [], nodes: [], text: '' };
  const stack = [root];
  const addText = (t) => { if (!t) return; const top = stack[stack.length - 1]; top.text += t; top.nodes.push(t); };
  let i = 0;
  const n = src.length;
  const attrRe = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) { addText(decodeEntities(src.slice(i))); break; }
    if (lt > i) addText(decodeEntities(src.slice(i, lt)));
    if (src.startsWith('<!--', lt)) { const end = src.indexOf('-->', lt + 4); i = end < 0 ? n : end + 3; continue; }
    if (src.startsWith('<![CDATA[', lt)) { const end = src.indexOf(']]>', lt + 9); addText(src.slice(lt + 9, end < 0 ? n : end)); i = end < 0 ? n : end + 3; continue; }
    if (src[lt + 1] === '?' || src[lt + 1] === '!') { const end = src.indexOf('>', lt); i = end < 0 ? n : end + 1; continue; }
    let j = lt + 1; let q = null;
    for (; j < n; j++) { const c = src[j]; if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if (c === '>') break; }
    const raw = src.slice(lt + 1, j);
    i = j + 1;
    if (raw[0] === '/') {
      const name = local(raw.slice(1).trim());
      for (let k = stack.length - 1; k > 0; k--) if (stack[k].name === name) { stack.length = k; break; }
      continue;
    }
    const selfClose = raw.endsWith('/');
    const body = selfClose ? raw.slice(0, -1) : raw;
    const sp = body.search(/\s/);
    const name = local(sp < 0 ? body : body.slice(0, sp));
    const attrs = {};
    if (sp >= 0) { attrRe.lastIndex = 0; let m; const rest = body.slice(sp); while ((m = attrRe.exec(rest))) attrs[m[1]] = decodeEntities(m[3] !== undefined ? m[3] : m[4]); }
    const node = { name, attrs, children: [], nodes: [], text: '' };
    const top = stack[stack.length - 1];
    top.children.push(node); top.nodes.push(node);
    if (!selfClose) stack.push(node);
  }
  return root;
}

const local = (s) => s.replace(/^[^:]*:/, '');

export const kids = (n, name) => (n ? n.children.filter((c) => !name || c.name === name) : []);
export const kid = (n, name) => (n ? n.children.find((c) => c.name === name) : undefined);
export const txt = (n) => (n ? n.text.trim() : '');
// every descendant element with this name (depth first, document order)
export function findAll(n, name, out = []) {
  if (!n) return out;
  for (const c of n.children) { if (c.name === name) out.push(c); findAll(c, name, out); }
  return out;
}
// all text below a node, in order
export function deepText(n) { return n.nodes.map((x) => (typeof x === 'string' ? x : deepText(x))).join(''); }
