// MicroStrategy expression text -> a small syntax tree (metric, fact and attribute-form expressions).
//
//   Sum<Distinct=True, UseLookupForAttributes=False>([Net Revenue]) {~+, !Region} <[East Filter]; @1; ->
//   └ function ─┘ └ parameters ──────────────────┘ └ argument ┘ └ level ──────┘ └ conditionality ─┘
//
// Object names are bare (Revenue), bracketed ([Net Revenue]) or braced ({Net Revenue}); `Attr@Form` names a form.
// A `{...}` right after an operand is its level (dimensionality); `<...>` with a `[name]` / `;` right after an
// operand is its conditionality; `|...|` is a transformation. The REST export's `expression.tokens` are joined
// back into this text (tokensText) so both forms read the same way, and the tokens' targets say what a name is.
//
// Nodes: num, str, bool, null, ref { name, form? }, call { fn, params, args }, bin { op, l, r }, un { op, e },
//        lvl { e, units, report, reportFilter } (a level on e), cond { e, filter } (conditionality),
//        xform { e, text } (transformation), bare level { t: 'lvl', e: null } (a level with no operand).

import { Residue } from '../../../summary/neutral.mjs';

// REST tokens -> text (object references keep their bracketed value) + what each referenced name is
export function tokensText(tokens) {
  const parts = []; const hints = new Map();
  for (const t of tokens || []) {
    if (t.type === 'end_of_text') break;
    let v = String(t.value ?? '');
    if (t.type === 'object_reference' || t.type === 'column_reference') {
      const nm = t.target?.name || v.replace(/^\[(.*)\]$/, '$1');
      if (t.target) hints.set(nm.toLowerCase(), { subType: t.target.subType, id: t.target.objectId, column: t.type === 'column_reference' });
      v = `[${nm.replace(/]/g, ']]')}]`;
    } else if (t.type === 'string' && !/^["']/.test(v)) v = `"${v.replace(/"/g, '""')}"`;
    parts.push(v);
  }
  return { text: parts.join(' '), hints };
}

const KW = new Set(['and', 'or', 'not', 'true', 'false', 'null', 'in', 'between', 'like']);
// level item: [grouping prefix] name [filtering suffix]
const GROUP_PREFIX = [['<|', 'beginning_lookup'], ['>|', 'ending_lookup'], ['!', 'none'], ['<', 'beginning_fact'], ['>', 'ending_fact']];
const FILTER_SUFFIX = { '+': 'standard', '%': 'absolute', '*': 'ignore' };

export function parseExpr(text) {
  const p = new Parser(String(text ?? ''));
  const e = p.expr();
  p.ws();
  if (p.i < p.s.length) throw new Residue(`unexpected "${p.s.slice(p.i, p.i + 20)}" in the expression`);
  return e;
}

class Parser {
  constructor(s) { this.s = s; this.i = 0; }
  ws() { while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++; }
  peek(re) { this.ws(); re.lastIndex = this.i; const m = re.exec(this.s); return m && m.index === this.i ? m : null; }
  eat(re) { const m = this.peek(re); if (m) this.i += m[0].length; return m; }
  need(re, what) { const m = this.eat(re); if (!m) throw new Residue(`expected ${what} at "${this.s.slice(this.i, this.i + 20)}"`); return m; }

  expr() { return this.or(); }
  or() { let l = this.and(); while (this.eat(/or\b/iy)) l = { t: 'bin', op: 'OR', l, r: this.and() }; return l; }
  and() { let l = this.not(); while (this.eat(/and\b/iy)) l = { t: 'bin', op: 'AND', l, r: this.not() }; return l; }
  not() { if (this.eat(/not\b/iy)) return { t: 'un', op: 'NOT', e: this.not() }; return this.cmp(); }
  cmp() {
    const l = this.add();
    const m = this.eat(/<>|!=|<=|>=|=|<|>/y);
    if (m) return { t: 'bin', op: m[0] === '!=' ? '<>' : m[0], l, r: this.add() };
    if (this.eat(/not\s+in\b/iy)) return { t: 'in', e: l, list: this.list(), not: true };
    if (this.eat(/in\b/iy)) return { t: 'in', e: l, list: this.list(), not: false };
    if (this.eat(/between\b/iy)) { const lo = this.add(); this.need(/and\b/iy, 'And'); return { t: 'between', e: l, lo, hi: this.add() }; }
    if (this.eat(/like\b/iy)) return { t: 'like', e: l, pat: this.add() };
    return l;
  }
  list() { this.need(/\(/y, '('); const out = [this.expr()]; while (this.eat(/,/y)) out.push(this.expr()); this.need(/\)/y, ')'); return out; }
  add() { let l = this.mul(); for (let m; (m = this.eat(/[+-]/y));) l = { t: 'bin', op: m[0], l, r: this.mul() }; return l; }
  mul() { let l = this.unary(); for (let m; (m = this.eat(/[*/]/y));) l = { t: 'bin', op: m[0], l, r: this.unary() }; return l; }
  unary() {
    if (this.eat(/-/y)) return { t: 'un', op: '-', e: this.unary() };
    if (this.eat(/\+/y)) return this.unary();
    return this.postfix(this.primary());
  }

  // a level, a conditionality and a transformation after an operand
  postfix(e) {
    for (;;) {
      this.ws();
      const c = this.s[this.i];
      if (c === '{') { const body = this.balanced('{', '}'); e = { t: 'lvl', e, ...parseLevel(body) }; continue; }
      if (c === '<') {
        const close = this.s.indexOf('>', this.i);
        const body = close > 0 ? this.s.slice(this.i + 1, close) : '';
        if (close > 0 && (/;/.test(body) || /^\s*\[[^\]]*\]\s*$/.test(body))) { this.i = close + 1; e = { t: 'cond', e, ...parseCond(body) }; continue; }
        return e;
      }
      if (c === '|') { const close = this.s.indexOf('|', this.i + 1); if (close < 0) throw new Residue('an unterminated transformation |…|'); const text = this.s.slice(this.i + 1, close).trim(); this.i = close + 1; e = { t: 'xform', e, text }; continue; }
      return e;
    }
  }

  // text between an opening bracket at i and its match (nested pairs of the same kind allowed)
  balanced(open, close) {
    let d = 0; const start = this.i;
    for (; this.i < this.s.length; this.i++) {
      const c = this.s[this.i];
      if (c === '"' || c === "'") { const q = c; this.i++; while (this.i < this.s.length && this.s[this.i] !== q) this.i++; continue; }
      if (c === open) d++;
      else if (c === close && --d === 0) { this.i++; return this.s.slice(start + 1, this.i - 1); }
    }
    throw new Residue(`unbalanced ${open}${close}`);
  }

  primary() {
    this.ws();
    const c = this.s[this.i];
    if (c === undefined) throw new Residue('the expression ends early');
    if (c === '(') { this.i++; const e = this.expr(); this.need(/\)/y, ')'); return e; }
    let m;
    if ((m = this.eat(/\d+(\.\d+)?([eE][+-]?\d+)?|\.\d+/y))) return { t: 'num', v: Number(m[0]) };
    if (c === '"' || c === "'") {
      this.i++; let out = '';
      for (;;) {
        if (this.i >= this.s.length) throw new Residue('an unterminated string');
        const ch = this.s[this.i++];
        if (ch === c) { if (this.s[this.i] === c) { out += c; this.i++; continue; } break; }
        out += ch;
      }
      return { t: 'str', v: out };
    }
    if (c === '[') return this.form({ t: 'ref', name: this.bracketName() });
    if (c === '{') {
      const body = this.balanced('{', '}');
      // a braced name, unless it reads as a level (then it has no operand: `{~+, Region}` on its own)
      if (isLevelText(body)) return { t: 'lvl', e: null, ...parseLevel(body), text: `{${body}}` };
      return this.form({ t: 'ref', name: body.trim() });
    }
    if ((m = this.eat(/[A-Za-z_][\w]*/y))) {
      const word = m[0];
      // Fn<params>( or Fn(
      const save = this.i;
      this.ws();
      let params = null;
      if (this.s[this.i] === '<') {
        const at = this.i;
        try { params = parseParams(this.balanced('<', '>')); this.ws(); if (this.s[this.i] !== '(') { this.i = at; params = null; } } catch { this.i = at; params = null; }
      }
      if (this.s[this.i] === '(' && (params || !KW.has(word.toLowerCase()))) {
        this.i++;
        const args = [];
        this.ws();
        if (this.s[this.i] === ')') this.i++;
        else { args.push(this.expr()); while (this.eat(/[,;]/y)) args.push(this.expr()); this.need(/\)/y, ')'); }
        return { t: 'call', fn: word, params: params || {}, args };
      }
      this.i = save;
      const lw = word.toLowerCase();
      if (lw === 'true' || lw === 'false') return { t: 'bool', v: lw === 'true' };
      if (lw === 'null') return { t: 'null' };
      return this.form({ t: 'ref', name: word });
    }
    throw new Residue(`unexpected "${this.s.slice(this.i, this.i + 20)}"`);
  }

  bracketName() {
    let out = ''; this.i++;
    for (;;) {
      if (this.i >= this.s.length) throw new Residue('an unterminated [name]');
      const ch = this.s[this.i++];
      if (ch === ']') { if (this.s[this.i] === ']') { out += ']'; this.i++; continue; } break; }
      out += ch;
    }
    return out.trim();
  }

  // Attr@Form, Attr@[Form name]
  form(ref) {
    if (this.s[this.i] !== '@') return ref;
    this.i++;
    const form = this.s[this.i] === '[' ? this.bracketName() : this.need(/[A-Za-z_][\w]*/y, 'a form name')[0];
    return { ...ref, form };
  }
}

export const isLevelText = (body) => { const b = body.trim(); return b === '' || /^[~^!<>]/.test(b) || /,/.test(b) || /[+%*]$/.test(b); };

// level text -> { report: bool, reportFilter, units: [{ name, grouping, filtering }] }
export function parseLevel(body) {
  const out = { report: false, reportFilter: null, units: [], raw: body.trim() };
  if (!body.trim()) return out;
  for (let item of splitTop(body, ',')) {
    item = item.trim().replace(/^<\s*\|/, '<|').replace(/^>\s*\|/, '>|').replace(/^~\s+/, '~');
    if (!item) continue;
    if (/^~/.test(item)) { out.report = true; out.reportFilter = item.slice(1).trim() ? FILTER_SUFFIX[item.slice(1).trim()] || item.slice(1).trim() : 'none'; continue; }
    if (item === '^') { out.unsupported = '^ (the level of the report\'s template only)'; continue; }
    let grouping = 'standard';
    for (const [pre, g] of GROUP_PREFIX) if (item.startsWith(pre)) { grouping = g; item = item.slice(pre.length).trim(); break; }
    let filtering = 'none';
    const last = item.slice(-1);
    if (FILTER_SUFFIX[last]) { filtering = FILTER_SUFFIX[last]; item = item.slice(0, -1).trim(); }
    const name = item.replace(/^\[(.*)\]$/s, '$1').replace(/^\{(.*)\}$/s, '$1').trim();
    out.units.push({ name, grouping, filtering });
  }
  return out;
}

// conditionality text: [Filter]; @n; - (the embedding options are kept as written)
function parseCond(body) {
  const parts = splitTop(body, ';').map((x) => x.trim());
  return { filter: parts[0].replace(/^\[(.*)\]$/s, '$1').trim(), options: parts.slice(1) };
}

// Distinct=True, BreakBy={Year}, SortBy=(Month, Revenue) -> { distinct: 'True', breakby: '{Year}', ... } (keys lower-cased)
function parseParams(body) {
  const out = {};
  for (const item of splitTop(body, ',')) {
    const m = /^\s*([A-Za-z_]\w*)\s*=\s*([\s\S]*?)\s*$/.exec(item);
    if (!m) { if (item.trim()) throw new Error('not a parameter list'); continue; }
    out[m[1].toLowerCase()] = m[2];
  }
  return out;
}

// a parameter's attribute list ({Year, Region} or (Month)) -> names
export function paramNames(v) {
  const s = String(v ?? '').trim().replace(/^[{(]([\s\S]*)[)}]$/, '$1');
  return splitTop(s, ',').map((x) => x.trim().replace(/^\[(.*)\]$/s, '$1').replace(/^\{(.*)\}$/s, '$1').trim()).filter(Boolean);
}

export function splitTop(s, sep) {
  const out = []; let d = 0; let cur = ''; let q = null;
  for (const c of String(s)) {
    if (q) { cur += c; if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if ('([{'.includes(c)) d++;
    else if (')]}'.includes(c)) d--;
    if (c === sep && d === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

// a node back to MicroStrategy text (helper metrics' source_expression)
export function mstrText(n) {
  switch (n?.t) {
    case 'num': return String(n.v);
    case 'str': return `"${n.v}"`;
    case 'bool': return n.v ? 'True' : 'False';
    case 'null': return 'Null';
    case 'ref': return `[${n.name}]${n.form ? `@${n.form}` : ''}`;
    case 'bin': return `(${mstrText(n.l)} ${n.op} ${mstrText(n.r)})`;
    case 'un': return n.op === 'NOT' ? `Not ${mstrText(n.e)}` : `-${mstrText(n.e)}`;
    case 'in': return `${mstrText(n.e)}${n.not ? ' Not' : ''} In (${n.list.map(mstrText).join(', ')})`;
    case 'between': return `${mstrText(n.e)} Between ${mstrText(n.lo)} And ${mstrText(n.hi)}`;
    case 'like': return `${mstrText(n.e)} Like ${mstrText(n.pat)}`;
    case 'call': { const ps = Object.entries(n.params || {}); return `${n.fn}${ps.length ? `<${ps.map(([k, v]) => `${k}=${v}`).join(', ')}>` : ''}(${n.args.map(mstrText).join(', ')})`; }
    case 'lvl': return `${n.e ? mstrText(n.e) : ''} {${n.raw ?? ''}}`.trim();
    case 'cond': return `${mstrText(n.e)} <[${n.filter}]${n.options?.length ? `; ${n.options.join('; ')}` : ''}>`;
    case 'xform': return `${mstrText(n.e)} |${n.text}|`;
    default: return '';
  }
}
