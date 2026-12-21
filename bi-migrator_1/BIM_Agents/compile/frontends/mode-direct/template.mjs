// Templated query SQL -> the query with its parameters as ${param:Name}, wherever that is exact.
//
//   const r = bindTemplate(sql, { style: 'mode' | 'hex', param: (name) => ({ name, type, def, multi }) | null });
//   r = { sql, used: [names bound as ${param:...}], fixed: [{ name, why }], problems: [text], raw: bool }
//
// Mode (Liquid) pastes a parameter's text into the SQL as is, so `{{ p }}` is exact as ${param:p} only where the
// pasted text is a literal: a number parameter written bare (`amount >= {{ min }}`), or a text / date parameter
// that is a whole quoted literal (`region = '{{ region }}'`). Hex (Jinja) binds `{{ p }}` as a query parameter,
// so a single-valued input written bare is exact. Anything else (a text parameter pasted as SQL, a list, a Jinja /
// Liquid filter such as `| sqlsafe`) is fixed at its default value and reported; `{% ... %}` control flow keeps the
// SQL as written (it can't run in the target until rewritten) and is reported.

const TAG = /('?)\{\{\s*([A-Za-z_][A-Za-z0-9_.]*)\s*((?:\|[^}]*)?)\}\}('?)/g;

export function bindTemplate(sql, { style, param }) {
  const used = new Set(); const fixed = []; const problems = [];
  const text = String(sql);
  if (/\{%/.test(text)) return { sql: text, used: [], fixed, problems: [`${style === 'mode' ? 'Liquid' : 'Jinja'} control flow ({% ... %}) can't be expressed in the query`], raw: true };
  const out = text.replace(TAG, (m, q1, name, filters, q2) => {
    const quoted = q1 === "'" && q2 === "'";
    const p = param(name);
    if (!p) { problems.push(`{{ ${name} }} isn't a parameter or input of the ${style === 'mode' ? 'report' : 'project'}`); return m; }
    let exact = false;
    if (!filters.trim() && !p.multi) {
      if (style === 'mode') exact = quoted ? p.type !== 'number' : p.type === 'number';
      else exact = !quoted;
    }
    if (exact) { used.add(p.name); return `${q1 && !quoted ? q1 : ''}\${param:${p.name}}${q2 && !quoted ? q2 : ''}`; }
    if (p.def === undefined || p.def === null) { problems.push(`{{ ${name}${filters ? ` ${filters.trim()}` : ''} }} has no default value`); return m; }
    const why = filters.trim() ? `its filter (${filters.trim()}) changes the pasted text` : p.multi ? 'it holds several values (a list)' : style === 'mode' ? (quoted ? 'it is a number written inside quotes' : 'Mode pastes its text into the SQL as code, not as a value') : 'it sits inside a quoted literal';
    fixed.push({ name: p.name, why });
    const lit = renderDefault(p.def, style, quoted || /\bsqlsafe\b/.test(filters));
    return `${q1 && !quoted ? q1 : ''}${quoted ? `'${lit}'` : lit}${q2 && !quoted ? q2 : ''}`;
  });
  return { sql: out, used: [...used], fixed, problems, raw: false };
}

// the text the tool would paste for the default value
function renderDefault(v, style, quoted) {
  if (quoted) return Array.isArray(v) ? v.join(',') : String(v);
  // Mode writes a multiselect's values as a quoted, comma-separated list
  if (style === 'mode') return Array.isArray(v) ? v.map((x) => (typeof x === 'number' ? String(x) : `'${String(x).replace(/'/g, "''")}'`)).join(',') : String(v);
  const one = (x) => (typeof x === 'number' ? String(x) : typeof x === 'boolean' ? (x ? 'TRUE' : 'FALSE') : `'${String(x).replace(/'/g, "''")}'`);
  return Array.isArray(v) ? `(${v.map(one).join(', ')})` : one(v);
}

// a default value -> the parameter's neutral type
export function typeOfValue(v, declared) {
  const d = String(declared || '').toLowerCase();
  if (/(number|numeric|int|float|decimal|slider)/.test(d)) return 'number';
  if (/date|time/.test(d)) return 'date';
  if (/(bool|checkbox|toggle|switch)/.test(d)) return 'boolean';
  if (d && !/(select|dropdown|text|string|multi|^$)/.test(d)) return 'text';
  const x = Array.isArray(v) ? v[0] : v;
  if (typeof x === 'number' || (typeof x === 'string' && /^-?\d+(\.\d+)?$/.test(x.trim()) && !/(select|dropdown|text|string|multi)/.test(d))) return 'number';
  if (typeof x === 'boolean') return 'boolean';
  if (typeof x === 'string' && /^\d{4}-\d{2}-\d{2}/.test(x) && !/(select|dropdown|text|string|multi)/.test(d)) return 'date';
  return 'text';
}
