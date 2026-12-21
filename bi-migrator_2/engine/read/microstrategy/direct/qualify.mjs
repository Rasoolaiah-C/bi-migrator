// MicroStrategy filter qualifications (REST modeling shape: qualification.tree) -> a neutral boolean condition.
//
//   operator and / or / not                          -> AND / OR / NOT
//   predicate_form_qualification (Region@ID In …)     -> a comparison on the form's column
//   predicate_element_list (Region In {East, West})   -> IN on the ID form (element ids h<id>;<attribute>)
//   predicate_filter_qualification                    -> the referenced filter's own qualification
//   predicate_custom / custom_expression              -> its expression text, read as a row-level expression
//   metric / relationship / report / prompt qualifications have no neutral form (Residue)
//
// env: attr(ref) -> attr record; attrCol(attr, form, purpose) -> { ref, type }; filterObject(ref) -> filter object;
//      rowExpr(text) -> neutral AST (row level, names = attributes / facts)

import { N, Residue } from '../../../summary/neutral.mjs';

const OPS = {
  equals: '=', not_equals: '<>', greater: '>', greater_equal: '>=', less: '<', less_equal: '<=',
  between: 'between', not_between: 'not_between', in: 'in', not_in: 'not_in', like: 'like', not_like: 'not_like',
  contains: 'contains', not_contains: 'not_contains', begins_with: 'begins_with', not_begins_with: 'not_begins_with', ends_with: 'ends_with', not_ends_with: 'not_ends_with',
  is_null: 'is_null', is_not_null: 'is_not_null',
};
const norm = (f) => String(f ?? '').toLowerCase().replace(/([a-z])([A-Z])/g, '$1_$2').replace(/[\s-]+/g, '_');

export function qualify(tree, env, depth = 0) {
  if (depth > 20) throw new Residue('filters that reference each other in a cycle');
  const attrs = [];
  const walk = (n) => {
    if (!n || typeof n !== 'object') throw new Residue('an empty qualification');
    const type = norm(n.type);
    const fn = norm(n.function || n.predicateTree?.function);
    if (type === 'operator' || (!type && ['and', 'or', 'not'].includes(fn))) {
      const kids = (n.children || []).map(walk);
      if (fn === 'not') { if (kids.length !== 1) throw new Residue('NOT over several qualifications'); return N.not(kids[0]); }
      if (!['and', 'or'].includes(fn) || !kids.length) throw new Residue(`the operator ${n.function}`);
      return kids.reduce((x, y) => N.bin(fn.toUpperCase(), x, y));
    }
    const pt = n.predicateTree || n;
    switch (type) {
      case 'predicate_form_qualification': {
        const attr = env.attr(pt.attribute);
        if (!attr) throw new Residue(`it qualifies ${pt.attribute?.name || 'an attribute'}, which isn't in the export`);
        attrs.push(attr);
        const col = env.attrCol(attr, pt.form?.name || pt.form?.objectId || null, 'filter', pt.form);
        const vals = constants(pt.parameters || []);
        return compare(N.ref(col.ref), col.type, OPS[norm(pt.function)] || norm(pt.function), vals);
      }
      case 'predicate_element_list': {
        const attr = env.attr(pt.attribute);
        if (!attr) throw new Residue(`it lists elements of ${pt.attribute?.name || 'an attribute'}, which isn't in the export`);
        attrs.push(attr);
        const els = pt.elements || [];
        const ids = els.map((e) => /^h(.*);[0-9A-F]{32}/i.exec(String(e.elementId ?? e.id ?? ''))?.[1]);
        let col; let vals;
        if (els.length && ids.every((x) => x !== undefined)) { col = env.attrCol(attr, 'ID', 'filter'); vals = ids; }
        else { col = env.attrCol(attr, null, 'filter'); vals = els.map((e) => e.display ?? e.name); if (vals.some((v) => v === undefined)) throw new Residue('element list without element ids or names'); }
        const op = norm(pt.function) === 'not_in' ? 'not_in' : 'in';
        return compare(N.ref(col.ref), col.type, op, vals);
      }
      case 'predicate_filter_qualification': {
        const f = env.filterObject(pt.filter || pt.predicateTree?.filter);
        if (!f) throw new Residue(`it reads the filter ${pt.filter?.name || '?'}, which isn't in the export`);
        const r = qualify(f.qualification?.tree || f.qualification, env, depth + 1);
        attrs.push(...r.attrs);
        return r.cond;
      }
      case 'predicate_custom': case 'predicate_custom_expression': case 'custom_expression': {
        const text = pt.expression?.text ?? pt.expression ?? n.predicateText;
        if (!text) throw new Residue('a custom qualification without its expression');
        return env.rowExpr(String(text), attrs);
      }
      default:
        throw new Residue(`a ${String(n.type || 'qualification').replace(/_/g, ' ')}${n.predicateText ? ` (${n.predicateText})` : ''} has no neutral form`);
    }
  };
  const cond = walk(tree);
  return { cond, attrs: [...new Set(attrs)] };
}

// parameters -> [{ value, type }]
function constants(ps) {
  const out = [];
  for (const p of ps) {
    const kind = norm(p.parameterType);
    if (kind === 'constant' && p.constant) out.push(...[].concat(p.constant.value).map((v) => ({ value: v, type: norm(p.constant.type) })));
    else if (kind === 'array' && (p.constants || p.constant)) out.push(...[].concat(p.constants || p.constant).flatMap((c) => [].concat(c.value).map((v) => ({ value: v, type: norm(c.type) }))));
    else throw new Residue(`a ${p.parameterType || 'non-constant'} parameter (a prompt, metric or object) in the qualification`);
  }
  return out;
}

export function literal(v, colType) {
  const s = String(v.value ?? v);
  if (colType === 'integer' || colType === 'number') { if (!/^-?\d+(\.\d+)?$/.test(s.trim())) throw new Residue(`'${s}' compared with a number`); return N.num(Number(s)); }
  if (colType === 'date' || colType === 'timestamp') {
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(s) || /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
    if (!m) throw new Residue(`the date '${s}' isn't in a known format`);
    const iso = m[0].includes('/') ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : m[1];
    return N.cast(N.str(iso), 'DATE');
  }
  if (colType === 'boolean') { if (!/^(true|false|1|0)$/i.test(s)) throw new Residue(`'${s}' compared with a boolean`); return N.bool(/^(true|1)$/i.test(s)); }
  return N.str(s);
}

export function compare(x, colType, op, vals) {
  const L = () => vals.map((v) => literal(v, colType));
  const like = (pre, post, not) => {
    if (vals.length !== 1) throw new Residue(`${op} with ${vals.length} values`);
    const s = String(vals[0].value ?? vals[0]);
    if (/[%_]/.test(s)) throw new Residue(`${op} '${s}': the value holds a LIKE wildcard (% or _)`);
    return N.like(x, N.str(`${pre}${s}${post}`), not);
  };
  switch (op) {
    case '=': case '<>': case '>': case '>=': case '<': case '<=':
      if (vals.length !== 1) throw new Residue(`${op} with ${vals.length} values`);
      return N.bin(op, x, L()[0]);
    case 'in': case 'not_in': if (!vals.length) throw new Residue('IN with no values'); return vals.length === 1 ? N.bin(op === 'in' ? '=' : '<>', x, L()[0]) : N.in(x, L(), op === 'not_in');
    case 'between': case 'not_between': {
      if (vals.length !== 2) throw new Residue('BETWEEN without two values');
      const [lo, hi] = L();
      const c = N.bin('AND', N.bin('>=', x, lo), N.bin('<=', x, hi));
      return op === 'between' ? c : N.not(c);
    }
    case 'like': case 'not_like': if (vals.length !== 1) throw new Residue('LIKE with several patterns'); return N.like(x, N.str(String(vals[0].value)), op === 'not_like');
    case 'contains': case 'not_contains': return like('%', '%', op.startsWith('not'));
    case 'begins_with': case 'not_begins_with': return like('', '%', op.startsWith('not'));
    case 'ends_with': case 'not_ends_with': return like('%', '', op.startsWith('not'));
    case 'is_null': return N.isnull(x);
    case 'is_not_null': return N.isnull(x, true);
    default: throw new Residue(`the operator ${op} has no neutral form`);
  }
}
