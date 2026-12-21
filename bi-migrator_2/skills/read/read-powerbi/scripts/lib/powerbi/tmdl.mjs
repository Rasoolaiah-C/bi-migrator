// Minimal TMDL reader (Power BI Project "definition/" folder) -> TMSL-shaped model
// Canonical copy: shared/lib/powerbi/ (vendored into every powerbi-to-* plugin).
// { tables:[{name, columns, measures, partitions, isHidden}], relationships, roles, expressions }.
//
// TMDL is indentation-based: an object line ("measure 'Sales' = SUM(...)") with its
// properties one level deeper ("formatString: 0.0") and multi-line expressions two
// levels deeper (or fenced in ```). Unknown object kinds are skipped with their block.

const unq = (s) => {
  s = String(s ?? '').trim();
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  return s;
};
const indentOf = (line) => { let n = 0; for (const ch of line) { if (ch === '\t') n++; else if (ch === ' ') n += 0.25; else break; } return Math.floor(n); };

// "Sales.'Customer Key'" / "'My Table'.Col" -> [table, column]
export function splitQualified(ref) {
  const parts = []; let cur = ''; let q = false;
  for (let i = 0; i < ref.length; i++) {
    const ch = ref[i];
    if (ch === "'") { if (q && ref[i + 1] === "'") { cur += "'"; i++; continue; } q = !q; continue; }
    if (ch === '.' && !q) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim());
}

// split "name = expr" at the first top-level '=' (names may be quoted)
function splitDecl(rest) {
  let q = false;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === "'") q = !q;
    if (ch === '=' && !q) return [rest.slice(0, i).trim(), rest.slice(i + 1).trim()];
  }
  return [rest.trim(), null];
}

function parseBlocks(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const root = { kind: 'root', children: [], props: {}, indent: -1 };
  const stack = [root];
  let i = 0;
  let pendingDesc = [];
  const readExpr = (first, baseIndent) => {
    // first: text after '='; continuation lines are indented deeper than the property level
    if (first.startsWith('```')) {
      const body = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) body.push(lines[i++]);
      return dedent(body).join('\n');
    }
    const body = first ? [first] : [];
    while (i + 1 < lines.length) {
      const nxt = lines[i + 1];
      if (nxt.trim() === '') { body.push(''); i++; continue; }
      if (indentOf(nxt) >= baseIndent + 2) { body.push(nxt); i++; continue; }
      break;
    }
    while (body.length && body[body.length - 1].trim() === '') body.pop();
    return (first ? [first, ...dedent(body.slice(1))] : dedent(body)).join('\n').trim();
  };
  for (; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith('///')) { pendingDesc.push(t.slice(3).trim()); continue; }
    if (t.startsWith('//')) continue;
    const ind = indentOf(line);
    while (stack.length > 1 && stack[stack.length - 1].indent >= ind) stack.pop();
    const parent = stack[stack.length - 1];
    const m = /^([A-Za-z]+)(?:\s+(.*))?$/.exec(t);
    const prop = /^([A-Za-z][\w]*)\s*:\s*(.*)$/.exec(t);
    const propExpr = /^([A-Za-z][\w]*)\s*=\s*(.*)$/.exec(t);
    if (prop && !/^(table|column|measure|partition|relationship|role|hierarchy|level|expression|calculationGroup|calculationItem|annotation|perspective|culture|model|database|ref|variation|tablePermission)$/.test(prop[1])) {
      parent.props[prop[1]] = prop[2].trim();
      continue;
    }
    if (propExpr && parent.kind !== 'root' && !/^(column|measure|partition|expression|calculationItem|tablePermission)$/.test(propExpr[1])) {
      parent.props[propExpr[1]] = readExpr(propExpr[2].trim(), ind - 1);
      continue;
    }
    if (m && !m[2] && parent.kind !== 'root' && /^[a-z]/.test(m[1])) { parent.props[m[1]] = 'true'; continue; } // bare flag, e.g. isHidden
    if (m) {
      const kind = m[1];
      const [nameRaw, exprRaw] = splitDecl(m[2] || '');
      const node = { kind, name: unq(nameRaw), children: [], props: {}, indent: ind };
      if (exprRaw !== null) node.expr = readExpr(exprRaw, ind);
      if (pendingDesc.length) { node.props.description = pendingDesc.join('\n'); pendingDesc = []; }
      parent.children.push(node);
      stack.push(node);
      continue;
    }
    pendingDesc = [];
  }
  return root;
}

function dedent(lines) {
  const ind = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^[\t ]*/)[0].length));
  return Number.isFinite(ind) ? lines.map((l) => l.slice(ind)) : lines;
}

const bool = (v) => v === undefined ? undefined : String(v).trim() !== 'false';

export function parseTmdl(files) {
  // files: { relativePath: text } under definition/
  const tables = []; const relationships = []; const roles = []; const expressions = [];
  for (const [p, text] of Object.entries(files)) {
    if (!p.endsWith('.tmdl')) continue;
    const root = parseBlocks(text);
    for (const n of root.children) {
      if (n.kind === 'table') {
        const t = { name: n.name, columns: [], measures: [], partitions: [], hierarchies: [], isHidden: bool(n.props.isHidden) || false };
        for (const c of n.children) {
          if (c.kind === 'column') {
            const col = { name: c.name, dataType: c.props.dataType || 'string', sourceColumn: c.props.sourceColumn ? unq(c.props.sourceColumn) : undefined, isHidden: bool(c.props.isHidden), formatString: c.props.formatString, summarizeBy: c.props.summarizeBy, displayFolder: c.props.displayFolder ? unq(c.props.displayFolder) : undefined, description: c.props.description };
            if (c.props.dataCategory) col.dataCategory = unq(c.props.dataCategory);
            if (bool(c.props.isKey)) col.isKey = true;
            if (c.expr !== undefined) { col.type = 'calculated'; col.expression = c.expr; }
            t.columns.push(col);
          } else if (c.kind === 'measure') {
            t.measures.push({ name: c.name, expression: c.expr || '', formatString: c.props.formatString, displayFolder: c.props.displayFolder ? unq(c.props.displayFolder) : undefined, description: c.props.description, isHidden: bool(c.props.isHidden) });
          } else if (c.kind === 'hierarchy') {
            t.hierarchies.push({ name: c.name, levels: c.children.filter((l) => l.kind === 'level').map((l) => ({ name: l.name, column: unq(l.props.column || l.name) })) });
          } else if (c.kind === 'partition') {
            const type = (c.expr || 'm').trim();
            t.partitions.push({ name: c.name, mode: c.props.mode, source: { type: type === 'calculated' ? 'calculated' : type, expression: c.props.source || '' } });
          }
        }
        tables.push(t);
      } else if (n.kind === 'relationship') {
        const [ft, fc] = splitQualified(n.props.fromColumn || '');
        const [tt, tc] = splitQualified(n.props.toColumn || '');
        relationships.push({ name: n.name, fromTable: unq(ft), fromColumn: unq(fc), toTable: unq(tt), toColumn: unq(tc), isActive: bool(n.props.isActive), crossFilteringBehavior: n.props.crossFilteringBehavior, fromCardinality: n.props.fromCardinality, toCardinality: n.props.toCardinality });
      } else if (n.kind === 'role') {
        roles.push({ name: n.name, tablePermissions: n.children.filter((c) => c.kind === 'tablePermission').map((c) => ({ name: c.name, filterExpression: c.expr })) });
      } else if (n.kind === 'expression') {
        expressions.push({ name: n.name, expression: n.expr });
      }
    }
  }
  return { tables, relationships, roles, expressions };
}
