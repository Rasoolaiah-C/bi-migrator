// Minimal, dependency-free XML reader for Tableau .twb / .tds files.
// Produces { name, attrs, children, text } nodes. Handles the XML subset Tableau
// writes: declarations, comments, CDATA, entity refs, self-closing tags.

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
  const root = { name: '#document', attrs: {}, children: [], text: '' };
  const stack = [root];
  let i = 0;
  const n = src.length;
  const attrRe = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;

  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) break;
    if (lt > i) stack[stack.length - 1].text += decodeEntities(src.slice(i, lt));
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      stack[stack.length - 1].text += src.slice(lt + 9, end < 0 ? n : end);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (src[lt + 1] === '?' || src[lt + 1] === '!') {
      const end = src.indexOf('>', lt);
      i = end < 0 ? n : end + 1;
      continue;
    }
    // find tag end, respecting quoted attribute values
    let j = lt + 1;
    let q = null;
    for (; j < n; j++) {
      const c = src[j];
      if (q) { if (c === q) q = null; }
      else if (c === '"' || c === "'") q = c;
      else if (c === '>') break;
    }
    const raw = src.slice(lt + 1, j);
    i = j + 1;
    if (raw[0] === '/') {
      const name = raw.slice(1).trim();
      // pop to matching element (tolerate minor malformation)
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) { stack.length = k; break; }
      }
      continue;
    }
    const selfClose = raw.endsWith('/');
    const body = selfClose ? raw.slice(0, -1) : raw;
    const sp = body.search(/\s/);
    const name = sp < 0 ? body : body.slice(0, sp);
    const attrs = {};
    if (sp >= 0) {
      attrRe.lastIndex = 0;
      let m;
      const rest = body.slice(sp);
      while ((m = attrRe.exec(rest))) attrs[m[1]] = decodeEntities(m[3] !== undefined ? m[3] : m[4]);
    }
    const node = { name, attrs, children: [], text: '' };
    stack[stack.length - 1].children.push(node);
    if (!selfClose) stack.push(node);
  }
  return root;
}

// Tableau prefixes some element names (e.g. "_.fcp.ObjectModelEncapsulateLegacy.true...relation").
export const localName = (name) => {
  const k = name.lastIndexOf('...');
  return k >= 0 ? name.slice(k + 3) : name;
};

export const kids = (node, name) =>
  (node?.children || []).filter((c) => !name || localName(c.name) === name);

export const kid = (node, name) => kids(node, name)[0];

export function findAll(node, name, out = []) {
  for (const c of node?.children || []) {
    if (localName(c.name) === name) out.push(c);
    findAll(c, name, out);
  }
  return out;
}

export const find = (node, name) => findAll(node, name)[0];
