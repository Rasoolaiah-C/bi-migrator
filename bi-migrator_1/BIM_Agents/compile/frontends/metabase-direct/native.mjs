// A native (SQL) Metabase question -> the SQL of a summary table.
//
//   expandNative(card, env) -> { sql, template, unreadable, params, fieldFilters, notes }
//   env = { cards: Map(id -> card), snippets: Map(name -> content), param(tag, card) -> { name } }
//
// Metabase's template tags, as Metabase itself substitutes them:
//   {{var}}         text / number / date variable -> its default as a SQL literal in `sql` (what the question shows
//                   when nobody sets it); `template` keeps ${param:<Name>} there (the value as a SQL literal), and
//                   the variable becomes a summary parameter
//   [[ ... ]]       optional clause: kept when every variable in it has a value, dropped otherwise (`template`
//                   keeps the brackets: "only when the parameter is set")
//   {{field_filter}} dimension tag with no value -> 1 = 1 (Metabase's own "no filter")
//   {{#12-name}}    another question: its SQL as a sub-query (native questions only)
//   {{snippet: x}}  a snippet's text, when the export holds the snippet
// A required variable without a default, a reference to a structured question or an unknown snippet leave the
// table without runnable SQL (`unreadable` says why).

const TAG = /\{\{\s*([^}]+?)\s*\}\}/g;
const sqlStr = (s) => `'${String(s).replace(/'/g, "''")}'`;

function literal(tag, v) {
  const one = (x) => (tag.type === 'number' && Number.isFinite(Number(x)) ? String(Number(x)) : sqlStr(x));
  return Array.isArray(v) ? v.map(one).join(', ') : one(v);
}

export function expandNative(card, env, depth = 0) {
  const nq = card.dataset_query?.native || {};
  const tags = nq['template-tags'] || {};
  const out = { sql: null, template: null, unreadable: null, params: [], fieldFilters: [], notes: [] };
  if (depth > 5) { out.unreadable = 'question references nest more than 5 levels'; return out; }
  const text = String(nq.query ?? '');
  const fail = (why) => { if (!out.unreadable) out.unreadable = why; return ''; };

  // one tag -> [sql text | null (no value), template text]
  const sub = (name) => {
    const tag = tags[name] || Object.values(tags).find((t) => t?.name === name);
    if (/^snippet:/i.test(name) || tag?.type === 'snippet') {
      const sn = tag?.['snippet-name'] || name.replace(/^snippet:\s*/i, '');
      const content = env.snippets.get(sn);
      if (content === undefined) return [fail(`SQL snippet "${sn}" isn't in the export`), ''];
      return [content, content];
    }
    if (/^#\d+/.test(name) || tag?.type === 'card') {
      const id = Number(tag?.['card-id'] ?? /^#(\d+)/.exec(name)?.[1]);
      const ref = env.cards.get(id);
      if (!ref) return [fail(`question ${name} isn't in the export`), ''];
      if (ref.dataset_query?.type !== 'native') return [fail(`question ${name} is a structured question (its SQL isn't in the export)`), ''];
      const inner = expandNative(ref, env, depth + 1);
      if (inner.unreadable) return [fail(`question ${name}: ${inner.unreadable}`), ''];
      out.params.push(...inner.params); out.notes.push(...inner.notes);
      return [`(${inner.sql.replace(/;\s*$/, '')})`, `(${inner.template.replace(/;\s*$/, '')})`];
    }
    if (!tag) return [fail(`{{${name}}} has no template-tag definition`), ''];
    if (tag.type === 'dimension') {
      out.fieldFilters.push({ tag: name, dimension: tag.dimension, title: tag['display-name'] || name });
      if (tag.default !== undefined && tag.default !== null) out.notes.push(`field filter {{${name}}} defaults to ${JSON.stringify(tag.default)} in Metabase; the table loads every row (1 = 1)`);
      return ['1 = 1', '1 = 1'];
    }
    if (['text', 'number', 'date', 'boolean'].includes(tag.type) || !tag.type) {
      const p = env.param(tag, card);
      if (!out.params.includes(p.name)) out.params.push(p.name);
      const has = tag.default !== undefined && tag.default !== null && !(Array.isArray(tag.default) && !tag.default.length);
      if (tag.type === 'date' && has) out.notes.push(`date variable {{${name}}} is written as the text literal ${literal(tag, tag.default)}; the warehouse converts it to a date`);
      return [has ? literal(tag, tag.default) : null, `\${param:${p.name}}`];
    }
    return [fail(`template tag {{${name}}} of type ${tag.type}`), ''];
  };

  let sql = ''; let template = ''; let k = 0;
  const OPT = /\[\[([\s\S]*?)\]\]/g;
  const fill = (chunk, optional) => {
    let s = ''; let t = ''; let last = 0; let missing = false;
    for (const m of chunk.matchAll(TAG)) {
      const [v, tv] = sub(m[1]);
      s += chunk.slice(last, m.index); t += chunk.slice(last, m.index); last = m.index + m[0].length;
      if (v === null) missing = true;
      s += v ?? ''; t += tv;
    }
    s += chunk.slice(last); t += chunk.slice(last);
    if (missing && !optional) fail(`a required variable in "${chunk.trim().slice(0, 60)}" has no default value`);
    return { s: missing ? '' : s, t: optional ? `[[${t}]]` : t };
  };
  for (const m of text.matchAll(OPT)) {
    const a = fill(text.slice(k, m.index), false); sql += a.s; template += a.t;
    const b = fill(m[1], true); sql += b.s; template += b.t;
    k = m.index + m[0].length;
  }
  const z = fill(text.slice(k), false); sql += z.s; template += z.t;
  if (out.unreadable) return out;
  out.sql = sql.trim().replace(/;\s*$/, '');
  out.template = template.trim().replace(/;\s*$/, '');
  out.params = [...new Set(out.params)];
  return out;
}
