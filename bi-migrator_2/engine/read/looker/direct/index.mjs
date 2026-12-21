// Looker (LookML project + dashboards / Looks) -> bi-summary.json, directly: no Power BI model in between.
//
//   const { summary, residue } = await lookerDirectToSummary(input, { sources, name, extract });
//
//   LookML files --parseLookml (ATA's parser, unchanged)--> LookML tree --this file + sql.mjs--> neutral summary
//
// - views -> tables (sql_table_name -> warehouse table; derived_table sql -> the table's SQL); one table per view,
//   plus one per role-played join (`join: ship_date { from: date_dim }`);
// - dimensions: `${TABLE}.COL` -> a column; any other SQL -> a calculated field in the neutral language, or, when the
//   SQL has no neutral form but reads only this view, a column the warehouse computes (kept exactly as written);
// - dimension_group time -> the base date column + one calculated field per declared timeframe;
// - measures -> metrics (sum / count / count_distinct / average / min / max / median / percentile / sum_distinct /
//   number / date / string / yesno / percent_of_total), `filters:` -> metric filters, `${measure}` -> ${metric:...};
// - explores -> relationships (sql_on column pairs, several pairs -> a multi-column relationship), access_filter ->
//   security; parameters -> parameters (Liquid `{% parameter %}` and `_parameter_value` branches -> ${param:...});
// - LookML / API / contract dashboards -> pages, visuals and filters.
// Whatever has no exact neutral form is an unresolved item with a gap (residue[] for the fallback lane).
// `sources` maps Looker connection names (or '*') to the warehouse, as ATA's --sources: Looker exports carry no server.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseLookml, parseLookerFilter } from '../../../../skills/read/read-looker/scripts/lib/lkml.mjs';
import { parseYaml } from '../../../lib/powerbi/yaml.mjs';
import { N, Residue, render, tidy, english, pretty, refsIn, structureEnglish } from '../../../summary/neutral.mjs';
import { lowerSql } from './sql.mjs';

const LIQUID = /\{%|\{\{/;
const PLAIN = /^\s*\$\{TABLE\}\.("([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_$]*))\s*$/;
const yes = (v) => /^yes$/i.test(String(v ?? ''));
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';
const hash = (...p) => createHash('sha1').update(p.join('|')).digest('hex').slice(0, 8);
export const humanize = (s) => String(s).replace(/_+/g, ' ').trim().split(/\s+/).map((w) => (/^id$/i.test(w) ? 'ID' : w[0].toUpperCase() + w.slice(1))).join(' ');
const sqlStr = (s) => `'${String(s ?? '').replace(/'/g, "''")}'`;
const unq = (s) => String(s ?? '').replace(/^"|"$/g, '');
const QUOTE = { bigquery: '`', mysql: '`', databricks: '`' };
const FMT = { usd: '$#,##0.00', usd_0: '$#,##0', gbp: '£#,##0.00', gbp_0: '£#,##0', eur: '€#,##0.00', eur_0: '€#,##0', decimal_0: '#,##0', decimal_1: '#,##0.0', decimal_2: '#,##0.00', decimal_3: '#,##0.000', decimal_4: '#,##0.0000', percent_0: '0%', percent_1: '0.0%', percent_2: '0.00%', percent_3: '0.000%', percent_4: '0.0000%', id: '0' };
const fmtOf = (f) => (f.value_format_name && FMT[f.value_format_name]) || (f.value_format ? unq(f.value_format) : undefined);
const DAYS = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };

// timeframe -> [label, summary type, neutral formula over the base]
const TF = {
  time: ['Time', 'timestamp', (b) => b],
  date: ['Date', 'date', (b) => N.call('DATE_TRUNC', [N.str('day'), b])],
  week: ['Week', 'date', null], // depends on week_start_day
  month: ['Month', 'date', (b) => N.call('DATE_TRUNC', [N.str('month'), b])],
  quarter: ['Quarter', 'text', (b) => N.bin('||', N.bin('||', N.cast(N.call('YEAR', [b]), 'TEXT'), N.str('-Q')), N.cast(N.call('QUARTER', [b]), 'TEXT'))],
  year: ['Year', 'integer', (b) => N.call('YEAR', [b])],
  hour: ['Hour', 'timestamp', (b) => N.call('DATE_TRUNC', [N.str('hour'), b])],
  minute: ['Minute', 'timestamp', (b) => N.call('DATE_TRUNC', [N.str('minute'), b])],
  month_num: ['Month Num', 'integer', (b) => N.call('MONTH', [b])],
  month_name: ['Month Name', 'text', (b) => N.call('MONTHNAME_FULL', [b]), 'month_num'],
  quarter_of_year: ['Quarter of Year', 'text', (b) => N.bin('||', N.str('Q'), N.cast(N.call('QUARTER', [b]), 'TEXT'))],
  day_of_week: ['Day of Week', 'text', (b) => N.call('DAYNAME_FULL', [b]), 'day_of_week_index'],
  // Looker: Monday = 0 ... Sunday = 6
  day_of_week_index: ['Day of Week Index', 'integer', (b) => N.call('MOD', [N.bin('+', N.call('DAYOFWEEK', [b]), N.num(6)), N.num(7)])],
  day_of_month: ['Day of Month', 'integer', (b) => N.call('DAY', [b])],
  day_of_year: ['Day of Year', 'integer', (b) => N.bin('+', N.call('DATEDIFF', [N.str('day'), N.call('DATE_TRUNC', [N.str('year'), b]), b]), N.num(1))],
  hour_of_day: ['Hour of Day', 'integer', (b) => N.call('HOUR', [b])],
};
const DEFAULT_TF = ['raw', 'time', 'date', 'week', 'month', 'quarter', 'year'];
const DURATION = { second: 'second', minute: 'minute', hour: 'hour', day: 'day', week: 'week', month: 'month', quarter: 'quarter', year: 'year' };
const VIS = {
  looker_column: 'column', looker_bar: 'bar', looker_line: 'line', looker_area: 'area', looker_pie: 'pie', looker_donut_multiples: 'donut',
  looker_scatter: 'scatter', looker_scatter_plot: 'scatter', single_value: 'kpi', looker_single_record: 'table', table: 'table', looker_grid: 'table',
  looker_map: 'map_point', looker_google_map: 'map_point', looker_geo_coordinates: 'map_point', looker_geo_choropleth: 'map_filled',
  looker_funnel: 'funnel', looker_waterfall: 'waterfall', looker_boxplot: 'box', looker_area_stacked: 'area', text: 'text', button: 'button',
};
const KIND_EN = { kpi: 'KPI', column: 'Column chart', bar: 'Bar chart', stacked_column: 'Stacked column chart', stacked_bar: 'Stacked bar chart', line: 'Line chart', area: 'Area chart', pie: 'Pie chart', donut: 'Donut chart', table: 'Table', pivot: 'Pivot table', scatter: 'Scatter plot', map_point: 'Map', map_filled: 'Filled map', waterfall: 'Waterfall', funnel: 'Funnel', box: 'Box plot' };

// ------------------------------------------------------------------ project loading

function walkFiles(p, out = []) {
  const st = fs.statSync(p);
  if (st.isFile()) { out.push(p); return out; }
  for (const f of fs.readdirSync(p)) { if (f.startsWith('.') || f === 'node_modules') continue; walkFiles(path.join(p, f), out); }
  return out;
}

export function loadProject(input) {
  const proj = { models: [], views: new Map(), refinements: [], dashboards: [], looseExplores: [], problems: [] };
  for (const f of [...new Set(walkFiles(path.resolve(input)))]) {
    const base = path.basename(f);
    const text = () => fs.readFileSync(f, 'utf8');
    try {
      if (/\.model\.lkml$/.test(base)) proj.models.push({ name: base.replace(/\.model\.lkml$/, ''), ...parseLookml(text(), base) });
      else if (/\.lkml$/.test(base)) {
        const o = parseLookml(text(), base);
        for (const v of o.view || []) {
          if (v.$name.startsWith('+')) proj.refinements.push({ ...v, $name: v.$name.slice(1) });
          else proj.views.set(v.$name, v);
        }
        proj.looseExplores.push(...(o.explore || []));
      } else if (/\.dashboard\.lookml$/.test(base)) {
        const y = parseYaml(text());
        for (const d of Array.isArray(y) ? y : [y]) if (d) proj.dashboards.push(fromLookmlDashboard(d));
      } else if (/\.json$/i.test(base)) {
        let j; try { j = JSON.parse(text()); } catch { continue; }
        const d = fromJsonDashboard(j, base);
        if (d) proj.dashboards.push(d);
      }
    } catch (e) { proj.problems.push(`${base}: ${e.message}`); }
  }
  return proj;
}

function fromLookmlDashboard(d) {
  return {
    id: d.dashboard, title: d.title || humanize(d.dashboard || 'Dashboard'), crossfilter: yes(d.crossfilter_enabled) || d.crossfilter_enabled === true,
    filters: (d.filters || []).map((f) => ({ name: f.name, title: f.title || f.name, type: f.type, field: f.field, explore: f.explore, model: f.model, defaultValue: f.default_value, multiple: f.allow_multiple_values, ui: f.ui_config?.type })),
    elements: (d.elements || []).map((e) => ({
      name: e.name, title: e.title ?? e.name, type: e.type, model: e.model, explore: e.explore, fields: e.fields || [], pivots: e.pivots || [],
      filters: e.filters || {}, filterExpression: e.filter_expression, sorts: e.sorts || [], limit: e.limit, listen: e.listen || {}, dynamicFields: e.dynamic_fields || [],
      bodyText: e.body_text, titleText: e.title_text, subtitleText: e.subtitle_text, stacking: e.stacking, merged: e.merged_queries, sizeBy: e.size_by_field,
      layout: { row: e.row, col: e.col, width: e.width, height: e.height },
    })),
  };
}

function fromJsonDashboard(j, file) {
  const el = (e, q = e) => ({
    name: String(e.name ?? e.id), title: e.title ?? e.look?.title ?? e.name ?? '', type: e.tileType || (e.type === 'text' ? 'text' : q.vis_config?.type || e.type || 'table'),
    model: q.model, explore: q.explore || q.view, fields: q.fields || [], pivots: q.pivots || [], filters: q.filters || {}, filterExpression: q.filter_expression, sorts: q.sorts || [],
    limit: q.limit, listen: e.listen || {}, dynamicFields: (() => { let d = e.dynamicFields || q.dynamic_fields; if (typeof d === 'string') { try { d = JSON.parse(d); } catch { d = []; } } return d || []; })(),
    bodyText: e.bodyText ?? e.body_text, titleText: e.titleText ?? e.title_text, subtitleText: e.subtitleText ?? e.subtitle_text, stacking: q.vis_config?.stacking, merged: e.merge || e.merge_result_id, layout: e.layout || {},
  });
  if (Array.isArray(j.elements) && j.elements.some((e) => e.tileType || e.layout)) {
    return { id: j.id || file, title: j.title || file, filters: (j.filters || []).map((f) => ({ name: f.name, title: f.title || f.name, type: f.type, field: f.field || f.dimension, explore: f.explore, defaultValue: f.defaultValue ?? f.default_value })), elements: j.elements.map((e) => el(e)) };
  }
  if (Array.isArray(j.dashboard_elements)) {
    const layout = (j.dashboard_layouts || []).find((l) => l.active) || j.dashboard_layouts?.[0];
    const pos = new Map((layout?.dashboard_layout_components || []).map((c) => [String(c.dashboard_element_id), { row: c.row, col: c.column, width: c.width, height: c.height }]));
    return {
      id: j.id || file, title: j.title || file, crossfilter: !!j.crossfilter_enabled,
      filters: (j.dashboard_filters || []).map((f) => ({ name: f.name, title: f.title || f.name, type: f.type, field: f.dimension, explore: f.explore, defaultValue: f.default_value, multiple: f.allow_multiple_values })),
      elements: j.dashboard_elements.map((e) => {
        const q = e.query || e.look?.query || e.result_maker?.query || {};
        const listen = {};
        for (const fl of e.result_maker?.filterables || []) for (const l of fl.listen || []) listen[l.dashboard_filter_name] = l.field;
        return { ...el({ ...e, listen }, { ...q, explore: q.view }), layout: pos.get(String(e.id)) || {} };
      }),
    };
  }
  if (j.query && (j.query.view || j.query.model)) {
    return { id: j.id || file, title: j.title || file, filters: [], elements: [{ ...el({ name: String(j.id || file), title: j.title }, { ...j.query, explore: j.query.view }), layout: { row: 0, col: 0, width: 24, height: 12 } }] };
  }
  return null;
}

// ------------------------------------------------------------------ the reader

export async function lookerDirectToSummary(input, { sources = {}, name: forcedName, extract, model: onlyModel } = {}) {
  const proj = loadProject(input);
  const r = new Reader(proj, { sources: sources || {}, onlyModel });
  r.build();
  const name = forcedName || proj.dashboards[0]?.title || proj.models[0]?.name || 'Looker Migration';
  return r.summary(name, path.resolve(input), extract);
}

class Reader {
  constructor(proj, { sources, onlyModel }) {
    this.proj = proj; this.sources = sources; this.onlyModel = onlyModel;
    this.gaps = []; this.notes = []; this.residue = []; this.openQuestions = [];
    this.tables = []; this.calcFields = []; this.metrics = []; this.relationships = []; this.parameters = []; this.filters = []; this.pages = [];
    this.security = []; this.parity = []; this.interactions = [];
    this.dataSources = []; this.dsKey = new Map();
    this.aliases = new Map(); this.explores = new Map();
    this.metricNames = new Set(); this.tableNames = new Set();
    this.paramByField = new Map(); // 'view.param' -> parameter
    this.unquoted = new Set();      // parameters whose value Looker pastes into the SQL
    for (const p of proj.problems) this.gap('parse', `Couldn't read ${p}.`, 'degraded');
  }

  gap(item, text, severity = 'degraded', suggestion) { if (!this.gaps.some((g) => g.item === item && g.english === text)) this.gaps.push({ item, english: text, severity, ...(suggestion ? { suggestion } : {}) }); }
  note(t) { if (!this.notes.includes(t)) this.notes.push(t); }

  // ---------------------------------------------------------------- views (extends + refinements), as ATA merges them
  view(name, stack = []) {
    this.viewCache ||= new Map();
    if (this.viewCache.has(name)) return this.viewCache.get(name);
    const raw = this.proj.views.get(name);
    if (!raw || stack.includes(name)) return null;
    let merged = { $name: name, fields: new Map() };
    for (const parent of [].concat(raw.extends || []).flat()) {
      const pv = this.view(unq(parent), [...stack, name]);
      if (!pv) { this.gap(`view:${name}`, `View ${name} extends ${parent}, which isn't in the project (or extends it in a cycle).`, 'degraded'); continue; }
      merged = { ...pv, ...merged, fields: new Map([...pv.fields, ...merged.fields]) };
    }
    const apply = (v) => {
      for (const k of ['sql_table_name', 'derived_table', 'label', 'extension', 'description']) if (v[k] !== undefined) merged[k] = v[k];
      for (const kind of ['dimension', 'dimension_group', 'measure', 'filter', 'parameter']) for (const f of v[kind] || []) merged.fields.set(f.$name, { ...(merged.fields.get(f.$name) || {}), ...f, kind });
    };
    apply(raw);
    for (const rf of this.proj.refinements.filter((x) => x.$name === name)) apply(rf);
    this.viewCache.set(name, merged);
    return merged;
  }

  chain(vn, seen = new Set()) {
    const raw = this.proj.views.get(vn); if (!raw || seen.has(vn)) return seen; seen.add(vn);
    for (const p of [].concat(raw.extends || []).flat()) this.chain(unq(p), seen);
    return seen;
  }

  // ---------------------------------------------------------------- explores -> aliases (one table each)
  build() {
    const models = this.proj.models.filter((m) => !this.onlyModel || m.name === this.onlyModel);
    if (!models.length) this.gap('model', this.onlyModel ? `Model ${this.onlyModel} isn't in the project.` : 'No .model.lkml file in the project.', 'blocker');
    for (const m of models) for (const e of [...(m.explore || []), ...this.proj.looseExplores]) this.addExplore(m, e);
    this.mergeAliases();
    const aliases = [...new Set(this.aliases.values())];
    // a view that is only ever joined into one explore: Looker works its measures out over that explore's rows
    for (const a of aliases) {
      const bases = new Set([...this.explores.values()].filter((ex) => ex.base !== a && [...ex.aliases.values()].includes(a)).map((ex) => ex.base));
      a.bakedBase = !a.isBase && bases.size === 1 ? [...bases][0] : null;
    }
    for (const a of aliases) this.materialize(a);
    // plain columns first (so expressions read them by their dimension's name), then everything else
    for (const a of aliases) this.fieldsOf(a, true);
    for (const a of aliases) this.fieldsOf(a, false);
    for (const ex of this.explores.values()) this.addJoins(ex);
    for (const a of aliases) for (const f of a.view.fields.values()) if (f.kind === 'measure') this.metric(a, f.$name);
    for (const d of this.proj.dashboards) this.dashboard(d);
    if (!this.proj.dashboards.length) this.gap('report', 'No dashboards or Looks in the input: only the model is migrated.', 'cosmetic');
    // tables last: measures and tiles can still add the columns they read
    for (const a of aliases) this.finalizeTable(a);
  }

  aliasFor(model, aliasName, viewName, { viewLabel, isBase } = {}) {
    const key = `${aliasName}|${viewName}`;
    if (this.aliases.has(key)) { const a = this.aliases.get(key); a.isBase ||= !!isBase; return a; }
    const view = this.view(viewName);
    if (!view) { this.gap(`view:${viewName}`, `View ${viewName} isn't in the project; the explores that use it lose it.`, 'degraded'); return null; }
    const label = viewLabel || (aliasName === viewName ? (view.label || humanize(viewName)) : humanize(aliasName));
    const a = { key, name: aliasName, viewName, view, model, label, isBase: !!isBase, joinOnly: !isBase, explores: [], fields: new Map(), measures: new Map() };
    this.aliases.set(key, a);
    return a;
  }

  addExplore(model, e) {
    if (e.extension === 'required') return;
    const baseView = e.from || e.view_name || e.$name;
    const aliasName = e.view_name || e.$name;
    const base = this.aliasFor(model, aliasName, baseView, { isBase: true });
    if (!base) return;
    const ex = { model: model.name, name: e.$name, label: e.label || humanize(e.$name), raw: e, base, aliases: new Map([[aliasName, base], [e.$name, base]]) };
    for (const j of e.join || []) {
      const a = this.aliasFor(model, j.$name, j.from || j.view_name || j.$name, { viewLabel: j.view_label });
      if (a) ex.aliases.set(j.$name, a);
    }
    this.explores.set(`${model.name}::${e.$name}`, ex);
  }

  // One table per view: explores over the same view (`explore: orders_basic { from: order_fact }`) and an alias
  // over a view that extends another one share the table; role-played joins (`join: ship_date { from: date_dim }`)
  // keep their own table, since they relate to the fact on different keys.
  mergeAliases() {
    const all = () => [...new Set(this.aliases.values())];
    const replace = (loser, winner) => {
      winner.isBase ||= loser.isBase;
      for (const ex of this.explores.values()) { if (ex.base === loser) ex.base = winner; for (const [k, v] of ex.aliases) if (v === loser) ex.aliases.set(k, winner); }
      for (const [k, v] of this.aliases) if (v === loser) this.aliases.set(k, winner);
    };
    // the same alias name over views in one extends chain -> the most derived view
    const byName = new Map();
    for (const a of all()) byName.set(a.name, [...(byName.get(a.name) || []), a]);
    for (const list of byName.values()) {
      if (list.length < 2) continue;
      const winner = list.find((w) => list.every((o) => o === w || this.chain(w.viewName).has(o.viewName)));
      if (winner) for (const l of list) if (l !== winner) replace(l, winner);
    }
    // explore bases over the same view: one table (named after the view's own alias when there is one)
    const groups = new Map();
    for (const a of all()) {
      const named = a.name === a.viewName || [...this.chain(a.viewName)].includes(a.name);
      if (!a.isBase && !named) continue; // role-played join
      const root = [...this.chain(a.viewName)].pop() || a.viewName;
      const k = [...this.chain(a.viewName)].sort().join('|') || root;
      groups.set(k, [...(groups.get(k) || []), a]);
    }
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      const winner = list.find((w) => w.name === w.viewName || this.chain(w.viewName).has(w.name)) || list[0];
      for (const l of list) if (l !== winner && (l.isBase || winner.isBase)) {
        // keep only aliases in one extends chain together (a different view family keeps its table)
        if (this.chain(winner.viewName).has(l.viewName) || this.chain(l.viewName).has(winner.viewName)) {
          if (this.chain(l.viewName).has(winner.viewName) && l.viewName !== winner.viewName) { winner.viewName = l.viewName; winner.view = l.view; }
          replace(l, winner);
        }
      }
    }
  }

  // ---------------------------------------------------------------- tables
  connFor(model) {
    const cname = model.connection || '*';
    const pick = this.sources[cname] || this.sources['*'];
    if (!pick) {
      this.gap(`connection:${cname}`, `Looker connection '${cname}': the export doesn't say which warehouse it is. Pick the database connection for it in BI Migrator (Connect tab), or pass sources.`, 'degraded', 'Add the warehouse details so the tables can be read.');
      return null;
    }
    return { ...pick };
  }

  // one data source per Looker connection; its database is the sources' dbname, else the first table's database
  dataSource(conn, cname, database) {
    if (!this.dsKey.has(cname)) {
      const c = { class: conn.class, ...(conn.server ? { server: conn.server } : {}), ...(conn.warehouse ? { warehouse: conn.warehouse } : {}), ...(conn.dbname ? { dbname: conn.dbname } : {}), ...(conn.httpPath ? { httpPath: conn.httpPath } : {}), ...(conn.port ? { port: conn.port } : {}) };
      const id = `ds-${this.dataSources.length + 1}`;
      this.dsKey.set(cname, id);
      this.dataSources.push({ id, type: conn.class, ...(conn.server ? { host: conn.server } : {}), ...(conn.schema ? { schema: conn.schema } : {}), ...(conn.warehouse ? { warehouse: conn.warehouse } : {}), english: '', connection: c });
    }
    const ds = this.dataSources.find((d) => d.id === this.dsKey.get(cname));
    if (database && !ds.database) { ds.database = database; ds.connection.dbname = database; }
    ds.english = `${ds.type} connection '${cname}'${ds.host ? ` to ${ds.host}` : ''}${ds.database ? `, database ${ds.database}` : ''}`;
    return ds.id;
  }

  // the view's source: { table: [db, schema, table] } | { sql } | { unreadable }
  source(view, depth = 0) {
    if (depth > 10) return { unreadable: 'derived tables nest more than 10 levels' };
    if (view.sql_table_name) {
      if (LIQUID.test(view.sql_table_name)) return { unreadable: 'sql_table_name uses Liquid templating' };
      const s = this.subst(view.sql_table_name, depth);
      if (s.unreadable) return s;
      return /^\s*\(/.test(s.text) ? { sql: s.text.trim().replace(/^\(|\)$/g, '') } : { table: splitName(s.text) };
    }
    const dt = view.derived_table?.[0];
    if (dt?.sql) {
      let sql = String(dt.sql);
      if (/\{%\s*condition\b/.test(sql)) {
        sql = sql.replace(/\{%\s*condition\s+[^%]*%\}[\s\S]*?\{%\s*endcondition\s*%\}/g, '1=1');
        return { ...this.substSql(sql, depth), templated: 'its templated filter ({% condition %}) is read as "no filter set" (1=1): picking a value in Looker filtered the derived table' };
      }
      if (/\{%\s*incrementcondition\b/.test(sql)) sql = sql.replace(/\{%\s*incrementcondition\s*%\}[\s\S]*?\{%\s*endincrementcondition\s*%\}/g, '1=1');
      if (LIQUID.test(sql)) return { unreadable: 'its derived-table SQL uses Liquid templating' };
      return this.substSql(sql, depth);
    }
    if (dt?.explore_source) return { unreadable: `it's a native derived table (explore_source ${dt.explore_source[0]?.$name || ''}): Looker builds it from an explore query` };
    return { table: [view.$name] };
  }

  substSql(sql, depth) { const s = this.subst(sql, depth); return s.unreadable ? s : { sql: s.text.trim() }; }

  subst(text, depth) {
    let bad = null;
    const out = String(text).replace(/\$\{([A-Za-z0-9_]+)\.SQL_TABLE_NAME\}/g, (_, v) => {
      const vv = this.view(v);
      if (!vv) { bad = `\${${v}.SQL_TABLE_NAME}: unknown view`; return ''; }
      const s = this.source(vv, depth + 1);
      if (s.unreadable) { bad = s.unreadable; return ''; }
      return s.sql ? `(${s.sql})` : s.table.join('.');
    });
    return bad ? { unreadable: bad } : { text: out };
  }

  uniqueTable(label) { let n = label; let k = 2; while (this.tableNames.has(n.toLowerCase())) n = `${label} (${k++})`; this.tableNames.add(n.toLowerCase()); return n; }

  materialize(a) {
    a.table = this.uniqueTable(a.label);
    const conn = this.connFor(a.model);
    a.dialect = String(conn?.class || '').toLowerCase();
    a.src = this.source(a.view);
    a.columns = []; a.byPhys = new Map(); a.computed = []; // computed: [{ name, sql }] (warehouse-evaluated dimensions)
    a.inProgress = new Set();
    if (a.src.unreadable) this.gap(`table:${a.table}`, `${a.table}: ${a.src.unreadable}. The table has no source the target can read.`, 'degraded', 'Land it as a warehouse table or view and point the table at it.');
    if (a.src.templated) this.gap(`table:${a.table}`, `${a.table}: ${a.src.templated}.`, 'degraded', 'Rebuild the filter as a parameter or a filter on the table.');
    const db = a.src.table?.length === 3 ? a.src.table[0] : undefined;
    a.dataSource = conn ? this.dataSource(conn, a.model.connection || '*', conn.dbname || db) : undefined;
    if (conn && !conn.server) this.openQuestions.push({ question: `Which server should the Looker connection ${a.model.connection || '*'} (${conn.class}) use? It isn't in the export.`, blocking: false, answer: null });
  }

  // physical column name as the warehouse stores an unquoted identifier
  phys(a, col, quoted) {
    if (quoted) return col;
    if (a.dialect === 'snowflake' || a.dialect === 'oracle') return col.toUpperCase();
    if (a.dialect === 'postgres' || a.dialect === 'redshift') return col.toLowerCase();
    return col;
  }

  // a column reading ${TABLE}.COL (made on first use; a plain dimension names it, else the hidden raw column)
  rawColumn(a, col, quoted, { name, type, hidden = true, format, english, role } = {}) {
    const p = this.phys(a, col, quoted);
    const have = a.byPhys.get(p);
    if (have) { if (type && have.type === 'text' && have.guessed && type !== 'text') { have.type = type; have.guessed = false; } return have; }
    const raw = name || (this.labelsOf(a).has(p.toLowerCase()) ? `${p} (raw)` : p);
    const c = { name: this.uniqueColumn(a, raw), physical_name: p, token: quoted ? `"${col}"` : col, type: type || 'text', guessed: !type, role: role || 'dimension', ...(hidden ? { hidden: true } : {}), ...(format ? { format } : {}), ...(english ? { english } : {}) };
    a.columns.push(c); a.byPhys.set(p, c);
    return c;
  }

  labelsOf(a) {
    a.labels ||= new Set([...a.view.fields.values()].filter((f) => f.kind === 'dimension' || f.kind === 'dimension_group').map((f) => this.label(f).toLowerCase()));
    return a.labels;
  }

  uniqueColumn(a, base) {
    const taken = (n) => a.columns.some((c) => c.name.toLowerCase() === n.toLowerCase()) || this.calcFields.some((f) => f.table === a.table && f.name.toLowerCase() === n.toLowerCase());
    let n = base; let k = 2; while (taken(n)) n = `${base} (${k++})`;
    return n;
  }

  // ---------------------------------------------------------------- fields of an alias
  fieldsOf(a, plainOnly) {
    const isPlain = (f) => (f.kind === 'dimension' && !f.case && !['yesno', 'tier', 'location', 'distance', 'duration', 'bin'].includes(f.type) && PLAIN.test(f.sql || `\${TABLE}.${f.$name}`))
      || (f.kind === 'dimension_group' && f.type !== 'duration' && PLAIN.test(f.sql || `\${TABLE}.${f.$name}`));
    for (const f of a.view.fields.values()) {
      if (f.kind === 'parameter') { this.parameter(a, f); continue; }
      if (f.kind === 'filter') { a.fields.set(f.$name, { kind: 'filter' }); continue; }
      if ((f.kind === 'dimension' || f.kind === 'dimension_group') && (!plainOnly || isPlain(f))) this.dim(a, f.$name);
    }
  }

  // the summary table, once every column it reads is known
  finalizeTable(a) {
    // warehouse-computed dimensions -> the table's SQL lists every column it reads
    const t ={ id: `t-${slug(a.table)}-${hash(a.table)}`, name: a.table, english: '', columns: a.columns.map(({ token, guessed, ...c }) => c), source_ref: a.key.split('|')[0] === a.viewName ? a.viewName : `${a.viewName} as ${a.name}` };
    let physical;
    const load = (relation) => (a.dataSource ? [{ kind: 'warehouse', data_source: a.dataSource, relation }] : undefined);
    if (a.src.unreadable) physical = { load: [{ kind: 'unreadable', path: a.viewName, format: 'Looker view' }] };
    else if (a.computed.length) {
      const q = QUOTE[a.dialect] || '"';
      const qi = (s) => `${q}${String(s).replace(new RegExp(q, 'g'), q + q)}${q}`;
      const from = a.src.sql ? `(${a.src.sql})` : a.src.table.join('.');
      const sql = `SELECT ${[...a.columns.filter((c) => !c.computed).map((c) => `${a.name}.${c.token} AS ${qi(c.physical_name)}`), ...a.computed.map((c) => `${c.sql} AS ${qi(c.physical)}`)].join(', ')} FROM ${from} AS ${a.name}`;
      physical = { sql, ...(load({ kind: 'sql', sql }) ? { load: load({ kind: 'sql', sql }) } : {}) };
    } else if (a.src.sql) physical = { sql: a.src.sql, ...(load({ kind: 'sql', sql: a.src.sql }) ? { load: load({ kind: 'sql', sql: a.src.sql }) } : {}) };
    else {
      const [table, schema, database] = [...a.src.table].reverse();
      const db = database || this.dataSources.find((d) => d.id === a.dataSource)?.database;
      const rel = { kind: 'table', ...(db ? { database: db } : {}), ...(schema ? { schema } : {}), table: this.phys(a, table, false) };
      physical = { ...(db ? { database: db } : {}), ...(schema ? { schema } : {}), table: rel.table, ...(load(rel) ? { load: load(rel) } : {}) };
    }
    const what = a.src.unreadable ? 'no readable source' : a.computed.length ? `a SQL query over ${a.src.sql ? 'a derived table' : a.src.table.join('.')}` : a.src.sql ? 'a derived-table SQL query' : a.src.table.join('.');
    t.english = `${a.table}: the Looker view ${a.viewName}${a.name !== a.viewName ? ` (as ${a.name})` : ''}, from ${what}.`;
    if (a.dataSource) t.data_source = a.dataSource;
    t.physical = physical;
    if (!t.columns.length) { t.columns.push({ name: 'Row', type: 'integer', hidden: true, role: 'dimension', physical_name: '1' }); this.gap(`table:${a.table}`, `${a.table} has no dimensions.`, 'cosmetic'); }
    a.summaryTable = t;
    this.tables.push(t);
  }

  // resolve a dimension (or timeframe / duration field) of alias `a` by its Looker name -> registry entry
  dim(a, fname) {
    if (a.fields.has(fname)) return a.fields.get(fname);
    const f = a.view.fields.get(fname);
    if (f && (f.kind === 'dimension' || f.kind === 'dimension_group')) {
      if (a.inProgress.has(fname)) throw new Residue(`circular reference through ${fname}`);
      a.inProgress.add(fname);
      try { this.makeDim(a, f); } finally { a.inProgress.delete(fname); }
      return a.fields.get(fname) || null;
    }
    if (f?.kind === 'measure') return { kind: 'measure', name: fname };
    if (f?.kind === 'parameter') return { kind: 'param', param: this.paramByField.get(`${a.viewName}.${fname}`) };
    if (f?.kind === 'filter') return { kind: 'filter' };
    // <group>_<timeframe> / <interval>s_<group>
    for (const g of a.view.fields.values()) {
      if (g.kind !== 'dimension_group') continue;
      if (g.type !== 'duration' && fname.startsWith(`${g.$name}_`)) { this.dim(a, g.$name); return a.fields.get(fname) || null; }
      if (g.type === 'duration' && fname.endsWith(`_${g.$name}`)) { this.dim(a, g.$name); return a.fields.get(fname) || null; }
    }
    return null;
  }

  label(f) { return f.label ? unq(f.label) : humanize(f.$name); }

  // row-level lowering context for alias `a` (refs: ${TABLE}.COL, ${dim}, ${view.dim}, ${param}); `measure` mode adds ${measure}
  ctx(a, mode, { onMeasure, liquidOk } = {}) {
    return {
      dialect: a.dialect, mode,
      tableCol: (col, quoted, hint) => N.ref(`${a.table}.${this.rawColumn(a, col, quoted, { type: hintType(hint) }).name}`),
      ref: (name, hint) => {
        const parts = name.split('.');
        let target = a; let fname = parts[0];
        if (parts.length === 2) {
          fname = parts[1];
          if (parts[0] !== a.name && parts[0] !== a.viewName) target = this.aliasNamed(parts[0], a);
          if (!target) throw new Residue(`\${${name}}: ${parts[0]} isn't a view in the explore`);
        } else if (parts.length > 2) throw new Residue(`reference \${${name}}`);
        const e = this.dim(target, fname);
        if (!e) throw new Residue(`unknown field \${${name}}`);
        if (e.kind === 'measure') {
          if (mode !== 'measure') throw new Residue(`measure \${${name}} used in a row-level expression`);
          const m = onMeasure ? onMeasure(target, fname) : this.metric(target, fname);
          if (!m) throw new Residue(`measure \${${name}} isn't converted`);
          return N.ref(`metric:${m}`);
        }
        if (e.kind === 'param') { if (!e.param) throw new Residue(`parameter \${${name}}`); return N.ref(`param:${e.param.name}`); }
        if (e.kind === 'filter') throw new Residue(`templated filter field \${${name}}`);
        if (e.unresolved) throw new Residue(`\${${name}} isn't converted`);
        return N.ref(e.ref);
      },
      liquidOk,
    };
  }

  aliasNamed(name, near) {
    const inSame = [...this.explores.values()].filter((ex) => [...ex.aliases.values()].includes(near)).map((ex) => ex.aliases.get(name)).find(Boolean);
    return inSame || [...new Set(this.aliases.values())].find((x) => x.name === name) || null;
  }

  // Liquid that has an exact neutral form: {% parameter p %} (a number / string parameter) and
  // {% if p._parameter_value == 'v' %} a {% elsif ... %} b {% else %} c {% endif %}
  liquid(a, sql, lower) {
    if (!LIQUID.test(sql)) return lower(sql);
    const pr = (pname) => { const p = this.paramByField.get(`${a.viewName}.${pname}`) || [...this.paramByField.entries()].find(([k]) => k.endsWith(`.${pname}`))?.[1]; if (!p) throw new Residue(`Liquid reads ${pname}, which isn't a parameter`); return p; };
    const ifm = /^\s*\{%\s*if\s+([\w.]+)\._parameter_value\s*==\s*'([^']*)'\s*%\}([\s\S]*)\{%\s*endif\s*%\}\s*$/.exec(sql);
    if (ifm) {
      const p = pr(ifm[1].split('.').pop());
      const parts = ifm[3].split(/\{%\s*(elsif\s+[\w.]+\._parameter_value\s*==\s*'[^']*'|else)\s*%\}/);
      const whens = [[ifm[2], parts[0]]]; let otherwise = null;
      for (let k = 1; k < parts.length; k += 2) {
        const tag = parts[k]; const body = parts[k + 1];
        if (tag === 'else') otherwise = body;
        else { const m = /elsif\s+([\w.]+)\._parameter_value\s*==\s*'([^']*)'/.exec(tag); if (m[1].split('.').pop() !== ifm[1].split('.').pop()) throw new Residue('Liquid branches on several parameters'); whens.push([m[2], body]); }
      }
      if ([...whens.map((w) => w[1]), otherwise || ''].some((b) => LIQUID.test(b))) throw new Residue('nested Liquid');
      return N.case(whens.map(([v, body]) => [N.bin('=', N.ref(`param:${p.name}`), N.str(v)), lower(body)]), otherwise !== null ? lower(otherwise) : null);
    }
    const tags = [...sql.matchAll(/\{%\s*parameter\s+([\w.]+)\s*%\}/g)];
    const unquoted = tags.map((m) => ({ m, p: pr(m[1].split('.').pop()) })).filter((x) => this.unquoted.has(x.p.name));
    if (unquoted.length) {
      // an unquoted parameter pastes its value into the SQL: one branch per allowed value
      const names = new Set(unquoted.map((x) => x.p.name));
      const p = unquoted[0].p;
      if (names.size > 1 || p.allowed.kind !== 'list') throw new Residue(`{% parameter ${unquoted[0].m[1]} %} pastes ${names.size > 1 ? 'several parameters' : 'a free value'} into the SQL`);
      const re = new RegExp(String.raw`\{%\s*parameter\s+[\w.]*` + unquoted[0].m[1].split('.').pop() + String.raw`\s*%\}`, 'g');
      return N.case(p.allowed.values.map((v) => [N.bin('=', N.ref(`param:${p.name}`), N.str(v)), this.liquid(a, sql.replace(re, String(v)), lower)]), null);
    }
    const text = sql.replace(/\{%\s*parameter\s+([\w.]+)\s*%\}/g, (_, pname) => `\${@param:${pr(pname.split('.').pop()).name}}`);
    if (LIQUID.test(text)) throw new Residue('Liquid templating');
    return lower(text);
  }

  // lower `sql` for alias `a`; ${@param:X} placeholders (from Liquid) become parameter references
  lowerText(a, sql, mode, extra) {
    const c = this.ctx(a, mode, extra);
    const ref = c.ref;
    c.ref = (name, hint) => (name.startsWith('@param:') ? N.ref(`param:${name.slice(7)}`) : ref(name, hint));
    return this.liquid(a, String(sql), (s) => lowerSql(s, c));
  }

  // ATA-style textual expansion of a dimension's SQL (for a warehouse-computed column): ${TABLE} -> alias, ${dim} -> (its SQL)
  sqlText(a, sql, stack = []) {
    if (LIQUID.test(sql)) throw new Residue('Liquid templating');
    return String(sql).replace(/\$\{([^}]+)\}/g, (_, ref) => {
      if (ref === 'TABLE') return a.name;
      const parts = ref.split('.');
      const [v, fn] = parts.length === 2 ? parts : [a.name, parts[0]];
      if (v !== a.name && v !== a.viewName) throw new Residue(`reads another view (\${${ref}})`);
      const f = a.view.fields.get(fn);
      if (!f || (f.kind !== 'dimension' && f.kind !== 'dimension_group')) throw new Residue(`\${${ref}} isn't a dimension of this view`);
      if (stack.includes(fn)) throw new Residue(`circular reference through ${fn}`);
      return `(${this.sqlText(a, f.sql || `\${TABLE}.${fn}`, [...stack, fn])})`;
    });
  }

  calcField(a, { name, type, formula, ast, source, hidden, format, english: en, notes, confidence = 'exact', sortBy, lookerName }) {
    const n = this.uniqueColumn(a, name);
    const id = `cf-${slug(a.table)}-${slug(n)}-${hash(a.table, n)}`;
    const item = { id, name: n, table: a.table, type, english: en || (ast ? `${pretty(n)}: ${english(ast)}, per ${a.table} row.` : `${pretty(n)}.`), formula: formula ?? (ast ? tidy(render(ast)) : null), confidence, source_expression: source, source_language: 'lookml', source_ref: `${a.viewName}.${lookerName || name}`, ...(hidden ? { hidden: true } : {}), ...(format ? { format } : {}), ...(notes ? { notes } : {}), ...(sortBy ? { sort_by: sortBy } : {}) };
    this.calcFields.push(item);
    return { kind: 'field', ref: `${a.table}.${n}`, type, item };
  }

  unresolvedField(a, f, name, type, reason, source) {
    const e = this.calcField(a, { name, type, formula: null, source, hidden: yes(f.hidden), confidence: 'unresolved', english: `Not converted automatically: ${reason}.`, lookerName: f.$name });
    e.item.formula = null;
    this.residue.push({ id: e.item.id, kind: 'calculated_field', name: e.item.name, table: a.table, source_expression: source, reason });
    this.gap(e.item.id, `Field ${a.table}.${e.item.name} (${String(source).replace(/\s+/g, ' ').slice(0, 160)}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one.');
    return { ...e, unresolved: true };
  }

  makeDim(a, f) {
    const label = this.label(f);
    const hidden = yes(f.hidden);
    const format = fmtOf(f);
    const set = (e) => { a.fields.set(f.$name, { ...e, lookerType: f.type || 'string' }); return e; };
    this.accessGrant(a, f, `${a.table}.${label}`);
    if (f.kind === 'dimension_group') return f.type === 'duration' ? this.duration(a, f, label) : this.timeGroup(a, f, label);
    const type = f.type === 'number' ? 'number' : f.type === 'date' || /^date_/.test(f.type || '') ? 'date' : f.type === 'date_time' ? 'timestamp' : 'text';
    const plain = /^\s*\$\{TABLE\}\.("([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_$]*))\s*$/.exec(f.sql || `\${TABLE}.${f.$name}`);
    if (plain && !f.case && !['yesno', 'tier', 'location', 'distance', 'duration', 'bin'].includes(f.type)) {
      const col = plain[2] || plain[3] || plain[4]; const quoted = !plain[4];
      const p = this.phys(a, col, quoted);
      const have = a.byPhys.get(p);
      if (have) {
        // a second dimension on the same warehouse column (or one an expression already reads): a field equal to it
        if (!have.named && have.guessed) { have.type = type; have.guessed = false; }
        return set(this.calcField(a, { name: label, type, ast: N.ref(`${a.table}.${have.name}`), source: f.sql, hidden, format, lookerName: f.$name }));
      }
      const c = this.rawColumn(a, col, quoted, { name: label, type, hidden, format, role: yes(f.primary_key) || /(_key|_id)$/i.test(f.$name) ? 'key' : type === 'date' ? 'date' : type === 'number' ? 'measure_base' : 'dimension' });
      c.named = true; c.guessed = false;
      return set({ kind: 'column', ref: `${a.table}.${c.name}`, type });
    }
    if (f.type === 'location') {
      const lat = /^\s*\$\{TABLE\}\.([A-Za-z_][\w$]*)\s*$/.exec(f.sql_latitude || ''); const lon = /^\s*\$\{TABLE\}\.([A-Za-z_][\w$]*)\s*$/.exec(f.sql_longitude || '');
      if (!lat || !lon) return set(this.unresolvedField(a, f, label, 'text', 'a location whose latitude / longitude are not plain columns', `${f.sql_latitude} / ${f.sql_longitude}`));
      const la = this.rawColumn(a, lat[1], false, { name: `${label} Latitude`, type: 'number', hidden }); const lo = this.rawColumn(a, lon[1], false, { name: `${label} Longitude`, type: 'number', hidden });
      la.named = lo.named = true; la.guessed = lo.guessed = false;
      a.fields.set(`${f.$name}_latitude`, { kind: 'column', ref: `${a.table}.${la.name}`, type: 'number' });
      return set({ kind: 'column', ref: `${a.table}.${la.name}`, type: 'number', location: [`${a.table}.${la.name}`, `${a.table}.${lo.name}`] });
    }
    // an expression: neutral calculated field, else (own columns only) a column the warehouse computes
    let ast; let ftype = type;
    try {
      if (f.case) {
        const c = f.case[0] || {};
        const whens = (c.when || []).map((w) => [this.lowerText(a, w.sql, 'row'), N.str(unq(w.label))]);
        if (!whens.length) throw new Residue('case dimension without when clauses');
        ast = N.case(whens, c.else !== undefined ? N.str(unq(c.else)) : null);
        ftype = 'text';
      } else if (f.type === 'yesno') {
        ast = N.case([[this.lowerText(a, f.sql, 'row'), N.str('Yes')]], N.str('No'));
        ftype = 'text';
      } else if (f.type === 'tier') {
        ast = this.tier(f, this.lowerText(a, f.sql, 'row', {}));
        ftype = 'text';
      } else if (['distance', 'duration', 'bin'].includes(f.type)) throw new Residue(`dimension type ${f.type}`);
      else ast = this.lowerText(a, f.sql, 'row');
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      const computed = this.computedColumn(a, f, label, type, hidden, format, e.message);
      if (computed) return set(computed);
      return set(this.unresolvedField(a, f, label, ftype, e.message, f.sql || JSON.stringify(f.case || f.tiers || '')));
    }
    return set(this.calcField(a, { name: label, type: ftype, ast, source: f.sql || JSON.stringify(f.case), hidden, format, lookerName: f.$name }));
  }

  accessGrant(a, f, what) {
    const g = f.required_access_grant || f.required_access_grants;
    if (g) this.gap(`grant:${what}`, `${what} is limited to users with the access grant ${[].concat(g).flat().join(', ')}; the target shows it to everyone who can see the table.`, 'degraded', 'Restrict it in the target (object-level security).');
  }

  // a dimension whose SQL has no neutral form but reads only this view: the warehouse computes it as written (exact)
  computedColumn(a, f, label, type, hidden, format, why) {
    if (f.case || ['tier', 'yesno', 'distance', 'duration', 'bin', 'location'].includes(f.type) || a.src.unreadable || !a.dataSource) return null;
    let sql;
    try { sql = this.sqlText(a, f.sql || `\${TABLE}.${f.$name}`); } catch { return null; }
    const physical = `${f.$name}`;
    const c = { name: this.uniqueColumn(a, label), physical_name: physical, token: physical, type, role: 'dimension', computed: true, named: true, ...(hidden ? { hidden: true } : {}), ...(format ? { format } : {}), english: `Computed by the warehouse as in Looker: ${sql.replace(/\s+/g, ' ').slice(0, 200)}` };
    a.columns.push(c); a.computed.push({ physical, sql });
    this.note(`${a.table}.${c.name}: the warehouse computes it with the Looker SQL as written (${why}).`);
    return { kind: 'column', ref: `${a.table}.${c.name}`, type };
  }

  renameColumn(a, col, label) {
    const others = a.columns.filter((c) => c !== col);
    let n = label; let k = 2; while (others.some((c) => c.name.toLowerCase() === n.toLowerCase()) || this.calcFields.some((x) => x.table === a.table && x.name.toLowerCase() === n.toLowerCase())) n = `${label} (${k++})`;
    return n;
  }

  tier(f, x) {
    const tiers = [].concat(f.tiers || []).flat().map((t) => Number(unq(t))).filter((n) => !Number.isNaN(n));
    if (!tiers.length) throw new Residue('tier dimension without tiers');
    const style = String(f.style || 'integer');
    const band = (lo, hi) => (style === 'classic' ? `[${lo},${hi})` : style === 'relational' ? `${lo} <= x < ${hi}` : style === 'interval' ? `[${lo}, ${hi})` : hi - lo === 1 ? `${lo}` : `${lo} to ${hi - 1}`);
    const below = style === 'integer' ? `Below ${tiers[0]}` : `< ${tiers[0]}`;
    const above = style === 'integer' ? `${tiers[tiers.length - 1]} or Above` : `>= ${tiers[tiers.length - 1]}`;
    const whens = [[N.isnull(x), N.null()], [N.bin('<', x, N.num(tiers[0])), N.str(below)]];
    for (let i = 0; i < tiers.length - 1; i++) whens.push([N.bin('<', x, N.num(tiers[i + 1])), N.str(band(tiers[i], tiers[i + 1]))]);
    return N.case(whens, N.str(above));
  }

  timeGroup(a, g, label) {
    const tfs = [].concat(g.timeframes || DEFAULT_TF).map(String);
    const datatype = String(g.datatype || 'timestamp');
    if (!['timestamp', 'datetime', 'date'].includes(datatype)) {
      for (const tf of tfs) a.fields.set(`${g.$name}_${tf}`, this.unresolvedField(a, g, `${label} ${TF[tf]?.[0] || humanize(tf)}`, 'text', `datatype: ${datatype}`, g.sql));
      return null;
    }
    const btype = datatype === 'date' ? 'date' : 'timestamp';
    // the base: a column (${TABLE}.COL) or a neutral calculated field
    let base;
    const plain = /^\s*\$\{TABLE\}\.("([^"]+)"|([A-Za-z_][A-Za-z0-9_$]*))\s*$/.exec(g.sql || `\${TABLE}.${g.$name}`);
    if (plain) {
      const c = this.rawColumn(a, plain[2] || plain[3], !plain[3], { name: `${label} Raw`, type: btype, hidden: !tfs.includes('raw') });
      if (c.guessed || c.type === 'text') { c.type = btype; c.guessed = false; }
      if (!c.named) { c.named = true; c.role = 'date'; if (tfs.includes('raw')) delete c.hidden; }
      base = `${a.table}.${c.name}`;
    } else {
      try { const e = this.calcField(a, { name: `${label} Raw`, type: btype, ast: this.lowerText(a, g.sql, 'row'), source: g.sql, hidden: !tfs.includes('raw'), lookerName: `${g.$name}_raw` }); base = e.ref; } catch (e) {
        if (!(e instanceof Residue)) throw e;
        const c = this.computedColumn(a, g, `${label} Raw`, btype, !tfs.includes('raw'), undefined, e.message);
        if (!c) { for (const tf of tfs) a.fields.set(`${g.$name}_${tf}`, this.unresolvedField(a, g, `${label} ${TF[tf]?.[0] || humanize(tf)}`, TF[tf]?.[1] || 'text', e.message, g.sql)); return null; }
        base = c.ref;
      }
    }
    a.fields.set(`${g.$name}_raw`, { kind: 'column', ref: base, type: btype, lookerType: 'time' });
    const b = N.ref(base);
    const made = new Map();
    const want = [...tfs.filter((t) => t !== 'raw')];
    for (const t of [...want]) if (TF[t]?.[3] && !want.includes(TF[t][3])) want.push(TF[t][3]);
    const weekStart = DAYS[String(a.model.week_start_day || 'monday').toLowerCase()] ?? 1;
    for (const tf of want) {
      const spec = TF[tf];
      const sortHelper = !tfs.includes(tf);
      if (!spec) { a.fields.set(`${g.$name}_${tf}`, this.unresolvedField(a, g, `${label} ${humanize(tf)}`, 'text', `timeframe ${tf}`, `${g.sql || g.$name} (${tf})`)); continue; }
      let ast;
      if (tf === 'week') ast = weekStart === 1 ? N.call('DATE_TRUNC', [N.str('week'), b]) : N.call('DATEADD', [N.str('day'), N.neg(N.call('MOD', [N.bin('+', N.call('DAYOFWEEK', [b]), N.num(7 - weekStart)), N.num(7)])), N.call('DATE_TRUNC', [N.str('day'), b])]);
      else ast = spec[2](b);
      const type = tf === 'time' ? btype : (tf === 'date' || tf === 'week' || tf === 'month') ? 'date' : spec[1];
      const e = this.calcField(a, { name: `${label} ${spec[0]}`, type, ast, source: `${g.sql || `\${TABLE}.${g.$name}`} (timeframe ${tf})`, hidden: yes(g.hidden) || sortHelper, lookerName: `${g.$name}_${tf}` });
      made.set(tf, e);
      a.fields.set(`${g.$name}_${tf}`, { ...e, lookerType: 'date', timeframe: tf });
    }
    for (const [tf, e] of made) { const sb = TF[tf]?.[3]; if (sb && made.has(sb)) e.item.sort_by = made.get(sb).item.name; }
    if (btype === 'timestamp' && (g.convert_tz === undefined || yes(g.convert_tz))) this.note(`${a.table}.${label}: Looker converts timestamps to the query time zone (convert_tz); the summary uses the warehouse values as stored.`);
    // `${group}` alone (in a sort / filter) means its date
    if (!a.fields.has(g.$name)) a.fields.set(g.$name, a.fields.get(`${g.$name}_date`) || a.fields.get(`${g.$name}_time`) || { kind: 'column', ref: base, type: btype });
    return null;
  }

  duration(a, g, label) {
    if (!g.sql_start || !g.sql_end) { this.unresolvedField(a, g, label, 'integer', 'duration dimension_group without sql_start / sql_end', g.$name); return null; }
    let s; let e;
    try { s = this.lowerText(a, g.sql_start, 'row'); e = this.lowerText(a, g.sql_end, 'row'); } catch (err) {
      if (!(err instanceof Residue)) throw err;
      for (const iv of [].concat(g.intervals || Object.keys(DURATION)).flat().map(String)) a.fields.set(`${iv}s_${g.$name}`, this.unresolvedField(a, g, `${humanize(iv)}s ${label}`, 'integer', err.message, `${g.sql_start} .. ${g.sql_end}`));
      return null;
    }
    for (const iv of [].concat(g.intervals || Object.keys(DURATION)).flat().map(String)) {
      if (!DURATION[iv]) { a.fields.set(`${iv}s_${g.$name}`, this.unresolvedField(a, g, `${humanize(iv)}s ${label}`, 'integer', `interval ${iv}`, `${g.sql_start} .. ${g.sql_end}`)); continue; }
      const f = this.calcField(a, { name: `${humanize(iv)}s ${label}`, type: 'integer', ast: N.call('DATEDIFF', [N.str(DURATION[iv]), s, e]), source: `duration ${iv}: ${g.sql_start} -> ${g.sql_end}`, hidden: yes(g.hidden), lookerName: `${iv}s_${g.$name}` });
      a.fields.set(`${iv}s_${g.$name}`, { ...f, lookerType: 'number' });
    }
    return null;
  }

  parameter(a, f) {
    const key = `${a.viewName}.${f.$name}`;
    if (this.paramByField.has(key)) return;
    const name = (() => { let n = this.label(f); let k = 2; while (this.parameters.some((p) => p.name === n)) n = `${this.label(f)} (${k++})`; return n; })();
    const values = (f.$all?.allowed_value || f.allowed_value || []).flat().map((v) => (typeof v === 'object' ? v : { value: v })).filter((v) => v && v.value !== undefined);
    const t = String(f.type || 'string');
    const type = t === 'number' ? 'number' : t === 'date' || t === 'date_time' ? 'date' : 'text';
    const def = f.default_value !== undefined ? (type === 'number' ? Number(unq(f.default_value)) : unq(f.default_value)) : values[0] ? (type === 'number' ? Number(values[0].value) : values[0].value) : null;
    const p = { id: `prm-${slug(name)}-${hash(key)}`, name, english: `Parameter ${name}${values.length ? `: one of ${values.map((v) => v.label ? `${unq(v.label)} (${v.value})` : v.value).slice(0, 8).join(', ')}` : ''}.`, type, default: def, allowed: values.length ? { kind: 'list', values: values.map((v) => (type === 'number' ? Number(v.value) : unq(v.value))) } : { kind: 'any' }, used_by: [], source_ref: key };
    if (t === 'unquoted') this.unquoted.add(name);
    if (t === 'unquoted') this.note(`Parameter ${name} is unquoted in Looker (its value is pasted into SQL); the summary treats it as a text value compared in the formulas that branch on it.`);
    this.parameters.push(p);
    this.paramByField.set(key, p);
  }

  // ---------------------------------------------------------------- relationships
  addJoins(ex) {
    for (const j of ex.raw.join || []) {
      const a = ex.aliases.get(j.$name);
      if (!a || !a.table) continue;
      const rel = String(j.relationship || 'many_to_one');
      const type = String(j.type || 'left_outer');
      const where = `explore ${ex.name}, join ${j.$name}`;
      if (type === 'cross') { this.gap(`join:${ex.name}.${j.$name}`, `${where}: a cross join isn't migrated.`, 'degraded'); continue; }
      if (j.sql_where) this.gap(`join:${ex.name}.${j.$name}`, `${where}: its sql_where (${j.sql_where}) isn't applied.`, 'degraded', 'Apply it as a filter on the joined table.');
      let pairs;
      try { pairs = this.joinPairs(ex, j, a); } catch (e) {
        if (!(e instanceof Residue)) throw e;
        this.gap(`join:${ex.name}.${j.$name}`, `${where}: ${e.message}; the relationship isn't built.`, 'degraded', 'Relate the tables in the target by hand.');
        continue;
      }
      const other = pairs[0].other;
      if (pairs.some((p) => p.other !== other)) { this.gap(`join:${ex.name}.${j.$name}`, `${where}: its ON clause links ${a.table} to several tables (${[...new Set(pairs.map((p) => p.other.table))].join(', ')}); the relationship isn't built.`, 'degraded', 'Build a bridge table or a combined key.'); continue; }
      if (other === a) continue;
      // `from` is the many side
      const flip = rel === 'one_to_many';
      const fromCols = pairs.map((p) => (flip ? p.joinRef : p.otherRef)); const toCols = pairs.map((p) => (flip ? p.otherRef : p.joinRef));
      const [fromT, toT] = flip ? [a, other] : [other, a];
      const card = rel === 'one_to_one' ? 'one_to_one' : rel === 'many_to_many' ? 'many_to_many' : 'many_to_one';
      const join = type === 'inner' ? 'inner' : type === 'full_outer' ? 'full' : 'left';
      const r = { from: fromCols.length === 1 ? fromCols[0] : fromCols, to: toCols.length === 1 ? toCols[0] : toCols, cardinality: card, join: flip && join === 'left' ? 'left' : join, active: true, english: '' };
      const same = this.relationships.find((x) => JSON.stringify([x.from, x.to]) === JSON.stringify([r.from, r.to]) || JSON.stringify([x.from, x.to]) === JSON.stringify([r.to, r.from]));
      if (same) { if (same.join !== r.join) this.note(`${where}: the same relationship is a ${type} join here and a ${same.join} join in another explore; the summary keeps ${same.join}.`); continue; }
      if (this.relationships.some((x) => this.tableOf(x.from) === fromT.table && this.tableOf(x.to) === toT.table && x.active !== false)) r.active = false;
      const by = fromCols.map((c) => c.split('.').slice(1).join('.')).join(' and ');
      r.english = `Each ${fromT.table} row belongs to ${card === 'many_to_many' ? 'many' : 'one'} ${toT.table} (by ${by})${join !== 'left' ? `; ${join} join` : ''}${r.active ? '' : '; inactive (a second path between the same tables)'}.`;
      r.source_ref = `${ex.name}.${j.$name}`;
      if (flip) this.note(`${where}: a one_to_many join; the summary relates ${fromT.table} (many) to ${toT.table} (one).`);
      this.relationships.push(r);
    }
    const e = ex.raw;
    if (e.sql_always_where) {
      let cond = null;
      try { cond = tidy(render(this.lowerText(ex.base, e.sql_always_where, 'row'))); } catch (err) { if (!(err instanceof Residue)) throw err; }
      this.gap(`explore:${ex.name}`, `Explore ${ex.name} always filters its rows (sql_always_where: ${e.sql_always_where.replace(/\s+/g, ' ')})${cond ? `, in neutral form ${cond}` : ''}; it isn't applied to ${ex.base.table}, which other explores share.`, 'degraded', 'Apply the condition as a data source filter in the target where this explore\'s content is rebuilt.');
    }
    for (const af of e.always_filter || []) this.gap(`explore:${ex.name}`, `Explore ${ex.name} requires a filter (always_filter ${JSON.stringify(af.filters || af)}) by default; set it on the rebuilt pages.`, 'cosmetic');
    for (const acc of e.access_filter || []) {
      const [v, fn] = String(acc.field || '').split('.');
      const al = ex.aliases.get(v);
      const entry = al && this.dim(al, fn);
      if (!entry || entry.unresolved || !entry.ref) { this.gap(`security:${ex.name}`, `Explore ${ex.name}: access_filter on ${acc.field} (user attribute ${acc.user_attribute}) isn't converted.`, 'blocker', 'Recreate the row-level security in the target.'); continue; }
      const rule = `\${${entry.ref}} = \${user:attribute:${acc.user_attribute}}`;
      if (this.security.some((s) => s.rule === rule)) continue;
      this.security.push({ kind: 'row_level', english: `People see only the rows whose ${pretty(entry.ref.split('.').slice(1).join('.'))} matches their ${acc.user_attribute} user attribute (explore ${ex.name}).`, rule, applies_to: [entry.ref.split('.')[0]], source_expression: `access_filter: { field: ${acc.field} user_attribute: ${acc.user_attribute} }`, source_ref: `${ex.name}.access_filter` });
    }
  }

  tableOf(ref) { return String([ref].flat()[0]).split('.')[0]; }

  joinPairs(ex, j, a) {
    const refOf = (al, fn) => {
      const e = this.dim(al, fn);
      if (!e || e.unresolved || !e.ref || e.kind === 'measure') throw new Residue(`${al.name}.${fn} isn't a converted dimension`);
      return e.ref;
    };
    if (j.foreign_key) {
      const fk = String(j.foreign_key);
      const [ov, of] = fk.includes('.') ? fk.split('.') : [ex.base.name, fk];
      const other = ex.aliases.get(ov);
      const pk = [...a.view.fields.values()].find((f) => yes(f.primary_key));
      if (!other || !pk) throw new Residue('a foreign_key join needs the joined view\'s primary_key');
      return [{ other, otherRef: refOf(other, of.replace(/^\$\{|\}$/g, '')), joinRef: refOf(a, pk.$name) }];
    }
    if (!j.sql_on) throw new Residue('no sql_on / foreign_key');
    return splitAnd(j.sql_on).map((c) => {
      const m = /^\s*\(?\s*\$\{([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\}\s*=\s*\$\{([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\}\s*\)?\s*$/.exec(c);
      if (!m) throw new Residue(`ON clause '${c.trim().replace(/\s+/g, ' ')}' isn't a field = field equality`);
      let [, v1, f1, v2, f2] = m;
      if (v1 === j.$name) [v1, f1, v2, f2] = [v2, f2, v1, f1];
      if (v2 !== j.$name) throw new Residue(`ON clause '${c.trim()}' doesn't reference ${j.$name}`);
      const other = ex.aliases.get(v1);
      if (!other) throw new Residue(`ON clause references ${v1}, which isn't in the explore`);
      return { other, otherRef: refOf(other, f1), joinRef: refOf(a, f2) };
    });
  }

  // ---------------------------------------------------------------- metrics
  uniqueMetric(base, a) {
    let n = base;
    if (this.metricNames.has(n.toLowerCase())) n = `${base} (${a.table})`;
    let k = 2; const b = n; while (this.metricNames.has(n.toLowerCase())) n = `${b} (${k++})`;
    this.metricNames.add(n.toLowerCase());
    return n;
  }

  // a metric for measure `fname` of alias `a` -> its name (null when it couldn't be made at all)
  metric(a, fname) {
    if (a.measures.has(fname)) return a.measures.get(fname)?.name ?? null;
    const f = a.view.fields.get(fname);
    if (!f || f.kind !== 'measure') return null;
    a.measures.set(fname, null); // cycle guard
    const name = this.uniqueMetric(this.label(f), a);
    const base = { id: `m-${slug(name)}-${hash(a.table, name)}`, name, home_table: a.table, source_expression: f.sql || `type: ${f.type || 'count'}${f.list_field ? ` list_field: ${f.list_field}` : ''}`, source_language: 'lookml', source_ref: `${a.viewName}.${fname}`, ...(fmtOf(f) ? { format: fmtOf(f) } : {}), ...(yes(f.hidden) ? { hidden: true } : {}) };
    const rec = { name, item: null };
    this.accessGrant(a, f, `Metric "${name}"`);
    a.measures.set(fname, rec);
    try {
      const r = this.measureLogic(a, f, name);
      const ft = a.bakedBase && a.bakedBase !== a ? [a.bakedBase.table] : null;
      if (ft) r.english = r.english.replace(/\.$/, `, over the ${a.table} rows that have ${ft[0]} rows (the explore's rows).`);
      rec.item = { ...base, english: r.english, formula: tidy(render(r.ast)), ...(r.filters?.length ? { filters: r.filters } : {}), ...(ft ? { filter_tables: ft } : {}), ...(r.grain ? { grain: r.grain } : {}), ...(r.window ? { window: r.window } : {}), confidence: r.notes?.length ? 'interpreted' : 'exact', ...(r.notes?.length ? { notes: r.notes.join('; ') } : {}) };
      for (const p of refsIn(r.ast).filter((x) => x.startsWith('param:'))) this.parameters.find((q) => q.name === p.slice(6))?.used_by.push(name);
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      rec.item = { ...base, english: `Not converted automatically: ${e.message}.`, formula: null, confidence: 'unresolved' };
      this.residue.push({ id: base.id, kind: 'metric', name, source_expression: base.source_expression, reason: e.message });
      this.gap(base.id, `Metric "${name}" (${String(base.source_expression).replace(/\s+/g, ' ').slice(0, 160)}) has no automatic translation: ${e.message}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one; the target gets a named placeholder until then.');
    }
    this.metrics.push(rec.item);
    return name;
  }

  // a row value of alias `a` for an aggregate: reads only `a`'s table, or becomes a hidden field on it (one row each)
  rowValue(a, sql, metricName) {
    const ast = this.lowerText(a, sql, 'row');
    const tables = new Set(refsIn(ast).filter((r) => !r.startsWith('param:')).map((r) => r.split('.')[0]));
    if ([...tables].every((t) => t === a.table)) return ast;
    const e = this.calcField(a, { name: `${metricName} (value)`, type: 'number', ast, source: sql, hidden: true, lookerName: `${metricName} value`, english: `The row value ${metricName} aggregates: ${english(ast)}, per ${a.table} row (read through the relationships).` });
    return N.ref(e.ref);
  }

  measureLogic(a, f, name) {
    const type = String(f.type || (f.sql ? 'string' : 'count'));
    const filters = this.measureFilters(a, f);
    const filterAsts = filters.map((x) => x.ast);
    const out = (ast, extra = {}) => {
      const r = { ast, filters: filters.map((x) => tidy(render(x.ast))), ...extra };
      const s = structureEnglish({ filters: r.filters, grain: r.grain, window: r.window }, filterAsts);
      const e = english(ast);
      r.english = `${e[0].toUpperCase()}${e.slice(1)}${s ? `, ${s}` : ''}.`;
      return r;
    };
    const AGG = { sum: 'SUM', average: 'AVG', min: 'MIN', max: 'MAX', median: 'MEDIAN', count_distinct: 'COUNT_DISTINCT' };
    switch (type) {
      case 'count':
        if (f.sql) throw new Residue('a count measure with sql: (counts distinct values of an expression)');
        return out(N.call('COUNT', [N.num(1)]));
      case 'sum': case 'average': case 'min': case 'max': case 'median': case 'count_distinct': {
        if (f.sql_distinct_key) throw new Residue('sql_distinct_key on a non-distinct measure (a symmetric aggregate over a custom key)');
        const v = this.rowValue(a, f.sql || `\${TABLE}.${f.$name}`, name);
        return out(N.call(AGG[type], [v]));
      }
      case 'sum_distinct': case 'average_distinct': {
        const key = /^\s*\$\{(?:TABLE\.)?([A-Za-z0-9_.]+)\}\s*$/.exec(f.sql_distinct_key || '');
        if (!key) throw new Residue(`${type}: sql_distinct_key must be a field reference`);
        const k = this.lowerText(a, `\${${key[1]}}`, 'row');
        if (k.t !== 'ref') throw new Residue(`${type}: sql_distinct_key isn't a plain field`);
        const v = this.rowValue(a, f.sql, name);
        return out(N.call('MAX', [v]), { grain: { type: 'include', dimensions: [k.name], aggregate: type === 'sum_distinct' ? 'sum' : 'avg' } });
      }
      case 'percentile': case 'percentile_distinct': {
        if (type === 'percentile_distinct') throw new Residue('percentile_distinct (a symmetric percentile)');
        const p = Number(f.percentile);
        if (Number.isNaN(p)) throw new Residue('percentile without a numeric percentile');
        return out(N.call('PERCENTILE', [this.rowValue(a, f.sql, name), N.num(p / 100)]));
      }
      case 'number': case 'string': case 'date': case 'yesno': {
        if (!f.sql) throw new Residue(`type: ${type} without sql`);
        if (filters.length) throw new Residue(`filters: on a type: ${type} measure (Looker ignores them there)`);
        let ast = this.lowerText(a, f.sql, 'measure');
        if (!hasAggOrMetric(ast)) throw new Residue(`a type: ${type} measure whose SQL aggregates nothing`);
        const bare = bareFields(ast);
        if (bare.length) throw new Residue(`it reads ${bare.join(', ')} outside an aggregate (a value per row inside a measure)`);
        if (type === 'yesno') ast = N.case([[ast, N.str('Yes')]], N.str('No'));
        return out(ast);
      }
      case 'percent_of_total': {
        const m = /^\s*\$\{([A-Za-z0-9_.]+)\}\s*$/.exec(f.sql || '');
        if (!m) throw new Residue('percent_of_total over an expression');
        const ast = this.lowerText(a, f.sql, 'measure');
        if (ast.t !== 'ref' || !ast.name.startsWith('metric:')) throw new Residue('percent_of_total needs a measure');
        return { ...out(ast, { window: { type: 'percent_of_total', partition_by: [] } }), notes: ['Looker works the share out over the query\'s result rows (its row limit included); the summary takes the share of the total across everything selected'] };
      }
      default: throw new Residue(`measure type ${type}`);
    }
  }

  // `filters: [field: "expr", ...]` -> [{ ast }] row conditions
  measureFilters(a, f) {
    const list = [].concat(f.filters || []).flatMap((x) => (Array.isArray(x) ? x : [x]));
    const out = [];
    for (const item of list) {
      for (const [k, v] of Object.entries(item)) {
        const [vn, fn] = k.includes('.') ? k.split('.') : [a.name, k];
        const target = vn === a.name || vn === a.viewName ? a : this.aliasNamed(vn, a);
        const e = target && this.dim(target, fn);
        if (!e || !e.ref || e.unresolved) throw new Residue(`metric filter on ${k}: the field isn't converted`);
        if (e.kind === 'measure') throw new Residue(`metric filter on the measure ${k}`);
        const c = filterCondition(N.ref(e.ref), v, lookerKind(e));
        if (c === undefined) throw new Residue(`metric filter ${k}: "${v}" has no exact neutral form`);
        if (c) out.push({ ast: c });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- dashboards
  exploreOf(el) {
    const keys = [...this.explores.keys()];
    return this.explores.get(`${el.model}::${el.explore}`) || this.explores.get(keys.find((k) => k.endsWith(`::${el.explore}`)));
  }

  // 'view.field' (in explore `ex`) -> 'Table.Column' | 'metric:Name' | { param } | null (reason thrown as Residue)
  bind(ex, ref, dyn = []) {
    const d = dyn.find((x) => x.measure === ref || x.dimension === ref || x.table_calculation === ref);
    if (d) {
      if (d.table_calculation) throw new Residue(`table calculation ${d.label || ref} (${d.expression || ''})`);
      if (d.dimension) throw new Residue(`custom dimension ${d.label || ref} (${d.expression || ''})`);
      if (d.based_on) {
        const b = this.bind(ex, d.based_on);
        if (b.startsWith('metric:')) throw new Residue(`custom measure ${ref}: based on a measure`);
        const AGG = { sum: 'SUM', average: 'AVG', count_distinct: 'COUNT_DISTINCT', min: 'MIN', max: 'MAX', median: 'MEDIAN', count: 'COUNT' };
        if (!AGG[d.type]) throw new Residue(`custom measure type ${d.type}`);
        if (d.filter_expression || d.filters) throw new Residue(`custom measure ${ref} with filters`);
        this.custom ||= new Map();
        const key = `${d.type}|${b}`;
        if (!this.custom.has(key)) {
          const t = b.split('.')[0];
          const name = this.uniqueMetric(d.label || humanize(ref), { table: t });
          const ast = N.call(AGG[d.type], [d.type === 'count' ? N.num(1) : N.ref(b)]);
          this.metrics.push({ id: `m-${slug(name)}-${hash(t, name)}`, name, home_table: t, english: `${english(ast)[0].toUpperCase()}${english(ast).slice(1)} (a custom measure made in the Look).`, formula: tidy(render(ast)), confidence: 'exact', source_expression: JSON.stringify({ based_on: d.based_on, type: d.type }), source_language: 'lookml', source_ref: ref, ...(FMT[d.value_format_name] ? { format: FMT[d.value_format_name] } : {}) });
          this.custom.set(key, name);
        }
        return `metric:${this.custom.get(key)}`;
      }
      throw new Residue(`dynamic field ${ref}`);
    }
    const [al, fn] = String(ref).split('.');
    const a = ex.aliases.get(al);
    if (!a || !fn) throw new Residue(`field ${ref} isn't in explore ${ex.name}`);
    const e = this.dim(a, fn);
    if (!e) throw new Residue(`unknown field ${ref}`);
    if (e.kind === 'measure') { const m = this.metric(a, fn); if (!m) throw new Residue(`measure ${ref} isn't converted`); return `metric:${m}`; }
    if (e.kind === 'param') throw Object.assign(new Residue(`${ref} is a parameter`), { param: e.param });
    if (e.kind === 'filter') throw new Residue(`${ref} is a templated filter field`);
    if (!e.ref) throw new Residue(`${ref} isn't converted`);
    return e.ref;
  }

  dashboard(d) {
    const page = { id: `p-${slug(d.id || d.title)}-${hash(d.id || d.title)}`, name: d.title, english: '', visuals: [], source_ref: String(d.id || d.title) };
    const where = (t) => `${page.name}${t ? ` / ${t}` : ''}`;
    for (const el of d.elements || []) {
      const title = el.title || el.name || '';
      const vid = `v-${slug(page.id)}-${slug(el.name || title)}-${hash(page.id, el.name || title)}`;
      const L = el.layout || {};
      const position = L.width ? { col: Math.max(0, Math.min(11, Math.round((L.col || 0) / 2))), row: L.row || 0, width: Math.max(1, Math.min(12 - Math.max(0, Math.min(11, Math.round((L.col || 0) / 2))), Math.round(L.width / 2))), height: L.height || 6 } : undefined;
      if (el.type === 'text') {
        const text = [el.titleText, el.subtitleText, stripHtml(el.bodyText)].filter(Boolean).join('\n');
        page.visuals.push({ id: vid, title, kind: 'text', english: 'Text block.', fields: {}, text: text || title, ...(position ? { position } : {}), source_ref: el.name });
        continue;
      }
      if (el.type === 'button') { this.gap(`visual:${vid}`, `${where(title)}: a button tile (a link) isn't migrated.`, 'cosmetic', 'Add a link or button in the target.'); continue; }
      if (el.merged) { this.gap(`visual:${vid}`, `${where(title)}: a merged-results tile isn't migrated.`, 'degraded', 'Merge the queries in the model, then rebuild the visual.'); continue; }
      const ex = this.exploreOf(el);
      if (!ex) { this.gap(`visual:${vid}`, `${where(title)}: explore ${el.model}::${el.explore} isn't in the LookML.`, 'degraded'); continue; }
      let kind = VIS[el.type];
      if (!kind) { kind = 'table'; this.gap(`visual:${vid}`, `${where(title)}: visualization ${el.type} is shown as a table.`, 'cosmetic'); }
      const dims = []; const meas = []; const piv = [];
      for (const ref of [...(el.fields || []), ...(el.pivots || []).filter((p) => !(el.fields || []).includes(p))]) {
        try {
          const b = this.bind(ex, ref, el.dynamicFields || []);
          if (b.startsWith('metric:')) meas.push(b);
          else if ((el.pivots || []).includes(ref)) piv.push(b);
          else dims.push(b);
        } catch (e) {
          if (!(e instanceof Residue)) throw e;
          if (e.param) { this.note(`${where(title)}: ${ref} is the parameter ${e.param.name}; its control sets it.`); continue; }
          this.gap(`visual:${vid}`, `${where(title)}: ${ref} isn't shown (${e.message}).`, 'degraded', 'Add it in the target (a visual calculation for table calculations).');
        }
      }
      const fields = {}; const format = {};
      if (kind === 'table' && piv.length) kind = 'pivot';
      if (['column', 'bar'].includes(kind) && (el.stacking === 'normal' || el.stacking === 'percent')) { kind = kind === 'column' ? 'stacked_column' : 'stacked_bar'; if (el.stacking === 'percent') format.percent = true; }
      if (kind === 'area' && (el.stacking === 'normal' || el.stacking === 'percent' || el.type === 'looker_area_stacked')) format.stacked = true;
      switch (kind) {
        case 'kpi': fields.values = meas.slice(0, 1); if (meas.length > 1) this.note(`${where(title)}: a single value with ${meas.length} measures shows the first.`); if (dims.length) this.note(`${where(title)}: the single value's comparison over ${dims.join(', ')} isn't carried over.`); break;
        case 'table': fields.values = [...dims, ...meas]; break;
        case 'pivot': fields.rows = dims; fields.columns = piv; fields.values = meas; break;
        case 'scatter': {
          fields.detail = dims; fields.color = piv;
          const size = el.sizeBy ? (() => { try { return this.bind(ex, el.sizeBy); } catch { return null; } })() : null;
          const rest = meas.filter((m) => m !== size);
          fields.x = rest.slice(0, 1); fields.y = rest.slice(1, 2); if (size) fields.size = [size]; else if (rest[2]) fields.size = [rest[2]];
          break;
        }
        case 'map_point': fields.x = dims; fields.size = meas.slice(0, 1); fields.color = piv; break;
        case 'map_filled': fields.x = dims; fields.y = meas.slice(0, 1); break;
        case 'pie': case 'donut': case 'funnel': case 'waterfall': case 'box': fields.x = [...dims, ...piv]; fields.y = meas; break;
        default: fields.x = dims; fields.y = meas; fields.color = piv;
      }
      for (const k of Object.keys(fields)) if (!fields[k]?.length) delete fields[k];
      if (!Object.keys(fields).length) { this.gap(`visual:${vid}`, `${where(title)}: no field could be shown; the visual isn't migrated.`, 'degraded'); continue; }
      const v = { id: vid, title, kind, english: visualEnglish(kind, fields), fields, ...(Object.keys(format).length ? { format } : {}), ...(position ? { position } : {}), source_ref: el.name };
      const sort = [];
      for (const s of el.sorts || []) {
        const m = /^\s*(\S+)(?:\s+(asc|desc))?(?:\s+\d+)?\s*$/i.exec(String(s));
        if (!m) continue;
        try { sort.push({ by: this.bind(ex, m[1], el.dynamicFields || []), direction: /desc/i.test(m[2] || '') ? 'desc' : 'asc' }); } catch { /* reported with the fields */ }
      }
      if (sort.length && kind !== 'kpi') v.sort = sort;
      const lim = Number(el.limit);
      if (lim && sort[0]?.by.startsWith('metric:') && dims.length && kind !== 'kpi' && lim < 500) v.top_n = { n: lim, by: sort[0].by, field: dims[0] };
      // the tile's own filters
      for (const [ref, expr] of Object.entries(el.filters || {})) {
        let b;
        try { b = this.bind(ex, ref, el.dynamicFields || []); } catch (e) { if (!(e instanceof Residue)) throw e; this.gap(`visual:${vid}`, `${where(title)}: filter ${ref} = "${expr}" isn't applied (${e.message}).`, 'degraded'); continue; }
        if (b.startsWith('metric:')) { this.gap(`visual:${vid}`, `${where(title)}: filter on the measure ${ref} = "${expr}" isn't applied.`, 'degraded', 'Add a visual-level filter on the metric in the target.'); continue; }
        const kindOf = this.kindOfRef(ex, ref);
        const c = filterCondition(N.ref(b), expr, kindOf);
        if (c === undefined) { this.gap(`visual:${vid}`, `${where(title)}: filter ${ref} = "${expr}" has no exact neutral form (relative dates, wildcards or advanced matches); it isn't applied.`, 'degraded', 'Set the filter by hand in the target.'); continue; }
        if (!c) continue;
        const fid = `f-${slug(vid)}-${hash(vid, ref, String(expr))}`;
        this.filters.push({ id: fid, scope: 'visual', applies_to: [vid], field: b, english: `${pretty(b.split('.').slice(1).join('.'))}: ${english(c)}.`, condition: tidy(render(c)), control: { kind: 'none' }, source_ref: `${el.name}:${ref}` });
        (v.filters ||= []).push(fid);
      }
      if (el.filterExpression) this.gap(`visual:${vid}`, `${where(title)}: its custom filter (${el.filterExpression}) isn't applied.`, 'degraded', 'Rebuild it as a filter in the target.');
      page.visuals.push(v);
      if (meas.length) this.parity.push({ id: `pc-${slug(vid)}-${hash(page.id, vid)}`, english: `${title || kind}: ${meas.map((m) => m.slice(7)).join(', ')}${dims.length ? ` by ${dims.map((x) => pretty(x.split('.').slice(1).join('.'))).join(', ')}` : ''}.`, metric: meas[0].slice(7), by: dims, source_ref: vid });
    }
    // dashboard filters -> page filter controls (on the tiles that listen to them), shown in a band above the tiles
    const controls = [];
    for (const f of d.filters || []) {
      const listeners = (d.elements || []).filter((e) => e.listen && e.listen[f.name]);
      const fieldRef = f.field || listeners[0]?.listen[f.name];
      const ex = (f.explore && this.exploreOf(f)) || (listeners[0] && this.exploreOf(listeners[0]));
      const fid = `f-${slug(page.id)}-${slug(f.name)}-${hash(page.id, f.name)}`;
      if (!fieldRef || !ex) { this.gap(`filter:${fid}`, `${where()}: dashboard filter '${f.title}' has no field.`, 'cosmetic'); continue; }
      let b;
      try { b = this.bind(ex, fieldRef); } catch (e) {
        if (!(e instanceof Residue)) throw e;
        if (e.param) { this.note(`${where()}: dashboard filter '${f.title}' sets the parameter ${e.param.name}${f.defaultValue !== undefined ? ` (default "${f.defaultValue}")` : ''}; the parameter's own control does that in the target.`); continue; }
        this.gap(`filter:${fid}`, `${where()}: dashboard filter '${f.title}' (${fieldRef}) isn't converted (${e.message}).`, 'degraded');
        continue;
      }
      if (b.startsWith('metric:')) { this.gap(`filter:${fid}`, `${where()}: dashboard filter '${f.title}' filters a measure; not converted.`, 'degraded'); continue; }
      const applies = listeners.map((e) => page.visuals.find((v) => v.source_ref === e.name)?.id).filter(Boolean);
      const kindOf = this.kindOfRef(ex, fieldRef);
      const control = { kind: f.type === 'date_filter' || kindOf === 'date' ? 'date_range' : kindOf === 'number' ? 'range' : f.multiple === false ? 'single_select' : f.ui === 'dropdown_menu' && f.multiple !== true ? 'dropdown' : 'multi_select' };
      const def = f.defaultValue;
      if (def !== undefined && def !== null && def !== '') {
        const p = kindOf === 'date' ? null : parseLookerFilter(def, kindOf === 'number' ? 'number' : kindOf === 'yesno' ? 'yesno' : 'string');
        if (p?.include && !p.include.includes(null)) control.default = p.include.map(String);
        else {
          if (kindOf === 'date' && /^\s*\d+\s+(day|week|month|quarter|year)s?\s*$/i.test(String(def))) control.kind = 'relative_date';
          this.gap(`filter:${fid}`, `${where()}: dashboard filter '${f.title}' starts at "${def}" in Looker; set that default by hand.`, 'cosmetic');
        }
      }
      controls.push({ fid, title: f.title, field: b, kind: control.kind });
      this.filters.push({ id: fid, scope: 'page', applies_to: applies.length ? applies : [page.id], field: b, english: `People can filter ${pretty(b.split('.').slice(1).join('.'))}${applies.length && applies.length < page.visuals.filter((v) => !['text', 'button'].includes(v.kind)).length ? ` on ${applies.length} of the page's visuals` : ''}.`, condition: null, control, source_ref: `${d.id}:${f.name}` });
    }
    if (controls.length) {
      const per = Math.min(4, controls.length); const w = Math.floor(12 / per); const band = Math.ceil(controls.length / per) * 2;
      for (const v of page.visuals) if (v.position) v.position.row += band;
      page.visuals.unshift(...controls.map((c, k) => ({ id: `v-${slug(page.id)}-control-${slug(c.title)}-${hash(page.id, c.fid)}`, title: c.title, kind: 'filter_control', english: `Filter control on ${pretty(c.field.split('.').slice(1).join('.'))}.`, fields: { values: [c.field] }, filters: [c.fid], position: { col: (k % per) * w, row: Math.floor(k / per) * 2, width: w, height: 2 }, source_ref: `${d.id}:filter:${c.title}` })));
    }
    if (d.crossfilter) this.interactions.push({ kind: 'cross_filter', from: page.id, english: `Selecting a data point on ${page.name} filters its other visuals.` });
    const titled = page.visuals.filter((x) => x.title).map((x) => x.title);
    page.english = `${page.visuals.length} visual(s)${titled.length ? `: ${titled.slice(0, 6).join(', ')}${titled.length > 6 ? ', …' : ''}` : ''}.`;
    this.pages.push(page);
  }

  kindOfRef(ex, ref) {
    const [al, fn] = String(ref).split('.');
    const a = ex.aliases.get(al);
    const e = a && this.dim(a, fn);
    return e ? lookerKind(e) : 'string';
  }

  // ---------------------------------------------------------------- the summary
  summary(name, input, extract) {
    const visible = this.metrics.filter((m) => !m.hidden).length;
    const s = {
      summary_version: '1.0',
      source: { tool: 'looker', object_type: 'dashboard', object_name: name, extract: input },
      purpose: { english: `Looker dashboard "${name}": ${this.pages.length} page(s)${this.pages.length ? ` (${this.pages.map((p) => p.name).slice(0, 8).join(', ')})` : ''} over ${this.tables.length} table(s), with ${visible} metric(s).`, audience: '' },
      data_sources: this.dataSources,
      tables: this.tables, relationships: this.relationships,
      calculated_fields: this.calcFields,
      metrics: this.metrics, parameters: this.parameters, filters: this.filters, pages: this.pages,
      interactions: this.interactions,
      security: this.security,
      parity_checks: this.parity,
      gaps: this.gaps,
      open_questions: dedupe(this.openQuestions, (q) => q.question),
      review_notes: this.notes,
    };
    if (extract) reconcile(s, extract);
    return { summary: s, residue: this.residue };
  }
}

// ------------------------------------------------------------------ helpers

function splitAnd(sql) {
  const out = []; let depth = 0; let cur = ''; let q = null;
  const s = String(sql);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { cur += c; if (c === q) q = null; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === '(') depth++; else if (c === ')') depth--;
    if (depth === 0 && /^\s+AND\s+/i.test(s.slice(i)) && /\s/.test(c)) { const m = /^\s+AND\s+/i.exec(s.slice(i)); out.push(cur); cur = ''; i += m[0].length - 1; continue; }
    cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

export function splitName(s) {
  const out = []; let cur = ''; let q = null;
  for (const c of String(s).trim()) {
    if (q) { if (c === q) q = null; else cur += c; continue; }
    if (c === '"' || c === '`' || c === '[') { q = c === '[' ? ']' : c; continue; }
    if (c === '.') { out.push(cur); cur = ''; continue; }
    if (!/\s/.test(c)) cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

const hintType = (h) => (h === 'number' ? 'number' : h === 'date' ? 'date' : h === 'timestamp' ? 'timestamp' : h === 'integer' ? 'integer' : h === 'boolean' ? 'boolean' : undefined);
const lookerKind = (e) => (e.lookerType === 'number' || e.type === 'number' || e.type === 'integer' ? 'number' : e.lookerType === 'yesno' ? 'yesno' : e.type === 'date' || e.type === 'timestamp' ? 'date' : 'string');

// column / field references that no aggregate encloses
function bareFields(ast) {
  const AGGS = new Set(['SUM', 'AVG', 'MIN', 'MAX', 'COUNT', 'COUNT_DISTINCT', 'MEDIAN', 'STDDEV', 'STDDEV_POP', 'VARIANCE', 'VAR_POP', 'PERCENTILE']);
  const out = [];
  const walk = (n, inAgg) => {
    if (!n || typeof n !== 'object') return;
    if (n.t === 'ref') { if (!inAgg && !n.name.startsWith('metric:') && !n.name.startsWith('param:')) out.push(`\${${n.name}}`); return; }
    const agg = inAgg || (n.t === 'call' && AGGS.has(n.fn));
    for (const v of Object.values(n)) { if (Array.isArray(v)) v.forEach((x) => (Array.isArray(x) ? x.forEach((y) => walk(y, agg)) : walk(x, agg))); else if (v && typeof v === 'object') walk(v, agg); }
  };
  walk(ast, false);
  return [...new Set(out)];
}

function hasAggOrMetric(ast) {
  let found = false;
  const AGGS = new Set(['SUM', 'AVG', 'MIN', 'MAX', 'COUNT', 'COUNT_DISTINCT', 'MEDIAN', 'STDDEV', 'STDDEV_POP', 'VARIANCE', 'VAR_POP', 'PERCENTILE']);
  const walk = (n) => { if (!n || typeof n !== 'object') return; if ((n.t === 'call' && AGGS.has(n.fn)) || (n.t === 'ref' && n.name.startsWith('metric:'))) found = true; for (const v of Object.values(n)) { if (Array.isArray(v)) v.forEach((x) => (Array.isArray(x) ? x.forEach(walk) : walk(x))); else if (v && typeof v === 'object') walk(v); } };
  walk(ast);
  return found;
}

// A Looker filter expression on a field -> neutral condition (null = no filter, undefined = no exact form).
// Strings: "a,b" (one of), "-a" (not a: Looker keeps empty values), "NULL", "-NULL", "EMPTY", "%x%" (contains);
// numbers: values, ranges, comparisons; yesno: yes / no; dates: "YYYY-MM-DD", "YYYY-MM-DD to YYYY-MM-DD", before / after.
export function filterCondition(x, expr, kind) {
  const e = String(expr ?? '').trim();
  if (!e) return null;
  if (kind === 'date') {
    const d = (s) => N.cast(N.str(s.replace(/\//g, '-')), 'DATE');
    let m;
    if ((m = /^(\d{4}[-/]\d{2}[-/]\d{2})\s+to\s+(\d{4}[-/]\d{2}[-/]\d{2})$/i.exec(e))) return N.bin('AND', N.bin('>=', x, d(m[1])), N.bin('<', x, d(m[2])));
    if ((m = /^(\d{4}[-/]\d{2}[-/]\d{2})$/.exec(e))) return N.bin('AND', N.bin('>=', x, d(m[1])), N.bin('<', x, N.call('DATEADD', [N.str('day'), N.num(1), d(m[1])])));
    if ((m = /^after\s+(\d{4}[-/]\d{2}[-/]\d{2})$/i.exec(e))) return N.bin('>=', x, d(m[1]));
    if ((m = /^before\s+(\d{4}[-/]\d{2}[-/]\d{2})$/i.exec(e))) return N.bin('<', x, d(m[1]));
    if (/^NULL$/i.test(e)) return N.isnull(x);
    if (/^-?NULL$/i.test(e) || /^NOT NULL$/i.test(e)) return N.isnull(x, true);
    return undefined;
  }
  if (kind === 'string' && !/^-?(NULL|EMPTY)$/i.test(e)) {
    // contains / starts / ends (only one pattern, no escapes)
    const m = /^(-?)(%?)([^%_,^]+)(%?)$/.exec(e);
    if (m && (m[2] || m[4])) { const like = N.like(x, N.str(`${m[2]}${m[3]}${m[4]}`), !!m[1]); return m[1] ? N.bin('OR', like, N.isnull(x)) : like; }
  }
  const p = parseLookerFilter(e, kind === 'number' ? 'number' : kind === 'yesno' ? 'yesno' : 'string');
  if (!p) return undefined;
  if (p.all) return null;
  if (p.notNull) return N.isnull(x, true);
  const lit = (v) => (kind === 'number' ? N.num(Number(v)) : N.str(v));
  if (p.range) {
    const parts = [];
    if (p.range.min !== undefined) parts.push(N.bin(p.range.minExclusive ? '>' : '>=', x, N.num(Number(p.range.min))));
    if (p.range.max !== undefined) parts.push(N.bin(p.range.maxExclusive ? '<' : '<=', x, N.num(Number(p.range.max))));
    return parts.reduce((acc, c) => (acc ? N.bin('AND', acc, c) : c), null);
  }
  const vals = p.include || p.exclude;
  const nn = vals.filter((v) => v !== null);
  const hasNull = vals.includes(null);
  let c = nn.length ? (nn.length === 1 ? N.bin('=', x, lit(nn[0])) : N.in(x, nn.map(lit))) : null;
  if (p.include) return hasNull ? (c ? N.bin('OR', c, N.isnull(x)) : N.isnull(x)) : c;
  // exclusions keep empty values unless NULL itself is excluded
  c = c ? N.not(c) : null;
  if (hasNull) return c ? N.bin('AND', c, N.isnull(x, true)) : N.isnull(x, true);
  return c ? N.bin('OR', c, N.isnull(x)) : null;
}

function visualEnglish(kind, fields) {
  const all = Object.entries(fields).filter(([r]) => r !== 'tooltip').flatMap(([, l]) => l);
  const ms = all.filter((r) => r.startsWith('metric:')).map((m) => `"${m.slice(7)}"`);
  const ds = [...new Set(all.filter((r) => !r.startsWith('metric:')))].map((d) => pretty(d.split('.').slice(1).join('.')));
  return `${KIND_EN[kind] || kind}${ms.length ? ` of ${ms.join(', ')}` : ''}${ds.length ? ` by ${ds.join(' and ')}` : ''}.`;
}

const stripHtml = (s) => (s ? String(s).replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim() : '');
const dedupe = (list, key) => list.filter((x, i) => list.findIndex((y) => key(y) === key(x)) === i);

// every item of 01-read/source-extract.json is tied to a summary item or listed as a gap (as summary/pbimodel.mjs does)
function reconcile(s, ex) {
  const text = JSON.stringify(s);
  const seen = (id) => text.includes(JSON.stringify(String(id)).slice(1, -1));
  const lc = (x) => String(x ?? '').toLowerCase();
  const tag = (item, id) => { if (item) { (item.source_refs ||= []).push(String(id)); return true; } return false; };
  const byName = (list, n, key = 'name') => list.find((x) => lc(x[key]) === lc(n));
  const lost = (id, what) => ({ item: String(id), english: `Source ${what} has no counterpart in this summary: the compiler doesn't migrate it yet.`, severity: 'degraded', suggestion: 'Rebuild it by hand if it matters, or sign the gap off.' });
  const visuals = s.pages.flatMap((p) => p.visuals);
  for (const t of ex.tables || []) if (!seen(t.id) && !tag(byName(s.tables, t.name), t.id)) s.gaps.push(lost(t.id, `table ${t.name}`));
  for (const c of ex.calculations || []) if (!seen(c.id) && !tag(byName(s.metrics, c.name) || byName(s.calculated_fields, c.name), c.id)) s.gaps.push(lost(c.id, `${c.kind || 'calculation'} ${c.name}`));
  for (const p of ex.parameters || []) if (!seen(p.id) && !tag(byName(s.parameters || [], p.name), p.id)) s.gaps.push(lost(p.id, `parameter ${p.name}`));
  for (const f of ex.filters || []) if (!seen(f.id)) s.gaps.push(lost(f.id, `filter ${f.name || f.id}`));
  for (const pg of ex.pages || []) {
    if (!seen(pg.id) && !tag(byName(s.pages, pg.name || pg.title), pg.id)) s.gaps.push(lost(pg.id, `page ${pg.name || pg.title || pg.id}`));
    for (const v of pg.visuals || []) if (!seen(v.id) && !tag(byName(visuals, v.title || v.name, 'title'), v.id)) s.gaps.push(lost(v.id, `visual ${v.title || v.name || v.id}`));
  }
}
