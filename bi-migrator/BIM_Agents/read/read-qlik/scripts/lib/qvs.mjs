// Qlik load script (.qvs) -> final tables, mapping tables, variables.
//
// Mirrors the table-resolution rules of qlik-to-sigma's qlik_load_script.py
// (labels, unlabeled loads, preceding loads, RESIDENT inheritance, auto-
// concatenation, DROP TABLE) and adds what a Power BI model also needs:
// file vs SQL sources, INLINE data, MAPPING tables, SET/LET variables,
// explicit CONCATENATE / JOIN, Section Access. Anything it cannot carry over is
// reported as a gap — the script is never half-executed.

const IDENT = String.raw`(?:\[[^\]]+\]|"[^"]+"|[A-Za-z_$][\w$.]*)`;
export const unq = (s) => {
  s = String(s ?? '').trim();
  if ((s.startsWith('[') && s.endsWith(']')) || (s.startsWith('"') && s.endsWith('"')) || (s.startsWith('`') && s.endsWith('`'))) return s.slice(1, -1);
  return s;
};

function maskComments(qvs) {
  const blank = (m) => m.replace(/[^\n]/g, ' ');
  // REM statements, /* */ and // (but not lib:// or http://)
  return qvs
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/(^|[^:A-Za-z0-9])\/\/[^\n]*/g, (m, p) => p + blank(m.slice(p.length)))
    .replace(/(^|;)\s*REM\b[^;]*/gi, (m) => blank(m));
}

export function splitTop(text, sep) {
  const parts = []; let cur = ''; let depth = 0; let q = null;
  for (const ch of text) {
    if (q) { cur += ch; if (ch === q) q = null; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { q = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[') depth++;
    if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    if (ch === sep && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

// "expr AS alias" | "Field" | "[My Field]" | "*"
export function fieldRecord(token) {
  token = token.trim().replace(/^DISTINCT\s+/i, '');
  if (!token) return null;
  if (token === '*') return { star: true };
  const m = new RegExp(String.raw`^([\s\S]*?)\s+AS\s+(${IDENT})$`, 'i').exec(token);
  const real = (m ? m[1] : token).trim();
  const name = m ? unq(m[2]) : unq(real);
  if (new RegExp(`^${IDENT}$`).test(real) && !/^\d/.test(real)) {
    const col = unq(real).split('.').pop();
    return { name, column: col };
  }
  return { name, expr: real };
}

function parseFormat(spec) {
  const s = (spec || '').toLowerCase();
  const f = { type: /ooxml|biff/.test(s) ? 'excel' : /qvd/.test(s) ? 'qvd' : /qvx/.test(s) ? 'qvx' : /json/.test(s) ? 'json' : 'txt' };
  const d = /delimiter\s+is\s+('([^']*)'|"([^"]*)"|(\w+))/.exec(s);
  if (d) f.delimiter = d[2] ?? d[3] ?? (d[4] === 'tab' ? '\t' : d[4] === 'spaces' ? ' ' : d[4]);
  const t = /table\s+is\s+(\[[^\]]+\]|'[^']+'|"[^"]+"|\w+)/i.exec(spec || '');
  if (t) f.sheet = unq(t[1].replace(/^'|'$/g, ''));
  f.headers = /embedded\s+labels/.test(s);
  if (f.delimiter === '\\t') f.delimiter = '\t';
  // Qlik file encodings -> Windows code pages (Power Query's Encoding)
  f.encoding = /\bunicode\b/.test(s) ? 1200 : /\butf8\b/.test(s) ? 65001 : /\bansi\b/.test(s) ? 1252 : /\boem\b/.test(s) ? 437 : /\bmac\b/.test(s) ? 10000 : undefined;
  f.quoted = !/\bno\s+quotes\b/.test(s);
  return f;
}

function parseSqlSelect(sql) {
  const m = /^\s*(?:SQL\s+)?SELECT\s+([\s\S]*?)\s+FROM\s+([\s\S]+?)\s*$/i.exec(sql);
  if (!m) return { native: sql.replace(/^\s*SQL\s+/i, '').trim() };
  const fromPart = m[2].trim();
  const native = sql.replace(/^\s*SQL\s+/i, '').trim();
  const simpleFrom = /^((?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[\w$]+)(?:\.(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[\w$]+)){0,2})$/.exec(fromPart);
  const fields = splitTop(m[1], ',').map((t) => fieldRecord(t));
  if (!simpleFrom || fields.some((f) => !f || f.expr)) return { native, fields: fields.filter((f) => f && !f.star), star: fields.some((f) => f?.star) };
  const parts = splitTop(simpleFrom[1], '.').map(unq);
  return {
    native,
    table: parts[parts.length - 1], schema: parts.length >= 2 ? parts[parts.length - 2] : undefined, database: parts.length >= 3 ? parts[0] : undefined,
    fields: fields.filter((f) => !f.star), star: fields.some((f) => f.star),
  };
}

function parseInline(body) {
  const m = /INLINE\s*\[([\s\S]*)\]/i.exec(body) || /INLINE\s*"([\s\S]*)"/i.exec(body);
  if (!m) return null;
  const lines = m[1].split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const split = (l) => splitTop(l, ',').map((x) => unq(x.trim().replace(/^'|'$/g, '')));
  const header = split(lines[0]);
  return { header, rows: lines.slice(1).map(split) };
}

export function parseScript(qvs) {
  const masked = maskComments(qvs);
  const statements = splitTop(masked, ';');
  const out = { tables: [], mappings: {}, variables: {}, gaps: [], warnings: [], sectionAccess: false, connections: new Set() };
  const byName = new Map();
  let conn = null;
  let section = 'application';
  let pendingPreceding = []; // stacked LOAD field lists awaiting their source
  let pendingMeta = null;
  let autoN = 0;
  const inlineValues = new Map(); // FIELD -> values loaded INLINE (for WHERE Exists())

  const addTable = (meta, fields, source, star) => {
    // explicit CONCATENATE (T) / auto-concatenate by identical field set
    const sig = fields.map((f) => f.name.toUpperCase()).sort().join('|');
    let target = null;
    if (meta.concatenate) target = byName.get((meta.concatTarget || out.tables[out.tables.length - 1]?.name || '').toUpperCase());
    else if (!meta.noConcatenate) target = out.tables.find((t) => !t.dropped && t.sig === sig);
    if (target) {
      target.sources.push(source);
      if (!meta.concatenate) out.warnings.push(`'${meta.label || source.label || 'unlabeled load'}' auto-concatenated into '${target.name}' (same field set) -> Table.Combine in Power Query`);
      return target;
    }
    let name = meta.label || source.label || `Table${++autoN}`;
    if (byName.has(name.toUpperCase())) name = `${name}-${++autoN}`;
    const t = { name, fields, sources: [source], star, sig, dropped: false };
    out.tables.push(t);
    byName.set(name.toUpperCase(), t);
    return t;
  };

  for (let raw of statements) {
    let s = raw.trim();
    if (!s) continue;
    // Section Access ... Section Application
    if (/^SECTION\s+ACCESS$/i.test(s)) { section = 'access'; out.sectionAccess = true; continue; }
    if (/^SECTION\s+APPLICATION$/i.test(s)) { section = 'application'; continue; }
    if (section === 'access') continue;

    let m;
    if ((m = /^(?:LIB\s+)?CONNECT\s+TO\s+(.+)$/i.exec(s))) { conn = unq(m[1].trim().replace(/^'|'$/g, '')).replace(/\s*\(.*$/, ''); out.connections.add(conn); continue; }
    if (/^DISCONNECT$/i.test(s)) { conn = null; continue; }
    if ((m = /^(SET|LET)\s+([\w.$]+)\s*=\s*([\s\S]*)$/i.exec(s))) {
      let v = m[3].trim();
      if (m[1].toUpperCase() === 'SET' && /^'[\s\S]*'$/.test(v)) v = v.slice(1, -1);
      out.variables[m[2]] = { value: v, let: m[1].toUpperCase() === 'LET' };
      continue;
    }
    if ((m = /^DROP\s+TABLES?\s+([\s\S]+)$/i.exec(s))) {
      for (const n of splitTop(m[1], ',').map((x) => unq(x.trim()))) { const t = byName.get(n.toUpperCase()); if (t) t.dropped = true; }
      continue;
    }
    if ((m = /^DROP\s+FIELDS?\s+([\s\S]+?)(?:\s+FROM\s+([\s\S]+))?$/i.exec(s))) {
      const names = splitTop(m[1], ',').map((x) => unq(x.trim()).toUpperCase());
      const from = m[2] ? splitTop(m[2], ',').map((x) => unq(x.trim()).toUpperCase()) : null;
      for (const t of out.tables) if (!from || from.includes(t.name.toUpperCase())) t.fields = t.fields.filter((f) => !names.includes(f.name.toUpperCase()));
      continue;
    }
    if ((m = /^RENAME\s+TABLE\s+(\S+)\s+TO\s+(\S+)$/i.exec(s))) {
      const t = byName.get(unq(m[1]).toUpperCase()); if (t) { byName.delete(t.name.toUpperCase()); t.name = unq(m[2]); byName.set(t.name.toUpperCase(), t); }
      continue;
    }
    if ((m = /^RENAME\s+FIELDS?\s+([\s\S]+)$/i.exec(s))) {
      for (const pair of splitTop(m[1], ',')) {
        const p = /^\s*(\S.*?)\s+TO\s+(\S.*?)\s*$/i.exec(pair); if (!p) continue;
        for (const t of out.tables) for (const f of t.fields) if (f.name.toUpperCase() === unq(p[1]).toUpperCase()) f.name = unq(p[2]);
      }
      continue;
    }
    if (/^(STORE|TRACE|SLEEP|EXECUTE|DIRECTORY|BINARY|UNQUALIFY|EXIT\s+SCRIPT|DO|LOOP|NEXT|END\s*(IF|SUB|SWITCH)|ELSE|ELSEIF|FOR|IF|SUB|CALL|SWITCH|CASE|DEFAULT|TAG|UNTAG|COMMENT|ALIAS|SEARCH|HIERARCHY|INTERVALMATCH|GENERIC|SEMANTIC|WHEN|UNLESS)\b(?!\s*:)/i.test(s)) {
      const kw = s.split(/\s+/)[0].toUpperCase();
      if (/^(HIERARCHY|INTERVALMATCH|GENERIC|BINARY)/.test(kw)) out.gaps.push({ kind: 'script', detail: `${kw} statement not converted — rebuild in Power Query` });
      else if (/^(FOR|IF|SUB|CALL|DO|SWITCH)/.test(kw)) out.warnings.push(`script control statement ${kw} ignored — loads inside loops/branches are taken once, as written`);
      if (!/^(FOR|IF|SUB|DO|SWITCH|CASE|DEFAULT|ELSE|ELSEIF|WHEN|UNLESS)/.test(kw)) continue;
      // control keywords may prefix a LOAD on the same statement: strip and fall through
      s = s.replace(/^[\s\S]*?\b(THEN|ELSE|DO)\b/i, '').trim();
      if (!s) continue;
    }
    if (/^QUALIFY\b/i.test(s)) { out.gaps.push({ kind: 'script', detail: 'QUALIFY prefixes field names with the table name; the converted field names may not match' }); continue; }

    // ---- label + prefixes
    const meta = pendingMeta || {};
    if ((m = new RegExp(String.raw`^(${IDENT})\s*:\s*(?!//)`).exec(s))) { meta.label = unq(m[1]); s = s.slice(m[0].length); }
    for (;;) {
      if ((m = /^NOCONCATENATE\s+/i.exec(s))) { meta.noConcatenate = true; s = s.slice(m[0].length); continue; }
      if ((m = /^CONCATENATE\s*(?:\(\s*([^)]+)\s*\))?\s+/i.exec(s))) { meta.concatenate = true; meta.concatTarget = m[1] && unq(m[1]); s = s.slice(m[0].length); continue; }
      if ((m = /^(?:(LEFT|RIGHT|INNER|OUTER)\s+)?(JOIN|KEEP)\s*(?:\(\s*([^)]+)\s*\))?\s+/i.exec(s))) { meta.join = `${m[1] ? m[1].toUpperCase() + ' ' : ''}${m[2].toUpperCase()}`; meta.joinTarget = m[3] && unq(m[3]); s = s.slice(m[0].length); continue; }
      if ((m = /^MAPPING\s+/i.exec(s))) { meta.mapping = true; s = s.slice(m[0].length); continue; }
      // CROSSTABLE (attribute, data[, n]) LOAD …: unpivot every column after the first n
      if ((m = /^CROSSTABLE\s*\(([^)]*)\)\s*/i.exec(s))) {
        const [attr, data, n] = splitTop(m[1], ',').map((x) => unq(x.trim()));
        meta.crosstable = { attr: attr || 'Attribute', data: data || 'Data', n: Number(n) > 0 ? Number(n) : 1 };
        s = s.slice(m[0].length); continue;
      }
      if ((m = /^(?:FIRST\s+\d+|SAMPLE\s+[\d.]+|BUFFER(?:\s*\([^)]*\))?|ADD\s+(?:ONLY\s+)?|REPLACE\s+(?:ONLY\s+)?)\s*/i.exec(s)) && m[0]) { s = s.slice(m[0].length); continue; }
      break;
    }

    // ---- LOAD
    if ((m = /^LOAD\s+(?:DISTINCT\s+)?([\s\S]*)$/i.exec(s))) {
      const body = m[1];
      const srcIdx = body.search(/\b(FROM|RESIDENT|INLINE|AUTOGENERATE|EXTENSION)\b/i);
      const fieldText = srcIdx >= 0 ? body.slice(0, srcIdx) : body.replace(/\b(WHERE|WHILE|GROUP\s+BY|ORDER\s+BY)\b[\s\S]*$/i, '');
      const recs = splitTop(fieldText, ',').map(fieldRecord).filter(Boolean);
      const star = recs.some((r) => r.star);
      const fields = recs.filter((r) => !r.star);
      if (srcIdx < 0) { // preceding load — source comes in a following statement
        pendingPreceding.push({ fields, star });
        pendingMeta = meta;
        continue;
      }
      const rest = body.slice(srcIdx);
      let source;
      const where = /\b(WHERE|WHILE|GROUP\s+BY)\b/i.exec(rest);
      if ((m = /^FROM\s+(\[[^\]]+\]|'[^']+'|"[^"]+"|\S+)\s*(?:\(([^)]*)\))?/i.exec(rest))) {
        const p = unq(m[1].replace(/^'|'$/g, ''));
        const lib = /^lib:\/\/([^/]+)\/?(.*)$/i.exec(p);
        const fmt = parseFormat(m[2]);
        if (/\.qvd$/i.test(p)) fmt.type = 'qvd';
        if (/\.xlsx?$/i.test(p) && fmt.type === 'txt') fmt.type = 'excel';
        const file = lib ? lib[2] : p;
        source = { kind: fmt.type === 'qvd' || fmt.type === 'qvx' ? fmt.type : fmt.type === 'excel' ? 'excel' : fmt.type === 'json' ? 'unsupported' : 'csv', connection: lib ? lib[1] : conn, path: file, format: fmt, label: file.split('/').pop().replace(/\.\w+$/, '') };
      } else if ((m = /^RESIDENT\s+(\S+)/i.exec(rest))) {
        source = { kind: 'resident', from: unq(m[1]) };
      } else if (/^INLINE/i.test(rest)) {
        source = { kind: 'inline', data: parseInline(rest) };
      } else if (/^AUTOGENERATE/i.test(rest)) {
        source = { kind: 'autogenerate' };
      } else source = { kind: 'unsupported', detail: rest.slice(0, 60) };
      if (where) source.where = rest.slice(where.index).trim();
      finish(meta, fields, star, source);
      continue;
    }
    // ---- SQL SELECT (alone, or the source of pending preceding loads)
    if (/^(?:SQL\s+)?(?:SELECT|WITH)\b/i.test(s)) {
      const sel = parseSqlSelect(s);
      const source = { kind: 'sql', connection: conn, ...sel, label: sel.table };
      finish(meta, sel.fields || [], sel.star || !sel.fields, source);
      continue;
    }
    if (pendingPreceding.length) { out.warnings.push(`preceding LOAD followed by an unrecognized statement: ${s.slice(0, 40)}`); pendingPreceding = []; }
    pendingMeta = null;
  }

  function finish(meta, fields, star, source) {
    // fold preceding loads (innermost first): outer fields are expressions over inner fields
    while (pendingPreceding.length) {
      const outer = pendingPreceding.pop();
      const inner = new Map(fields.map((f) => [f.name.toUpperCase(), f]));
      const resolved = outer.fields.map((f) => {
        if (f.column) {
          const base = inner.get(f.column.toUpperCase());
          if (base) return { ...base, name: f.name };
          return f; // column of the source (inner was *)
        }
        return { ...f, inner }; // expression over inner fields
      });
      fields = outer.star ? [...fields.filter((f) => !resolved.some((r) => r.name.toUpperCase() === f.name.toUpperCase())), ...resolved] : resolved;
      star = outer.star && star;
    }
    pendingMeta = null;
    if (source.kind === 'inline' && source.data && (star || !fields.length)) {
      fields = source.data.header.map((h) => ({ name: h, column: h }));
      star = false;
    }
    // an INLINE table's values, for a later WHERE [NOT] Exists(field, …) to filter on
    if (source.kind === 'inline' && source.data) {
      source.data.header.forEach((h, k) => {
        const f = fields.find((x) => (x.column || x.name) === h);
        inlineValues.set(String(f ? f.name : h).toUpperCase(), source.data.rows.map((r) => String(r[k] ?? '')));
      });
    }
    if (meta.mapping) {
      out.mappings[(meta.label || '').toUpperCase()] = { name: meta.label, fields, source };
      return;
    }
    if (meta.join) {
      const target = meta.joinTarget || out.tables[out.tables.length - 1]?.name;
      out.gaps.push({ kind: 'script', table: target, detail: `${meta.join} into '${target}' adds field(s) ${fields.map((f) => f.name).join(', ')} — not converted; build it as a Power Query merge or a warehouse view` });
      return;
    }
    if (source.kind === 'resident') {
      const base = byName.get(source.from.toUpperCase());
      if (!base) { out.gaps.push({ kind: 'script', detail: `RESIDENT ${source.from}: table not found` }); return; }
      if (source.where) out.gaps.push({ kind: 'script', table: meta.label, detail: `RESIDENT load of '${base.name}' with ${source.where.split(/\s+/)[0]} … — the filter/aggregation is not applied` });
      // inherit the base's source; field names resolve through the base's fields
      const baseFields = new Map(base.fields.map((f) => [f.name.toUpperCase(), f]));
      const flds = (star ? base.fields : []).concat(fields.map((f) => {
        if (f.column) { const b = baseFields.get(f.column.toUpperCase()); return b ? { ...b, name: f.name } : f; }
        return { ...f, inner: baseFields };
      }));
      return addTable(meta, flds, { ...base.sources[0], residentOf: base.name, where: source.where }, false);
    }
    if (source.where && source.kind !== 'sql') {
      // WHERE [NOT] Exists(field[, expr]) against values an INLINE table loaded (Data Manager's
      // "exclude these values" pattern) -> a Power Query row filter
      const ex = /^WHERE\s+(NOT\s+)?EXISTS\s*\(\s*(\[[^\]]+\]|[\w.$#]+)\s*(?:,\s*(\[[^\]]+\]|[\w.$#]+)\s*)?\)\s*$/i.exec(source.where);
      const vals = ex && inlineValues.get(unq(ex[2]).toUpperCase());
      if (vals) {
        const fname = unq(ex[3] || ex[2]);
        const fld = fields.find((f) => f.name.toUpperCase() === fname.toUpperCase());
        if (fld?.expr) out.gaps.push({ kind: 'script', table: meta.label || source.label, detail: `${source.where} tests an expression field — the filter is not applied` });
        else source.filter = { column: fld?.column || fname, values: vals, exclude: !!ex[1] };
      } else out.gaps.push({ kind: 'script', table: meta.label || source.label, detail: `WHERE/WHILE clause on the load from ${source.path || source.kind} is not applied — add a Power Query filter` });
    }
    // CROSSTABLE: keep the first n fields, unpivot the rest into attribute/data columns
    if (meta.crosstable && !['resident', 'autogenerate', 'unsupported'].includes(source.kind)) {
      const ct = meta.crosstable;
      if (star || fields.slice(ct.n).some((f) => f.expr) || fields.length <= ct.n) {
        out.gaps.push({ kind: 'script', table: meta.label || source.label, detail: `CROSSTABLE over ${star ? 'LOAD *' : 'expression fields'} not converted — unpivot it in Power Query (Unpivot Other Columns)` });
      } else {
        const keep = fields.slice(0, ct.n);
        source.unpivot = { keep: keep.map((f) => f.column || f.name), attr: ct.attr, value: ct.data, n: fields.length - ct.n, columns: fields.slice(ct.n).map((f) => f.column || f.name) };
        fields = [...keep, { name: ct.attr, column: ct.attr }, { name: ct.data, column: ct.data }];
      }
    } else if (meta.crosstable) out.gaps.push({ kind: 'script', table: meta.label, detail: `CROSSTABLE on a ${source.kind} load not converted — unpivot it in Power Query` });
    if (source.kind === 'autogenerate') { out.gaps.push({ kind: 'script', table: meta.label, detail: 'AUTOGENERATE load (generated calendar/sequence) not converted — build a DAX calendar table (CALENDAR/CALENDARAUTO) instead' }); return; }
    if (source.kind === 'unsupported') { out.gaps.push({ kind: 'script', table: meta.label, detail: `unsupported load source (${source.detail || source.path})` }); return; }
    addTable(meta, fields, source, star);
  }

  out.tables = out.tables.filter((t) => !t.dropped);
  out.connections = [...out.connections];
  return out;
}

// $(vName) / $(vName(arg)) text expansion with script + app variables (recursive, guarded)
export function expandVariables(expr, vars, depth = 0) {
  if (!expr || depth > 10) return expr;
  return String(expr).replace(/\$\(([^()=]+?)\)/g, (m, name) => {
    const v = vars[name.trim()];
    if (v === undefined) return m;
    return expandVariables(typeof v === 'object' ? v.value : v, vars, depth + 1);
  });
}
