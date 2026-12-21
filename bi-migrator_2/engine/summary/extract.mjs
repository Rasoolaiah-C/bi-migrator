// 01-read/source-extract.json (contracts/source-extract.md) written by the compiler from what its frontend
// read, for a route with no Read agent: the extract lists the source items with the ids the summary already
// carries as source_ref, so bim-verify's "nothing silently lost" gate ties every item to its summary item.
//
//   const { extract, notes } = summaryToExtract(summary, { reader });

export function summaryToExtract(s, { reader = 'bim-compile' } = {}) {
  const tool = s.source.tool;
  const extract = {
    extract_version: '1.0',
    source: { tool, object_type: s.source.object_type || 'report', object_name: s.source.object_name, extracted_at: new Date().toISOString(), reader },
    connections: (s.data_sources || []).map((d) => ({ id: d.id, type: d.type || 'unknown', ...(d.database ? { database: d.database } : {}), ...(d.schema ? { schema: d.schema } : {}) })),
    tables: s.tables.map((t) => ({
      id: t.source_ref || t.name, name: t.name, ...(t.data_source ? { connection: t.data_source } : {}),
      physical: Object.fromEntries(Object.entries(t.physical || {}).filter(([k, v]) => ['database', 'schema', 'table', 'sql'].includes(k) && typeof v === 'string')),
      columns: t.columns.map((c) => ({ name: c.name, ...(c.physical_name ? { source_name: c.physical_name } : {}), type: c.type, ...(c.hidden ? { hidden: true } : {}) })),
    })),
    relationships: (s.relationships || []).map((r) => ({ from: r.from, to: r.to, cardinality: r.cardinality, active: r.active !== false })),
    calculations: [
      ...s.metrics.filter((m) => !/ \(part \d+\)$/.test(m.name) || !m.hidden).map((m) => calc(m, 'measure')),
      ...s.calculated_fields.map((c) => calc(c, 'row')),
    ].filter((c, i, all) => all.findIndex((x) => x.id === c.id) === i),
    parameters: (s.parameters || []).map((p) => ({ id: p.source_ref || p.id, name: p.name })),
    filters: (s.filters || []).map((f) => ({ id: f.source_ref || f.id, scope: f.scope })),
    pages: s.pages.map((p) => ({ id: p.source_ref || p.id, name: p.name, visuals: p.visuals.map((v) => ({ id: v.source_ref || v.id, title: v.title || '', native_type: v.kind })) })),
    security: (s.security || []).map((x) => ({ english: x.english, ...(x.source_expression ? { expression: x.source_expression } : {}) })),
    unsupported: (s.gaps || []).filter((g) => g.severity !== 'cosmetic').map((g) => ({ item: g.item, reason: g.english })),
  };
  const notes = [
    `# Read notes: ${s.source.object_name}`,
    '',
    `Read by ${reader} (no Read agent): the compiler's ${tool} frontend parsed the export and wrote this extract and the BI summary in one pass.`,
    '',
    `- ${extract.tables.length} tables, ${extract.calculations.length} calculations, ${extract.pages.length} pages, ${extract.pages.reduce((n, p) => n + p.visuals.length, 0)} visuals.`,
    `- ${extract.unsupported.length} item(s) not carried over automatically (listed in \`unsupported\` and in the summary's gaps).`,
    '',
  ].join('\n');
  return { extract, notes };
}

function calc(x, kind) {
  return { id: x.source_ref || x.id, name: x.name, ...(x.table ? { table: x.table } : {}), kind, expression: x.source_expression || x.formula || '', language: x.source_language || 'neutral', ...(x.format ? { format: x.format } : {}) };
}
