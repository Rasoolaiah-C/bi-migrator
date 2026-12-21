// LookML project (+ dashboards) -> Power BI semantic model + report.
//
// Views become tables whose Power Query is a native SQL query that computes every
// dimension's `sql:` in the warehouse (exact: no SQL -> DAX translation for dimensions);
// dimension_group timeframes become DAX calculated columns over the raw timestamp;
// measures become DAX (sum / count / ... over the dimension or a hidden value column;
// type: number measures through the shared SQL -> DAX translator); explore joins become
// relationships; LookML / API / contract dashboards become report pages.

import fs from 'node:fs';
import path from 'node:path';
import { parseLookml, parseLookerFilter } from '../../../../../skills/read/read-looker/scripts/lib/lkml.mjs';
import { parseYaml } from '../../../../lib/powerbi/yaml.mjs';
import { PbiKit, FORMATS, daxCol, daxMeasure, daxStr, daxTable, hid } from '../../../../lib/powerbi/kit.mjs';
import { parseSql, toDax, TranslationGap } from '../../../../lib/powerbi/sqlexpr.mjs';

const REF = /^\$\{([^}]+)\}/;
const LIQUID = /\{%|\{\{/;
export const humanize = (s) => String(s).replace(/_+/g, ' ').trim().split(/\s+/).map((w) => (/^id$/i.test(w) ? 'ID' : w[0].toUpperCase() + w.slice(1))).join(' ');
const yes = (v) => /^yes$/i.test(String(v ?? ''));
const FMT_NAME = {
  usd: FORMATS.usd, usd_0: FORMATS.usd0, gbp: FORMATS.gbp, gbp_0: '£#,0', eur: FORMATS.eur, eur_0: '€#,0',
  decimal_0: '#,0', decimal_1: '#,0.0', decimal_2: '#,0.00', decimal_3: '#,0.000', decimal_4: '#,0.0000',
  percent_0: '0%', percent_1: '0.0%', percent_2: '0.00%', percent_3: '0.000%', percent_4: '0.0000%', id: '0',
};
const TIMEFRAMES = {
  date: { type: 'dateTime', label: 'Date', format: 'yyyy-mm-dd', dax: (r) => `DATE(YEAR(${r}), MONTH(${r}), DAY(${r}))` },
  week: { type: 'dateTime', label: 'Week', format: 'yyyy-mm-dd', dax: (r) => `DATE(YEAR(${r}), MONTH(${r}), DAY(${r})) - WEEKDAY(${r}, 3)` },
  month: { type: 'dateTime', label: 'Month', format: 'yyyy-mm', dax: (r) => `DATE(YEAR(${r}), MONTH(${r}), 1)` },
  quarter: { type: 'string', label: 'Quarter', dax: (r) => `YEAR(${r}) & "-Q" & QUARTER(${r})` },
  year: { type: 'int64', label: 'Year', format: '0', dax: (r) => `YEAR(${r})` },
  time: { type: 'dateTime', label: 'Time', format: 'yyyy-mm-dd hh:nn:ss', dax: (r) => r },
  hour: { type: 'dateTime', label: 'Hour', format: 'yyyy-mm-dd hh', dax: (r) => `DATE(YEAR(${r}), MONTH(${r}), DAY(${r})) + TIME(HOUR(${r}), 0, 0)` },
  minute: { type: 'dateTime', label: 'Minute', format: 'yyyy-mm-dd hh:nn', dax: (r) => `DATE(YEAR(${r}), MONTH(${r}), DAY(${r})) + TIME(HOUR(${r}), MINUTE(${r}), 0)` },
  month_num: { type: 'int64', label: 'Month Num', format: '0', dax: (r) => `MONTH(${r})` },
  month_name: { type: 'string', label: 'Month Name', dax: (r) => `FORMAT(${r}, "MMMM")`, sortBy: 'month_num' },
  quarter_of_year: { type: 'string', label: 'Quarter of Year', dax: (r) => `"Q" & QUARTER(${r})` },
  day_of_week: { type: 'string', label: 'Day of Week', dax: (r) => `FORMAT(${r}, "dddd")`, sortBy: 'day_of_week_index' },
  day_of_week_index: { type: 'int64', label: 'Day of Week Index', format: '0', dax: (r) => `WEEKDAY(${r}, 3)` },
  day_of_month: { type: 'int64', label: 'Day of Month', format: '0', dax: (r) => `DAY(${r})` },
  day_of_year: { type: 'int64', label: 'Day of Year', format: '0', dax: (r) => `DATEDIFF(DATE(YEAR(${r}), 1, 1), ${r}, DAY) + 1` },
  hour_of_day: { type: 'int64', label: 'Hour of Day', format: '0', dax: (r) => `HOUR(${r})` },
};
const VIS = {
  looker_column: { kind: 'column' }, looker_bar: { kind: 'bar' }, looker_line: { kind: 'line' }, looker_area: { kind: 'area' },
  looker_pie: { kind: 'pie' }, looker_donut_multiples: { kind: 'donut', warn: 'donut multiples -> one donut' }, looker_scatter: { kind: 'scatter' },
  single_value: { kind: 'card' }, looker_single_record: { kind: 'table' }, table: { kind: 'table' }, looker_grid: { kind: 'table' },
  looker_map: { kind: 'map' }, looker_google_map: { kind: 'map' }, looker_geo_coordinates: { kind: 'map' }, looker_geo_choropleth: { kind: 'filledMap' },
  looker_funnel: { kind: 'funnel' }, looker_waterfall: { kind: 'waterfall' }, looker_wordcloud: { kind: 'table', warn: 'word cloud -> table' },
  looker_timeline: { kind: 'table', warn: 'timeline -> table' }, looker_boxplot: { kind: 'table', warn: 'box plot -> table' },
  looker_scatter_plot: { kind: 'scatter' }, looker_area_stacked: { kind: 'area', stacked: true },
};
const QUOTE = { bigquery: '`', mysql: '`', databricks: '`' };

// ------------------------------------------------------------------ project loading

function walkFiles(p, out = []) {
  const st = fs.statSync(p);
  if (st.isFile()) { out.push(p); return out; }
  for (const f of fs.readdirSync(p)) { if (f.startsWith('.') || f === 'node_modules') continue; walkFiles(path.join(p, f), out); }
  return out;
}

export function loadProject(inputs) {
  // a --dashboards path inside the --project checkout is reached twice: read each file once
  const files = [...new Set(inputs.flatMap((p) => walkFiles(path.resolve(p))))];
  const proj = { models: [], views: new Map(), refinements: [], dashboards: [], files: [], gaps: [] };
  for (const f of files) {
    const base = path.basename(f);
    const text = () => fs.readFileSync(f, 'utf8');
    try {
      if (/\.model\.lkml$/.test(base)) { const o = parseLookml(text(), base); proj.models.push({ name: base.replace(/\.model\.lkml$/, ''), ...o }); proj.files.push(f); }
      else if (/\.lkml$/.test(base)) {
        const o = parseLookml(text(), base);
        for (const v of o.view || []) {
          if (v.$name.startsWith('+')) proj.refinements.push({ ...v, $name: v.$name.slice(1) });
          else proj.views.set(v.$name, v);
        }
        if (o.explore) proj.looseExplores = [...(proj.looseExplores || []), ...o.explore];
        proj.files.push(f);
      } else if (/\.dashboard\.lookml$/.test(base)) {
        const y = parseYaml(text());
        for (const d of Array.isArray(y) ? y : [y]) if (d) proj.dashboards.push(fromLookmlDashboard(d));
        proj.files.push(f);
      } else if (/\.json$/i.test(base)) {
        let j; try { j = JSON.parse(text()); } catch { continue; }
        const d = fromJsonDashboard(j, base);
        if (d) { proj.dashboards.push(d); proj.files.push(f); }
      }
    } catch (e) { proj.gaps.push({ kind: 'parse', detail: `${base}: ${e.message}` }); }
  }
  return proj;
}

function fromLookmlDashboard(d) {
  return {
    id: d.dashboard, title: d.title || humanize(d.dashboard || 'Dashboard'),
    filters: (d.filters || []).map((f) => ({ name: f.name, title: f.title || f.name, type: f.type, field: f.field, model: f.model, explore: f.explore, defaultValue: f.default_value })),
    elements: (d.elements || []).map((e) => ({
      name: e.name, title: e.title ?? e.name, type: e.type, model: e.model, explore: e.explore, fields: e.fields || [], pivots: e.pivots || [],
      filters: e.filters || {}, sorts: e.sorts || [], limit: e.limit, listen: e.listen || {}, dynamicFields: e.dynamic_fields || [],
      bodyText: e.body_text, titleText: e.title_text, subtitleText: e.subtitle_text, stacking: e.stacking, mergedQueries: e.merged_queries,
      layout: { row: e.row, col: e.col, width: e.width, height: e.height },
    })),
  };
}

function fromJsonDashboard(j, file) {
  // dashboard contract JSON (elements[] with tileType / layout)
  if (Array.isArray(j.elements) && j.elements.some((e) => e.tileType || e.layout)) {
    return {
      id: j.id || file, title: j.title || file,
      filters: (j.filters || []).map((f) => ({ name: f.name, title: f.title || f.name, type: f.type, field: f.field || f.dimension, model: f.model, explore: f.explore, defaultValue: f.defaultValue ?? f.default_value })),
      elements: j.elements.map((e) => ({
        name: e.name, title: e.title ?? e.name, type: e.tileType || e.type, model: e.model, explore: e.explore, fields: e.fields || [], pivots: e.pivots || [],
        filters: e.filters || {}, sorts: e.sorts || [], limit: e.limit, listen: e.listen || {}, dynamicFields: e.dynamicFields || [],
        bodyText: e.bodyText, titleText: e.titleText, subtitleText: e.subtitleText, mergedQueries: e.merge, layout: e.layout || {},
      })),
    };
  }
  // Looker API dashboard (GET /dashboards/:id)
  if (Array.isArray(j.dashboard_elements)) {
    const layout = (j.dashboard_layouts || []).find((l) => l.active) || j.dashboard_layouts?.[0];
    const pos = new Map((layout?.dashboard_layout_components || []).map((c) => [String(c.dashboard_element_id), { row: c.row, col: c.column, width: c.width, height: c.height }]));
    const filters = (j.dashboard_filters || []).map((f) => ({ name: f.name, title: f.title || f.name, type: f.type, field: f.dimension, model: f.model, explore: f.explore, defaultValue: f.default_value }));
    return {
      id: j.id || file, title: j.title || file, filters,
      elements: j.dashboard_elements.map((e) => {
        const q = e.query || e.look?.query || e.result_maker?.query || {};
        const listen = {};
        for (const fl of e.result_maker?.filterables || []) for (const l of fl.listen || []) listen[l.dashboard_filter_name] = l.field;
        let dyn = q.dynamic_fields; if (typeof dyn === 'string') { try { dyn = JSON.parse(dyn); } catch { dyn = []; } }
        return {
          name: String(e.id), title: e.title ?? e.look?.title ?? '', type: e.type === 'text' ? 'text' : q.vis_config?.type || 'table', model: q.model, explore: q.view,
          fields: q.fields || [], pivots: q.pivots || [], filters: q.filters || {}, sorts: q.sorts || [], limit: q.limit, listen, dynamicFields: dyn || [],
          bodyText: e.body_text, titleText: e.title_text, subtitleText: e.subtitle_text, stacking: q.vis_config?.stacking, mergedQueries: e.merge_result_id,
          layout: pos.get(String(e.id)) || {},
        };
      }),
    };
  }
  // Looker API look (GET /looks/:id)
  if (j.query && (j.query.view || j.query.model)) {
    const q = j.query;
    return { id: j.id || file, title: j.title || file, filters: [], elements: [{ name: String(j.id || file), title: j.title, type: q.vis_config?.type || 'table', model: q.model, explore: q.view, fields: q.fields || [], pivots: q.pivots || [], filters: q.filters || {}, sorts: q.sorts || [], limit: q.limit, listen: {}, dynamicFields: [], layout: { row: 0, col: 0, width: 24, height: 12 } }] };
  }
  return null;
}

// ------------------------------------------------------------------ converter

export class LookerConverter {
  constructor(proj, { sources = {}, dialect, model, connections } = {}) {
    this.proj = proj;
    this.kit = new PbiKit('looker-to-powerbi');
    this.sources = sources;
    this.dialectOpt = dialect;
    this.modelFilter = model;
    this.aliases = new Map();   // alias key -> alias record
    this.explores = new Map();  // `${model}::${explore}` -> { model, name, base, joins: Map(alias -> aliasRec) }
    this.lookerQueries = new Map(); // visualId -> Looker query for API parity
    for (const g of proj.gaps) this.kit.gap(g.kind, g.detail);
  }

  get gaps() { return this.kit.gaps; }
  warn(m) { this.kit.warn(m); }

  // ---------------------------------------------------------------- views
  view(name) {
    this.viewCache ||= new Map();
    if (this.viewCache.has(name)) return this.viewCache.get(name);
    const raw = this.proj.views.get(name);
    if (!raw) return null;
    this.viewCache.set(name, null); // cycle guard
    let merged = { $name: name, fields: new Map() };
    for (const parent of [].concat(raw.extends || []).flat()) {
      const pv = this.view(String(parent).replace(/^"|"$/g, ''));
      if (!pv) { this.kit.gap('model', `view ${name} extends unknown view ${parent}`); continue; }
      merged = { ...pv, ...merged, fields: new Map([...pv.fields, ...merged.fields]) };
    }
    const apply = (v) => {
      for (const k of ['sql_table_name', 'derived_table', 'label', 'extension']) if (v[k] !== undefined) merged[k] = v[k];
      for (const kind of ['dimension', 'dimension_group', 'measure', 'filter', 'parameter']) {
        for (const f of v[kind] || []) {
          const prev = merged.fields.get(f.$name);
          merged.fields.set(f.$name, { ...(prev || {}), ...f, kind });
        }
      }
    };
    apply(raw);
    for (const r of this.proj.refinements.filter((x) => x.$name === name)) apply(r);
    this.viewCache.set(name, merged);
    return merged;
  }

  dialect(conn) { return this.dialectOpt || conn?.class || 'snowflake'; }

  connFor(model, sqlTableName) {
    const name = model.connection || '*';
    const pick = this.sources[name] || this.sources['*'];
    if (!pick) {
      this.kit.gapOnce(`conn:${name}`, 'connection', `Looker connection '${name}': pass --sources with { "${name}": { "class": "snowflake", "server": "...", "warehouse": "...", "dbname": "..." } } (Looker exports carry no server details)`);
      return null;
    }
    const conn = { ...pick };
    if (!conn.server) this.kit.gapOnce(`server:${name}`, 'connection', `connection '${name}': no server in --sources; set it in Power Query`);
    conn.server ||= '<server>';
    const parts = splitName(sqlTableName || '');
    if (!conn.dbname && parts.length === 3) conn.dbname = parts[0];
    if (!conn.dbname && ['snowflake', 'sqlserver', 'postgres', 'redshift', 'mysql', 'databricks'].includes(conn.class)) {
      this.kit.gapOnce(`db:${name}`, 'connection', `connection '${name}': database not known (sql_table_name has no database part) — add "dbname" to --sources`);
      conn.dbname = '<DATABASE>';
    }
    return conn;
  }

  // ---------------------------------------------------------------- explores -> aliases
  build() {
    const models = this.proj.models.filter((m) => !this.modelFilter || m.name === this.modelFilter);
    if (!models.length) this.kit.gap('model', this.modelFilter ? `model ${this.modelFilter} not found` : 'no .model.lkml file found');
    for (const m of models) {
      const explores = [...(m.explore || []), ...(this.proj.looseExplores || [])];
      for (const e of explores) this.addExplore(m, e);
    }
    // one alias name over two views where one `extends` the other (an explore
    // `from: order_fact_ext, view_name: order_fact` next to a join of order_fact):
    // a single Power BI table — the most-derived view — serves both
    const chain = (vn, seen = new Set()) => {
      const raw = this.proj.views.get(vn); if (!raw || seen.has(vn)) return seen; seen.add(vn);
      for (const p of [].concat(raw.extends || []).flat()) chain(String(p).replace(/^"|"$/g, ''), seen);
      return seen;
    };
    const byName = new Map();
    for (const a of this.aliases.values()) byName.set(a.name, [...(byName.get(a.name) || []), a]);
    for (const list of byName.values()) {
      if (list.length < 2) continue;
      const winner = list.find((w) => list.every((o) => o === w || chain(w.viewName).has(o.viewName)));
      if (!winner) continue;
      for (const loser of list) {
        if (loser === winner) continue;
        winner.isBase ||= loser.isBase; winner.joinedFrom.push(...loser.joinedFrom);
        for (const ex of this.explores.values()) {
          if (ex.base === loser) ex.base = winner;
          for (const [k, v] of ex.aliases) if (v === loser) ex.aliases.set(k, winner);
        }
        for (const a of this.aliases.values()) a.joinedFrom = a.joinedFrom.map((k) => (k === loser.key ? winner.key : k));
        this.aliases.delete(loser.key);
      }
    }
    // views used as a non-base join everywhere with the same single base: bake that base in
    for (const a of this.aliases.values()) {
      const bases = new Set(a.joinedFrom);
      a.bakedBase = !a.isBase && bases.size === 1 ? [...bases][0] : null;
    }
    for (const a of this.aliases.values()) this.materialize(a);
    for (const ex of this.explores.values()) this.addJoins(ex);
    for (const a of this.aliases.values()) for (const f of a.view.fields.values()) if (f.kind === 'measure') this.measure(a, f.$name, null);
    for (const d of this.proj.dashboards) this.dashboard(d);
    if (!this.proj.dashboards.length) this.warn('no dashboards / looks in the input: only the semantic model was produced');
    return this;
  }

  aliasFor(model, aliasName, viewName, { preferViewLabel = false, viewLabel = null } = {}) {
    const key = `${aliasName}|${viewName}`;
    if (this.aliases.has(key)) return this.aliases.get(key);
    const view = this.view(viewName);
    if (!view) { this.kit.gapOnce(`view:${viewName}`, 'model', `view ${viewName} not found in the project`); return null; }
    const label = viewLabel || (aliasName === viewName || preferViewLabel ? (view.label || humanize(viewName)) : humanize(aliasName));
    const a = { key, name: aliasName, viewName, view, model, label, isBase: false, joinedFrom: [], fields: new Map(), measures: new Map(), cols: new Map() };
    this.aliases.set(key, a);
    return a;
  }

  addExplore(model, e) {
    if (e.extension === 'required') return;
    // `from:` picks the underlying view; `view_name:` picks the name fields are
    // addressed by (defaults to the explore name). With both, fields are
    // `<view_name>.*` over the `from` view — e.g. explore order_fact
    // { from: order_fact_ext, view_name: order_fact } addresses order_fact.*.
    const baseView = e.from || e.view_name || e.$name;
    const aliasName = e.view_name || e.$name;
    const base = this.aliasFor(model, aliasName, baseView);
    if (!base) return;
    base.isBase = true;
    const ex = { model: model.name, name: e.$name, label: e.label || humanize(e.$name), base, raw: e, aliases: new Map([[base.name, base]]) };
    if (aliasName !== e.$name) ex.aliases.set(e.$name, base);
    for (const j of e.join || []) {
      const view = j.from || j.view_name || j.$name;
      const a = this.aliasFor(model, j.$name, view, { viewLabel: j.view_label });   // role-played joins keep their view_label
      if (!a) continue;
      a.joinedFrom.push(base.key);
      ex.aliases.set(j.$name, a);
    }
    if (e.sql_always_where) this.kit.gap('model', `explore ${e.$name}: sql_always_where (${e.sql_always_where}) is not applied — add it to the base table's Power Query or as a report filter`, { formula: e.sql_always_where });
    if (e.always_filter || e.conditionally_filter) this.warn(`explore ${e.$name}: always_filter / conditionally_filter defaults are not enforced in Power BI`);
    if (e.access_filter) this.kit.gap('security', `explore ${e.$name}: access_filter (row-level security) — recreate as a Power BI role (Modeling -> Manage roles)`);
    this.explores.set(`${model.name}::${e.$name}`, ex);
  }

  // ---------------------------------------------------------------- SQL of a field (warehouse side)
  tableSql(view, alias, depth = 0) {
    if (depth > 10) throw new TranslationGap('derived table nesting too deep');
    if (view.sql_table_name) return { sql: this.subst(view.sql_table_name, view, alias, depth), table: view.sql_table_name };
    const dt = view.derived_table?.[0];
    if (dt?.sql) {
      if (LIQUID.test(dt.sql)) throw new TranslationGap('derived table SQL uses Liquid templating');
      return { sql: `(${this.subst(dt.sql, view, alias, depth)})` };
    }
    if (dt?.explore_source) throw new TranslationGap('native derived table (explore_source) — rewrite it as SQL or land it as a table');
    return { sql: view.$name, table: view.$name };
  }

  subst(sql, view, alias, depth) {
    return String(sql).replace(/\$\{([A-Za-z0-9_]+)\.SQL_TABLE_NAME\}/g, (_, v) => {
      const vv = this.view(v);
      if (!vv) throw new TranslationGap(`\${${v}.SQL_TABLE_NAME}: unknown view`);
      return this.tableSql(vv, v, depth + 1).sql;
    });
  }

  // `sql:` of a dimension (or measure argument) with ${...} resolved, for the alias's own table
  fieldSql(a, sql, stack = []) {
    if (LIQUID.test(sql)) throw new TranslationGap('uses Liquid templating / parameters');
    return String(sql).replace(/\$\{([^}]+)\}/g, (_, ref) => {
      if (ref === 'TABLE') return a.name;
      const parts = ref.split('.');
      if (parts.length === 2 && parts[1] === 'SQL_TABLE_NAME') return this.tableSql(this.view(parts[0]) || {}, parts[0]).sql;
      let [v, f] = parts.length === 2 ? parts : [a.name, parts[0]];
      if (v !== a.name && v !== a.viewName) throw new CrossView(ref);
      const fld = this.lookup(a, f);
      if (!fld) throw new TranslationGap(`unknown field \${${ref}}`);
      if (stack.includes(f)) throw new TranslationGap(`circular reference through ${f}`);
      if (fld.kind === 'measure') throw new TranslationGap(`measure \${${ref}} used in a dimension`);
      return `(${this.dimSql(a, fld, [...stack, f])})`;
    });
  }

  // field lookup incl. dimension_group timeframes (created_date -> group created, timeframe date)
  lookup(a, name) {
    const f = a.view.fields.get(name);
    if (f) return f;
    for (const g of a.view.fields.values()) {
      if (g.kind !== 'dimension_group') continue;
      if (name.startsWith(g.$name + '_')) {
        const tf = name.slice(g.$name.length + 1);
        if (this.timeframes(g).includes(tf) || tf === 'raw') return { ...g, kind: 'timeframe', timeframe: tf, group: g.$name };
      }
    }
    return null;
  }

  timeframes(g) { return [].concat(g.timeframes || ['raw', 'time', 'date', 'week', 'month', 'quarter', 'year']).map(String); }

  dimSql(a, f, stack) {
    if (f.kind === 'timeframe') {
      const base = this.fieldSql(a, f.sql || `\${TABLE}.${f.group}`, stack);
      if (f.timeframe === 'raw' || f.timeframe === 'time') return base;
      if (f.timeframe === 'date') return `CAST(${base} AS DATE)`;
      throw new TranslationGap(`timeframe ${f.timeframe} referenced inside SQL`);
    }
    if (f.type === 'yesno') return `CASE WHEN ${this.fieldSql(a, f.sql, stack)} THEN 'Yes' ELSE 'No' END`;
    if (f.case) {
      const c = f.case[0] || {};
      const whens = (c.when || []).map((w) => `WHEN ${this.fieldSql(a, w.sql, stack)} THEN ${sqlStr(w.label)}`);
      if (!whens.length) throw new TranslationGap('case dimension without when clauses');
      return `CASE ${whens.join(' ')}${c.else !== undefined ? ` ELSE ${sqlStr(c.else)}` : ''} END`;
    }
    if (f.type === 'tier') {
      // tiers: [0, 100, 500] -> Looker's own labels per `style` (integer default:
      // "Below 0", "0 to 99", "100 to 499", "500 or Above")
      const tiers = [].concat(f.tiers || []).flat().map((t) => Number(String(t).replace(/"/g, ''))).filter((n) => !Number.isNaN(n));
      if (!tiers.length) throw new TranslationGap('tier dimension without tiers');
      const x = this.fieldSql(a, f.sql, stack);
      const style = String(f.style || 'integer');
      const band = (lo, hi) => style === 'classic' ? `[${lo},${hi})` : style === 'relational' ? `${lo} <= x < ${hi}` : style === 'interval' ? `[${lo}, ${hi})` : (hi - lo === 1 ? `${lo}` : `${lo} to ${hi - 1}`);
      const below = style === 'integer' ? `Below ${tiers[0]}` : `< ${tiers[0]}`;
      const above = style === 'integer' ? `${tiers[tiers.length - 1]} or Above` : `>= ${tiers[tiers.length - 1]}`;
      const whens = [`WHEN ${x} < ${tiers[0]} THEN ${sqlStr(below)}`];
      for (let i = 0; i < tiers.length - 1; i++) whens.push(`WHEN ${x} < ${tiers[i + 1]} THEN ${sqlStr(band(tiers[i], tiers[i + 1]))}`);
      return `CASE WHEN ${x} IS NULL THEN NULL ${whens.join(' ')} ELSE ${sqlStr(above)} END`;
    }
    if (f.type === 'distance' || f.type === 'duration' || f.type === 'bin') throw new TranslationGap(`dimension type ${f.type}`);
    if (f.type === 'location') throw new TranslationGap('location dimension: use the latitude / longitude dimensions in a map');
    return this.fieldSql(a, f.sql || `\${TABLE}.${f.$name}`, stack);
  }

  // ---------------------------------------------------------------- table per alias
  materialize(a) {
    const model = a.model;
    let src;
    try { src = this.tableSql(a.view, a.name); } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      this.kit.gap('model', `${a.label}: ${e.message}`, { table: a.label });
      src = { sql: null };
    }
    const conn = this.connFor(model, src.table);
    const dialect = this.dialect(conn);
    a.dialect = dialect;
    const q = QUOTE[dialect] || '"';
    const qi = (s) => `${q}${String(s).replace(new RegExp(q, 'g'), q + q)}${q}`;
    const select = []; // [sql, alias, column spec]
    const cols = [];
    const later = [];  // calc columns (timeframes, cross-view dims)
    const vlabel = a.label;
    const measureLabels = new Set([...a.view.fields.values()].filter((f) => f.kind === 'measure').map((f) => (f.label || humanize(f.$name)).toLowerCase()));
    for (const f of a.view.fields.values()) {
      if (f.kind === 'parameter') continue;
      if (f.kind === 'filter') { a.fields.set(f.$name, { kind: 'filter' }); continue; }
      if (f.kind === 'measure') continue;
      const label = f.label || humanize(f.$name);
      try {
        if (f.kind === 'dimension_group' && f.type === 'duration') {
          // duration group: sql_start / sql_end -> hidden raw columns + one DATEDIFF
          // calculated column per interval (fields are `<interval>s_<group>`)
          if (!f.sql_start || !f.sql_end) throw new TranslationGap('duration dimension_group without sql_start / sql_end');
          // a bound is usually a timeframe of another group (${order_raw}): use that group's own SQL
          const boundSql = (ref) => {
            const m = /^\s*\$\{(?:TABLE\.)?([A-Za-z0-9_]+)\}\s*$/.exec(ref || '');
            const g = m && [...a.view.fields.values()].find((x) => x.kind === 'dimension_group' && x.type !== 'duration' && (m[1] === x.$name || m[1] === `${x.$name}_raw` || m[1] === `${x.$name}_time` || m[1] === `${x.$name}_date`));
            return g ? this.fieldSql(a, g.sql || `\${TABLE}.${g.$name}`) : this.fieldSql(a, ref);
          };
          const s = boundSql(f.sql_start); const e_ = boundSql(f.sql_end);
          select.push([s, `${f.$name}_start`]); select.push([e_, `${f.$name}_end`]);
          cols.push({ name: `${label} Start`, dataType: 'dateTime', sourceColumn: `${f.$name}_start`, hidden: true, looker: `${f.$name}_start` });
          cols.push({ name: `${label} End`, dataType: 'dateTime', sourceColumn: `${f.$name}_end`, hidden: true, looker: `${f.$name}_end` });
          later.push({ kind: 'duration', f, label });
          continue;
        }
        if (f.kind === 'dimension_group') {
          if (f.datatype && !['timestamp', 'datetime', 'date'].includes(String(f.datatype))) throw new TranslationGap(`datatype: ${f.datatype}`);
          const sql = this.fieldSql(a, f.sql || `\${TABLE}.${f.$name}`);
          const rawName = `${label} Raw`;
          select.push([sql, `${f.$name}_raw`]);
          cols.push({ name: rawName, dataType: 'dateTime', sourceColumn: `${f.$name}_raw`, hidden: true, looker: `${f.$name}_raw` });
          later.push({ kind: 'timeframes', f, label, rawName });
          continue;
        }
        const sql = this.dimSql(a, f, [f.$name]);
        const colName = measureLabels.has(label.toLowerCase()) ? `${label} (dimension)` : label;
        const dataType = f.type === 'number' ? 'double' : f.type === 'date' || /^date_/.test(f.type || '') ? 'dateTime' : 'string';
        select.push([sql, f.$name]);
        cols.push({ name: colName, dataType, sourceColumn: f.$name, hidden: yes(f.hidden), description: f.description, looker: f.$name, format: fmtOf(f), dataCategory: f.type === 'zipcode' ? 'PostalCode' : undefined, pk: yes(f.primary_key) });
        if (/^date_/.test(f.type || '')) this.warn(`${vlabel}.${f.$name}: type ${f.type} kept as a date; check its truncation`);
      } catch (e) {
        if (e instanceof CrossView) { later.push({ kind: 'cross', f, label }); continue; }
        if (!(e instanceof TranslationGap)) throw e;
        this.kit.gap('calc', `${vlabel}.${f.$name}: ${e.message}`, { table: vlabel, field: label, formula: f.sql });
      }
    }
    // hidden value columns for measures whose sql is not a plain dimension
    for (const f of a.view.fields.values()) {
      if (f.kind !== 'measure' || !f.sql || ['number', 'string', 'date', 'yesno', 'count', 'percent_of_total', 'percent_of_previous', 'running_total', 'list', 'period_over_period'].includes(measureType(f))) continue;
      const plain = /^\s*\$\{([A-Za-z0-9_]+)\}\s*$/.exec(f.sql);
      if (plain && a.view.fields.get(plain[1])?.kind === 'dimension' && cols.some((c) => c.looker === plain[1])) { a.measureCol ||= {}; a.measureCol[f.$name] = plain[1]; continue; }
      try {
        const sql = this.fieldSql(a, f.sql);
        select.push([sql, `m__${f.$name}`]);
        cols.push({ name: `${f.label || humanize(f.$name)} (value)`, dataType: ['count_distinct'].includes(f.type) ? 'string' : 'double', sourceColumn: `m__${f.$name}`, hidden: true, looker: `m__${f.$name}` });
        a.measureCol ||= {}; a.measureCol[f.$name] = `m__${f.$name}`;
      } catch (e) {
        if (e instanceof CrossView) { (a.crossMeasures ||= new Set()).add(f.$name); continue; }
        if (!(e instanceof TranslationGap)) throw e;
        (a.badMeasures ||= new Map()).set(f.$name, e.message);
      }
    }
    // ${TABLE}.COL read directly by type: number / string measures -> hidden physical columns
    const physNeeded = new Map();
    for (const f of a.view.fields.values()) {
      if (f.kind !== 'measure' || !f.sql || !['number', 'string', 'date', 'yesno'].includes(measureType(f))) continue;
      for (const m of String(f.sql).matchAll(/\$\{TABLE\}\.("[^"]+"|`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)/g)) {
        const quoted = /^["`]/.test(m[1]);
        const p = quoted ? m[1].slice(1, -1) : phys(m[1], dialect);
        if (!physNeeded.has(p)) { physNeeded.set(p, m[1]); select.push([`${a.name}.${m[1]}`, `p__${p}`]); cols.push({ name: `${p} (raw)`, dataType: 'double', sourceColumn: `p__${p}`, hidden: true, looker: `p__${p}`, phys: p }); }
      }
    }
    // Power Query: navigation when every column is a plain physical column, else native SQL
    const plainCols = select.every(([sql]) => new RegExp(`^${escRe(a.name)}\\.("[^"]+"|\`[^\`]+\`|[A-Za-z_][A-Za-z0-9_$]*)$`).test(sql.trim()));
    let m; let rel;
    if (!src.sql) m = ['let', `    Data = error "looker-to-powerbi: ${a.label} has no usable source (see the migration report)"`, 'in', '    Data'];
    else if (plainCols && src.table && splitName(src.table).length >= 2 && select.length) {
      const parts = splitName(src.table);
      const [table, schema, database] = [...parts].reverse();
      rel = { kind: 'table', database, schema, table: phys(table, dialect) };
      const physCol = (sql) => phys(sql.trim().slice(a.name.length + 1), dialect);
      a.navigation = { select: select.map(([sql, as]) => [physCol(sql), as]) };
    } else {
      const sql = `SELECT ${select.length ? select.map(([s, as]) => `${s} AS ${qi(as)}`).join(', ') : '1 AS one'} FROM ${src.sql} AS ${a.name}`;
      rel = { kind: 'sql', sql };
    }
    const table = this.kit.addTable({ name: a.label, conn, rel, m, description: a.view.description });
    a.table = table.name;
    if (a.navigation && conn) {
      const steps = [
        `Selected = Table.SelectColumns(Data, {${a.navigation.select.map(([p]) => mStr(p)).join(', ')}})`,
        `Renamed = Table.RenameColumns(Selected, {${a.navigation.select.filter(([p, as]) => p !== as).map(([p, as]) => `{${mStr(p)}, ${mStr(as)}}`).join(', ')}})`,
      ];
      const { partitionM } = this.pm;
      const base = partitionM(conn, rel);
      if (base.ok) table.m = withSteps(base.expression, a.navigation.select.some(([p, as]) => p !== as) ? steps : steps.slice(0, 1));
    }
    for (const c of cols) {
      const name = this.kit.addColumn(table.name, { name: c.name, dataType: c.dataType, sourceColumn: c.sourceColumn, hidden: c.hidden, description: c.description, format: c.format, dataCategory: c.dataCategory, summarizeBy: c.dataType === 'double' && !c.pk ? 'sum' : 'none' });
      a.cols.set(c.looker, name);
      if (c.phys) { (a.phys ||= new Map()).set(c.phys, name); continue; }
      if (!c.looker.startsWith('m__') && !c.looker.endsWith('_raw')) {
        const f = a.view.fields.get(c.looker);
        a.fields.set(c.looker, { kind: 'column', table: table.name, column: name, type: c.dataType, caption: `${vlabel} ${c.name}`, lookerType: f?.type || 'string' });
      }
    }
    for (const l of later) {
      if (l.kind === 'duration') this.addDuration(a, l);
      else if (l.kind === 'timeframes') this.addTimeframes(a, l);
      else this.addCrossDim(a, l);
    }
  }

  addDuration(a, { f, label }) {
    const UNITS = { second: 'SECOND', minute: 'MINUTE', hour: 'HOUR', day: 'DAY', week: 'WEEK', month: 'MONTH', quarter: 'QUARTER', year: 'YEAR' };
    const intervals = [].concat(f.intervals || Object.keys(UNITS)).flat().map(String);
    const start = daxCol(a.table, `${label} Start`); const end = daxCol(a.table, `${label} End`);
    for (const iv of intervals) {
      const unit = UNITS[iv];
      if (!unit) { this.kit.gap('calc', `${a.label}.${f.$name}: duration interval ${iv} not supported`, { table: a.label, field: label }); continue; }
      const colLabel = `${humanize(iv)}s ${label}`;
      const name = this.kit.addCalcColumn(a.table, { name: colLabel, dax: `IF(ISBLANK(${start}) || ISBLANK(${end}), BLANK(), DATEDIFF(${start}, ${end}, ${unit}))`, dataType: 'int64', hidden: yes(f.hidden) });
      a.fields.set(`${iv}s_${f.$name}`, { kind: 'column', table: a.table, column: name, type: 'int64', caption: `${a.label} ${colLabel}`, lookerType: 'number' });
    }
  }

  addTimeframes(a, { f, label, rawName }) {
    const raw = daxCol(a.table, rawName);
    const made = new Map();
    const tfs = this.timeframes(f).filter((t) => t !== 'raw');
    const want = new Set(tfs);
    for (const t of tfs) if (TIMEFRAMES[t]?.sortBy) want.add(TIMEFRAMES[t].sortBy);
    for (const tf of want) {
      const spec = TIMEFRAMES[tf];
      if (!spec) { this.kit.gap('calc', `${a.label}.${f.$name}: timeframe ${tf} not converted`, { table: a.label, field: `${label} ${humanize(tf)}` }); continue; }
      const name = this.kit.addCalcColumn(a.table, { name: `${label} ${spec.label}`, dax: `IF(ISBLANK(${raw}), BLANK(), ${spec.dax(raw)})`, dataType: spec.type, format: spec.format, hidden: yes(f.hidden) || !tfs.includes(tf) });
      made.set(tf, name);
      a.fields.set(`${f.$name}_${tf}`, { kind: 'column', table: a.table, column: name, type: spec.type, caption: `${a.label} ${label} ${spec.label}`, derivation: tf, lookerType: 'date' });
    }
    for (const [tf, name] of made) {
      const sb = TIMEFRAMES[tf].sortBy;
      if (sb && made.has(sb)) this.kit.table(a.table).columns.find((c) => c.name === name).sortByColumn = made.get(sb);
    }
    a.fields.set(`${f.$name}_raw`, { kind: 'column', table: a.table, column: rawName, type: 'dateTime', caption: `${a.label} ${label} Raw`, lookerType: 'date' });
    if (f.convert_tz === undefined || yes(f.convert_tz)) this.warn('time dimension_groups: Looker converts timestamps to the query time zone (convert_tz); Power BI shows the warehouse values as stored');
  }

  // dimension reading another view's field -> DAX calculated column with RELATED
  addCrossDim(a, { f, label }) {
    this.pending ||= [];
    this.pending.push(() => {
      try {
        const ast = parseSql(f.sql, { refs: [REF] });
        const dax = toDax(ast, this.ctxFor(a, 'row', null)).dax;
        const name = this.kit.addCalcColumn(a.table, { name: label, dax: f.type === 'yesno' ? `IF(${dax}, "Yes", "No")` : dax, dataType: f.type === 'number' ? 'double' : 'string', hidden: yes(f.hidden) });
        a.fields.set(f.$name, { kind: 'column', table: a.table, column: name, type: f.type === 'number' ? 'double' : 'string', caption: `${a.label} ${label}`, lookerType: f.type || 'string' });
      } catch (e) {
        if (!(e instanceof TranslationGap)) throw e;
        this.kit.gap('calc', `${a.label}.${f.$name} reads another view: ${e.message}`, { table: a.label, field: label, formula: f.sql });
      }
    });
  }

  // ---------------------------------------------------------------- relationships
  addJoins(ex) {
    for (const j of ex.raw.join || []) {
      const a = ex.aliases.get(j.$name);
      if (!a) continue;
      const rel = String(j.relationship || 'many_to_one');
      if (rel === 'many_to_many') { this.kit.gap('model', `explore ${ex.name}: join ${j.$name} is many_to_many — no Power BI relationship was made (use a bridge table)`); continue; }
      if (j.sql_where) this.kit.gap('model', `explore ${ex.name}: join ${j.$name} sql_where not applied`, { formula: j.sql_where });
      if (j.type === 'cross') { this.kit.gap('model', `explore ${ex.name}: cross join ${j.$name} not converted`); continue; }
      if (j.type === 'inner' || j.type === 'full_outer') this.warn(`explore ${ex.name}: ${j.type} join ${j.$name} -> Power BI relationship (keeps rows without a match, like left_outer)`);
      let pairs;
      try { pairs = this.joinPairs(ex, j, a); } catch (e) {
        if (!(e instanceof TranslationGap)) throw e;
        this.kit.gap('model', `explore ${ex.name}: join ${j.$name}: ${e.message}`, { formula: j.sql_on || j.foreign_key });
        continue;
      }
      // pairs: [{ other: alias, otherCol, joinCol }]
      const other = pairs[0].other;
      if (pairs.some((p) => p.other !== other)) { this.kit.gap('model', `explore ${ex.name}: join ${j.$name} links to several views`); continue; }
      let oc; let jc;
      if (pairs.length === 1) { oc = pairs[0].otherCol; jc = pairs[0].joinCol; }
      else {
        const key = (al, cs) => this.kit.addCalcColumn(al.table, { name: `${j.$name} key`, dax: cs.map((c) => daxCol(al.table, c)).join(' & "|" & '), dataType: 'string', hidden: true });
        oc = key(other, pairs.map((p) => p.otherCol)); jc = key(a, pairs.map((p) => p.joinCol));
        this.warn(`explore ${ex.name}: join ${j.$name} on ${pairs.length} columns -> hidden composite key columns (a NULL part matches an empty one)`);
      }
      const note = `explore ${ex.name}`;
      if (rel === 'many_to_one') this.kit.addRelationship({ from: [other.table, oc], to: [a.table, jc], note });
      else if (rel === 'one_to_many') { this.kit.addRelationship({ from: [a.table, jc], to: [other.table, oc], bothDirections: true, note }); this.warn(`explore ${ex.name}: one_to_many join ${j.$name} -> bidirectional relationship (Looker filters across the join both ways)`); }
      else this.kit.addRelationship({ from: [other.table, oc], to: [a.table, jc], oneToOne: true, note });
    }
  }

  joinPairs(ex, j, a) {
    if (j.foreign_key) {
      const fk = String(j.foreign_key);
      const [ov, of] = fk.includes('.') ? fk.split('.') : [ex.base.name, fk];
      const other = ex.aliases.get(ov);
      const pk = [...a.view.fields.values()].find((f) => yes(f.primary_key));
      if (!other || !pk) throw new TranslationGap('foreign_key join needs the joined view\'s primary_key');
      return [{ other, otherCol: this.colOf(other, of), joinCol: this.colOf(a, pk.$name) }];
    }
    if (!j.sql_on) throw new TranslationGap('no sql_on / foreign_key');
    const conds = j.sql_on.split(/\s+AND\s+/i);
    return conds.map((c) => {
      const m = /^\s*\(?\s*\$\{([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\}\s*=\s*\$\{([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\}\s*\)?\s*$/.exec(c);
      if (!m) throw new TranslationGap(`sql_on '${c.trim()}' is not a field = field equality`);
      let [, v1, f1, v2, f2] = m;
      if (v1 === j.$name) [v1, f1, v2, f2] = [v2, f2, v1, f1];
      if (v2 !== j.$name) throw new TranslationGap(`sql_on '${c.trim()}' does not reference ${j.$name}`);
      const other = ex.aliases.get(v1);
      if (!other) throw new TranslationGap(`sql_on references ${v1}, which is not in the explore`);
      return { other, otherCol: this.colOf(other, f1), joinCol: this.colOf(a, f2) };
    });
  }

  colOf(a, field) {
    const b = a.fields.get(field);
    if (!b || b.kind !== 'column') throw new TranslationGap(`${a.name}.${field} is not a converted dimension`);
    return b.column;
  }

  // ---------------------------------------------------------------- measures
  ctxFor(a, mode, explore) {
    return {
      mode, home: a.table, dialect: a.dialect,
      warn: (w) => this.warn(w),
      reaches: (x, y) => this.kit.reaches(x, y),
      pickHome: (ts) => (ts.includes(a.table) ? a.table : ts.find((t) => !ts.some((u) => u !== t && this.kit.reaches(u, t))) || ts[0]),
      resolve: (n, sc) => this.resolveRef(a, n, sc, explore),
    };
  }

  resolveRef(a, n, sc, explore) {
    let ref;
    if (n.t === 'ref') ref = n.name;
    else if (n.t === 'col' && n.of.t === 'ref' && n.of.name === 'TABLE') {
      // ${TABLE}.COL inside a measure -> hidden physical column on demand
      return this.physicalColumn(a, n.name, n.quoted);
    } else return null;
    if (ref === 'TABLE') return null;
    const parts = ref.split('.');
    let target = a; let f = parts[0];
    if (parts.length === 2) {
      f = parts[1];
      if (parts[0] !== a.name && parts[0] !== a.viewName) {
        target = explore?.aliases.get(parts[0]) || [...this.aliases.values()].find((x) => x.name === parts[0]);
        if (!target) return null;
      }
    }
    const fld = this.lookup(target, f);
    if (!fld) return null;
    if (fld.kind === 'measure') {
      if (sc?.probe) return { kind: 'measure', measure: '?' };
      const m = this.measure(target, f, explore);
      if (!m) throw new TranslationGap(`measure ${target.name}.${f} did not convert`);
      return { kind: 'measure', measure: m };
    }
    const b = target.fields.get(f);
    if (b?.kind === 'column') return { kind: 'column', table: b.table, column: b.column, type: b.type === 'double' ? 'num' : b.type === 'dateTime' ? 'date' : 'str' };
    return null;
  }

  physicalColumn(a, col, quoted) {
    const p = quoted ? col : phys(col, a.dialect);
    const name = a.phys?.get(p);
    if (!name) throw new TranslationGap(`\${TABLE}.${col} is not available as a column`);
    return { kind: 'column', table: a.table, column: name, type: 'num' };
  }

  // measure name for (alias, field) in an explore context (null = the alias's own context)
  measure(a, fname, explore) {
    const ctxBase = explore && explore.base !== a && !a.bakedBase ? explore.base : null;
    const key = `${a.key}::${fname}::${ctxBase?.key || ''}`;
    if (a.measures.has(key)) return a.measures.get(key);
    a.measures.set(key, null); // cycle guard
    const f = a.view.fields.get(fname);
    let name = null;
    const label = f.label || humanize(f.$name);
    try {
      let dax = this.measureDax(a, f, explore);
      const base = ctxBase || (a.bakedBase ? this.aliases.get(a.bakedBase) : null);
      if (base && base !== a) dax = `CALCULATE(${dax}, ${daxTable(base.table)})`;
      const taken = (n) => this.kit.measureNames.has(n.toLowerCase());
      const mname = ctxBase ? `${label} (${explore.label})` : taken(label) ? `${label} (${a.label})` : label;
      name = this.kit.addMeasure(a.table, { name: mname, dax, format: fmtOf(f), description: f.description, hidden: yes(f.hidden) || !!ctxBase, source: f.sql || `type: ${f.type || 'count'}` });
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      if (!ctxBase) name = this.kit.addPlaceholder(a.table, { name: label, source: f.sql || `type: ${f.type}`, reason: `${a.label}.${fname}: ${e.message}`, format: fmtOf(f) });
    }
    a.measures.set(key, name);
    return name;
  }

  measureDax(a, f, explore) {
    const type = measureType(f);
    if (LIQUID.test(f.sql || '')) throw new TranslationGap('uses Liquid templating / parameters');
    if (a.badMeasures?.has(f.$name)) throw new TranslationGap(a.badMeasures.get(f.$name));
    const T = daxTable(a.table);
    const col = () => {
      if (!f.sql) return daxCol(a.table, a.cols.get(f.$name) || f.$name);
      const c = a.measureCol?.[f.$name];
      if (c) return daxCol(a.table, a.cols.get(c));
      return null;
    };
    const wrapFilters = (core) => {
      const conds = this.measureFilters(a, f);
      return conds.length ? `CALCULATE(${core}, ${conds.map((c) => `KEEPFILTERS(${c})`).join(', ')})` : core;
    };
    const viaIter = (fnX) => {
      // measure sql reading other views: SUMX(home, row expression with RELATED)
      const ast = parseSql(f.sql, { refs: [REF] });
      return toDax({ t: 'call', fn: fnX, args: [ast], distinct: type === 'count_distinct' }, this.ctxFor(a, 'measure', explore)).dax;
    };
    const AGG = { sum: 'SUM', average: 'AVERAGE', min: 'MIN', max: 'MAX', median: 'MEDIAN', count_distinct: 'DISTINCTCOUNTNOBLANK' };
    const SQLAGG = { sum: 'SUM', average: 'AVG', min: 'MIN', max: 'MAX', median: 'MEDIAN', count_distinct: 'COUNT' };
    switch (type) {
      case 'count':
        if (f.sql) throw new TranslationGap('count measure with sql: (counts distinct values of an expression) — use count_distinct');
        return wrapFilters(`COUNTROWS(${T})`);
      case 'sum': case 'average': case 'min': case 'max': case 'median': case 'count_distinct': {
        if (f.sql_distinct_key) throw new TranslationGap('sql_distinct_key (symmetric aggregate over a custom key)');
        const c = col();
        if (c) return wrapFilters(`${AGG[type]}(${c})`);
        if (a.crossMeasures?.has(f.$name)) return wrapFilters(viaIter(SQLAGG[type]));
        throw new TranslationGap('measure value did not convert');
      }
      case 'sum_distinct': case 'average_distinct': {
        // symmetric aggregate: one value per distinct key -> iterate the distinct
        // keys and take the (constant) value of each
        const keyRef = /^\s*\$\{(?:TABLE\.)?([A-Za-z0-9_]+)\}\s*$/.exec(f.sql_distinct_key || '') || /^\s*\$\{[A-Za-z0-9_]+\.([A-Za-z0-9_]+)\}\s*$/.exec(f.sql_distinct_key || '');
        const key = keyRef && a.cols.get(keyRef[1]) ? daxCol(a.table, a.cols.get(keyRef[1])) : null;
        if (!key) throw new TranslationGap(`${type}: sql_distinct_key must be a plain column of this view`);
        const c = col();
        // value of each key: a column of this view, or a row expression reading a
        // joined view (RELATED) evaluated over the key's rows
        const per = c ? `MAX(${c})` : `MAXX(${T}, ${toDax(parseSql(f.sql, { refs: [REF] }), this.ctxFor(a, 'row', null)).dax})`;
        return wrapFilters(`${type === 'sum_distinct' ? 'SUMX' : 'AVERAGEX'}(VALUES(${key}), CALCULATE(${per}))`);
      }
      case 'number': case 'string': case 'date': case 'yesno': {
        if (!f.sql) throw new TranslationGap(`type: ${type} without sql`);
        const ast = parseSql(f.sql, { refs: [REF] });
        let { dax } = toDax(ast, this.ctxFor(a, 'measure', explore));
        if (type === 'yesno') dax = `IF(${dax}, "Yes", "No")`;
        if (f.filters) throw new TranslationGap(`filters: on a type: ${type} measure`);
        return dax;
      }
      case 'percent_of_total': {
        const m = /^\s*\$\{([A-Za-z0-9_.]+)\}\s*$/.exec(f.sql || '');
        if (!m) throw new TranslationGap('percent_of_total over an expression');
        const b = this.resolveRef(a, { t: 'ref', name: m[1] }, {}, explore);
        if (b?.kind !== 'measure') throw new TranslationGap('percent_of_total needs a measure');
        this.warn(`${a.label}.${f.$name}: percent_of_total -> DIVIDE([m], CALCULATE([m], ALLSELECTED())) — Looker computes it over the result rows (row limit included)`);
        return `DIVIDE(${daxMeasure(b.measure)}, CALCULATE(${daxMeasure(b.measure)}, ALLSELECTED()))`;
      }
      case 'running_total': case 'percent_of_previous': throw new TranslationGap(`${type} (table calculation over the result rows) — add a visual calculation in Power BI`);
      case 'list': {
        const ref = /^\s*\$?\{?([A-Za-z0-9_.]+)\}?\s*$/.exec(f.list_field || '');
        const b = ref ? this.resolveRef(a, { t: 'ref', name: ref[1] }, {}, explore) : null;
        if (b?.kind !== 'column') throw new TranslationGap('list measure: list_field is not a converted dimension');
        const c = daxCol(b.table, b.column);
        this.warn(`${a.label}.${f.$name}: list -> CONCATENATEX(VALUES(), ", ") sorted ascending — Looker's list order follows the query`);
        return wrapFilters(`CONCATENATEX(VALUES(${c}), ${c}, ", ", ${c}, ASC)`);
      }
      case 'percentile': case 'percentile_distinct': {
        const c = col();
        const p = Number(f.percentile);
        if (!c || Number.isNaN(p)) throw new TranslationGap(`${type}: needs a plain column and a numeric percentile`);
        this.warn(`${a.label}.${f.$name}: percentile -> PERCENTILEX.INC (inclusive interpolation); the warehouse's PERCENTILE_CONT/APPROX definition may differ slightly`);
        return wrapFilters(`PERCENTILEX.INC(${T}, ${c}, ${p / 100})`);
      }
      default: throw new TranslationGap(`measure type ${type}`);
    }
  }

  measureFilters(a, f) {
    const list = [].concat(f.filters || []).flatMap((x) => (Array.isArray(x) ? x : [x]));
    const out = [];
    for (const item of list) {
      for (const [k, v] of Object.entries(item)) {
        const [vn, fn] = k.includes('.') ? k.split('.') : [a.name, k];
        const target = vn === a.name || vn === a.viewName ? a : [...this.aliases.values()].find((x) => x.name === vn);
        const b = target?.fields.get(fn);
        if (b?.kind !== 'column') throw new TranslationGap(`measure filter on ${k}: field not converted`);
        const p = parseLookerFilter(v, b.lookerType === 'number' ? 'number' : b.lookerType === 'yesno' ? 'yesno' : b.type === 'dateTime' ? 'date' : 'string');
        const dax = predicate(b, p);
        if (dax === undefined) throw new TranslationGap(`measure filter ${k}: "${v}" not supported`);
        if (dax) out.push(dax);
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- dashboards
  exploreOf(el) {
    const keys = [...this.explores.keys()];
    return this.explores.get(`${el.model}::${el.explore}`) || this.explores.get(keys.find((k) => k.endsWith(`::${el.explore}`)));
  }

  fieldBinding(ex, ref, dyn) {
    const d = dyn.find((x) => x.measure === ref || x.dimension === ref || x.table_calculation === ref);
    if (d) {
      if (d.table_calculation) throw new TranslationGap(`table calculation ${d.label || ref} (${d.expression || ''}) — add a visual calculation in Power BI`);
      if (d.dimension) throw new TranslationGap(`custom dimension ${d.label || ref} (${d.expression || ''})`);
      if (d.based_on) {
        const b = this.fieldBinding(ex, d.based_on, []);
        if (b.kind !== 'column') throw new TranslationGap(`custom measure ${ref}: based_on is not a dimension`);
        const agg = { sum: 'sum', average: 'avg', count_distinct: 'countd', min: 'min', max: 'max', median: 'median', count: 'count' }[d.type];
        if (!agg) throw new TranslationGap(`custom measure type ${d.type}`);
        if (d.filter_expression || d.filters) throw new TranslationGap(`custom measure ${ref} with filters`);
        const m = this.kit.aggMeasure(b.table, b.column, agg, { name: d.label || humanize(ref), format: FMT_NAME[d.value_format_name] });
        return { kind: 'measure', table: b.table, measure: m, label: d.label || humanize(ref), sourceField: ref };
      }
      throw new TranslationGap(`dynamic field ${ref}`);
    }
    const [al, fn] = String(ref).split('.');
    const a = ex.aliases.get(al);
    if (!a || !fn) throw new TranslationGap(`field ${ref} is not in explore ${ex.name}`);
    const fld = this.lookup(a, fn);
    if (!fld) throw new TranslationGap(`unknown field ${ref}`);
    if (fld.kind === 'measure') {
      const m = this.measure(a, fn, ex);
      if (!m) throw new TranslationGap(`measure ${ref} did not convert`);
      return { kind: 'measure', table: a.table, measure: m, label: `${a.label} ${fld.label || humanize(fn)}`, sourceField: ref };
    }
    let b = a.fields.get(fn);
    if (!b && fld.kind === 'dimension_group') b = ['date', 'time', 'raw', ...this.timeframes(fld)].map((tf) => a.fields.get(`${fn}_${tf}`)).find(Boolean);
    if (b?.kind !== 'column') throw new TranslationGap(`${ref} did not convert`);
    return { kind: 'column', table: b.table, column: b.column, label: b.caption, sourceField: ref, derivation: b.derivation, lookerType: b.lookerType, type: b.type };
  }

  elementFilters(ex, el, title, pageName) {
    const out = [];
    for (const [ref, expr] of Object.entries(el.filters || {})) {
      let b;
      try { b = this.fieldBinding(ex, ref, el.dynamicFields || []); } catch (e) { this.kit.gap('visual', `filter ${ref}: ${e.message}`, { page: pageName, title }); continue; }
      if (b.kind !== 'column') { this.kit.gap('visual', `filter on measure ${ref} = "${expr}" not converted (add a visual-level measure filter)`, { page: pageName, title }); continue; }
      const f = toVisualFilter(b, expr);
      if (f === undefined) this.kit.gap('visual', `filter ${ref}: "${expr}" not converted (relative dates / wildcards / advanced matches)`, { page: pageName, title, formula: String(expr) });
      else if (f) out.push(f);
    }
    return out;
  }

  dashboard(d) {
    const page = this.kit.page(d.title || 'Dashboard', { id: hid('page', d.id || d.title) });
    const els = d.elements || [];
    // dashboard filters -> slicers along the top
    const slicers = [];
    for (const f of d.filters || []) {
      const listeners = els.filter((e) => e.listen && e.listen[f.name]);
      const fieldRef = f.field || (listeners[0] && listeners[0].listen[f.name]);
      const ex = (f.explore && this.exploreOf(f)) || (listeners[0] && this.exploreOf(listeners[0]));
      if (!fieldRef || !ex) { this.kit.gap('visual', `dashboard filter '${f.title}' has no field`, { page: page.name }); continue; }
      let b;
      try { b = this.fieldBinding(ex, fieldRef, []); } catch (e) { this.kit.gap('visual', `dashboard filter '${f.title}': ${e.message}`, { page: page.name }); continue; }
      if (b.kind !== 'column') continue;
      slicers.push({ f, b: { ...b, label: f.title } });
      const deaf = els.filter((e) => e.type !== 'text' && e.type !== 'button' && !e.listen?.[f.name]);
      if (deaf.length) this.warn(`${page.name}: filter '${f.title}' does not apply to ${deaf.map((e) => `'${e.title || e.name}'`).join(', ')} in Looker; a Power BI slicer filters every visual on the page — turn those interactions off (Format -> Edit interactions)`);
      if (f.defaultValue !== undefined && f.defaultValue !== null && f.defaultValue !== '') this.warn(`${page.name}: filter '${f.title}' default "${f.defaultValue}" — set the slicer to it after the first refresh (parity applies it)`);
    }
    const sh = slicers.length ? 70 : 0;
    const per = Math.min(4, Math.max(1, slicers.length));
    slicers.forEach(({ b }, k) => {
      const w = Math.floor(1272 / per);
      this.kit.visual(page, { kind: 'slicer', title: b.label, category: [b], dropdown: true, position: { x: 4 + (k % per) * w, y: 4 + Math.floor(k / per) * sh, width: w - 8, height: sh - 8 } });
    });
    const top = Math.ceil(slicers.length / per) * sh;
    for (const el of els) {
      const title = el.title || el.name || '';
      const pos = el.layout && el.layout.width ? PbiKit.grid({ row: el.layout.row || 0, col: el.layout.col || 0, width: el.layout.width, height: el.layout.height || 6 }, { cols: 24, rowH: 40 }) : null;
      if (pos) pos.y += top;
      if (el.type === 'text' || el.type === 'button') {
        if (el.type === 'button') { this.warn(`${page.name}: button '${title}' skipped`); continue; }
        const text = [el.titleText, el.subtitleText, stripHtml(el.bodyText)].filter(Boolean).join('\n');
        this.kit.visual(page, { kind: 'text', title, text: text || title, position: pos });
        continue;
      }
      if (el.mergedQueries) { this.kit.gap('visual', 'merged-results tile not converted (merge the queries in the model instead)', { page: page.name, title }); continue; }
      const ex = this.exploreOf(el);
      if (!ex) { this.kit.gap('visual', `explore ${el.model}::${el.explore} not found in the LookML`, { page: page.name, title }); continue; }
      const vis = VIS[el.type] || { kind: 'table', warn: `${el.type} -> table` };
      if (vis.warn) this.warn(`${page.name} / ${title}: ${vis.warn}`);
      const dims = []; const meas = []; const piv = [];
      for (const ref of el.fields || []) {
        try {
          const b = this.fieldBinding(ex, ref, el.dynamicFields || []);
          if (b.kind === 'measure') meas.push(b);
          else if ((el.pivots || []).includes(ref)) piv.push(b);
          else dims.push(b);
        } catch (e) {
          if (!(e instanceof TranslationGap)) throw e;
          this.kit.gap('visual', `${ref}: ${e.message}`, { page: page.name, title });
        }
      }
      for (const ref of el.pivots || []) if (!(el.fields || []).includes(ref)) {
        try { piv.push(this.fieldBinding(ex, ref, el.dynamicFields || [])); } catch (e) { this.kit.gap('visual', `pivot ${ref}: ${e.message}`, { page: page.name, title }); }
      }
      let kind = vis.kind;
      if (kind === 'table' && piv.length) kind = 'matrix';
      if (kind === 'card' && meas.length > 1) this.warn(`${page.name} / ${title}: single value with ${meas.length} measures -> first measure only (comparison dropped)`);
      if (['column', 'bar', 'line', 'area', 'pie', 'donut', 'funnel', 'waterfall'].includes(kind) && dims.length > 1 && !piv.length) this.warn(`${page.name} / ${title}: ${dims.length} dimensions on the axis -> category hierarchy; expand all levels (Looker shows them combined)`);
      const filters = this.elementFilters(ex, el, title, page.name);
      const parityFilters = [];
      for (const [fname, ref] of Object.entries(el.listen || {})) {
        const s = (d.filters || []).find((x) => x.name === fname);
        if (!s || s.defaultValue === undefined || s.defaultValue === null || s.defaultValue === '') continue;
        try { const b = this.fieldBinding(ex, ref, []); const vf = toVisualFilter(b, s.defaultValue); if (vf) parityFilters.push(vf); } catch { /* reported with the slicer */ }
      }
      if (el.limit && Number(el.limit) < 500 && kind !== 'card') this.warn(`${page.name} / ${title}: row limit ${el.limit} not applied (add a Top N filter if it cuts rows)`);
      const spec = { title, filters, parityFilters, sourceId: el.name, position: pos, kind };
      if (kind === 'card') spec.values = meas.slice(0, 1);
      else if (kind === 'matrix') { spec.rows = dims; spec.columns = piv; spec.values = meas; }
      else if (kind === 'table') { spec.category = dims; spec.values = meas; }
      else if (kind === 'scatter') { spec.details = dims; spec.x = meas.slice(0, 1); spec.y = meas.slice(1, 2); spec.size = meas.slice(2, 3); spec.series = piv; }
      else { spec.category = dims; spec.series = piv; spec.values = meas; spec.stacked = vis.stacked || el.stacking === 'normal'; spec.percent = el.stacking === 'percent'; }
      const v = this.kit.visual(page, spec);
      if (v) this.lookerQueries.set(v.id, { model: ex.model, view: ex.name, fields: (el.fields || []).filter((f) => !(el.dynamicFields || []).some((x) => x.table_calculation === f)), pivots: el.pivots || [], filters: { ...Object.fromEntries((d.filters || []).filter((s) => el.listen?.[s.name] && s.defaultValue).map((s) => [el.listen[s.name], s.defaultValue])), ...(el.filters || {}) }, dynamicFields: el.dynamicFields || [], limit: '5000' });
    }
  }

  result(name) {
    for (const p of this.pending || []) p();
    const res = this.kit.result(name, {
      views: new Set([...this.aliases.values()].map((a) => a.viewName)).size,
      explores: this.explores.size,
      dashboards: this.proj.dashboards.length,
    });
    for (const v of res.parityPlan) v.looker = this.lookerQueries.get(v.visualId);
    return res;
  }
}

class CrossView extends Error {}

// LookML measure without type: count when it has no sql, else string (an aggregate expression)
const measureType = (f) => String(f.type || (f.sql ? 'string' : 'count'));

// Looker filter expression -> kit visual filter ({ binding, include|exclude|range, dataType }) | null (no-op) | undefined (unsupported)
export function toVisualFilter(b, expr) {
  const type = b.lookerType === 'number' ? 'number' : b.lookerType === 'yesno' ? 'yesno' : b.type === 'dateTime' ? 'date' : 'string';
  if (type === 'date') {
    const s = String(expr).trim();
    const m = /^(\d{4}-\d{2}-\d{2}|\d{4}\/\d{2}\/\d{2})\s+to\s+(\d{4}-\d{2}-\d{2}|\d{4}\/\d{2}\/\d{2})$/i.exec(s);
    if (m) return { binding: b, range: { min: m[1].replace(/\//g, '-'), max: m[2].replace(/\//g, '-'), maxExclusive: true }, dataType: 'dateTime' };
    if (/^(\d{4}-\d{2}-\d{2})$/.test(s)) return { binding: b, include: [s], dataType: 'dateTime' };
    return undefined;
  }
  const p = parseLookerFilter(expr, type);
  if (!p) return undefined;
  if (p.all) return null;
  if (p.notNull) return { binding: b, notBlank: true };
  const dataType = type === 'number' ? 'double' : 'string';
  if (p.range) return { binding: b, range: p.range, dataType };
  const clean = (vs) => vs.filter((v) => v !== null);
  if (p.include) { if (p.include.includes(null)) return undefined; return { binding: b, include: clean(p.include).map(String), dataType }; }
  if (p.exclude) { if (p.exclude.includes(null)) return undefined; return { binding: b, exclude: clean(p.exclude).map(String), dataType }; }
  return undefined;
}

// parsed Looker filter -> DAX boolean on one column ('' = no-op, undefined = unsupported)
function predicate(b, p) {
  if (!p) return undefined;
  if (p.all) return '';
  const c = daxCol(b.table, b.column);
  const num = b.lookerType === 'number';
  const lit = (v) => (v === null ? 'BLANK()' : num ? String(Number(v)) : daxStr(v));
  if (p.notNull) return `NOT ISBLANK(${c})`;
  if (p.range) {
    const parts = [];
    if (p.range.min !== undefined) parts.push(`${c} ${p.range.minExclusive ? '>' : '>='} ${p.range.min}`);
    if (p.range.max !== undefined) parts.push(`${c} ${p.range.maxExclusive ? '<' : '<='} ${p.range.max}`);
    return `NOT ISBLANK(${c}) && ${parts.join(' && ')}`;
  }
  const vals = p.include || p.exclude;
  const hasNull = vals.includes(null);
  const nn = vals.filter((v) => v !== null);
  let d = nn.length ? `${c} IN {${nn.map(lit).join(', ')}}` : 'FALSE()';
  if (!hasNull) d = `NOT ISBLANK(${c}) && ${d}`;
  else d = `ISBLANK(${c}) || ${d}`;
  return p.exclude ? `NOT (${d})` : d;
}

function fmtOf(f) {
  if (f.value_format_name && FMT_NAME[f.value_format_name]) return FMT_NAME[f.value_format_name];
  if (f.value_format) return String(f.value_format).replace(/^"|"$/g, '').replace(/(^|[^\\])\$/g, '$1\\$').replace(/"/g, '');
  return undefined;
}

const sqlStr = (s) => `'${String(s ?? '').replace(/'/g, "''")}'`;
const mStr = (s) => `"${String(s).replace(/"/g, '""')}"`;
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stripHtml = (s) => (s ? String(s).replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim() : '');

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

// physical column / table name as the warehouse stores an unquoted identifier
function phys(s, dialect) {
  const t = String(s).trim();
  if (/^["`].*["`]$/.test(t)) return t.slice(1, -1);
  if (dialect === 'snowflake' || dialect === 'oracle') return t.toUpperCase();
  if (dialect === 'postgres' || dialect === 'redshift') return t.toLowerCase();
  return t;
}

function withSteps(expr, steps) {
  const lines = [...expr];
  const inAt = lines.lastIndexOf('in');
  const body = lines.slice(1, inAt);
  body[body.length - 1] = body[body.length - 1].replace(/,?$/, ',');
  const last = steps[steps.length - 1].split('=')[0].trim();
  return ['let', ...body, ...steps.map((s, k) => `    ${s}${k < steps.length - 1 ? ',' : ''}`), 'in', `    ${last}`];
}

// Looker values -> what the Power BI columns hold (month 2024-01 -> 2024-01-01, view.field -> caption)
export function normalizeLookerRows(rows, plan) {
  const byField = new Map([...plan.dimensions, ...plan.measures].filter((f) => f.sourceField).map((f) => [f.sourceField, f]));
  const derivOf = new Map(plan.dimensions.filter((d) => d.derivation).map((d) => [d.sourceCaption, d.derivation]));
  return rows.map((r) => {
    const o = {};
    for (const [k, v] of Object.entries(r)) {
      const f = byField.get(k);
      const key = f ? f.sourceCaption : k;
      let val = v && typeof v === 'object' && 'value' in v ? v.value : v;
      const d = f?.derivation || derivOf.get(key);
      if (d === 'month' && /^\d{4}-\d{2}$/.test(String(val))) val = `${val}-01`;
      o[key] = val;
    }
    return o;
  });
}

export async function convertLooker(inputs, opts = {}) {
  const proj = loadProject(inputs);
  const conv = new LookerConverter(proj, opts);
  conv.pm = await import('../../../../lib/powerbi/mquery.mjs');
  conv.build();
  const name = opts.name || proj.dashboards[0]?.title || proj.models[0]?.name || 'Looker Migration';
  return { ...conv.result(name), proj, conv };
}
