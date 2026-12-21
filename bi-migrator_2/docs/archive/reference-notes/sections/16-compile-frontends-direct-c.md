# 16 Compiler direct frontends (C): sisense-direct, spotfire-direct, streamlit-direct, tableau-direct, thoughtspot-direct

## Scope

All paths relative to R = `bi-migrator_1/`. Every file below was read fully, line by line.

| path | bytes | lines | kind | status |
|---|---|---|---|---|
| `BIM_Agents/compile/frontends/sisense-direct/index.mjs` | 54397 | 730 | code | read fully |
| `BIM_Agents/compile/frontends/sisense-direct/jaql.mjs` | 27621 | 498 | code | read fully |
| `BIM_Agents/compile/frontends/sisense-direct/model.mjs` | 7415 | 102 | code | read fully |
| `BIM_Agents/compile/frontends/spotfire-direct/expr.mjs` | 10075 | 186 | code | read fully |
| `BIM_Agents/compile/frontends/spotfire-direct/index.mjs` | 42889 | 520 | code | read fully |
| `BIM_Agents/compile/frontends/spotfire-direct/lower.mjs` | 31592 | 464 | code | read fully |
| `BIM_Agents/compile/frontends/streamlit-direct/index.mjs` | 134566 | 1968 | code | read fully (in chunks) |
| `BIM_Agents/compile/frontends/streamlit-direct/lower.mjs` | 19907 | 289 | code | read fully |
| `BIM_Agents/compile/frontends/streamlit-direct/py.mjs` | 26199 | 480 | code | read fully |
| `BIM_Agents/compile/frontends/tableau-direct/calc.mjs` | 11711 | 254 | code | read fully |
| `BIM_Agents/compile/frontends/tableau-direct/index.mjs` | 38010 | 530 | code | read fully |
| `BIM_Agents/compile/frontends/tableau-direct/lower.mjs` | 47304 | 754 | code | read fully |
| `BIM_Agents/compile/frontends/tableau-direct/model.mjs` | 18431 | 294 | code | read fully |
| `BIM_Agents/compile/frontends/thoughtspot-direct/formula.mjs` | 19118 | 343 | code | read fully |
| `BIM_Agents/compile/frontends/thoughtspot-direct/index.mjs` | 74748 | 1088 | code | read fully |
| `BIM_Agents/compile/frontends/thoughtspot-direct/search.mjs` | 5723 | 109 | code | read fully |

16 files, ~570 KB. No two files are byte-identical (md5sum over all `frontends/*/*.mjs` found no duplicate hashes).
Small helpers are re-implemented (not shared) in several files: `slug(s)` and `hash(...p)` (sha1 → first 8 hex) exist in
sisense-direct/index.mjs, spotfire-direct/lower.mjs, tableau-direct/model.mjs, thoughtspot-direct/index.mjs,
streamlit-direct/index.mjs; each frontend also has its own copy of `reconcile(summary, extract)`.

## Overview

A "direct" frontend reads one BI tool's own export files and emits a neutral **bi-summary** (`summary_version: '1.0'`)
plus a `residue[]` list, without going through ATA's `<tool>-to-powerbi` converter. Each frontend exports one async
entry point with the common contract

```
<tool>DirectToSummary(input: string /*file or dir*/, opts) -> Promise<{ summary, residue }>
   opts (from compile.mjs feOpts): { sources, dataFolder, name, extract }   (+ dialect/entry/workbook where noted)
```

Invocation (outside slice) — `BIM_Agents/compile/compile.mjs`:

```
DIRECT = { tableau:{dir:'tableau-direct',fn:'tableauDirectToSummary'}, thoughtspot:{…'thoughtspotDirectToSummary'},
           streamlit:{…'streamlitDirectToSummary'}, sisense:{…'sisenseDirectToSummary'}, spotfire:{…'spotfireDirectToSummary'}, … }
hasDirect(tool) = DIRECT[tool] && exists(frontends/<dir>/index.mjs)
readSource(a, feOpts, report):
   --reader ata | no direct      -> FRONTENDS[tool] (ATA converter route)
   else import(`./frontends/${dir}/index.mjs`)[fn](path.resolve(a.app), feOpts)
        validateSummary(res.summary) (core/validate.mjs); !ok -> throw "summary checks failed: …"
        report.reader = { used:'direct' }
   catch: --reader direct -> rethrow; auto -> console.error('fallback: the direct X reader failed (…)') and ATA route,
          report.reader = { used:'ata', direct_failed: why }
feOpts = { sources: JSON(--sources), dataFolder: --data-folder, name: --name, extract: 01-read/source-extract.json }
then: summary.generated_by = {...}; resolveResidue(summary, fe.residue, {mode: --llm, …}) (core/fallback.mjs)
```

The Python side (`server/bim/pipeline/compiled.py`) spawns `node compile.mjs --from <tool> --to <target> --run <dir> …`
with no `--reader` flag, i.e. `auto`; `FRONTEND_SOURCES` includes `tb, ts, st, ss, sf` (tableau, thoughtspot, streamlit,
sisense, spotfire). Env `BIM_COMPILE` (default on) gates the whole compiled path.

Common architecture of every frontend in this slice:

```
 export files ──(ATA vendor parser, parsing only)──> tool objects ──(Reader / Lowering class in this slice)──> neutral summary
                                                                       │  expressions: tool parser -> tool AST -> N.* (core/neutral.mjs)
                                                                       │  anything with no exact neutral form -> throw Residue
                                                                       ▼
                                   summary.{tables, relationships, calculated_fields, metrics, parameters, filters, pages,
                                            interactions, parity_checks, gaps, open_questions, review_notes, data_sources}
                                   residue[] = [{ id, kind:'metric'|'calculated_field'|…, name, source_expression, reason }]
                                   reconcile(summary, extract): every 01-read extract item -> source_refs[] or a 'degraded' gap
```

Neutral AST nodes come from `core/neutral.mjs` `N` (`num,str,null,bool,ref,bin,not,neg,call,case,in,like,isnull,cast`);
`render()` turns an AST into the neutral formula string, `tidy()` strips one balanced outer paren, `english()` describes it,
`structureEnglish()` describes filters/grain/window, `refsIn()` lists refs, `pretty()` humanizes a field name.
Refs are `Table.Column` for fields and `metric:Name` for metrics, `param:Name` for parameters.

"Never approximated" is the shared rule: a construct with no exact neutral meaning throws `Residue(reason)`; the caller turns
it into an `unresolved` item (`formula: null`, `confidence: 'unresolved'`), a `gaps[]` entry (severity `degraded`), and a
`residue[]` record that `core/fallback.mjs` `resolveResidue` can hand to an LLM lane (`--llm claude`).
Confidence values used: `exact`, `interpreted` (semantics differ in a noted way; `notes` filled), `unresolved`.

## File-by-file

---------------------------------------------------------------------------------------------------------------------
### SISENSE-DIRECT
---------------------------------------------------------------------------------------------------------------------

### `BIM_Agents/compile/frontends/sisense-direct/index.mjs`

- **Purpose:** Sisense data-model exports (ElastiCube / live model, `.smodel` / `/api/v2/datamodel-exports/schema`) +
  dashboard exports (`.dash` / JSON with widget JAQL) → neutral bi-summary. Entry point and `Reader` class.
- **Accepted input:** `input` = file or directory. `EXPORT = /\.(json|dash|smodel)$/i`. `exportInputs(input)`: a file →
  `[input]`; a dir holding at least one matching file → `[input]`; else walks recursively and returns every dir containing a
  matching file; none → throws `sisense: no export files (/\.(json|dash|smodel)$/i) under <input>`. Then
  `loadSisense(paths)` (outside slice, `frontends/sisense/vendor/sisense.mjs`) JSON-parses each file (arrays flattened,
  unparsable files skipped); an object with `datasets` and `relations !== undefined` is a **model**, one with `widgets` or
  `layout.columns` is a **dashboard** → `{ models: [], dashboards: [] }`.
- **Entry:** `export async function sisenseDirectToSummary(input, { sources = {}, dialect, name: forcedName, extract } = {})`
  → `new Reader(data, {sources, dialect}).build()`; name = `forcedName || dashboards[0].title || models[0].title ||
  'Sisense Migration'`; returns `r.summary(name, absInput, extract)` = `{ summary, residue }`. `dialect` is stored on the
  Reader but **never used** (grep: only the constructor assignment).
- **Constants:**
  - `CHART` widget type/subtype → kind: `indicator/numeric|indicator/ticker→kpi`, `indicator/gauge→gauge`,
    `chart/column→column`, `chart/bar→bar`, `chart/line→line`, `chart/area→area`, `chart/pie→pie`, `chart/funnel→funnel`,
    `chart/scatter→scatter`, `chart/waterfall→waterfall`, `chart/boxplot→box`, `pivot|pivot2→pivot`,
    `tablewidget|tablewidgetagg→table`, `treemap|sunburst→treemap`, `map/area→map_filled`, `map/scatter→map_point`,
    `chart/polar→column`, `histogramwidget→histogram`, `richtexteditor→text`. For `w.type==='indicator'` the lookup key is the
    subtype.
  - `KIND_EN` kind → English label (used by `visualEnglish`).
  - Panels: `DIM_PANELS=['categories','x-axis','rows','geo','branches','items','group by','Category','point']`,
    `SERIES_PANELS=['break by','color','break by / color','columns']`,
    `VALUE_PANELS=['values','value','y-axis','size','secondary','min','max','measures']` (+ `'filters'` known).
  - `LEVEL` JAQL date level → `[label, type, astFn]`: `years→['Years','integer',YEAR(x)]`,
    `quarters→DATE_TRUNC('quarter',x)`, `months→DATE_TRUNC('month',x)`, `weeks→DATE_TRUNC('week',x)`,
    `days→DATE_TRUNC('day',x)` (type `date`), `hours→DATE_TRUNC('hour',x)` (type `timestamp`).
  - `AGG_LABEL` neutral agg → Sisense agg word (`COUNT_DISTINCT:'count'`, `COUNT:'dupcount'`, …). Re-exported with `AGG`
    (`export { AGG, AGG_LABEL }`); grep found **no consumer** of either re-export outside this file.
- **`class Reader`** (exported). State: `gaps, notes, residue, openQuestions, tables, calcFields, metrics, relationships,
  filters, pages, parity, dataSources, dsKey(Map), recs (table records), byOid (col oid → {rec,col}), metricNames,
  metricKey (dedupe key → name), buckets (date-bucket key → ref), tableNames, guessed (WeakSet of inferred-type cols)`.
  - `gap(item, text, severity='degraded', suggestion)` dedupes on (item, text). `note(t)` dedupes review notes.
  - `build()`: `model(m)` per model → gap `model` if none ("No ElastiCube / live data model…") → `relations(m)` per model →
    `customColumns(rec)` per table → `dashboard(d)` per dashboard (gap `report` cosmetic if none) → `finalizeTable(rec)`.
  - `uniqueTable(label)` appends ` (2)`, ` (3)` … case-insensitively.
  - `model(m)`: for each `m.datasets[].schema.tables[]`: record `{ sname, name, model: m.title||m.oid||'model',
    modelType: lower(ds.type||m.type), provider: lower(conn.provider), conn, table, columns, cols(Map lc name→col), custom[],
    schema (t.schemaName|ds.schemaName|params.Schema|schema, 'null' strings ignored), database (params.Database|database|ds.database),
    physTable: (t.id||sname) minus .csv/.xls/.xlsx, file: (FILE_PROVIDERS ⇒ params.files[0]|params.Server|`${sname}.csv`),
    sqlTable: t.type==='custom' || !!t.expression }`. Columns with `isCustom` or `expression` go to `rec.custom`; others →
    `addColumn` with `TYPE[c.type]` (model.mjs codes) else `timestamp` if the name matches `/date|time/i` else `text`; records
    `byOid`. Then `place(rec)`.
  - `addColumn(rec, {name, physical, type, hidden, english})`: role = `key` if name matches `/(^|\s|_)id$|key$/i`, else
    `date` for date/timestamp, `measure_base` for number, else `dimension` (note: `integer` → `dimension`).
  - `place(rec)` — where a table is read from. `pick = sources[sname] || sources[provider] || sources['*']`.
    1. Custom SQL table: live model with SQL → `physical={sql}` + note "Custom table … of a live model: its SQL is read as
       the warehouse's own SQL"; ElastiCube custom table → `physical={table: physTable}` + degraded gap "custom ElastiCube
       table … Rebuild it as a warehouse view named …".
    2. File provider (csv/excel/json): `pick.folder` → data source `{class:'textscan', filename: folder}` and
       `physical.load=[{kind:'file', data_source, relation:{kind:'table', table: basename(file)}}]`; `pick` with a
       non-textscan class → warehouse table `[dbname.schema.]physTable` + gap "Land the file there first"; no pick → gap
       "no warehouse or folder is given … pass sources { "*": { "folder": "<dir>" } }".
    3. Database: `cls = pick.class || PROVIDER[provider sans non-letters] || PROVIDER[provider]`; none → gap
       `connection:<provider>` "has no known warehouse type: pass sources for it". Else data source
       `{...pick, class, server: pick.server|params.Server|server|host, warehouse, dbname}` keyed `*`/sname or
       `${provider}:${server}:${dbname}`; missing server → `open_questions` "Which server should the Sisense connection for … use?".
  - `dataSource(conn, key, label)` → id `ds-<n>`; entry `{id, type: class, host, database, schema, warehouse, english,
    connection: {class, server, warehouse, dbname, filename, httpPath, port}}` (secrets never copied).
  - `relations(m)`: each relation = group of equal columns (`r.columns[].column` = oid). <2 resolvable cols or one table →
    gap `relation:<oid|hash>`. Else `one = oneSide(cols)` (model.mjs); every other column → relationship
    `{from:'Many.col', to:'One.col', cardinality:'many_to_one', join:'left', active, english, source_ref}`; `active=false`
    when a relationship between the same table pair already exists; both columns get role `key`. Adds a review note that
    direction is inferred.
  - `pickHome(tables)`: the table that reaches every other via active many→one relationships (DFS `reaches`), else null.
  - `customColumns(rec)`: each custom column → `lowerCustomColumn(src, {ref: name→this.modelRef(rec,name)})` →
    `calcField` (language `'elasticube sql'`, confidence `interpreted` if notes) ; `Residue` → `unresolvedField`.
  - `modelRef(rec, name)`: own column or own formula calc field; `Table.Column` of the same table ok; another table's →
    Residue "it reads X from another table (ElastiCube custom columns can look up other tables; the summary's row-level fields
    can't)"; else Residue "[x] isn't a column of …".
  - `dim(j, dsTitle)`: parses `j.dim` `/^\[([^.\]]+)\.([^\]]+)\]$/` (or `j.table`/`j.column`), strips ` (Calendar)` /
    ` (Fiscal)` suffix. Finds record (same model title preferred). **Unknown table** → creates an `inferred` record (data source
    from `sources[t]||sources['*']` if it has a class and no folder) + degraded gap "used by the dashboards but isn't in an
    exported data model". Unknown column: calc field of that name; for inferred tables `addColumn` with
    `JAQL_TYPE[j.datatype]` (guessed → WeakSet); otherwise Residue "column … isn't in the data model". A guessed column used with
    `sum/avg/average/median/stdev/stdevp/var/varp` becomes `number`/`measure_base`. Returns
    `{ref, type, raw, rawType, table, name}`; with a `level` on a date column → `ref = bucketField(...)`, `type = LEVEL[level][1]`,
    `level`; unknown level → Residue.
  - `bucketField(table, col, level)`: memoised calc field `"<col> (<Label>)"`, language `jaql`, formats
    `months:'mmm yyyy'`, `quarters:'yyyy "Q"q'`, `days:'yyyy-mm-dd'`; weeks get confidence `interpreted` + note
    "weeks start on Monday in the summary; Sisense starts them on the server's week start (Sunday by default)".
  - `calcField(table, {...})` → id `cf-<slug(table)>-<slug(name)>-<hash(table,name)>`, `formula = tidy(render(ast))` or given,
    `english` default `"<Pretty>: <english(ast)>, per <table> row."`. `uniqueField` dedupes against columns and calc fields.
  - `unresolvedField(...)`: calc field with `formula:null`, `confidence:'unresolved'`, `residue.push({id, kind:'calculated_field',
    name, table, source_expression, reason})`, degraded gap "Fill the formula by hand or let the fallback lane propose one."
  - `metric(title, spec, {source, sourceRef, hidden, format})`: dedupe key = `lower(title)|JSON([formula, filters, grain,
    window, time_intelligence])` (same title+logic → same metric). Name via `uniqueMetric` (` (2)` …), default title =
    capitalised `english(ast)`. Item `{id:'m-<slug>-<hash(name,logic)>', name, english (+ window/structure/TI phrases),
    formula, home_table: metricHome(spec), format?, filters?, grain?, window?, time_intelligence?, confidence (interpreted when
    notes), source_expression, source_language:'jaql', source_ref, hidden?, notes?}`.
  - `metricHome(spec)`: tables of refs (non `metric:`), grain dims, window order_by; if none, home tables of referenced
    metrics; `pickHome(tables) || tables[0] || recs[0].name`.
  - `unresolvedMetric(title, source, reason, sourceRef)` → `formula:null`, `confidence:'unresolved'`, residue `kind:'metric'`,
    degraded gap "…the target gets a named placeholder until then."
  - `measure(j, {dsTitle, axis, where, sourceRef})` → `'metric:Name'`. ctx for jaql.mjs: `dim`, `axis`, `helper(spec, text)` =
    hidden helper metric `"<title> (part k)"`. Source text = `j.formula` or `AGG(dim)`. On Residue, helper metrics created
    for this formula are **rolled back** (splice from mark, delete names and keys) and an unresolved metric is created.
    Format from `fmt(j.format.mask)`.
  - `layout(d)`: Sisense `layout.columns[].cells[].subcells[].elements[]` (widths in %) → 12-column grid:
    `col = min(11, round(x*12/100))`, `width = clamp(round(sw*12/100))`, `row = round(y/40)`, `height = max(2,
    round((el.height||300)/40))`.
  - `dashboard(d)`: page `{id:'p-<slug>-<hash(oid|_id|title)>', name, english, visuals, source_ref}`; widgets without a layout
    position stack below at full width (height 8). Filter controls (`dashboardFilters` with `control:true`) → visuals of kind
    `filter_control` placed in a band on top (≤4 per row, height 2; other visuals pushed down by the band height).
    Dashboard filters apply to all non-text, non-control visuals; if some visual set `ignoresDashboardFilters`, the filter's
    `applies_to` becomes the list of **visual ids** (instead of `[page.id]`); its condition is appended to parity checks of
    applicable visuals. Page english: `desc` + count + first 6 titles. Pushed to `pages`.
  - `dashboardFilters(d, page, dsTitle)`: each `d.filters[]` (`f.jaql` or cascading `f.levels[]`); `disabled` → note, skipped.
    Per level: id `f-<page>-<slug(label)>-<hash>`; `dim()` Residue → gap; `j.agg||j.formula` → gap "filters an aggregated value".
    `lowerFilter` → `control.kind`: `relative_date` (relative) / `date_range` (date or level) / `range` (number/integer) /
    `multi_select`. Results: residue → control without selection (gap); `rank` → gap "a ranking filter over the whole page
    has no neutral form"; `all` → "nothing selected"; cond → `condition`, `values`, `exclude` (for NOT IN / `<>` string),
    `control.default` = values / range / relative. Entry `{id, scope:'page', applies_to:[page.id], field, english,
    condition, control, source_ref}`.
  - `widget(w, page, {...})`: visual id `v-<slug(page.id)>-<slug(oid|title)>-<hash>`. `richtexteditor` → `kind:'text'`,
    HTML stripped to text. Unknown type → kind `table` + gap ("BloX" called "a custom HTML card"); sunburst/polar →
    cosmetic gaps. Subtype tweaks: `stacked` → `stacked_column`/`stacked_bar`, area stacked → `format.stacked`,
    `donut|ring` → `donut`, `/100/` → `format.percent`. Panels map (disabled items or items without jaql dropped); unknown
    panel names with items → cosmetic gap. Dimension items bound via `bindDim` (also: item filters via `widgetFilter`, item
    `sort` asc/desc → `sort`). `axis = {dims, date:{raw, level||'days'}}` passed to measures for windows/periods.
    Field mapping per kind:
      - `kpi/gauge`: `values=[first value]`, others + `secondary` → `tooltip` (note); `min`/`max` panels with a constant
        formula (`/^-?\d+(\.\d+)?$/` and no context) → `format.axis = {min,max}`, else → tooltip metric.
      - `table`: `columns,rows,values` (fallback: every panel but `filters`).
      - `pivot`: `rows`, `columns`, `values`.
      - `scatter`: `x`=x-axis[0], `y`=y-axis[0], `size` (→ kind `bubble`), `detail`=point/categories, `color`=break by.
      - `map_filled`: `x`=geo/categories, `y`=value/values/color[0]; `map_point`: `x`, `size`.
      - default: `x` = dimension refs of categories/x-axis/rows/branches/items/group by/Category; `y` = metric refs among
        those + values/value/y-axis/size; `color` = break by/color.
    Widget `filters` panel: aggregated → degraded gap "isn't applied"; else `widgetFilter`. Empty fields → gap, visual
    dropped. Top-N → `v.top_n = {n, by:'metric:…', field}` and a sort on it (bottom → asc + note). `sort` omitted on kpi/gauge.
    `w.options.dashboardFiltersMode === 'none'` with conditional page filters → `ignoresDashboardFilters` + cosmetic gap;
    `metadata.ignore.dimensions` (not `all`) → degraded gap. Parity check per visual: first metric with a formula,
    `by` = non-tooltip dims, `filters` = own filter conditions.
  - `widgetFilter(j, b, {...})`: `lowerFilter`; Residue → gap; `all` → nothing; `rank` → `measure(r.by)` as ranking metric
    (unresolved → gap, not applied) then `setTop`; else visual filter `{scope:'visual', applies_to:[vid], control:{kind:
    relative?'relative_date':'none'}, values?, exclude?}`.
  - `finalizeTable(rec)`: table `{id:'t-<slug>-<hash(model,name)>', name, english, columns, physical, source_ref:'model.sname'}`;
    with a data source adds `data_source` and `physical.load=[{kind:'warehouse', data_source, relation: sql? {kind:'sql',sql}
    : {kind:'table', database?, schema?, table}}]`. No columns → hidden placeholder column `Row` (physical_name `'1'`) + cosmetic gap.
  - `summary(name, input, extract)`: `{summary_version:'1.0', source:{tool:'sisense', object_type:'dashboard', object_name,
    extract: input}, purpose:{english, audience:''}, data_sources, tables, relationships, calculated_fields, metrics,
    parameters:[], filters, pages, interactions: pages? [{kind:'cross_filter', from:'*', english}] : [], security:[],
    parity_checks, gaps, open_questions (deduped), review_notes}`; `reconcile(s, extract)` if given.
- **Helpers:** `fmt(mask)` (percent → `0.00%`; currency `pre|post` symbol + `#,##0.00`; decimals → `#,##0.0…`; `auto` → none),
  `visualEnglish(kind, fields)`, `reconcile(s, ex)` (see Flows; same algorithm in every direct frontend).
- **Inputs → Outputs:** files on disk (read-only) → `{summary, residue}`. No env vars, no stdout.
- **Depends on:** `node:fs`, `node:path`, `node:crypto`; `../sisense/vendor/sisense.mjs` (`loadSisense`);
  `../../core/neutral.mjs`; `./jaql.mjs`; `./model.mjs`.
- **Used by:** `compile.mjs` `DIRECT.sisense` (dynamic import); `tests/frontend-sisense-direct.test.mjs`. Usage: every
  compile run with `--from sisense` (server tool id `ss`) unless `--reader ata`.
- **Importance:** 85% (the only Sisense → summary path used by default; ATA route is fallback).
- **Dead/unused:** partially — `export { AGG, AGG_LABEL }` and `exportInputs`/`Reader` exports have no outside importer
  (grep `AGG_LABEL`, `exportInputs` over `BIM_Agents`); `dialect` option unused.
- **Warnings / bugs / edge cases:**
  - `addColumn` role: `integer` columns become `dimension`, only `number` becomes `measure_base`.
  - `relations()` marks the second relationship between the same pair inactive but `pickHome` follows only active ones.
  - Dashboard filter `applies_to` switches from `[page.id]` to visual ids only when some visual ignores dashboard filters.
  - Ranking metric for a top-N filter is created even if the visual is later dropped for empty fields.
  - `layout()`: elements in a subcell share x; `h` uses max height per subcell, not per cell sum (inferred: assumes one row of subcells).

### `BIM_Agents/compile/frontends/sisense-direct/jaql.mjs`

- **Purpose:** JAQL widget items, formulas and filters → neutral AST + structured metric fields.
- **API:** `lowerMeasure(j, ctx) -> { ast, filters?, grain?, window?, time_intelligence?, notes[] }`;
  `lowerFilter(b, f, level, notes=[]) -> {cond, values?, range?, relative?} | {all:true} | {rank:{n,by,end}}` (throws Residue);
  `parseFormula(text) -> {ast, tuples}`; `fnText(n)` (AST → approx Sisense text); consts `AGG`, `LEVEL_UNIT`.
  ctx = `{ dim(jaql) -> binding, helper(spec, text) -> metricName, axis: {dims[], date:{raw, level}|null} }`.
- **Parsing:** `parseFormula` first rewrites **measured-value tuples** `([Total], [Filter dim], ALL([X]))` into synthetic
  refs `[__mv1]`, … (`findTuple`: a `(` not preceded by an identifier char, whose first top-level part is a single `[ref]` and
  that has >1 parts; `matchParen` / `splitTop` respect quotes and `[..]`). Then `parseSql(src, {refs:[/^\[([^\]]+)\]/]})`
  from `../sisense/vendor/powerbi/sqlexpr.mjs` (ATA's parser, parsing only). Parse failure → Residue "the formula doesn't parse (…)".
- **Item aggregation map `AGG`** (widget `agg` → neutral):

  | Sisense agg | neutral |
  |---|---|
  | sum | SUM |
  | avg, average | AVG |
  | min / max | MIN / MAX |
  | **count, countdistinct** | **COUNT_DISTINCT** (Sisense COUNT is distinct) |
  | countduplicates, dupcount | COUNT (row count) |
  | median | MEDIAN |
  | stdev / stdevp | STDDEV / STDDEV_POP |
  | var / varp | VARIANCE / VAR_POP |

  Formula aggregates `FAGG`: `SUM, AVG, MIN, MAX, MEDIAN, COUNT→COUNT_DISTINCT, DUPCOUNT→COUNT, STDEV→STDDEV,
  STDEVP→STDDEV_POP, VAR→VARIANCE, VARP→VAR_POP`.
  Scalar `SCALAR`: `ABS, ROUND (1-arg → ROUND(x,0)), CEILING→CEIL, FLOOR, SQRT, EXP, LN, LOG10, POWER, MOD, SIGN`;
  `IF(c,a,b)` → `CASE WHEN` (≠3 args Residue); `ISNULL(x)` → `isnull`; `LOG(x)` → `LN`; `PERCENTILE(expr, num)` →
  `PERCENTILE(row, num)`. Operators `+ - * / = <> < <= > >= AND OR` pass through; `%` → `MOD`; others Residue.
- **`plainItem(j)`**: `AGG[agg]` (none → Residue "aggregation X has no neutral form" / "has no aggregation"); non-COUNT/
  COUNT_DISTINCT/MIN/MAX of a non-numeric column → Residue; item filter → metric `filters:[cond]`; rank filter → Residue.
- **`class Lower`** (formula):
  - `top(n)`: structured call → `structured`; 2-arg SUM/AVG/MIN/MAX → `multiPass`; a tuple ref → `tuple`; a context item
    that is a plain agg / formula → its spec; else `{ast: agg(n)}`.
  - `isStructured(fn)`: `STRUCT = RSUM RAVG RANK CONTRIBUTION PREV NEXT PASTPERIOD DIFFPASTPERIOD GROWTH GROWTHPASTPERIOD
    GROWTHRATE`, `PAST{YEAR,QUARTER,MONTH,WEEK,DAY}`, `(DIFF|GROWTH)PAST<unit>`, `[YQMW]TD(SUM|AVG)`.
  - `asNode(spec, text)`: plain spec → inlined AST; structured → `N.ref('metric:'+ctx.helper(spec,text))` (hidden helper metric).
  - `agg(n)` (aggregate level) vs `row(n)` (inside an aggregate): refs at agg level must be context items with agg/formula
    (bare column → Residue "is a column used outside an aggregation"); at row level must be plain dimension (aggregated →
    Residue "aggregated inside another aggregation"; filtered → Residue). `FAGG`/structured inside an aggregation → Residue.
  - `multiPass(n)`: `SUM([Dim], expr)` → inner spec + `grain:{type:'include', dimensions:[Dim ref], aggregate:'sum'|'avg'|…}`;
    inner with own grain/window/TI → Residue.
  - `tuple(t)`: measured value `([M], [F1], ALL([F2]))` → base metric spec + `filters` (each Fk's own JAQL filter via
    `lowerFilter`; no filter → Residue; ranking → Residue) + `ALL([F])` → `grain:{type:'view', ignore_filters_on:[raw]}`.
  - `structured(n)` — Sisense function → neutral structure:

  | Sisense | neutral |
  |---|---|
  | `RSUM(x)` | `window:{type:'running_total', order_by: axis dims, partition_by:[]}` (reset arg → Residue) |
  | `CONTRIBUTION(x)` | `window:{type:'percent_of_total', partition_by:[]}` |
  | `RANK(x[, 'ASC'|'DESC'[, '1224'|'1223'[, groups…]]])` | `window:{type:'rank'|'dense_rank', order_by: axis dims minus groups, partition_by: groups, direction}`; default DESC + note; other rank types (`1234`, `1334`) → Residue |
  | `PREV(x[,k])`, `PASTPERIOD(x)` | `time_intelligence` at the axis date level: year & k=1 → `{type:'prior_year', date}`; else `{type:'prior_period', unit, n:k, date}` |
  | `PASTYEAR/QUARTER/MONTH/WEEK/DAY(x)` | `prior_year` / `prior_period{unit, n:1}` |
  | `DIFFPAST<unit>(x)`, `DIFFPASTPERIOD(x)` | `x - [metric:helper prior]` |
  | `GROWTHPAST<unit>(x)`, `GROWTHPASTPERIOD(x)`, `GROWTH(x)` | `(x - prior) / prior` |
  | `YTDSUM / QTDSUM / MTDSUM(x)` | `time_intelligence:{type:'ytd'|'qtd'|'mtd', date: axis raw date}`; only when inner is SUM or COUNT, else Residue |
  | `WTDSUM`, `*TDAVG`, `NEXT`, `RAVG`, `GROWTHRATE` | Residue |

    Window/period functions need the widget axis: `axisDims` (Residue "needs the widget to be split by a dimension") and
    `axisDate` (Residue "needs a date on the widget's axis"); `priorSpec` needs `LEVEL_UNIT[level]` (`years|quarters|months|
    weeks|days`).
- **`lowerFilter(b, f, level, notes)`** — JAQL filter object → condition (x = `N.ref(b.ref)`):
  - falsy / `all` / `turnedOff` / only ignorable keys (`IGNORE_KEYS = explicit multiSelection userMultiSelection custom
    isAdvanced rankingMessage datatype isCascading disabled locked`) → `{all:true}`.
  - `top`/`bottom` (`{top:{count,by}}` or flat `{top:N, by}`) → `{rank:{n,by,end}}`; bad → Residue.
  - `and` / `or` arrays → folded `AND`/`OR`; `exclude` → negation (`IN` → `NOT IN`, `=` → `<>`, else `NOT`).
  - `members` → `x = v` / `x IN (…)` with typed literals (`values` kept); empty → all.
  - `last` / `next` `{count, offset}` with `level` (default days) → `x >= DATEADD(unit, first, DATE_TRUNC(unit,
    CURRENT_DATE())) AND x < DATEADD(unit, last+1, …)` on the **raw** date column; `relative:{unit, first, last}`; notes
    (always "confirm with parity"; weeks Monday-start note).
  - comparisons `from >=`, `to <=`, `fromNotEqual >`, `toNotEqual <`, `equals =`, `doesntEqual <>` (ANDed; `range:{min:from,
    max:to}`); text `contains/doesntContain` → `CONTAINS(LOWER(x), 'lc')`, `startsWith…` → `STARTSWITH`, `endsWith…` →
    `ENDSWITH` (negated with `NOT`), only on text columns, note "ignore case"; unknown keys → Residue.
  - `literal(b, v)`: year level integer → year number; date/timestamp → `CAST('yyyy-mm-dd' AS DATE)` or `CAST('… hh:mm:ss' AS
    TIMESTAMP)` (time on a date column → Residue); numbers; booleans `true|false`; else string.
- **Used by:** `sisense-direct/index.mjs`; `tests/frontend-sisense-direct.test.mjs` (`lowerMeasure, lowerFilter, parseFormula`).
- **Importance:** 80% (all Sisense metric/filter semantics).
- **Dead/unused:** `fnText` and `LEVEL_UNIT` exported but used only inside this file (grep).
- **Warnings / bugs:**
  - **BUG (line 436):** the "members aren't numbers" check uses `/^-?d+(.d+)?$/` — the backslashes are missing, so `d`
    matches the letter d. Any string member such as `"5"` on a numeric column is treated as not-a-number: the filter becomes
    `CAST(x AS TEXT) IN ('5', …)` with a review note claiming "no row matches them". Numeric members given as JSON numbers are
    unaffected. Intended regex: `/^-?\d+(\.\d+)?$/` (as used in `literal()`).
  - `GROWTH(x)` is treated as growth over the prior period at the axis date level (same as GROWTHPASTPERIOD).
  - RANK `order_by` is the widget's axis dims, not the ranked value — consumers must interpret `window.type rank` as "rank of
    ast across order_by" (inferred from neutral window semantics).
  - `YTDSUM` is allowed for COUNT (row count) as additive; COUNT_DISTINCT is refused (correct).

### `BIM_Agents/compile/frontends/sisense-direct/model.mjs`

- **Purpose:** model-level constants, the "one side" heuristic for relations, and ElastiCube SQL custom columns → neutral.
- **Exports:** `TYPE` (Sisense column type codes: `18 text, 8/11 integer, 5/6/7 number, 4 timestamp, 31 date, 3 boolean`),
  `JAQL_TYPE` (`numeric→number, datetime→timestamp, text→text`), `PROVIDER` (`snowflake, postgresql|postgres→postgres,
  redshift, sqlserver|mssql→sqlserver, mysql, bigquery|googlebigquery→bigquery, databricks, oracle`), `FILE_PROVIDERS =
  {csv, excel, json}`, `lowerCustomColumn(text, ctx)`, `oneSide(cols)`.
- **`lowerCustomColumn`**: rewrites `[T].[C]` → `[T.C]`, parses with `parseSql`, lowers with `Lower.e`:
  literals, `ref` (via `ctx.ref`), bare identifier → Residue, unary NOT/neg, binary `+ - * / = <> < <= > >= AND OR ||`,
  `%` → `MOD`, `isnull`, `in`, `between` → `>= AND <=` (NOT if negated), `LIKE` (ILIKE → Residue), `CASE`, `CAST` to
  `VARCHAR/TEXT/STRING→TEXT, INT/INTEGER/BIGINT→INTEGER, FLOAT/DOUBLE/DECIMAL/NUMERIC→NUMBER, DATE, DATETIME/TIMESTAMP→TIMESTAMP,
  BOOLEAN`. Function table:

  | ElastiCube | neutral |
  |---|---|
  | SUM AVG MIN MAX COUNT | Residue (aggregate in a custom column) |
  | ABS ROUND(1-arg→ROUND(x,0)) CEILING/CEIL→CEIL FLOOR SQRT POWER MOD EXP LN LOG10 SIGN | same |
  | LOWER/LCASE→LOWER, UPPER/UCASE→UPPER, TRIM, LEFT, RIGHT, LENGTH/LEN→LENGTH, REPLACE | same |
  | GETYEAR/YEAR→YEAR, GETMONTH/MONTH→MONTH, GETDAY/DAY→DAY, GETHOUR→HOUR, GETMINUTE→MINUTE | same |
  | COALESCE, NULLIF | same |
  | TOSTRING/TOTEXT→CAST TEXT, TOINT/TOINTEGER→INTEGER, TODOUBLE/TONUMBER→NUMBER | `cast` |
  | CONCAT(a,b,…) | `a || b || …` (1 arg Residue) |
  | SUBSTRING/SUBSTR/MID (3 args) | SUBSTR |
  | IF / IIF (3 args) | CASE WHEN |
  | IFNULL(a,b), ISNULL(a,b) | COALESCE |
  | ISNULL(a) | `isnull` |
  | ADDYEARS/ADDMONTHS/ADDDAYS/ADDHOURS/ADDMINUTES/ADDSECONDS(d, n) | `DATEADD('unit', n, d)` |
  | YEARDIFF/QUARTERDIFF/MONTHDIFF/DAYDIFF/HOURDIFF/MINUTEDIFF/SECONDDIFF(a, b) | `DATEDIFF('unit', b, a)` + note (boundaries vs whole units → confidence interpreted) |
  | NOW/GETDATE (0 args), CURRENT_TIMESTAMP | CURRENT_TIMESTAMP |
  | TODAY, CURRENT_DATE | CURRENT_DATE |
  | anything else | Residue "X() has no neutral form" |
- **`oneSide(cols)`**: sort by (a) key-ish name `/(^|\s|_)id$|key$/i` AND table column count ≤ max(3, smallest table's
  column count) first; (b) non-fact table name (`/(fact|sales|orders?|commerce|transactions?|events?|lines?)/i` last);
  (c) fewer columns. First = "one" side.
- **Used by:** `sisense-direct/index.mjs` only (grep). **Importance:** 45%. **Dead/unused:** no.
- **Warnings:** heuristic direction; `ADDxxx` arg order assumes `(date, n)`; `IFNULL || ISNULL&&2` precedence is as intended.

