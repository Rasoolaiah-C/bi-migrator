// Report spec + TMSL -> Power BI Project (PBIP) file map: { relativePath: string }.
// Canonical copy: shared/lib/powerbi/ (vendored into every *-to-powerbi plugin).
// Layout:
//   <Name>.pbip
//   <Name>.SemanticModel/{.platform, definition.pbism, model.bim}
//   <Name>.Report/{.platform, definition.pbir, definition/..., StaticResources/...}

import { randomUUID } from 'node:crypto';

const S = 'https://developer.microsoft.com/json-schemas/fabric';
const j = (o) => JSON.stringify(o, null, 2) + '\n';
const BASE_THEME = 'CY24SU10';

export const litStr = (s) => `'${String(s).replace(/'/g, "''")}'`;
export const literal = (v) => ({ expr: { Literal: { Value: v } } });

// data colours from a measure, lighter (low) to dark (high): Power BI's "Format by gradient,
// based on field" (a source tool's "colour by measure"). A PBIR objects.dataPoint entry.
export function gradientFill(b, { min = '#6BAED6', max = '#08306B' } = {}) {
  const color = (c) => ({ color: { Literal: { Value: litStr(c) } } });
  const rule = { FillRule: { Input: fieldExpr(b), FillRule: { linearGradient2: { min: color(min), max: color(max), nullColoringStrategy: { strategy: { Literal: { Value: "'asZero'" } } } } } } };
  return [{ properties: { fill: { solid: { color: { expr: rule } } } }, selector: { data: [{ dataViewWildcard: { matchingOption: 1 } }] } }];
}

function fieldExpr(b, source) {
  const ref = source ? { Source: source } : { Entity: b.table };
  return b.kind === 'measure'
    ? { Measure: { Expression: { SourceRef: ref }, Property: b.measure } }
    : { Column: { Expression: { SourceRef: ref }, Property: b.column } };
}

// optional: displayName (the source tool's label for this field in this visual) and
// active (the drill level shown first when a role holds a hierarchy of fields)
function projection(b) {
  const prop = b.kind === 'measure' ? b.measure : b.column;
  const p = { field: fieldExpr(b), queryRef: `${b.table}.${prop}`, nativeQueryRef: prop };
  if (b.displayName && b.displayName !== prop) p.displayName = b.displayName;
  if (b.active) p.active = true;
  return p;
}

function filterLiteral(v, dataType) {
  if (dataType === 'int64' && /^-?\d+$/.test(v)) return `${v}L`;
  if (['double', 'decimal'].includes(dataType) && /^-?\d+(\.\d+)?$/.test(v)) return `${v}D`;
  if (dataType === 'boolean') return /^true$/i.test(v) ? 'true' : 'false';
  if (dataType === 'dateTime') {
    const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}:\d{2}))?/.exec(v);
    if (m) return `datetime'${m[1]}T${m[2] || '00:00:00'}'`;
  }
  return litStr(v);
}

// Power BI's relative date filter: the column is within the last / next N units (calendar
// units from today). units: day | week | month | year. { last: N } = the last N units including
// the current one (today's unit); { next: N } likewise forwards.
function relativeDateFilter(f, k) {
  const b = f.binding; const r = f.relativeDate;
  const TU = { day: 0, week: 1, month: 2, year: 3 };
  const unit = TU[r.unit];
  const col = fieldExpr(b, 't');
  const span = (amount) => ({ DateSpan: { Expression: amount ? { DateAdd: { Expression: { Now: {} }, Amount: amount, TimeUnit: unit } } : { Now: {} }, TimeUnit: unit } });
  // [first, last] in units relative to the current one: >= start of (now + first), < start of (now + last + 1)
  const lo = { Comparison: { ComparisonKind: 2, Left: col, Right: span(r.first) } };
  const hi = { Comparison: { ComparisonKind: 3, Left: col, Right: span(r.last + 1) } };
  return {
    name: `f${k}${String(b.column).replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`,
    field: fieldExpr(b),
    type: 'RelativeDate',
    filter: { Version: 2, From: [{ Name: 't', Entity: b.table, Type: 0 }], Where: [{ Condition: { And: { Left: lo, Right: hi } } }] },
  };
}

function visualFilter(f, k) {
  const b = f.binding;
  if (f.relativeDate) return relativeDateFilter(f, k);
  // a filter on a measure (Tableau's aggregate / HAVING filters): the same Advanced filter, on the measure
  if (b.kind === 'measure') b.column = b.column || b.measure;
  if (f.notBlank) {
    const isNull = { Comparison: { ComparisonKind: 0, Left: fieldExpr(b, 't'), Right: { Literal: { Value: 'null' } } } };
    return {
      name: `f${k}${b.column.replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`,
      field: fieldExpr(b),
      type: 'Advanced',
      filter: { Version: 2, From: [{ Name: 't', Entity: b.table, Type: 0 }], Where: [{ Condition: { Not: { Expression: isNull } } }] },
    };
  }
  if (f.range) {
    // Advanced filter: ComparisonKind 2 = >=, 3 = <, 4 = <=
    const cmp = (kind, v) => ({ Comparison: { ComparisonKind: kind, Left: fieldExpr(b, 't'), Right: { Literal: { Value: filterLiteral(String(v), f.dataType) } } } });
    const parts = [];
    if (f.range.min !== undefined && f.range.min !== null) parts.push(cmp(2, f.range.min));
    if (f.range.max !== undefined && f.range.max !== null) parts.push(cmp(f.range.maxExclusive ? 3 : 4, f.range.max));
    const cond = parts.length === 2 ? { And: { Left: parts[0], Right: parts[1] } } : parts[0];
    return {
      name: `f${k}${b.column.replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`,
      field: fieldExpr(b),
      type: 'Advanced',
      filter: { Version: 2, From: [{ Name: 't', Entity: b.table, Type: 0 }], Where: [{ Condition: cond }] },
    };
  }
  const vals = (f.include || f.exclude).map((v) => [{ Literal: { Value: filterLiteral(v, f.dataType) } }]);
  if (f.exclude && f.excludeBlank) vals.push([{ Literal: { Value: 'null' } }]); // SQL NOT IN also drops NULLs
  const inCond = { In: { Expressions: [fieldExpr(b, 't')], Values: vals } };
  return {
    name: `f${k}${b.column.replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`,
    field: fieldExpr(b),
    type: 'Categorical',
    filter: {
      Version: 2,
      From: [{ Name: 't', Entity: b.table, Type: 0 }],
      Where: [{ Condition: f.include ? inCond : { Not: { Expression: inCond } } }],
    },
  };
}

// Top N of a column ranked by a measure (Power BI's "Top N" filter type)
function topNFilter(t, k) {
  const ents = [...new Set([t.binding.table, t.by.table])];
  const alias = (e) => `t${ents.indexOf(e)}`;
  const from = ents.map((e) => ({ Name: alias(e), Entity: e, Type: 0 }));
  return {
    name: `top${k}${t.binding.column.replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`,
    field: fieldExpr(t.binding),
    type: 'TopN',
    filter: {
      Version: 2,
      From: [
        { Name: 'subquery', Expression: { Subquery: { Query: { Version: 2, From: from,
          Select: [{ ...fieldExpr(t.binding, alias(t.binding.table)), Name: 'field' }],
          OrderBy: [{ Direction: t.direction === 'Ascending' ? 1 : 2, Expression: fieldExpr(t.by, alias(t.by.table)) }],
          Top: t.n } } }, Type: 2 },
        { Name: 't', Entity: t.binding.table, Type: 0 },
      ],
      Where: [{ Condition: { In: { Expressions: [fieldExpr(t.binding, 't')], Table: { SourceRef: { Source: 'subquery' } } } } }],
    },
  };
}

function visualJson(v) {
  const position = { x: v.position.x, y: v.position.y, z: v.position.z, height: v.position.height, width: v.position.width, tabOrder: v.position.z };
  if (v.visualType === 'textbox') {
    return {
      $schema: `${S}/item/report/definition/visualContainer/1.0.0/schema.json`,
      name: v.id,
      position,
      visual: {
        visualType: 'textbox',
        objects: { general: [{ properties: { paragraphs: v.text.split('\n').map((line) => ({ textRuns: [{ value: line }] })) } }] },
      },
    };
  }
  const queryState = {};
  for (const [role, binds] of Object.entries(v.query)) queryState[role] = { projections: binds.map(projection) };
  const out = {
    $schema: `${S}/item/report/definition/visualContainer/1.0.0/schema.json`,
    name: v.id,
    position,
    visual: {
      visualType: v.visualType,
      query: { queryState },
      visualContainerObjects: {
        title: [{ properties: { show: literal(v.hideTitle ? 'false' : 'true'), text: literal(litStr(v.title || '')), ...(v.titleProps || {}) } }],
      },
      drillFilterOtherVisuals: true,
    },
  };
  if (v.visualType === 'slicer' && v.dropdown) {
    out.visual.objects = { data: [{ properties: { mode: literal("'Dropdown'") } }] };
  }
  // optional extras: explicit sort, Top N, and visual formatting objects (already in PBIR form)
  if (v.sort?.length) out.visual.query.sortDefinition = { sort: v.sort.map((x) => ({ field: fieldExpr(x.binding), direction: x.direction })), isDefaultSort: false };
  if (v.objects) out.visual.objects = { ...(out.visual.objects || {}), ...v.objects };
  const filters = [
    ...(v.filters || []).filter((f) => f.notBlank || f.range || f.relativeDate || (f.include || f.exclude)?.length).map(visualFilter),
    ...(v.topN ? [topNFilter(v.topN, 0)] : []),
  ];
  if (filters.length) out.filterConfig = { filters };
  return out;
}

export function reportParts(report, datasetReference) {
  const parts = {};
  parts['definition.pbir'] = j({ $schema: `${S}/item/report/definitionProperties/1.0.0/schema.json`, version: '4.0', datasetReference });
  parts['definition/version.json'] = j({ $schema: `${S}/item/report/definition/versionMetadata/1.0.0/schema.json`, version: '2.0.0' });
  parts['definition/report.json'] = j({
    $schema: `${S}/item/report/definition/report/1.0.0/schema.json`,
    themeCollection: { baseTheme: { name: BASE_THEME, reportVersionAtImport: '5.61', type: 'SharedResources' } },
    layoutOptimization: 'None',
    resourcePackages: [{ name: 'SharedResources', type: 'SharedResources', items: [{ name: BASE_THEME, path: `BaseThemes/${BASE_THEME}.json`, type: 'BaseTheme' }] }],
  });
  parts[`StaticResources/SharedResources/BaseThemes/${BASE_THEME}.json`] = j({ name: BASE_THEME });
  parts['definition/pages/pages.json'] = j({
    $schema: `${S}/item/report/definition/pagesMetadata/1.0.0/schema.json`,
    pageOrder: report.pages.map((p) => p.id),
    activePageName: report.pages[0]?.id,
  });
  for (const p of report.pages) {
    parts[`definition/pages/${p.id}/page.json`] = j({
      $schema: `${S}/item/report/definition/page/1.0.0/schema.json`,
      name: p.id,
      displayName: p.name,
      displayOption: 'FitToPage',
      height: p.height,
      width: p.width,
    });
    for (const v of p.visuals) parts[`definition/pages/${p.id}/visuals/${v.id}/visual.json`] = j(visualJson(v));
  }
  return parts;
}

export function semanticModelParts(tmsl) {
  return {
    'definition.pbism': j({ $schema: `${S}/item/semanticModel/definitionProperties/1.0.0/schema.json`, version: '4.2', settings: {} }),
    'model.bim': j(tmsl),
  };
}

const platform = (type, displayName) => j({
  $schema: `${S}/gitIntegration/platformProperties/2.0.0/schema.json`,
  metadata: { type, displayName },
  config: { version: '2.0', logicalId: randomUUID() },
});

export function pbipFiles(name, tmsl, report) {
  const files = {};
  files[`${name}.pbip`] = j({
    $schema: `${S}/pbip/pbipProperties/1.0.0/schema.json`,
    version: '1.0',
    artifacts: [{ report: { path: `${name}.Report` } }],
    settings: { enableAutoRecovery: true },
  });
  for (const [k, v] of Object.entries(semanticModelParts(tmsl))) files[`${name}.SemanticModel/${k}`] = v;
  files[`${name}.SemanticModel/.platform`] = platform('SemanticModel', name);
  for (const [k, v] of Object.entries(reportParts(report, { byPath: { path: `../${name}.SemanticModel` } }))) files[`${name}.Report/${k}`] = v;
  files[`${name}.Report/.platform`] = platform('Report', name);
  return files;
}
