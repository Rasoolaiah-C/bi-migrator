// Domo (DataSets + Beast Modes + cards + pages) -> Power BI model + report.
//
// DataSets live inside Domo: each one must be landed (warehouse table or CSV) and mapped
// in sources.json (or found in a discovery dm-spec.json). Each DataSet becomes an
// import table; Beast Modes go through the shared SQL -> DAX translator (aggregate ones
// become measures, row-level ones calculated columns); cards become visuals with
// explicit aggregate measures; pages become report pages.

import fs from 'node:fs';
import path from 'node:path';
import { PbiKit, daxCol, hid } from '../../../../lib/powerbi/kit.mjs';
import { parseSql, toDax, TranslationGap } from '../../../../lib/powerbi/sqlexpr.mjs';

const REF = /^`([^`]+)`/;
const CHART = {
  badge_singlevalue: 'card', badge_vert_bar: 'column', badge_vert_stackedbar: 'column', badge_vert_100pct_stackedbar: 'column', badge_horiz_bar: 'bar', badge_horiz_stackedbar: 'bar',
  badge_line: 'line', badge_symbolline: 'line', badge_curvedline: 'line', badge_area: 'area', badge_stackedarea: 'area', badge_pie: 'pie', badge_donut: 'donut',
  badge_datagrid: 'table', badge_table: 'table', badge_pivot_table: 'matrix', badge_heatmap_table: 'matrix', badge_line_bar: 'combo', badge_vert_bar_line: 'combo',
  badge_treemap: 'treemap', badge_funnel: 'funnel', badge_waterfall: 'waterfall', badge_scatter: 'scatter', badge_bubble: 'scatter', badge_gauge: 'gauge', badge_filledgauge: 'gauge',
  badge_map: 'filledMap', badge_us_map: 'filledMap', badge_world_map: 'filledMap', table: 'table', column: 'column',
};
const AGG = { SUM: 'sum', AVG: 'avg', AVERAGE: 'avg', MIN: 'min', MAX: 'max', COUNT: 'count', UNIQUE: 'countd', COUNT_DISTINCT: 'countd', UNIQUE_COUNT: 'countd', MEDIAN: 'median' };
const LABEL = { sum: 'Sum of', avg: 'Average of', min: 'Min of', max: 'Max of', count: 'Count of', countd: 'Unique count of', median: 'Median of' };
const TYPE = { STRING: 'string', LONG: 'int64', DOUBLE: 'double', DECIMAL: 'double', DATE: 'dateTime', DATETIME: 'dateTime', BOOLEAN: 'boolean', numeric: 'double', string: 'string', date: 'dateTime' };
const GRAIN = {
  DAY: ['Day', (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c}))`], WEEK: ['Week', (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c})) - WEEKDAY(${c}, 1) + 1`],
  MONTH: ['Month', (c) => `DATE(YEAR(${c}), MONTH(${c}), 1)`], QUARTER: ['Quarter', (c) => `DATE(YEAR(${c}), (QUARTER(${c}) - 1) * 3 + 1, 1)`], YEAR: ['Year', (c) => `DATE(YEAR(${c}), 1, 1)`],
};

// ------------------------------------------------------------------ loading
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

// raw card definition (v3) -> simplified card
function fromDefinition(d, id) {
  const def = d.definition || d;
  const main = def.subscriptions?.main || {};
  const chartType = def.charts?.main?.chartType || d.chartType;
  const cols = (main.columns || []).map((c) => ({ column: c.column, aggregation: c.aggregation, alias: c.alias, mapping: c.mapping, distinct: c.distinct }));
  return {
    id: id ?? d.id, title: def.title || d.title, datasetId: d.datasetId || def.dataSourceId || d.dataSourceId, chartType,
    groupBy: (main.groupBy || []).map((g) => g.column || g), columns: cols, filters: (main.filters || []).map((f) => ({ column: f.column, values: f.values, operand: f.operand || f.operator })),
    dateGrain: main.dateGrain, dateRange: main.dateRangeFilter, limit: main.limit,
    summaryNumber: def.subscriptions?.big_number?.columns?.[0] && { ...def.subscriptions.big_number.columns[0], label: def.subscriptions.big_number.columns[0].alias },
    formulas: def.formulas || [], slicers: def.slicers || [],
  };
}

export function loadDomo(inputs) {
  const files = inputs.flatMap((p) => { const st = fs.statSync(p); return st.isDirectory() ? fs.readdirSync(p).map((f) => path.join(p, f)) : [p]; }).filter((f) => /\.json$/i.test(f));
  const out = { cards: [], pages: [], beastModes: [], datasets: new Map(), landed: new Map(), cardDataset: new Map(), cardLayout: new Map() };
  for (const f of files) {
    const j = readJson(f);
    if (!j) continue;
    const base = path.basename(f).toLowerCase();
    if (base === 'cards.json' && Array.isArray(j)) out.cards.push(...j.map((c) => (c.definition ? fromDefinition(c, c.id) : c)));
    else if (base === 'pages.json' && Array.isArray(j)) out.pages.push(...j);
    else if (base === 'beast-modes.json' && Array.isArray(j)) out.beastModes.push(...j);
    else if (base === 'datasets.json') for (const d of Array.isArray(j) ? j : [j]) out.datasets.set(String(d.id), d);
    else if (base === 'dm-spec.json') {
      for (const p of j.pages || []) for (const e of p.elements || []) if (e._datasetId && e.source?.path) out.landed.set(String(e._datasetId), { path: e.source.path });
    } else if (j.definition) out.cards.push(fromDefinition(j, j.id));
    else if (Array.isArray(j.cards) && (j.page || j.title)) {
      // stacks page (live): title, card ids, card -> DataSet, v4 layout
      const tpl = new Map((j.pageLayoutV4?.standard?.template || []).map((t) => [t.contentKey, t]));
      const layout = new Map((j.pageLayoutV4?.content || []).filter((c) => c.cardId).map((c) => [String(c.cardId), tpl.get(c.contentKey)]));
      out.pages.push({ id: j.id ?? j.page?.id, title: j.title || j.page?.title, cardIds: j.cards.map((c) => c.id), layoutWidth: j.pageLayoutV4?.standard?.width });
      for (const c of j.cards) {
        if (c.datasources?.[0]?.dataSourceId) out.cardDataset.set(String(c.id), c.datasources[0].dataSourceId);
        const l = layout.get(String(c.id)); if (l) out.cardLayout.set(String(c.id), { x: l.x, y: l.y, w: l.width, h: l.height, cols: j.pageLayoutV4.standard.width });
      }
    }
  }
  for (const c of out.cards) {
    if (!c.datasetId && out.cardDataset.has(String(c.id))) c.datasetId = out.cardDataset.get(String(c.id));
    const l = out.cardLayout.get(String(c.id));
    if (l && c.w === undefined) Object.assign(c, { x: l.x, y: l.y, w: l.w, h: l.h, gridCols: l.cols });
  }
  return out;
}

// ------------------------------------------------------------------ converter
// ---- Beast Mode SQL -> the shared parser's SQL ---------------------------------------
// Domo-only syntax rewritten before parsing:
//   OUTER(inner FIXED (BY a, b | ADD c | REMOVE c | () [FILTER NONE | ALLOW x | DENY x]))
//     -> DOMO_FIXED(inner, 'OUTER|MODE|FMODE|<n by cols>', byCols..., filterCols...)
//   DATE_ADD(d, INTERVAL n UNIT) / DATE_SUB -> DATEADD('UNIT', ±n, d)
//   APPROXIMATE_COUNT_DISTINCT -> APPROX_COUNT_DISTINCT, CURDATE() -> CURRENT_DATE()
const BEAST_AGG = /^(SUM|AVG|AVERAGE|MIN|MAX|COUNT|MEDIAN)$/i;
export function rewriteBeast(sql) {
  let s = String(sql);
  s = s.replace(/\bAPPROXIMATE_COUNT_DISTINCT\s*\(/gi, 'APPROX_COUNT_DISTINCT(').replace(/\bCURDATE\s*\(\s*\)/gi, 'CURRENT_DATE()');
  s = s.replace(/\b(DATE_ADD|DATE_SUB)\s*\(\s*([^,]+?)\s*,\s*INTERVAL\s+(-?\d+)\s+(\w+)\s*\)/gi, (_, fn, d, n, u) => `DATEADD('${u.toUpperCase()}', ${fn.toUpperCase() === 'DATE_SUB' ? -Number(n) : Number(n)}, ${d})`);
  for (let guard = 0; guard < 20; guard++) {
    const m = /\bFIXED\s*\(/i.exec(s);
    if (!m) break;
    const fixedStart = m.index;
    // the FIXED ( ... ) body
    let i = m.index + m[0].length; let depth = 1;
    while (i < s.length && depth) { if (s[i] === '(') depth++; else if (s[i] === ')') depth--; i++; }
    const body = s.slice(m.index + m[0].length, i - 1).trim(); const fixedEnd = i;
    // the argument before FIXED: walk back to the enclosing "(" or a top-level ","
    let j = fixedStart - 1; depth = 0;
    while (j >= 0) { const ch = s[j]; if (ch === ')') depth++; else if (ch === '(') { if (depth === 0) break; depth--; } else if (ch === ',' && depth === 0) break; j--; }
    const argStart = j + 1; const inner = s.slice(argStart, fixedStart).trim();
    // the enclosing aggregate call, when the FIXED expression is its only argument
    let outer = ''; let replStart = argStart; let replEnd = fixedEnd;
    if (s[j] === '(') {
      const fm = /([A-Za-z_]+)\s*$/.exec(s.slice(0, j));
      const rest = s.slice(fixedEnd); const close = /^\s*\)/.exec(rest);
      if (fm && BEAST_AGG.test(fm[1]) && close) { outer = fm[1].toUpperCase(); replStart = j - fm[0].length; replEnd = fixedEnd + close[0].length; }
    }
    // body: [BY|ADD|REMOVE cols] [FILTER NONE|ALLOW cols|DENY cols]
    const fb = /\bFILTER\s+(NONE|ALLOW|DENY)\b([\s\S]*)$/i.exec(body);
    const main = (fb ? body.slice(0, fb.index) : body).trim();
    const fmode = fb ? fb[1].toUpperCase() : 'DEFAULT';
    const cols = (txt) => (txt.match(/`[^`]+`|[A-Za-z_][A-Za-z0-9_ ]*/g) || []).map((x) => x.trim()).filter(Boolean);
    const mm = /^(BY|ADD|REMOVE)\b([\s\S]*)$/i.exec(main);
    const mode = mm ? mm[1].toUpperCase() : (main ? 'BY' : 'ALL');
    const byCols = cols(mm ? mm[2] : main); const fCols = fb ? cols(fb[2]) : [];
    const repl = `DOMO_FIXED(${inner}, '${outer}|${mode}|${fmode}|${byCols.length}'${byCols.concat(fCols).map((c) => `, ${c}`).join('')})`;
    s = s.slice(0, replStart) + repl + s.slice(replEnd);
  }
  return s;
}
const MYSQL_FMT = [['%Y', 'yyyy'], ['%y', 'yy'], ['%m', 'MM'], ['%c', 'M'], ['%d', 'dd'], ['%e', 'd'], ['%H', 'HH'], ['%k', 'H'], ['%h', 'hh'], ['%i', 'mm'], ['%s', 'ss'], ['%S', 'ss'], ['%M', 'MMMM'], ['%b', 'MMM'], ['%W', 'dddd'], ['%a', 'ddd'], ['%p', 'AM/PM'], ['%%', '%']];

  
export class DomoConverter {
  constructor(input, { sources = {}, dialect } = {}) {
    this.input = input;
    this.kit = new PbiKit('domo-to-powerbi');
    this.sources = sources;
    this.dialect = dialect || 'mysql';
    this.tables = new Map();
    this.beast = new Map(input.beastModes.map((b) => [b.name, b]));
    this.checks = new Map();
  }
  warn(m) { this.kit.warn(m); }

  // columns a dataset needs: schema, else every column the cards / beast modes read
  datasetColumns(id) {
    const ds = this.input.datasets.get(id);
    if (ds?.schema?.columns?.length) return ds.schema.columns.map((c) => ({ name: c.name, dataType: TYPE[c.type] || 'string' }));
    const used = new Map();
    const note = (c, t) => { if (c && !this.beast.has(c) && !used.has(c)) used.set(c, t); else if (c && t && used.get(c) === 'string') used.set(c, t); };
    for (const card of this.input.cards.filter((c) => String(c.datasetId) === id)) {
      for (const c of card.columns || []) note(c.column, c.aggregation && !/COUNT|UNIQUE/.test(c.aggregation) ? 'double' : 'string');
      for (const g of card.groupBy || []) note(g, 'string');
      for (const f of card.filters || []) note(f.column, 'string');
      if (card.summaryNumber?.column) note(card.summaryNumber.column, /COUNT|UNIQUE/.test(card.summaryNumber.aggregation || '') ? 'string' : 'double');
      if (card.dateGrain?.column) used.set(card.dateGrain.column, 'dateTime');
      for (const fm of card.formulas || []) for (const m of String(fm.formula).matchAll(/`([^`]+)`/g)) note(m[1], /SUM\(\s*`[^`]+`|AVG\(/i.test(fm.formula) ? 'double' : 'string');
    }
    const usedNames = new Set(this.input.cards.filter((c) => String(c.datasetId) === id).flatMap((c) => [...(c.columns || []).map((x) => x.column), c.summaryNumber?.column]));
    for (const b of this.input.beastModes.filter((x) => usedNames.has(x.name))) for (const m of String(b.sql).matchAll(/(SUM|AVG|MIN|MAX)?\(?\s*`([^`]+)`/gi)) note(m[2], m[1] ? 'double' : 'string');
    if (!ds) this.kit.gapOnce(`schema:${id}`, 'connection', `DataSet ${id}: no schema in the input (datasets.json from /v1/datasets/:id) — columns and types were inferred from how cards use them`);
    return [...used].map(([name, dataType]) => ({ name, dataType }));
  }

  table(id) {
    id = String(id);
    if (this.tables.has(id)) return this.tables.get(id);
    const ds = this.input.datasets.get(id);
    const map = this.sources[id] || this.sources[ds?.name] || this.sources['*'];
    const landed = this.input.landed.get(id);
    let conn = null; let rel = null;
    if (map?.csv || map?.folder) {
      conn = { class: 'textscan', filename: map.folder || path.dirname(map.csv) };
      rel = { kind: 'table', table: map.csv ? path.basename(map.csv) : `${ds?.name || id}.csv` };
    } else if (map?.class) {
      conn = { ...map };
      const p = map.table ? [map.dbname, map.schema, map.table] : landed?.path;
      if (!p) this.kit.gapOnce(`tbl:${id}`, 'connection', `DataSet ${ds?.name || id}: give its landed table ("table", "schema") in --sources`);
      rel = { kind: 'table', database: p?.[0] || map.dbname, schema: p?.[1] || map.schema, table: p?.[2] || ds?.name || id };
      if (!conn.server) { this.kit.gapOnce(`srv:${id}`, 'connection', `DataSet ${id}: no server in --sources`); conn.server = '<server>'; }
    } else this.kit.gapOnce(`land:${id}`, 'connection', `DataSet ${ds?.name || id} lives inside Domo — land it in your warehouse first (ETL/ELT tool, or export it to CSV) and map it in --sources`, { table: ds?.name || id });
    const cols = this.datasetColumns(id);
    const t = this.kit.addTable({ name: ds?.name || `DataSet ${id}`, conn, rel });
    const rec = { id, table: t.name, cols: new Map(), types: new Map() };
    for (const c of cols) { rec.cols.set(c.name, this.kit.addColumn(t.name, { name: c.name, dataType: c.dataType, sourceColumn: c.name })); rec.types.set(c.name, c.dataType); }
    if (conn && rel) {
      const pm = this.pm.partitionM(conn, rel, null, conn.class === 'textscan' ? cols.filter((c) => c.dataType !== 'string').map((c) => [c.name, { int64: 'Int64.Type', double: 'type number', dateTime: 'type datetime', boolean: 'type logical' }[c.dataType]]) : null);
      if (pm.ok) {
        const lines = [...pm.expression]; const body = lines.slice(1, lines.lastIndexOf('in')); const last = lines[lines.length - 1].trim();
        body[body.length - 1] = body[body.length - 1].replace(/,?$/, ',');
        t.m = ['let', ...body, `    Selected = Table.SelectColumns(${last}, {${cols.map((c) => `"${c.name.replace(/"/g, '""')}"`).join(', ')}})`, 'in', '    Selected'];
      }
    }
    this.tables.set(id, rec);
    return rec;
  }

  ctx(t, mode) {
    return {
      mode, home: t.table, dialect: this.dialect,
      warn: (w) => this.warn(w),
      resolve: (n) => {
        if (n.t !== 'ref') return null;
        const c = t.cols.get(n.name);
        if (c) return { kind: 'column', table: t.table, column: c, type: { double: 'num', int64: 'num', dateTime: 'date' }[t.types.get(n.name)] || 'str' };
        const b = this.beastFor(t, n.name);
        if (b?.kind === 'measure') return { kind: 'measure', measure: b.measure };
        if (b?.kind === 'column') return { kind: 'column', table: t.table, column: b.column, type: b.type };
        return null;
      },
      fns: {
        DATEDIFF: (n, sc, E) => (n.args.length === 2 ? (() => { const a = E.emit(n.args[0], sc); const b = E.emit(n.args[1], sc); return { d: `DATEDIFF(${b.d}, ${a.d}, DAY)`, ty: 'int', agg: a.agg || b.agg }; })() : null),
        DATE_FORMAT: (n, sc, E) => {
          const d = E.emit(n.args[0], sc); const raw = n.args[1]?.t === 'str' ? n.args[1].v : null;
          if (raw === null) throw new TranslationGap('DATE_FORMAT with a non-literal format');
          if (/%[jUuVvXxwDfT]/.test(raw)) throw new TranslationGap(`DATE_FORMAT token in '${raw}' has no FORMAT() equivalent`);
          let pat = raw; for (const [a, b] of MYSQL_FMT) pat = pat.split(a).join(b);
          return { d: `FORMAT(${d.d}, ${JSON.stringify(pat)})`, ty: 'str', agg: d.agg };
        },
        STR_TO_DATE: (n, sc, E) => { const v = E.emit(n.args[0], sc); E.warn(`STR_TO_DATE(..., '${n.args[1]?.v || ''}') -> DATEVALUE(): the parse follows the Power BI locale, not the pattern`); return { d: `DATEVALUE(${v.d})`, ty: 'date', agg: v.agg }; },
        WEEKDAY: (n, sc, E) => { const d = E.emit(n.args[0], sc); return { d: `WEEKDAY(${d.d}, 3)`, ty: 'int', agg: d.agg }; },   // MySQL: 0 = Monday
        LAST_DAY: (n, sc, E) => { const d = E.emit(n.args[0], sc); return { d: `EOMONTH(${d.d}, 0)`, ty: 'date', agg: d.agg }; },
        MONTHNAME: (n, sc, E) => { const d = E.emit(n.args[0], sc); return { d: `FORMAT(${d.d}, "MMMM")`, ty: 'str', agg: d.agg }; },
        DAYNAME: (n, sc, E) => { const d = E.emit(n.args[0], sc); return { d: `FORMAT(${d.d}, "dddd")`, ty: 'str', agg: d.agg }; },
        SUM: (n, sc, E) => { if (!n.distinct) return null; const c = E.emit(n.args[0], { ...sc, agg: true }); return { d: `SUMX(DISTINCT(${c.d}), ${c.d})`, ty: 'num', agg: true }; },
        AVG: (n, sc, E) => { if (!n.distinct) return null; const c = E.emit(n.args[0], { ...sc, agg: true }); return { d: `AVERAGEX(DISTINCT(${c.d}), ${c.d})`, ty: 'num', agg: true }; },
        DOMO_FIXED: (n, sc, E) => {
          // level-of-detail aggregate (see rewriteBeast): the inner aggregate at the FIXED grain
          const inner = E.emit(n.args[0], sc);
          if (!inner.agg) throw new TranslationGap('FIXED over a non-aggregated expression');
          const [outer, mode, fmode, kRaw] = String(n.args[1]?.v || '').split('|'); const k = Number(kRaw || 0);
          const col = (x) => E.emit(x, { ...sc, agg: true }).d;
          const by = n.args.slice(2, 2 + k).map(col); const fc = n.args.slice(2 + k).map(col);
          const T = `'${E.ctx?.home || (/'([^']+)'\[/.exec(inner.d) || [, t.table])[1]}'`;
          const V = (c) => `VALUES(${c})`;
          let d;
          if (mode === 'ADD') {
            const X = { SUM: 'SUMX', AVG: 'AVERAGEX', AVERAGE: 'AVERAGEX', MAX: 'MAXX', MIN: 'MINX', COUNT: 'COUNTX', MEDIAN: 'MEDIANX' }[outer] || 'SUMX';
            d = `${X}(SUMMARIZE(${T}, ${by.join(', ')}), CALCULATE(${inner.d}))`;
          } else if (mode === 'REMOVE') {
            d = `CALCULATE(${inner.d}, ${by.map((c) => `REMOVEFILTERS(${c})`).join(', ')})`;
          } else {
            // BY cols / FIXED (): the card's other groupings are released; filters flow unless FILTER says otherwise
            const base = fmode === 'NONE' || fmode === 'ALLOW' ? `ALL(${T})` : `ALLSELECTED(${T})`;
            const parts = [base, ...(fmode === 'ALLOW' ? fc.map(V) : []), ...(fmode === 'DENY' ? fc.map((c) => `REMOVEFILTERS(${c})`) : []), ...by.map(V)];
            d = `CALCULATE(${inner.d}, ${parts.join(', ')})`;
          }
          E.warn(`FIXED (${mode}${fmode !== 'DEFAULT' ? ` FILTER ${fmode}` : ''}) -> CALCULATE at that grain${mode === 'ADD' ? ` under ${outer || 'SUM'}X` : ''}; Domo's filter flow is approximated with ALLSELECTED / ALL`);
          return { d, ty: inner.ty, agg: true };
        },
      },
    };
  }


// Beast Mode by name -> measure / calculated column on the card's table
  beastFor(t, name, formulas = []) {
    const key = `${t.id}|${name}`;
    this.beastCache ||= new Map();
    if (this.beastCache.has(key)) return this.beastCache.get(key);
    const b = this.beast.get(name) || formulas.find((f) => f.name === name);
    if (!b) return null;
    this.beastCache.set(key, null);
    const sql = b.sql || b.formula;
    let out = null;
    try {
      const ast = parseSql(rewriteBeast(sql), { refs: [REF] });
      if (/\b(SUM|AVG|COUNT|MIN|MAX|MEDIAN|APPROX_COUNT_DISTINCT|APPROXIMATE_COUNT_DISTINCT)\s*\(/i.test(sql)) {
        const { dax } = toDax(ast, this.ctx(t, 'measure'));
        out = { kind: 'measure', measure: this.kit.addMeasure(t.table, { name: b.name, dax, source: sql }) };
      } else {
        const r = toDax(ast, this.ctx(t, 'row'));
        const dataType = r.type === 'str' ? 'string' : r.type === 'date' ? 'dateTime' : r.type === 'bool' ? 'boolean' : 'double';
        out = { kind: 'column', column: this.kit.addCalcColumn(t.table, { name: b.name, dax: r.dax, dataType }), type: r.type || 'num' };
        t.cols.set(b.name, out.column); t.types.set(b.name, dataType);
      }
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      out = { kind: 'measure', measure: this.kit.addPlaceholder(t.table, { name: b.name, source: sql, reason: `Beast Mode ${b.name}: ${e.message}` }) };
    }
    this.beastCache.set(key, out);
    return out;
  }

  measureOf(t, col, agg, alias, formulas) {
    const b = this.beastFor(t, col, formulas);
    if (b?.kind === 'measure') return { measure: b.measure, label: alias || col, src: { col, agg: 'beast' } };
    const a = AGG[String(agg || 'SUM').toUpperCase()] || 'sum';
    const c = t.cols.get(col);
    if (!c) return null;
    const base = alias || `${LABEL[a]} ${col}`;
    const m = this.kit.aggMeasure(t.table, c, a, { name: this.kit.measureNames.has(base.toLowerCase()) ? `${base} (${t.table})` : base });
    return { measure: m, label: alias || base, src: { col, agg: a } };
  }

  grainCol(t, col, grain) {
    const g = GRAIN[String(grain).toUpperCase()];
    if (!g) throw new TranslationGap(`date grain ${grain}`);
    const key = `${col}|${grain}`;
    t.grains ||= new Map();
    if (!t.grains.has(key)) { const c = daxCol(t.table, t.cols.get(col)); t.grains.set(key, this.kit.addCalcColumn(t.table, { name: `${col} (${g[0]})`, dax: `IF(ISBLANK(${c}), BLANK(), ${g[1](c)})`, dataType: 'dateTime' })); }
    return t.grains.get(key);
  }

  card(card, page, pos) {
    const title = card.title || '';
    const kind0 = CHART[card.chartType];
    if (card.chartType === 'image' || card.chartType === 'document' || card.chartType === 'badge_image') { this.warn(`${page.name}: ${card.chartType} card '${title}' skipped`); return; }
    if (card.chartType === 'badge_text' || card.chartType === 'text') { this.kit.visual(page, { kind: 'text', title, text: card.text || title, position: pos }); return; }
    if (!card.columns?.length && !card.summaryNumber) { this.kit.gap('visual', `card '${title}' has no query definition in the input (export /api/content/v3/cards/:id definitions)`, { page: page.name, title }); return; }
    if (!card.datasetId) { this.kit.gap('visual', `card '${title}': DataSet id unknown (export the page stacks, or add "datasetId" to the card)`, { page: page.name, title }); return; }
    const t = this.table(card.datasetId);
    const dims = []; const meas = []; const series = [];
    for (const c of card.columns || []) {
      const b = this.beast.get(c.column) || (card.formulas || []).find((f) => f.name === c.column);
      const isMeasure = c.aggregation || c.mapping === 'VALUE' || c.mapping === 'Y' || (b && /\b(SUM|AVG|COUNT|MIN|MAX)\s*\(/i.test(b.sql || b.formula));
      if (isMeasure) { const m = this.measureOf(t, c.column, c.aggregation, c.alias, card.formulas); if (m) meas.push({ kind: 'measure', table: t.table, measure: m.measure, label: m.label, src: { ...m.src, as: m.label } }); else this.kit.gap('visual', `column ${c.column} not in the DataSet`, { page: page.name, title }); continue; }
      if (b) this.beastFor(t, c.column, card.formulas);
      let col = t.cols.get(c.column);
      if (!col) { this.kit.gap('visual', `column ${c.column} not in the DataSet`, { page: page.name, title }); continue; }
      let derivation;
      if (card.dateGrain?.column === c.column) { try { col = this.grainCol(t, c.column, card.dateGrain.dateTimeElement); derivation = String(card.dateGrain.dateTimeElement).toLowerCase(); } catch (e) { this.kit.gap('visual', e.message, { page: page.name, title }); } }
      const d = { kind: 'column', table: t.table, column: col, label: c.alias || c.column, derivation, src: c.column };
      (c.mapping === 'SERIES' ? series : dims).push(d);
    }
    if (card.dateRange?.dateTimeRange && card.dateRange.dateTimeRange.dateTimeRangeType !== 'ALL') this.kit.gap('visual', `date range filter ${card.dateRange.dateTimeRange.dateTimeRangeType} not converted (add a relative date filter)`, { page: page.name, title });
    const filters = [];
    for (const f of card.filters || []) {
      const c = t.cols.get(f.column);
      const op = String(f.operand || 'IN').toUpperCase();
      if (!c || !['IN', 'NOT_IN', 'EQUALS', 'NOT_EQUALS'].includes(op)) { this.kit.gap('visual', `filter ${f.column} ${op} ${JSON.stringify(f.values)} not converted`, { page: page.name, title }); continue; }
      // Domo runs card filters as SQL: NOT IN / <> also drop NULL rows
      filters.push({ binding: { kind: 'column', table: t.table, column: c }, [/NOT/.test(op) ? 'exclude' : 'include']: (f.values || []).map(String), excludeBlank: /NOT/.test(op), dataType: t.types.get(f.column) });
    }
    if (card.limit && card.limit < 1000 && kind0 !== 'card') this.warn(`${title}: row limit ${card.limit} not applied (add a Top N filter)`);
    let kind = kind0 || 'table';
    if (!kind0) this.warn(`${title}: chart type ${card.chartType} -> table`);
    if (kind === 'filledMap') this.warn(`${title}: map -> filled map (set the location column's Data category)`);
    const spec = { title, kind, filters, position: pos, sourceId: String(card.id) };
    if (kind === 'card' || kind === 'gauge') spec.values = meas.length ? meas.slice(0, 1) : [];
    else if (kind === 'table') { spec.category = [...dims, ...series]; spec.values = meas; }
    else if (kind === 'matrix') { spec.rows = dims; spec.columns = series; spec.values = meas; }
    else if (kind === 'scatter') { spec.details = dims; spec.x = meas.slice(0, 1); spec.y = meas.slice(1, 2); }
    else if (kind === 'combo') { spec.category = dims; spec.y = meas.slice(0, 1); spec.y2 = meas.slice(1); spec.values = meas; }
    else { spec.category = dims; spec.series = series; spec.values = meas; spec.stacked = /stacked/.test(card.chartType); spec.percent = /100pct/.test(card.chartType); }
    if (kind === 'card' && !meas.length && card.summaryNumber) {
      const s = card.summaryNumber; const m = this.measureOf(t, s.column, s.aggregation, s.label, card.formulas);
      if (m) spec.values = [{ kind: 'measure', table: t.table, measure: m.measure, label: m.label, src: { ...m.src, as: m.label } }];
    }
    const v = this.kit.visual(page, spec);
    const vals = spec.values || [];
    if (v) {
      const check = { dataset: t.id, card: card.id, dims: [...dims, ...series].map((d) => ({ col: d.src, as: d.label, grain: d.derivation })), measures: vals.map((m) => m.src) };
      check.sql = this.sqlFor(check, card);
      this.checks.set(v.id, check);
    }
    // summary number on a chart -> its own card
    if (kind !== 'card' && card.summaryNumber?.column) {
      const s = card.summaryNumber; const m = this.measureOf(t, s.column, s.aggregation, s.label, card.formulas);
      if (m) this.kit.visual(page, { kind: 'card', title: s.label || `${title} total`, values: [{ kind: 'measure', table: t.table, measure: m.measure, label: m.label }], filters, sourceId: `${card.id}-summary` });
    }
    for (const s of card.slicers || []) {
      const c = t.cols.get(s.column);
      if (c && !page.visuals.some((x) => x.visualType === 'slicer' && x.title === (s.name || s.column))) this.kit.visual(page, { kind: 'slicer', title: s.name || s.column, category: [{ kind: 'column', table: t.table, column: c, label: s.name }], dropdown: true });
    }
  }

  // the Domo-side query for live parity (DataSet SQL API; the DataSet is `table`)
  sqlFor(check, card) {
    const q = (c) => `\`${c}\``;
    const expr = (c) => { const b = this.beast.get(c) || (card.formulas || []).find((f) => f.name === c); return b ? `(${b.sql || b.formula})` : q(c); };
    const G = { day: '%Y-%m-%d', month: '%Y-%m-01', year: '%Y-01-01' };
    const dims = check.dims.map((d) => (d.grain && G[d.grain] ? `DATE_FORMAT(${expr(d.col)}, '${G[d.grain]}')` : expr(d.col)));
    const F = { sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX', count: 'COUNT', countd: 'COUNT(DISTINCT', median: 'MEDIAN' };
    const meas = check.measures.map((m) => (m.agg === 'beast' ? expr(m.col) : m.agg === 'countd' ? `COUNT(DISTINCT ${expr(m.col)})` : `${F[m.agg] || 'SUM'}(${expr(m.col)})`));
    const where = (card.filters || []).map((f) => `${q(f.column)} ${/NOT/i.test(f.operand || '') ? 'NOT IN' : 'IN'} (${(f.values || []).map((v) => `'${String(v).replace(/'/g, "''")}'`).join(', ')})`);
    return `SELECT ${[...dims.map((d, k) => `${d} AS ${q(check.dims[k].as)}`), ...meas.map((m, k) => `${m} AS ${q(check.measures[k].as)}`)].join(', ')} FROM table${where.length ? ` WHERE ${where.join(' AND ')}` : ''}${dims.length ? ` GROUP BY ${dims.join(', ')}` : ''}`;
  }

  build() {
    const byId = new Map(this.input.cards.map((c) => [String(c.id), c]));
    const placed = new Set();
    const pages = this.input.pages.length ? this.input.pages : [{ id: 'cards', title: 'Cards', cardIds: [...byId.keys()] }];
    for (const p of pages) {
      const page = this.kit.page(p.title || p.name || String(p.id), { id: hid('page', p.id) });
      for (const id of p.cardIds || (p.cards || []).map((c) => c.id) || []) {
        const card = byId.get(String(id));
        if (!card) { this.kit.gap('visual', `card ${id} not in the export`, { page: page.name }); continue; }
        placed.add(String(id));
        const pos = card.w ? PbiKit.grid({ row: card.y || 0, col: card.x || 0, width: card.w, height: card.h || 30 }, card.gridCols ? { cols: card.gridCols, rowH: 20 } : { cols: 100, rowH: 8 }) : null;
        this.card(card, page, pos);
      }
    }
    const rest = [...byId.values()].filter((c) => !placed.has(String(c.id)));
    if (rest.length && this.input.pages.length) { const page = this.kit.page('Other cards', { id: hid('page', 'other') }); for (const c of rest) this.card(c, page, null); }
    return this;
  }

  result(name) {
    const res = this.kit.result(name, { cards: this.input.cards.length, dataSets: this.tables.size, beastModes: this.input.beastModes.length });
    for (const v of res.parityPlan) v.domo = this.checks.get(v.visualId);
    return res;
  }
}

export async function convertDomo(inputs, opts = {}) {
  const input = loadDomo(inputs.map((p) => path.resolve(p)));
  const conv = new DomoConverter(input, opts);
  conv.pm = await import('../../../../lib/powerbi/mquery.mjs');
  conv.build();
  const name = opts.name || input.pages[0]?.title || 'Domo Migration';
  return { ...conv.result(name), input, conv };
}
