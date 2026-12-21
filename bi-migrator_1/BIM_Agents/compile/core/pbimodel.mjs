// A Power BI semantic model + report -> bi-summary.json (contracts/bi-summary.md), with no model call.
//
//   const { summary, residue } = pbiToSummary(pbi, { tool, language, measureSources, toolGaps, extract });
//
// `pbi` is what ATA's reader returns (vendor/ata-powerbi/pbi-read.mjs: { name, model, report, notes }).
// Two kinds of frontend end here:
//   - frontends/powerbi: a Power BI project the customer gave us (tool 'powerbi', language 'dax');
//   - frontends/ata:     a source tool ATA's <source>-to-powerbi converter already modelled (tool 'looker',
//                        language 'lookml', ...). `measureSources` maps 'Table|Measure' to the source tool's
//                        own expression (kept as source_expression), `toolGaps` are the converter's gaps.
// DAX is lowered to neutral formulas by core/daxlower.mjs; Power Query by ATA's mparse.mjs.

import { createHash } from 'node:crypto';
import { parseM, mParameters } from '../vendor/ata-powerbi/mparse.mjs';
import { parseDax } from '../vendor/ata-powerbi/daxparse.mjs';
import { calcTableSource, warehouseLike } from '../vendor/ata-powerbi/calctable.mjs';
import { DaxLowering } from './daxlower.mjs';
import { Residue, render, tidy, pretty, english, structureEnglish } from './neutral.mjs';

const TYPE = { string: 'text', int64: 'integer', double: 'number', decimal: 'number', dateTime: 'date', boolean: 'boolean' };
const KEYISH = /(^id$|_id$|_key$|^key$|_code$| id$| key$)/i;
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';
const hash = (...p) => createHash('sha1').update(p.join('|')).digest('hex').slice(0, 8);
const AUTO_DATE = /^(LocalDateTable_|DateTableTemplate_)/;
// PBIR implicit aggregation codes (as ATA's powerbi-to-tableau reads them)
const IMPLICIT = { 0: ['SUM', 'Sum of'], 1: ['AVG', 'Average of'], 2: ['COUNT_DISTINCT', 'Count of'], 3: ['MIN', 'Min of'], 4: ['MAX', 'Max of'], 5: ['COUNT', 'Count of'], 6: ['MEDIAN', 'Median of'] };
const KIND = {
  card: 'kpi', cardVisual: 'kpi', multiRowCard: 'kpi', kpi: 'kpi', gauge: 'gauge',
  clusteredColumnChart: 'column', columnChart: 'stacked_column', hundredPercentStackedColumnChart: 'stacked_column', ribbonChart: 'stacked_column',
  clusteredBarChart: 'bar', barChart: 'stacked_bar', hundredPercentStackedBarChart: 'stacked_bar',
  lineChart: 'line', areaChart: 'area', stackedAreaChart: 'area', hundredPercentStackedAreaChart: 'area',
  lineClusteredColumnComboChart: 'combo', lineStackedColumnComboChart: 'combo',
  pieChart: 'pie', donutChart: 'donut', funnel: 'funnel', waterfallChart: 'waterfall', treemap: 'treemap', scatterChart: 'scatter',
  map: 'map_point', azureMap: 'map_point', filledMap: 'map_filled', shapeMap: 'map_filled',
  tableEx: 'table', table: 'table', pivotTable: 'pivot', matrix: 'pivot', slicer: 'filter_control', advancedSlicerVisual: 'filter_control',
  textbox: 'text', image: 'image', actionButton: 'button',
};
const DECOR = new Set(['shape', 'basicShape', 'pageNavigator', 'bookmarkNavigator']);
const LEVELS = { year: ['YEAR', 'integer'], quarter: ['QUARTER', 'integer'], month: ['MONTHNAME', 'text'], day: ['DAY', 'integer'] };

export function pbiToSummary(pbi, { tool = 'powerbi', language = 'dax', objectType = 'report', measureSources = new Map(), toolGaps = [], warnings = [], extract, name: forcedName } = {}) {
  const name = forcedName || pbi.name;
  const model = pbi.model;
  const gaps = []; const residue = []; const notes = [...warnings];
  const gap = (item, text, severity = 'degraded', suggestion) => gaps.push({ item, english: text, severity, ...(suggestion ? { suggestion } : {}) });

  // ------------------------------------------------------------------ parameters (what-if / list tables)
  const parameters = []; const params = { measures: new Map(), columns: new Map() };
  const paramTables = new Set();
  for (const t of model.tables) {
    const p = paramOf(t);
    if (!p) continue;
    paramTables.add(t.name);
    parameters.push(p.param);
    params.columns.set(`${t.name}.${p.column}`.toLowerCase(), p.param.name);
    if (p.measure) params.measures.set(p.measure.toLowerCase(), p.param.name);
  }

  // ------------------------------------------------------------------ tables
  const skip = new Set(paramTables);
  const calcTables = new Map(); // date / series tables a warehouse can generate (ATA's calctable.mjs)
  for (const t of model.tables) {
    if (AUTO_DATE.test(t.name)) { skip.add(t.name); continue; }
    const src = t.partitions?.[0]?.source;
    if (src?.type === 'calculated' && !paramTables.has(t.name)) {
      const ct = calcTableOf(src.expression);
      if (ct) { calcTables.set(t.name, ct); continue; }
      skip.add(t.name);
      gap(`table:${t.name}`, `Calculated table ${t.name} (${String(src.expression).slice(0, 160)}) is built by DAX in Power BI; it isn't migrated.`, 'degraded', 'Build it as a warehouse view or table and add it to the model.');
    }
  }
  const kept = model.tables.filter((t) => !skip.has(t.name));
  const L = new DaxLowering({ tables: kept, relationships: model.relationships.map((r) => ({ toTable: r.toTable, fromTable: r.fromTable })) }, { params });
  // the lowering resolves columns of every kept table; parameter tables are referenced through params
  for (const t of model.tables.filter((x) => paramTables.has(x.name))) L.tables.set(t.name.toLowerCase(), t);

  const mParams = mParameters(model.expressions || []);
  const dataSources = []; const dsKey = new Map();
  const dsId = (m) => {
    const conn = { class: m.class, ...(m.server ? { server: m.server } : {}), ...(m.warehouse ? { warehouse: m.warehouse } : {}), ...(m.database ? { dbname: m.database } : {}), ...(m.httpPath ? { httpPath: m.httpPath } : {}) };
    const k = JSON.stringify(conn);
    if (!dsKey.has(k)) {
      const id = `ds-${dataSources.length + 1}`;
      dsKey.set(k, id);
      dataSources.push({ id, type: m.class, ...(m.server ? { host: m.server } : {}), ...(m.database ? { database: m.database } : {}), ...(m.schema ? { schema: m.schema } : {}), ...(m.warehouse ? { warehouse: m.warehouse } : {}), english: `${m.class} connection${m.server ? ` to ${m.server}` : ''}`, connection: conn });
    }
    return dsKey.get(k);
  };
  const tables = []; const calcFields = [];
  const typeOf = new Map();
  // what a lowering adds next to an item: hidden helper metrics (a fixed level of detail per row) and hidden
  // calculated fields (an iterator's row value read from a related table)
  const pendingMetrics = [];
  const addDerived = (r, parent) => {
    for (const f of r.fields || []) {
      const fid = `cf-${slug(f.table)}-${slug(f.name)}-${hash(f.table, f.name)}`;
      if (calcFields.some((c) => c.id === fid)) continue;
      calcFields.push({ id: fid, name: f.name, table: f.table, type: inferType(f.ast), english: `${pretty(f.name)}: ${english(f.ast)}, per ${f.table} row.`, formula: tidy(render(f.ast)), confidence: 'exact', hidden: true, source_expression: parent.source_expression, source_language: parent.source_language, source_ref: parent.source_ref, notes: `row value of ${parent.name}` });
      typeOf.set(`${f.table}.${f.name}`, inferType(f.ast));
    }
    for (const h of r.helpers || []) {
      addDerived(h, parent);
      pendingMetrics.push({ id: `m-${slug(h.name)}-${hash(h.name)}`, name: h.name, hidden: true, english: metricEnglish(h), formula: h.formula, ...structure(h), confidence: 'exact', source_expression: parent.source_expression, source_language: parent.source_language, source_ref: parent.source_ref, notes: `part of ${parent.name}` });
    }
  };
  const like = warehouseLike(model.tables, parseM, mParams);
  for (const t of kept) {
    const ct = calcTables.get(t.name);
    if (ct) { addCalcTable(t, ct); continue; }
    const part = t.partitions?.[0];
    const mText = part?.source?.type === 'm' ? part.source.expression : '';
    const m = mText ? parseM(mText, mParams) : { kind: 'unsupported', detail: 'no Power Query source' };
    let physical; let data_source;
    if (m.kind === 'table' || m.kind === 'sql') {
      data_source = dsId(m);
      const relation = m.kind === 'sql' ? { kind: 'sql', sql: m.sql } : { kind: 'table', ...(m.database ? { database: m.database } : {}), ...(m.schema ? { schema: m.schema } : {}), table: m.table };
      physical = { ...(m.kind === 'sql' ? { sql: m.sql } : { ...(m.database ? { database: m.database } : {}), ...(m.schema ? { schema: m.schema } : {}), table: m.table }), load: [{ kind: 'warehouse', data_source, relation }] };
      if (m.steps?.length) gap(`table:${t.name}`, `${t.name}: Power Query steps ${m.steps.join(', ')} after the source aren't in the summary; the target reads the source ${m.kind === 'sql' ? 'query' : 'table'} as is.`, 'degraded', 'Move those steps into a warehouse view, or rebuild them in the target.');
    } else {
      physical = { load: [{ kind: 'power_query', m: String(mText).split('\n') }] };
      if (mText) gap(`table:${t.name}`, `${t.name} reads ${m.detail || 'a source'} through Power Query, not a warehouse table: a Power BI target keeps the query as is; other targets need the data landed in the warehouse first.`, tool === 'powerbi' ? 'cosmetic' : 'degraded', 'Land the data in the warehouse and point the table at it.');
      else gap(`table:${t.name}`, `${t.name} has no readable source query.`, 'degraded');
    }
    const plain = t.columns.filter((c) => c.type !== 'calculated' && c.type !== 'calculatedTableColumn' || paramTables.has(t.name));
    const columns = plain.map((c) => {
      const type = TYPE[c.dataType] || 'text';
      typeOf.set(`${t.name}.${c.name}`, type);
      const phys = (m.renames || {})[c.sourceColumn] || c.sourceColumn;
      return { name: c.name, ...(phys && phys !== c.name ? { physical_name: phys } : {}), type, role: KEYISH.test(c.name) ? 'key' : type === 'date' ? 'date' : ['number', 'integer'].includes(type) && c.summarizeBy !== 'none' ? 'measure_base' : 'dimension', ...(c.isHidden ? { hidden: true } : {}), ...(c.formatString ? { format: c.formatString } : {}) };
    });
    if (!columns.length) { gap(`table:${t.name}`, `Table ${t.name} has no data columns; left out.`, 'degraded'); continue; }
    tables.push({ id: `t-${slug(t.name)}-${hash(t.name)}`, name: t.name, english: `${t.isHidden ? 'Hidden table' : 'Table'} ${t.name}${data_source ? `, from ${describeSource(m)}` : ''}.`, ...(data_source ? { data_source } : {}), physical, columns, ...(t.isHidden ? { hidden: true } : {}), source_ref: t.name });

    // calculated columns
    for (const c of t.columns.filter((x) => x.type === 'calculated')) {
      const id = `cf-${slug(t.name)}-${slug(c.name)}-${hash(t.name, c.name)}`;
      const type = TYPE[c.dataType] || 'text';
      typeOf.set(`${t.name}.${c.name}`, type);
      const src = measureSources.get(`${t.name}|${c.name}`) || c.expression;
      const base = { id, name: c.name, table: t.name, type, source_expression: src, source_language: measureSources.has(`${t.name}|${c.name}`) ? language : 'dax', source_ref: `${t.name}.${c.name}`, ...(c.isHidden ? { hidden: true } : {}), ...(c.formatString ? { format: c.formatString } : {}) };
      if (/^\s*BLANK\(\)\s*$/i.test(c.expression || '') && /untranslated/i.test(c.description || '')) {
        // an ATA placeholder column: the converter couldn't translate the source expression
        calcFields.push({ ...base, english: `Not converted automatically: ${oneLine(c.description)}.`, formula: null, confidence: 'unresolved' });
        residue.push({ id, kind: 'calculated_field', name: c.name, table: t.name, source_expression: src, reason: c.description });
        gap(id, `Calculated column ${t.name}.${c.name} has no automatic translation (${oneLine(c.description)}).`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one.');
        continue;
      }
      try {
        const r = L.row(c.expression, { table: t.name, column: c.name });
        addDerived(r, base);
        calcFields.push({ ...base, english: `${pretty(c.name)}: ${english(r.ast)}.`, formula: tidy(render(r.ast)), confidence: r.notes.length ? 'interpreted' : 'exact', ...(r.notes.length ? { notes: r.notes.join('; ') } : {}) });
      } catch (e) {
        if (!(e instanceof Residue)) throw e;
        calcFields.push({ ...base, english: `Not converted automatically: ${e.message}.`, formula: null, confidence: 'unresolved' });
        residue.push({ id, kind: 'calculated_field', name: c.name, table: t.name, source_expression: c.expression, reason: e.message });
        gap(id, `Calculated column ${t.name}.${c.name} (${oneLine(c.expression)}) has no automatic translation: ${e.message}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one.');
      }
    }
  }
  // a DAX date / series table: the warehouse generates the base rows (SQL), the added columns are calculated fields
  function addCalcTable(t, ct) {
    const gen = calcTableSource(ct.base, like);
    let physical; let data_source;
    if (gen) {
      data_source = dsId(gen);
      physical = { sql: gen.sql, load: [{ kind: 'warehouse', data_source, relation: { kind: 'sql', sql: gen.sql } }] };
    } else {
      physical = { load: [{ kind: 'dax_table', dax: ct.base }] };
      gap(`table:${t.name}`, `${t.name} is generated by DAX (${ct.base}) and the model has no warehouse to generate it in: a Power BI target keeps the DAX; other targets need a ${ct.column === 'Date' ? 'date' : 'number series'} table in the warehouse.`, tool === 'powerbi' ? 'cosmetic' : 'degraded', 'Create the table in the warehouse and point this table at it.');
    }
    const baseCol = t.columns.find((c) => c.name.toLowerCase() === ct.column.toLowerCase()) || { name: ct.column };
    const type = ct.column === 'Date' ? 'date' : 'number';
    typeOf.set(`${t.name}.${baseCol.name}`, type);
    tables.push({ id: `t-${slug(t.name)}-${hash(t.name)}`, name: t.name, english: `${ct.column === 'Date' ? 'Date table' : 'Number series'} ${t.name} (${ct.base} in Power BI${gen ? '; generated by the warehouse' : ''}).`, ...(data_source ? { data_source } : {}), physical, columns: [{ name: baseCol.name, ...(gen && baseCol.name !== ct.column ? { physical_name: ct.column } : {}), type, role: ct.column === 'Date' ? 'date' : 'dimension' }], source_ref: t.name });
    for (const [cname, ast] of ct.added) {
      const col = t.columns.find((c) => c.name.toLowerCase() === cname.toLowerCase());
      const id = `cf-${slug(t.name)}-${slug(cname)}-${hash(t.name, cname)}`;
      const base = { id, name: col?.name || cname, table: t.name, source_expression: `ADDCOLUMNS column "${cname}" of ${t.name}`, source_language: 'dax', source_ref: `${t.name}.${cname}`, ...(col?.sortByColumn ? { sort_by: col.sortByColumn } : {}), ...(col?.isHidden ? { hidden: true } : {}) };
      try {
        const r = L.rowAst(ast, { table: t.name });
        const ftype = col?.dataType ? TYPE[col.dataType] || 'text' : inferType(r.ast);
        typeOf.set(`${t.name}.${base.name}`, ftype);
        calcFields.push({ ...base, type: ftype, english: `${pretty(base.name)}: ${english(r.ast)}.`, formula: tidy(render(r.ast)), confidence: r.notes.length ? 'interpreted' : 'exact', ...(r.notes.length ? { notes: r.notes.join('; ') } : {}) });
      } catch (e) {
        if (!(e instanceof Residue)) throw e;
        calcFields.push({ ...base, type: 'text', english: `Not converted automatically: ${e.message}.`, formula: null, confidence: 'unresolved' });
        residue.push({ id, kind: 'calculated_field', name: base.name, table: t.name, source_expression: base.source_expression, reason: e.message });
        gap(id, `Column ${t.name}.${cname} of the DAX date table has no automatic translation: ${e.message}.`, 'degraded');
      }
    }
  }

  const tableSet = new Set(tables.map((t) => t.name));

  // ------------------------------------------------------------------ metrics
  const metrics = []; const metricNames = new Set();
  for (const h of pendingMetrics.splice(0)) { metricNames.add(h.name); metrics.push(h); }
  const addMetric = (t, ms) => {
    const id = `m-${slug(ms.name)}-${hash(ms.name)}`;
    const own = measureSources.get(`${t}|${ms.name}`);
    const base = { id, name: ms.name, home_table: tableSet.has(t) ? t : undefined, source_expression: own || ms.expression, source_language: own ? language : 'dax', source_ref: `${t}.${ms.name}`, ...(ms.isHidden ? { hidden: true } : {}), ...(ms.formatString ? { format: ms.formatString } : {}) };
    if (!base.home_table) delete base.home_table;
    metricNames.add(ms.name);
    if (/^\s*BLANK\(\)\s*$/i.test(ms.expression) && (own || /untranslated/i.test(ms.description || ''))) {
      // an ATA placeholder: the converter couldn't translate the source expression
      metrics.push({ ...base, english: `Not converted automatically: ${ms.description || 'the source converter left a placeholder'}.`, formula: null, confidence: 'unresolved' });
      residue.push({ id, kind: 'metric', name: ms.name, source_expression: own || ms.description, reason: ms.description || 'placeholder' });
      gap(id, `Metric "${ms.name}" (${oneLine(own || ms.description || '')}) has no automatic translation.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one.');
      return;
    }
    try {
      const r = L.measure(ms.expression, { name: ms.name });
      addDerived(r, base);
      for (const h of pendingMetrics.splice(0)) { metricNames.add(h.name); metrics.push(h); }
      metrics.push({ ...base, english: metricEnglish(r), formula: r.formula, ...structure(r), confidence: r.notes.length ? 'interpreted' : 'exact', ...(r.notes.length ? { notes: r.notes.join('; ') } : {}) });
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      metrics.push({ ...base, english: `Not converted automatically: ${e.message}.`, formula: null, confidence: 'unresolved' });
      residue.push({ id, kind: 'metric', name: ms.name, source_expression: ms.expression, reason: e.message });
      gap(id, `Metric "${ms.name}" (${oneLine(ms.expression)}) has no automatic translation: ${e.message}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one; the target gets a named placeholder until then.');
    }
  };
  for (const t of model.tables) {
    if (AUTO_DATE.test(t.name)) continue;
    for (const ms of t.measures || []) {
      if (params.measures.has(ms.name.toLowerCase())) continue; // a parameter's "<name> Value" measure is the parameter itself
      addMetric(t.name, ms);
    }
  }
  const uniqueMetric = (base) => { let n = base; let k = 2; while (metricNames.has(n)) n = `${base} (${k++})`; metricNames.add(n); return n; };

  // ------------------------------------------------------------------ relationships
  const relationships = [];
  const composite = []; // hidden key columns a multi-column join was folded into
  // '${T.a} || '|' || ${T.b}' (only references and text literals): the columns it concatenates, in order
  const compositeKey = (ref) => {
    const f = calcFields.find((x) => `${x.table}.${x.name}` === ref && x.hidden && x.formula);
    if (!f) return null;
    const refs = [...f.formula.matchAll(/\$\{([^}]+)\}/g)].map((m) => m[1]);
    const rest = f.formula.replace(/\$\{[^}]+\}/g, '').replace(/'(?:[^']|'')*'/g, '').replace(/\|\||[()\s]/g, '');
    return refs.length > 1 && !rest ? refs : null;
  };
  for (const r of model.relationships || []) {
    if (!tableSet.has(r.fromTable) || !tableSet.has(r.toTable)) { if (!AUTO_DATE.test(r.toTable || '')) gap(`relationship:${r.fromTable}.${r.fromColumn}->${r.toTable}.${r.toColumn}`, `Relationship ${r.fromTable}[${r.fromColumn}] -> ${r.toTable}[${r.toColumn}] joins a table that isn't migrated.`, 'cosmetic'); continue; }
    const card = r.fromCardinality === 'one' && r.toCardinality === 'one' ? 'one_to_one' : r.toCardinality === 'many' || r.fromCardinality === 'many' && r.toCardinality === 'many' ? 'many_to_many' : 'many_to_one';
    const both = r.crossFilteringBehavior === 'bothDirections';
    // a join on several columns reaches Power BI as two hidden key columns that concatenate them (ATA's converters
    // do this; Power BI relationships take one column): the summary keeps the real column pairs instead
    const fk = compositeKey(`${r.fromTable}.${r.fromColumn}`); const tk = compositeKey(`${r.toTable}.${r.toColumn}`);
    const multi = fk && tk && fk.length === tk.length;
    if (multi) composite.push(`${r.fromTable}.${r.fromColumn}`, `${r.toTable}.${r.toColumn}`);
    relationships.push({ from: multi ? fk : `${r.fromTable}.${r.fromColumn}`, to: multi ? tk : `${r.toTable}.${r.toColumn}`, cardinality: card, active: r.isActive !== false, english: `Each ${r.fromTable} row belongs to ${card === 'many_to_many' ? 'many' : 'one'} ${r.toTable} (by ${multi ? fk.map((x) => x.slice(r.fromTable.length + 1)).join(' and ') : r.fromColumn})${both ? '; filters flow both ways' : ''}${r.isActive === false ? '; inactive (used only by metrics that ask for it)' : ''}.` });
  }

  // ------------------------------------------------------------------ security (RLS roles)
  const security = [];
  for (const role of model.roles || []) {
    for (const tp of role.tablePermissions || []) {
      if (!tp.filterExpression) continue;
      try {
        const r = L.row(tp.filterExpression, { table: tp.name });
        security.push({ kind: 'row_level', english: `Role ${role.name}: ${tp.name} rows where ${english(r.ast)}.`, rule: tidy(render(r.ast)), applies_to: [tp.name], source_expression: tp.filterExpression, source_ref: `role:${role.name}` });
      } catch (e) {
        if (!(e instanceof Residue)) throw e;
        security.push({ kind: 'row_level', english: `Role ${role.name} filters ${tp.name} by ${oneLine(tp.filterExpression)} (not converted: ${e.message}).`, rule: null, applies_to: [tp.name], source_expression: tp.filterExpression, source_ref: `role:${role.name}` });
        gap(`security:${role.name}`, `Row-level security role ${role.name} on ${tp.name} (${oneLine(tp.filterExpression)}) has no automatic translation: ${e.message}.`, 'blocker', 'Rebuild the role in the target before anyone uses the report.');
      }
    }
  }

  // ------------------------------------------------------------------ report pages + visuals
  const pages = []; const filters = []; const parity = [];
  const levelFields = new Map();
  const bindField = (f, where) => {
    if (!f) return null;
    if (f.kind === 'measure') {
      const p = params.measures.get(String(f.name).toLowerCase());
      if (p) { gap(`visual:${where}`, `${where}: shows the parameter ${p}'s value; shown through the parameter control instead.`, 'cosmetic'); return null; }
      return metricNames.has(f.name) ? `metric:${f.name}` : (gap(`visual:${where}`, `${where}: measure ${f.name} isn't in the model.`, 'degraded'), null);
    }
    if (f.kind === 'aggregation') {
      const a = IMPLICIT[f.func];
      const col = `${f.table}.${f.name}`;
      if (!a || !typeOf.has(col)) { gap(`visual:${where}`, `${where}: implicit aggregation #${f.func} of ${col} not converted.`, 'degraded'); return null; }
      const key = `${a[0]}|${col}`;
      if (!implicit.has(key)) {
        const mname = uniqueMetric(`${a[1]} ${f.name}`);
        const formula = `${a[0]}(\${${col}})`;
        metrics.push({ id: `m-${slug(mname)}-${hash(mname)}`, name: mname, home_table: f.table, english: `${a[1].replace(/ of$/, '')} of ${pretty(f.name)} (the chart's own aggregation).`, formula, confidence: a[0] === 'COUNT_DISTINCT' ? 'interpreted' : 'exact', ...(a[0] === 'COUNT_DISTINCT' ? { notes: 'Power BI counts a blank as one distinct value' } : {}), source_expression: `${a[1]} ${f.table}[${f.name}]`, source_language: 'dax', source_ref: `${where}:${f.name}` });
        implicit.set(key, mname);
      }
      return `metric:${implicit.get(key)}`;
    }
    if (f.kind === 'column') {
      const col = `${f.table}.${f.name}`;
      if (!typeOf.has(col)) { gap(`visual:${where}`, `${where}: column ${col} isn't in the model.`, 'degraded'); return null; }
      if (f.level) return levelField(f.table, f.name, f.level, where);
      return col;
    }
    gap(`visual:${where}`, `${where}: field ${f.table}.${f.name} (${f.kind}${f.level ? ` level ${f.level}` : ''}) not converted.`, 'degraded');
    return null;
  };
  const implicit = new Map();
  // auto date hierarchy levels -> calculated fields on the date column (Year, Quarter, Month, Day)
  const levelField = (table, column, level, where) => {
    const lv = LEVELS[String(level).toLowerCase()];
    if (!lv) { gap(`visual:${where}`, `${where}: date level ${level} of ${table}.${column} not converted.`, 'degraded'); return null; }
    const fname = `${column} ${pretty(level)}`;
    const key = `${table}.${fname}`;
    if (!levelFields.has(key)) {
      const id = `cf-${slug(table)}-${slug(fname)}-${hash(table, fname)}`;
      const entry = { id, name: fname, table, type: lv[1], english: `${pretty(level)} of ${pretty(column)} (Power BI's date hierarchy).`, formula: `${lv[0]}(\${${table}.${column}})`, confidence: 'exact', source_expression: `${table}[${column}].[${level}]`, source_language: 'dax', source_ref: `${table}.${column}.${level}` };
      if (lv[0] === 'MONTHNAME') {
        calcFields.push({ id: `${id}-sort`, name: `${fname} (sort)`, table, type: 'integer', english: `Month number of ${pretty(column)}, to sort ${fname}.`, formula: `MONTH(\${${table}.${column}})`, confidence: 'exact', source_expression: entry.source_expression, source_language: 'dax', source_ref: entry.source_ref, hidden: true });
        entry.sort_by = `${fname} (sort)`;
      }
      calcFields.push(entry);
      levelFields.set(key, `${table}.${fname}`);
    }
    return levelFields.get(key);
  };

  for (const pg of pbi.report?.pages || []) {
    const pw = pg.width || 1280;
    const grid = (v) => {
      const col = Math.max(0, Math.min(11, Math.round((v.x / pw) * 12)));
      return { col, row: Math.round(v.y / 40), width: Math.max(1, Math.min(12 - col, Math.round((v.w / pw) * 12))), height: Math.max(1, Math.round(v.h / 40)) };
    };
    const page = { id: `p-${slug(pg.name)}-${hash(pg.id || pg.name)}`, name: pg.name, english: '', visuals: [], source_ref: pg.id || pg.name };
    for (const v of [...(pg.visuals || [])].sort((a, b) => a.y - b.y || a.x - b.x)) {
      const where = `${pg.name}/${v.title || v.type || v.id}`;
      const vid = `v-${slug(pg.id || pg.name)}-${slug(v.id)}`;
      const kind = KIND[v.type];
      if (DECOR.has(v.type)) { gap(`visual:${v.id}`, `${where}: ${v.type} (decoration / navigation) not migrated.`, 'cosmetic'); continue; }
      if (v.type === 'textbox') { page.visuals.push({ id: vid, title: v.title || '', kind: 'text', english: 'Text block.', fields: {}, text: v.text || '', position: grid(v), source_ref: v.id }); continue; }
      if (v.type === 'image' || v.type === 'actionButton') { page.visuals.push({ id: vid, title: v.title || '', kind: kind, english: `${pretty(kind)}.`, fields: {}, position: grid(v), source_ref: v.id }); gap(`visual:${v.id}`, `${where}: ${v.type} kept as a placeholder (its image / action isn't in the summary).`, 'cosmetic'); continue; }
      const R = (role) => (v.roles?.[role] || []).map((f) => bindField(f, where)).filter(Boolean);
      const fields = {}; const format = {};
      let k = kind;
      if (!k) { k = 'table'; gap(`visual:${v.id}`, `${where}: visual type '${v.type}' shown as a table.`, 'degraded'); }
      switch (k) {
        case 'kpi': fields.values = [...R('Values'), ...R('Indicator'), ...R('Fields'), ...R('Data')]; break;
        case 'gauge': fields.y = [...R('Y'), ...R('TargetValue')]; break;
        case 'column': case 'stacked_column': case 'bar': case 'stacked_bar': case 'line': case 'area':
          fields.x = R('Category'); fields.y = R('Y'); fields.color = R('Series'); fields.tooltip = R('Tooltips');
          if (/hundredPercent/.test(v.type)) format.percent = true;
          if (/stacked/i.test(v.type) && k === 'area') format.stacked = true;
          break;
        case 'combo': fields.x = R('Category'); { const bars = R('Y'); const lines = R('Y2'); fields.y = [...bars, ...lines]; format.measure_series = [...bars.map(() => 'bar'), ...lines.map(() => 'line')]; } fields.color = R('Series'); break;
        case 'pie': case 'donut': case 'funnel': case 'waterfall': fields.x = [...R('Category'), ...R('Series')]; fields.y = R('Y'); break;
        case 'treemap': fields.x = R('Group'); fields.detail = R('Details'); fields.y = R('Values'); break;
        case 'scatter': fields.detail = [...R('Category'), ...R('Details')]; fields.x = R('X'); fields.y = R('Y'); fields.size = R('Size'); fields.color = R('Series'); break;
        case 'map_point': fields.x = [...R('Category'), ...R('Location')]; fields.size = R('Size'); fields.color = R('Series'); break;
        case 'map_filled': fields.x = [...R('Category'), ...R('Location')]; fields.y = [...R('Values'), ...R('Color')]; break;
        case 'pivot': fields.rows = R('Rows'); fields.columns = R('Columns'); fields.values = R('Values'); break;
        case 'filter_control': fields.values = [...R('Values'), ...R('Category')]; break;
        default: fields.values = Object.keys(v.roles || {}).flatMap((role) => R(role));
      }
      for (const key of Object.keys(fields)) if (!fields[key]?.length) delete fields[key];
      if (!Object.keys(fields).length) { gap(`visual:${v.id}`, `${where}: no fields could be bound; not migrated.`, 'degraded'); continue; }
      const out = { id: vid, title: v.title || '', kind: k, english: visualEnglish(k, fields), fields, position: grid(v), source_ref: v.id };
      if (Object.keys(format).length) out.format = format;
      const s0 = (v.sort || [])[0];
      if (s0 && !['table', 'pivot', 'kpi', 'filter_control'].includes(k)) { const by = bindField(s0.field, where); if (by) out.sort = [{ by, direction: s0.desc ? 'desc' : 'asc' }]; }
      if (k === 'filter_control') {
        const fid = `f-${slug(v.id)}`;
        const field = fields.values[0];
        if (field.startsWith('metric:')) { gap(`visual:${v.id}`, `${where}: slicer on a metric not converted.`, 'degraded'); continue; }
        filters.push({ id: fid, scope: 'page', applies_to: [page.id], field, english: `People can pick ${pretty(field.split('.').slice(1).join('.'))} values.`, condition: null, control: { kind: 'multi_select' }, source_ref: v.id });
        out.filters = [fid];
      }
      for (const fl of v.filters || []) {
        const f = visualFilter(fl, out.id, 'visual', [out.id], where);
        if (f === 'topn') continue;
        if (f) { filters.push(f); (out.filters ||= []).push(f.id); }
      }
      // Top N
      const tn = (v.filters || []).find((fl) => fl.topN);
      if (tn) { const field = bindField(tn.field, where); const by = bindField(tn.topN.by, where); if (field && by) out.top_n = { n: tn.topN.n, by, field }; }
      page.visuals.push(out);
      const M = [...new Set(Object.values(fields).flat().filter((r) => r.startsWith('metric:')))];
      const D = [...new Set(Object.entries(fields).filter(([role]) => role !== 'tooltip').flatMap(([, list]) => list).filter((r) => !r.startsWith('metric:')))];
      if (M.length && k !== 'filter_control') parity.push({ id: `pc-${slug(v.id)}-${hash(pg.name, v.id)}`, english: `${out.title || k}: ${M.map((r) => r.slice(7)).join(', ')}${D.length ? ` by ${D.map((d) => pretty(d.split('.').slice(1).join('.'))).join(', ')}` : ''}.`, metric: M[0].slice(7), by: D, source_ref: out.id });
    }
    for (const fl of pg.filters || []) {
      const f = visualFilter(fl, `${page.id}`, 'page', [page.id], `${pg.name} (page filter)`);
      if (f && f !== 'topn') filters.push(f);
    }
    const titled = page.visuals.filter((x) => x.title).map((x) => x.title);
    page.english = `${page.visuals.length} visual(s)${titled.length ? `: ${titled.slice(0, 6).join(', ')}${titled.length > 6 ? ', …' : ''}` : ''}.`;
    pages.push(page);
  }
  if (!pages.length) gap('report', 'No report pages were read; only the semantic model is migrated.', 'cosmetic');

  function visualFilter(fl, owner, scope, appliesTo, where) {
    if (fl.topN) return 'topn';
    const field = bindField(fl.field, where);
    if (!field) return null;
    const fid = `f-${slug(owner)}-${slug(field)}-${hash(owner, field, JSON.stringify(fl))}`;
    const q = (x) => (typeOf.get(field) === 'number' || typeOf.get(field) === 'integer') && /^-?\d+(\.\d+)?$/.test(String(x)) ? String(x) : `'${String(x).replace(/'/g, "''")}'`;
    const base = { id: fid, scope, applies_to: appliesTo, field, control: { kind: 'none' }, source_ref: `${owner}:${fl.field?.name}` };
    if (fl.include || fl.exclude) {
      const vals = fl.include || fl.exclude;
      return { ...base, english: `${pretty(fl.field.name)} ${fl.exclude ? 'is not' : 'is'} one of ${vals.join(', ')}.`, condition: `\${${field}} ${fl.exclude ? 'NOT IN' : 'IN'} (${vals.map(q).join(', ')})`, values: vals, exclude: !!fl.exclude };
    }
    if (fl.notBlank) return { ...base, english: `${pretty(fl.field.name)} is not blank.`, condition: `\${${field}} IS NOT NULL` };
    if (fl.range) {
      const parts = [];
      if (fl.range.min !== undefined) parts.push(`\${${field}} ${fl.range.minExclusive ? '>' : '>='} ${q(fl.range.min)}`);
      if (fl.range.max !== undefined) parts.push(`\${${field}} ${fl.range.maxExclusive ? '<' : '<='} ${q(fl.range.max)}`);
      return { ...base, english: `${pretty(fl.field.name)} between ${fl.range.min ?? '…'} and ${fl.range.max ?? '…'}.`, condition: parts.join(' AND ') || null };
    }
    if (fl.text) {
      const c = fl.text.op === 'contains' ? `CONTAINS(\${${field}}, ${q(fl.text.value)})` : `STARTSWITH(\${${field}}, ${q(fl.text.value)})`;
      return { ...base, english: `${pretty(fl.field.name)} ${fl.text.not ? "doesn't " : ''}${fl.text.op === 'contains' ? 'contain' : 'start with'} "${fl.text.value}".`, condition: fl.text.not ? `NOT ${c}` : c };
    }
    if (fl.relativeDate) {
      // calendar units around today: { unit: 'month', first: -12, last: -1 } = the last 12 whole months
      const { unit, first, last } = fl.relativeDate;
      const start = (k) => `DATEADD('${unit}', ${k}, DATE_TRUNC('${unit}', CURRENT_DATE))`;
      const parts = [...(first !== null && first !== undefined ? [`\${${field}} >= ${start(first)}`] : []), ...(last !== null && last !== undefined ? [`\${${field}} < ${start(last + 1)}`] : [])];
      const span = first === last ? (first === 0 ? `this ${unit}` : `the ${unit} ${Math.abs(first)} back`) : `${unit}s ${first ?? '…'} to ${last ?? '…'} from this one`;
      gap(`filter:${fid}`, `${where}: relative-date filter on ${field} (${span}): the condition is in the summary; a target that builds only value filters needs it set as a relative date filter by hand.`, 'cosmetic');
      return { ...base, english: `${pretty(fl.field.name)} in ${span}.`, condition: parts.join(' AND ') || null, control: { kind: 'relative_date' } };
    }
    if (fl.unsupported) { gap(`filter:${fid}`, `${where}: ${fl.unsupported} filter on ${field} not converted.`, 'degraded'); return null; }
    return null; // a basic filter with nothing selected filters nothing
  }

  // ------------------------------------------------------------------ gaps from the converter / reader
  const unresolvedNames = new Set([...metrics, ...calcFields].filter((x) => x.confidence === 'unresolved').map((x) => x.name));
  for (const g of toolGaps) {
    // a converter placeholder is already an unresolved item with its own gap; keep the converter's reason on it
    if (g.kind === 'calc' && g.field && unresolvedNames.has(g.field)) {
      const item = [...metrics, ...calcFields].find((x) => x.name === g.field && x.confidence === 'unresolved');
      if (item && g.detail && !item.english.includes(g.detail)) item.english = `Not converted automatically: ${g.detail}.`;
      continue;
    }
    const where = [g.table, g.field].filter(Boolean).join('.');
    gap(`${g.kind || 'source'}${where ? `:${where}` : ''}`, g.detail, g.kind === 'security' ? 'blocker' : 'degraded');
  }
  for (const n of pbi.notes || []) gap(n.kind || 'input', n.detail, 'degraded');

  const visibleMetrics = metrics.filter((m) => !m.hidden).length;
  // the key columns themselves go when nothing else reads them
  if (composite.length) {
    const used = JSON.stringify([metrics, calcFields.filter((f) => !composite.includes(`${f.table}.${f.name}`)), pages, filters]);
    for (const ref of composite) {
      const k = calcFields.findIndex((f) => `${f.table}.${f.name}` === ref);
      if (k >= 0 && !used.includes(`\${${ref}}`) && !used.includes(`"${ref}"`)) calcFields.splice(k, 1);
    }
  }
  const summary = {
    summary_version: '1.0',
    source: { tool, object_type: objectType, object_name: name, ...(pbi.path ? { extract: pbi.path } : {}) },
    purpose: { english: `${pretty(tool)} ${objectType} "${name}": ${pages.length} page(s)${pages.length ? ` (${pages.map((p) => p.name).slice(0, 8).join(', ')})` : ''} over ${tables.length} table(s), with ${visibleMetrics} metric(s).`, audience: '' },
    data_sources: dataSources,
    tables, relationships,
    calculated_fields: calcFields,
    metrics, parameters, filters, pages,
    interactions: pages.length ? [{ kind: 'cross_filter', from: '*', english: 'Selecting a data point filters the other visuals on the page.' }] : [],
    security,
    parity_checks: parity,
    gaps,
    open_questions: dataSources.filter((d) => !d.host).map((d) => ({ question: `Which server should the ${d.type} connection${d.database ? ` (${d.database})` : ''} use? It isn't in the source.`, blocking: false, answer: null })),
    review_notes: [...new Set(notes)],
  };
  if (extract) reconcile(summary, extract);
  return { summary, residue };
}

// what-if (GENERATESERIES) / list (DATATABLE) parameter tables and their "<name> Value" measure
function paramOf(t) {
  const src = t.partitions?.[0]?.source;
  if (src?.type !== 'calculated') return null;
  const e = String(src.expression || '');
  const col = t.columns?.[0]?.name;
  if (!col || t.columns.length > 2) return null;
  // the parameter's value measure: SELECTEDVALUE(T[col], default), or the table's only measure (a fixed value)
  const sel = (t.measures || []).find((m) => /^\s*SELECTEDVALUE\s*\(/i.test(m.expression || '')) || (t.measures?.length === 1 ? t.measures[0] : null);
  const def = sel && /^\s*SELECTEDVALUE/i.test(sel.expression) && /,\s*([^)]+)\)\s*$/.exec(sel.expression)?.[1]?.trim().replace(/^"(.*)"$/, '$1');
  const gs = /GENERATESERIES\s*\(\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*(?:,\s*(-?[\d.]+))?\s*\)/i.exec(e);
  const id = `prm-${slug(t.name)}-${hash(t.name)}`;
  if (gs) return { column: col, measure: sel?.name, param: { id, name: t.name, english: `Parameter ${t.name}: a number from ${gs[1]} to ${gs[2]}${gs[3] ? ` in steps of ${gs[3]}` : ''}.`, type: 'number', default: def !== undefined ? Number(def) : Number(gs[1]), allowed: { kind: 'range', min: Number(gs[1]), max: Number(gs[2]), step: Number(gs[3] || 1) }, used_by: [], source_ref: t.name } };
  if (/DATATABLE\s*\(/i.test(e)) {
    const values = [...e.matchAll(/\{\s*("(?:[^"]|"")*"|-?[\d.]+)\s*\}/g)].map((m) => (m[1].startsWith('"') ? m[1].slice(1, -1).replace(/""/g, '"') : Number(m[1])));
    if (!values.length) return null;
    const type = typeof values[0] === 'number' ? 'number' : 'text';
    return { column: col, measure: sel?.name, param: { id, name: t.name, english: `Parameter ${t.name}: one of ${values.slice(0, 8).join(', ')}${values.length > 8 ? ', …' : ''}.`, type, default: def !== undefined ? (type === 'number' ? Number(def) : def) : values[0], allowed: { kind: 'list', values }, used_by: [], source_ref: t.name } };
  }
  return null;
}

// CALENDAR(DATE(..), DATE(..)) / GENERATESERIES(lo, hi, step), optionally wrapped in ADDCOLUMNS(base, "Name", expr, ...)
function calcTableOf(expression) {
  let ast;
  try { ast = parseDax(expression); } catch { return null; }
  let added = [];
  if (ast.t === 'call' && ast.fn === 'ADDCOLUMNS') {
    const pairs = ast.args.slice(1);
    if (pairs.length % 2 || pairs.some((x, k) => k % 2 === 0 && x.t !== 'str')) return null;
    for (let k = 0; k < pairs.length; k += 2) added.push([pairs[k].v, pairs[k + 1]]);
    ast = ast.args[0];
  }
  const num = (x) => (x?.t === 'num' ? x.v : x?.t === 'un' && x.op === '-' && x.e?.t === 'num' ? -x.e.v : null);
  const date = (x) => (x?.t === 'call' && x.fn === 'DATE' && x.args.length === 3 && x.args.every((a) => num(a) !== null) ? `DATE(${x.args.map(num).join(', ')})` : null);
  if (ast.t === 'call' && ast.fn === 'CALENDAR' && date(ast.args[0]) && date(ast.args[1])) return { base: `CALENDAR(${date(ast.args[0])}, ${date(ast.args[1])})`, column: 'Date', added };
  if (ast.t === 'call' && ast.fn === 'GENERATESERIES' && ast.args.slice(0, 3).every((a) => num(a) !== null)) return { base: `GENERATESERIES(${ast.args.map(num).join(', ')})`, column: 'Value', added };
  return null;
}

function inferType(n) {
  if (n.t === 'str' || (n.t === 'bin' && n.op === '||')) return 'text';
  if (n.t === 'call' && ['YEAR', 'MONTH', 'DAY', 'QUARTER', 'WEEK', 'HOUR', 'MINUTE', 'SECOND', 'DAYOFWEEK', 'LENGTH'].includes(n.fn)) return 'integer';
  if (n.t === 'call' && ['MONTHNAME', 'DAYNAME', 'UPPER', 'LOWER', 'TRIM', 'LEFT', 'RIGHT', 'SUBSTR', 'REPLACE'].includes(n.fn)) return 'text';
  if (n.t === 'call' && ['DATE_TRUNC', 'DATE', 'DATEADD', 'CURRENT_DATE'].includes(n.fn)) return 'date';
  if (n.t === 'bin' && n.op === '+' && n.r?.t === 'num' && n.l?.t === 'call' && n.l.fn === 'DAYOFWEEK') return 'integer';
  if (n.t === 'bin' && ['=', '<>', '<', '<=', '>', '>=', 'AND', 'OR'].includes(n.op)) return 'boolean';
  return 'number';
}

function structure(r) {
  const o = {};
  if (r.filters?.length) o.filters = r.filters;
  if (r.grain) o.grain = r.grain;
  if (r.window) o.window = r.window;
  if (r.time_intelligence) o.time_intelligence = r.time_intelligence;
  if (r.home_table) o.home_table = r.home_table;
  if (r.filter_tables) o.filter_tables = r.filter_tables;
  return o;
}

const TI_EN = { prior_year: 'for the same period last year', ytd: 'year to date', qtd: 'quarter to date', mtd: 'month to date' };
function metricEnglish(r) {
  const s = structureEnglish(r, r.filterAsts || []);
  const e = english(r.ast);
  const ti = r.time_intelligence ? (TI_EN[r.time_intelligence.type] || (r.time_intelligence.type === 'rolling' ? `over the last ${r.time_intelligence.n} ${r.time_intelligence.unit}(s)` : `for the ${r.time_intelligence.n} ${r.time_intelligence.unit}(s) before`)) : '';
  const tables = r.filter_tables?.length ? `over rows that have ${r.filter_tables.join(', ')} data` : '';
  return `${e[0].toUpperCase()}${e.slice(1)}${[s, ti, tables].filter(Boolean).map((x) => `, ${x}`).join('')}.`;
}

const KIND_EN = { kpi: 'KPI', column: 'Column chart', bar: 'Bar chart', stacked_column: 'Stacked column chart', stacked_bar: 'Stacked bar chart', line: 'Line chart', area: 'Area chart', combo: 'Combo chart', pie: 'Pie chart', donut: 'Donut chart', table: 'Table', pivot: 'Pivot table', scatter: 'Scatter plot', treemap: 'Treemap', gauge: 'Gauge', map_point: 'Map', map_filled: 'Filled map', waterfall: 'Waterfall', funnel: 'Funnel', filter_control: 'Filter control' };
function visualEnglish(kind, fields) {
  const all = Object.entries(fields).filter(([r]) => r !== 'tooltip').flatMap(([, l]) => l);
  const ms = all.filter((r) => r.startsWith('metric:')).map((m) => `"${m.slice(7)}"`);
  const ds = [...new Set(all.filter((r) => !r.startsWith('metric:')))].map((d) => pretty(d.split('.').slice(1).join('.')));
  return `${KIND_EN[kind] || kind}${ms.length ? ` of ${ms.join(', ')}` : ''}${ds.length ? `${kind === 'filter_control' ? ' on' : ' by'} ${ds.join(' and ')}` : ''}.`;
}

function describeSource(m) { return m.kind === 'sql' ? `a ${m.class} SQL query` : [m.database, m.schema, m.table].filter(Boolean).join('.') || m.class; }
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);

// Every item the read stage put in 01-read/source-extract.json is accounted for: tied to the summary item of the
// same name (source_refs), or listed as a gap. Nothing is dropped silently (bim-verify's summary gate checks this).
export function reconcile(s, ex) {
  const text = JSON.stringify(s);
  const seen = (id) => text.includes(JSON.stringify(String(id)).slice(1, -1));
  const tag = (item, id) => { if (item) { (item.source_refs ||= []).push(String(id)); return true; } return false; };
  const lc = (x) => String(x ?? '').toLowerCase();
  const byName = (list, name, key = 'name') => list.find((x) => lc(x[key]) === lc(name));
  const visuals = s.pages.flatMap((p) => p.visuals);
  for (const t of ex.tables || []) if (!seen(t.id) && !tag(byName(s.tables, t.name), t.id)) s.gaps.push(lost(t.id, `table ${t.name}`));
  for (const c of ex.calculations || []) {
    if (seen(c.id)) continue;
    if (!tag(byName(s.metrics, c.name) || byName(s.calculated_fields, c.name), c.id)) s.gaps.push(lost(c.id, `${c.kind || 'calculation'} ${c.name}`));
  }
  for (const p of ex.parameters || []) if (!seen(p.id) && !tag(byName(s.parameters || [], p.name), p.id)) s.gaps.push(lost(p.id, `parameter ${p.name}`));
  for (const f of ex.filters || []) if (!seen(f.id)) s.gaps.push(lost(f.id, `filter ${f.name || f.id}`));
  for (const pg of ex.pages || []) {
    if (!seen(pg.id) && !tag(byName(s.pages, pg.name || pg.title), pg.id)) s.gaps.push(lost(pg.id, `page ${pg.name || pg.title || pg.id}`));
    for (const v of pg.visuals || []) if (!seen(v.id) && !tag(byName(visuals, v.title || v.name, 'title'), v.id)) s.gaps.push(lost(v.id, `visual ${v.title || v.name || v.id}`));
  }
}
const lost = (id, what) => ({ item: String(id), english: `Source ${what} has no counterpart in this summary: the compiler doesn't migrate it yet.`, severity: 'degraded', suggestion: 'Rebuild it by hand if it matters, or sign the gap off.' });
