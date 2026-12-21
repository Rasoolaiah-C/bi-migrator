// Tiny XML writer for Tableau workbooks. Tableau writes single-quoted attributes with
// &apos; / &quot; escaping; we do the same so diffs against Desktop-saved files stay small.

import crypto from 'node:crypto';

export const escAttr = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/'/g, '&apos;').replace(/"/g, '&quot;').replace(/\r?\n/g, '&#10;');
export const escText = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// el('zone', { id: 1 }, [children...]) ; children may be strings (already-escaped text) or nodes
export function el(name, attrs = {}, children = []) {
  return { name, attrs, children: [].concat(children).filter((c) => c !== null && c !== undefined && c !== false) };
}
export const text = (s) => ({ text: String(s ?? '') });

export function render(node, depth = 0) {
  const pad = '  '.repeat(depth);
  if (node.text !== undefined) return pad + escText(node.text);
  const attrs = Object.entries(node.attrs || {})
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => ` ${k}='${escAttr(v)}'`).join('');
  const kids = node.children || [];
  if (!kids.length) return `${pad}<${node.name}${attrs} />`;
  if (kids.length === 1 && kids[0].text !== undefined) return `${pad}<${node.name}${attrs}>${escText(kids[0].text)}</${node.name}>`;
  return `${pad}<${node.name}${attrs}>\n${kids.map((k) => render(k, depth + 1)).join('\n')}\n${pad}</${node.name}>`;
}

export const hash = (s, n = 32) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, n).toUpperCase();
export const uuid = (s) => {
  const h = hash(s, 32);
  return `{${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}}`;
};

// Tableau bracketed identifier: [name] with ] doubled
export const br = (s) => `[${String(s).replace(/\]/g, ']]')}]`;
