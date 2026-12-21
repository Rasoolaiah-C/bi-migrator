# 15 Compile frontends: direct readers B (Metabase, MicroStrategy, Mode, Omni, QuickSight)

## Scope

All paths relative to R = `bi-migrator_1/`. Every file was read fully, line by line (all are code).

| path | bytes | lines | kind | status |
|---|---|---|---|---|
| `BIM_Agents/compile/frontends/metabase-direct/index.mjs` | 77232 | 1060 | code | read fully |
| `BIM_Agents/compile/frontends/metabase-direct/mbql.mjs` | 21493 | 346 | code | read fully |
| `BIM_Agents/compile/frontends/metabase-direct/native.mjs` | 5426 | 94 | code | read fully |
| `BIM_Agents/compile/frontends/microstrategy-direct/index.mjs` | 61389 | 897 | code | read fully |
| `BIM_Agents/compile/frontends/microstrategy-direct/expr.mjs` | 12752 | 254 | code | read fully |
| `BIM_Agents/compile/frontends/microstrategy-direct/lower.mjs` | 20869 | 328 | code | read fully |
| `BIM_Agents/compile/frontends/microstrategy-direct/qualify.mjs` | 7806 | 130 | code | read fully |
| `BIM_Agents/compile/frontends/mode-direct/index.mjs` | 19404 | 248 | code | read fully |
| `BIM_Agents/compile/frontends/mode-direct/common.mjs` | 26181 | 374 | code | read fully |
| `BIM_Agents/compile/frontends/mode-direct/template.mjs` | 4135 | 59 | code | read fully |
| `BIM_Agents/compile/frontends/omni-direct/index.mjs` | 73695 | 1028 | code | read fully |
| `BIM_Agents/compile/frontends/omni-direct/load.mjs` | 3659 | 66 | code | read fully |
| `BIM_Agents/compile/frontends/omni-direct/sql.mjs` | 9116 | 146 | code | read fully |
| `BIM_Agents/compile/frontends/quicksight-direct/index.mjs` | 67105 | 878 | code | read fully |
| `BIM_Agents/compile/frontends/quicksight-direct/lower.mjs` | 29906 | 440 | code | read fully |
| `BIM_Agents/compile/frontends/quicksight-direct/model.mjs` | 24288 | 369 | code | read fully |

16 files, ~6,700 lines, ~490 KB. No byte-identical duplicates inside the slice (each file is unique; checked with md5sum, see Warnings).

## Overview

Each directory is a **direct reader** ("frontend") of the BIM compiler: it reads a source BI tool's own export files,
lowers every formula/query to the **neutral formula AST** of `BIM_Agents/compile/core/neutral.mjs` (`N.*` node
builders, `render()` to `${Table.Column}` / `${metric:Name}` / `${param:Name}` SQL-ish text, `english()` templates,
`Residue` exception for "no exact neutral form"), and returns `{ summary, residue }` where `summary` is a
`bi-summary.json` object (`summary_version: '1.0'`) and `residue[]` is the list of unresolved items handed to the
fallback lane (`core/fallback.mjs` `resolveResidue`). No Power BI model / DAX is produced in between (unlike the
older "ATA route" frontends `frontends/<tool>/` which run ATA's `<tool>-to-powerbi` converter and read DAX back).

How they are invoked (outside the slice): `BIM_Agents/compile/compile.mjs`

```
DIRECT = { quicksight: {dir:'quicksight-direct', fn:'quicksightDirectToSummary'},
           omni:       {dir:'omni-direct',       fn:'omniDirectToSummary'},
           mode:       {dir:'mode-direct',       fn:'modeDirectToSummary'},
           metabase:   {dir:'metabase-direct',   fn:'metabaseDirectToSummary'},
           microstrategy:{dir:'microstrategy-direct', fn:'microstrategyDirectToSummary'}, ... }
readSource(a, opts, report):
   --reader auto (default) | direct | ata
   hasDirect(tool) = DIRECT[tool] && exists(frontends/<dir>/index.mjs)
   res = await import(`./frontends/${dir}/index.mjs`)[fn](path.resolve(--app), opts)
   opts = { sources: JSON(--sources) | undefined, dataFolder: --data-folder, name: --name,
            extract: JSON(<run>/01-read/source-extract.json) if it exists }
   validateSummary(res.summary) -> if !ok throw "summary checks failed: ..."
   on any throw (mode auto): console.error("fallback: the direct X reader failed (...)") and run
        FRONTENDS[tool] (ATA route: frontends/<tool>/index.mjs <tool>ToSummary); report.reader = {used:'ata', direct_failed}
   compile() then sets summary.generated_by, runs resolveResidue(summary, res.residue, {mode: --llm ...}),
        validates again, writes 02-summary/bi-summary.json/.md, review.md.
```

`compile()` is in turn spawned by the server: `server/bim/pipeline/compiled.py` runs `node BIM_Agents/compile/compile.mjs`
(`--stage summary` / `--stage write`; `BIM_COMPILE=0` disables the compiled route). So each of these frontends runs
**once per "BI summary" stage of a pipeline run whose source tool is metabase / microstrategy / mode / omni /
quicksight** (default reader `auto` → direct first).

Shared contract of all five:

```
export async function <tool>DirectToSummary(input: string /*file or dir*/, opts = {
   sources?: { [connName|dbId|'*']: { class, server, dbname, warehouse, httpPath, port, schema? } },
   name?: string, dialect?: string, extract?: source-extract.json object, dataFolder? (ignored by these five) })
 -> Promise<{ summary: BiSummary, residue: [{ id, kind:'calculated_field'|'metric'|'table'?, name, table?, source_expression, reason }] }>
```

Summary top-level keys produced by all five: `summary_version, source{tool, object_type, object_name, extract},
purpose{english, audience}, data_sources[], tables[], relationships[], calculated_fields[], metrics[], parameters[],
filters[], pages[], interactions[], security[], parity_checks[], gaps[], open_questions[], review_notes[]`.

Common internal patterns (each file re-implements them; no shared helper module except mode-direct/common.mjs,
which hex-direct also imports):

- `slug(s)` (lowercase, non-alnum → `-`, ≤40 chars, fallback `'x'`), `hash(...parts)` = first 8 hex of sha1(parts.join('|')).
- ids: tables `t-<slug>-<hash>`, calc fields `cf-<table>-<name>-<hash>`, metrics `m-<slug>-<hash>`, params
  `param-…`, filters `f-…`, pages `p-…`, visuals `v-…`, parity checks `pc-…`.
- `gap(item, english, severity='degraded'|'cosmetic'|..., suggestion?)` deduplicated by (item, english).
- An item that can't be lowered becomes `formula: null, confidence: 'unresolved'` + a `residue[]` entry + a gap.
  Assumptions → `confidence: 'interpreted'` + `notes`. Otherwise `confidence: 'exact'`.
- `reconcile(summary, extract)` (all five carry a near-identical copy; comment says "as core/pbimodel.mjs does"):
  every item of `01-read/source-extract.json` (`tables, calculations, parameters, filters, pages[].visuals`) whose
  id is not textually present in the summary JSON is tied by name (`source_refs.push(id)`) or produces a gap
  "Source X has no counterpart in this summary: the compiler doesn't migrate it yet.".

```
 export files ──load──► tool-specific object graph ──Reader/class──► lower formulas (tool AST → N.*)
                                                     │                     │ Residue → unresolved item + residue[] + gap
                                                     ▼                     ▼
                                     tables / relationships / calc fields / metrics / params
                                     pages / visuals / filters / interactions / parity_checks
                                                     ▼
                                    { summary (bi-summary.json), residue }  ──► compile.mjs
```

## File-by-file

---------------------------------------------------------------------------------------------------------------------
## A. Metabase direct reader (`frontends/metabase-direct/`)

### `BIM_Agents/compile/frontends/metabase-direct/index.mjs`
- **Purpose:** Metabase API JSON export (database metadata, cards = questions/models/metrics, dashboards; legacy
  MBQL and pMBQL; native SQL questions; optionally segments / legacy metrics / snippets) → neutral bi-summary.
- **Accepted input:** a `.json` file or a directory scanned recursively (`jsonFiles(p, depth=5)`, skips
  `node_modules|.git|__pycache__`). Each JSON may be an object, an array, or (for extras only) `{data:[...]}`.
  Object classification (by vendored `loadMetabase` from `frontends/metabase/vendor/metabase.mjs`, ATA's, unchanged):
  `x.tables && x.engine!==undefined` → database metadata (`/api/database/:id/metadata`); `x.dashcards||x.ordered_cards`
  → dashboard; `x.dataset_query` → card (normalised by `normalizeCard`, pMBQL → legacy); embedded `dc.card`s of
  dashcards are also registered as cards. `loadExtras(files)` (this file) reads what loadMetabase skips:
  objects with `definition` (object) and `table_id` → segment (no `aggregation`) or legacy metric (has
  `aggregation`; pMBQL `lib/type` definitions normalised by `normalizeDatasetQuery(...).query`);
  objects with string `content` and `name` → SQL snippet (`snippets: Map(name → content)`).
  Note: loadMetabase does NOT unwrap `{data:[...]}`, only loadExtras does.
- **How it works (order):**
  1. `metabaseDirectToSummary(input, opts)` → `jsonFiles` → `loadMetabase` → `new Reader(data, loadExtras(files), opts)`
     → `r.build()` → `r.summary(opts.name || first dashboard name || 'Metabase Migration', path.resolve(input), opts.extract)`.
  2. `Reader` constructor indexes every field of every database table into `this.fields: Map(fieldId → {field, table, db})`.
  3. `build()`:
     - each dashboard → `dashboard(d, onDash)`;
     - "loose" cards (not on a dashboard, `type` not `model`/`metric`) → one page "Questions" (id
       `p-questions-<hash>`), 2 visuals per row, 6×6 each;
     - every `type==='model'` structured card → `model(c)` (custom columns, joins, ungrouped aggregations migrate even if unused);
     - every `type==='metric'` card and every legacy metric → `metricDef(id)`;
     - unused segments → review note; no cards at all → every table of every database migrated (`table(t.id)`);
     - no dashboards → cosmetic gap `report`; finally `finishRelationships()`.
  4. **Warehouse / data sources** `dataSource(db)`: per Metabase database id, cached in `dsByDb`. Connection pick:
     `sources[db.id] || sources[String(id)] || sources[db.name] || sources['*']`; class = `pick.class || ENGINE[db.engine]`.
     `ENGINE` map: snowflake, postgres, redshift, bigquery & bigquery-cloud-sdk→bigquery, mysql, sqlserver, databricks,
     oracle, sparksql→databricks, athena, presto & presto-jdbc→presto, starburst→trino, vertica, clickhouse.
     No class → gap `connection:<id>` (degraded) and no data source (tables then have no `data_source`/`load`).
     database = `pick.dbname || details.db || details.dbname || details['project-id'] || details.project_id`;
     host = `pick.server || details.host || details.account`. No `pick` → degraded gap "carries no connection details".
     No host → open question (non-blocking) "Which server should …". Data source `{id:'ds-N', type, host?, database?,
     warehouse?, english, connection:{class, server?, warehouse?, dbname?, httpPath?, port?}}`.
  5. **Tables** `table(tid)`: unique display name (`uniqueTable`, case-insensitive, `Name (2)`); fields skipped when
     `visibility_type ∈ {sensitive, retired}` or nested (`nfc_path.length>1`); column `{name (display_name|pretty(name),
     deduped), physical_name, type: typeOf(f), role: roleOf, hidden? (visibility 'hidden'), english? (description), pk, fid}`
     (`pk`, `fid` stripped in `summary()`). `typeOf(c)`: `effective_type||base_type` without `type/`: Integer|BigInteger→integer,
     Float|Decimal|Number|Currency→number, Date→date, DateTime*/Instant*→timestamp, Boolean→boolean, else text.
     `roleOf`: semantic_type PK/FK → key; date/timestamp → date; number/integer → measure_base; else dimension.
     Table item: `{id, name, english, data_source?, physical:{database?, schema?, table, load:[{kind:'warehouse',
     data_source, relation:{kind:'table', database?, schema?, table}}]}, columns, source_ref:'table:<tid>'}`. No readable
     fields → a hidden `Row` column (`physical_name:'1'`) + cosmetic gap. Unknown tid → `throw new Residue(...)`.
  6. **Native SQL tables** `sqlTable(card)`: needs `result_metadata` (else Residue "a native question without
     result_metadata (run it once in Metabase, then export it)"); `expandNative(card, {cards, snippets, param})` (native.mjs);
     `unreadable` → Residue. Columns from result_metadata (`name`/`display_name`). Table `physical: {sql, sql_template?,
     sql_parameters?, load:[{kind:'warehouse', data_source, relation:{kind:'sql', sql}}]}`, `source_ref:'card:<id>'`.
     Templated with params → degraded gap (target shows defaults only). Failures cached (`sqlRecs.set(id,{error})`).
  7. **Template parameters** `templateParam(tag, card)`: name = `display-name` or title-cased tag name; type number/date/
     else text (so `boolean` tags become `text`); dedup key `[name,type,default]`; param `{id:'param-…', name, english,
     type, default? (single-element array unwrapped), allowed:{kind:'any'}, used_by:[table names], source_ref:
     'card:<id>:{{tag}}'}`; `paramByTag` maps `cardId|tag` → param (used to wire dashboard filters).
  8. **Scopes** `scopeFor(card, q, depth)` (max depth 6) — what a question reads: `{card, q, home, joins: Map(alias →
     {rec, alias}), inherited: [{clause, scope}], filterTables, byName, parent, exprCache, exprBusy, helperK}`.
     `source-query` (stage) → inherit; numeric `source-table` → `table()`; `card__N` → native base → `inheritSql`,
     structured base → `inherit(scopeFor(base))`. `inherit` refuses aggregated bases (internal Residue) and bases with
     `limit`; copies joins, filterTables, base filters (as inherited), and name lookups (`physical_name`, display name,
     `alias__col`, `alias → Col`, expression names).
  9. **Joins** `join(scope, j)`: target table or `card__N` (native → sqlTable; structured only if it is a plain table
     question — else Residue); same table twice → Residue; `right-join`/`full-join` → Residue; condition must be AND of
     `field = field` (no temporal-unit/binning). Key direction: if only "mine" side is PK, flip. Neither side PK → note.
     `inner-join` → `scope.filterTables.push(rec.name)` (metrics get `filter_tables`) and `join:'inner'`. Pushes to
     `joinRels` `{from, to (arrays if multi-column), cardinality:'many_to_one', join, active:true, english, source_ref:
     'card:<id>:join:<alias>'}`.
  10. **Fields** `fieldOf(clause, scope, notes, mode)`: `["field", id|name, opts]`. join-alias → that join's table;
      numeric id → metadata table (+ `source-field` implicit FK check `fkPath`: the FK must be the table's **first** key
      to that target, otherwise Residue "a second key to that table"); string name → scope lookup (inherited / SQL
      columns / stage-1 outputs). A stage-1 metric in `measure` mode → `${metric:…}`. Any field in `measure` mode →
      Residue ("reads X outside an aggregate"). `binning`: only `bin-width` strategy → derived calc field
      `FLOOR(x / w) * w` (`interpreted`, note about Metabase's rounded minimum); `temporal-unit` (≠ default, ≠ day on a
      date) → derived calc field via `bucket()` named `<Col>: <Unit label>`. Derived fields are cached by
      `table|ref|key` (`derived()`), created via `addCalc`.
  11. `addCalc(table, {...})` → calculated field `{id:'cf-…', name (deduped vs. other calcs & table columns), table,
      type, english, formula: tidy(render(ast)), confidence, notes?, source_expression (JSON clause), source_language:
      'mbql', source_ref, hidden?}`; with `reason` → unresolved + residue `{id, kind:'calculated_field', name, table,
      source_expression, reason}` + degraded gap.
  12. `exprEntry(scope, name)` — custom column (`expressions[name]`) of the nearest scope that has it → `Lower(cx,'row')`
      → calc field on that scope's home table (name gets ` (<card name>)` if another calc already has the name). Cycle
      guard `exprBusy` (Residue "refers to itself"); Residue → unresolved calc.
  13. `cx(scope, notes)` — the lowering context passed to mbql.mjs: `field, expression, segment (extras.segments →
      filter lowered row-level; segment absent → Residue "add /api/segment"), metric (metricDef → ${metric:…}), value
      (rowValue), helper (registers a hidden metric "<label> (part k)"), cumulative (running_total window ordered by
      the first breakout, partitioned by the rest; note when >1 breakout)`.
  14. `rowValue(scope, ast, label)`: an aggregate operand reading a column of a table other than the home table
      becomes a **hidden calc field on the home table** (name `<Col> (<Table>)`) so the aggregate counts once per home row.
  15. **Metrics** `registerMetric({name, ast, filters, window, grain, home, filterTables, notes, source, sourceRef, hidden,
      suffix, fixedName})`: dedup by `[formula, filters, window, grain, home, filterTables]` (unless fixedName); a non-hidden
      re-registration un-hides. Name unique (case-insensitive, suffix ` (<home>)` then `(k)`). Item `{id:'m-…', name,
      home_table, english (english(ast) + structureEnglish), formula, filters?, filter_tables?, grain?, window?,
      confidence, notes?, source_expression, source_language:'mbql', source_ref, hidden?}`. `unresolvedMetric` →
      `formula:null` + residue `{kind:'metric'}` + degraded gap.
  16. `aggMetric(card, scope, ag, i, {extraFilters, fixedName})`: name = fixedName | aggregation-options display-name/name |
      `result_metadata` row whose `field_ref` = `["aggregation", i]` | `defaultName()` (from `AGG_EN`, e.g. "Sum of Total",
      "Count", "Cumulative sum of X", FK labels `Product → Category`). `lowerAggregation` (mbql.mjs). A bare `["metric", id]`
      with nothing added returns that metric's name directly.
  17. `metricDef(id)`: legacy metric (extras) or v50 `type:'metric'` card → scope + `aggMetric(..., fixedName: name,
      extraFilters: inherited + its filter)`; a default breakout → note. Returns name only if the metric has a formula.
  18. `model(card)` — models' expressions + (if no breakout) aggregations; Residue → degraded gap `model:<id>`.
  19. **Questions → visual specs** `structured(card)` → `{dims, meas, filters, sort, sortProblem, limit, raw, scope}`;
      `innerStage(q)` detects a summarised inner stage (`source-query` aggregated, or `card__N` aggregated base; native
      stage → Residue; 3+ stages → Residue) → `twoStage()`. `dimRef` (breakouts → ref names), `rawColumns` (no
      breakout/aggregation → `fields` list, or all visible home + join columns + expressions), `filterSpec(clause,scope)`
      → `{ast, field (first non-param/metric ref), notes, source, values?/exclude?}` (values only for `=`/`!=` on a plain
      field with non-date literals) or `{error}`; order-by → `sort[]` (`metric:<name>` for `["aggregation", i]`).
  20. `twoStage(card, inner, q2)`: stage-1 output column names from the base card's result_metadata or Metabase's default
      naming (`RAW_NAME` map: count, sum, avg, … ; duplicates `_2`). Without stage-2 aggregation: stage-1 metrics, stage-2
      custom columns → metrics over stage-1 metrics (`Lower(...,'measure')`), stage-2 filters → row filter or (if it
      reads a stage-1 metric) a metric filter `{ast, field: 'metric:…'}`; stage-2 breakout without aggregation → Residue.
      With re-aggregation: stage-2 breakouts must be stage-1 breakouts; each stage-2 aggregate must be
      `GRAIN_AGG` = sum|avg|min|max|median over a stage-1 aggregate → metric with `grain:{type:'include', dimensions:
      <stage-1 dims not in stage 2>, aggregate}`; running totals → Residue.
  21. `native(card)`: table/object display → raw table of all columns; else dims = `graph.dimensions` | `pie.dimension` |
      non-numeric columns; metric columns = `graph.metrics` | `pie.metric` | `scalar.field` | numeric columns → each a
      metric `Sum of <col>` = `SUM(${Q.col})`, `interpreted` (note: SQL already aggregates), `source_language:'sql'`.
  22. **Visuals** `cardVisual(card, page, position, dc)`: title = dashcard `card.title` override | card name; id
      `v-<page>-<title>-<hash>`; spec failure → degraded gap and no visual. `DISPLAY` map (below); unknown display →
      table + cosmetic gap. `stackable.stack_type` → stacked_column / stacked_bar / `format.stacked` (area); `normalized`
      → `format.percent`. `map.type:'pin'` → map_point; `scatter.bubble` → bubble. Field wells per kind (below). Sort,
      `top_n:{n, by, field}` when limit + sort by metric + dims (else cosmetic gap "row limit isn't applied"). The question's
      filters → `filters[]` items `{id:'f-<vid>-<hash>', scope:'visual', applies_to:[vid], field, english, condition,
      control:{kind:'none'}, values?, exclude?, source_ref:'card:<id>:filter'}`; filter errors → degraded gap. Parity
      check per visual with measures. `click_behavior`: crossfilter → `cross_filter`; link/url → `url`; other link → `navigate`.
  23. **Dashboards** `dashboard(d, onDash)`: `dashcards` (24-col grid) or `ordered_cards` (pre-v47, 18-col grid); one page
      per tab (`tabs`), page name `<dash> - <tab>` when >1 tab; position rescaled to 12 columns
      (`col = min(11, floor(col*12/cols))`, `width = clamp(round(size_x*12/cols))`, height = size_y). Virtual text/heading
      cards → `kind:'text'` visuals; other virtual cards (not placeholder) → cosmetic gap. Missing card → degraded gap.
      `dc.series` (multi-series) → cosmetic gap.
  24. `dashParams(d, pages, byDc)`: for each dashboard parameter, its `parameter_mappings` (normalised by
      `normalizeClause`): `["variable", ["template-tag", x]]` / `["dimension", ["template-tag", x]]` → if the tag is a
      field filter (`type:'dimension'`) → degraded gap (SQL loads `1 = 1`, filter can't reach it); else the native
      template parameter is wired (note). `["dimension", field|expression]` → the field ref in the card's scope. Not
      wired → cosmetic gap; `temporal-unit` parameter → cosmetic gap. Control kind: `date/relative`→relative_date,
      other `date/*`→date_range, `number/between|>=|<=`→range, `*/contains|starts-with|ends-with|does-not-contain`→search,
      `isMultiSelect===false`→single_select, else multi_select; default copied (non-date, non-range) else cosmetic gap.
      Page filter `{scope:'page', applies_to: vids (or [page.id] when all visuals), field, condition:null, control,
      source_ref:'dashboard:<id>:parameter:<slug>'}`. A band of `filter_control` visuals (≤4 per row, height 2) is
      inserted at the top, other visuals shifted down.
  25. `finishRelationships()`: FK metadata (`fk_target_field_id`) between migrated tables first (left, many_to_one,
      `source_ref:'fk:<fieldId>'`), then question joins; duplicate pairs dropped (inner join on an existing left rel →
      note); second path between the same two tables → `active:false`.
  26. `summary(name, input, extract)`: `source.tool:'metabase', object_type:'dashboard'`; purpose english; open questions
      deduped; `reconcile()` when an extract is given.
- **Mapping tables:**

  | Metabase `display` | neutral `kind` |
  |---|---|
  | line, area, combo, pie, pivot, scatter, funnel, waterfall, table | same |
  | bar | column (stacked_column if stacked) |
  | row | bar (stacked_bar if stacked) |
  | scalar, smartscalar | kpi (smartscalar comparison → cosmetic gap) |
  | progress, gauge | gauge |
  | object | table |
  | map | map_filled (map_point if `map.type`='pin') |
  | boxplot | box |
  | anything else | table + cosmetic gap |

  | kind | field wells |
  |---|---|
  | kpi/gauge | `values`: first metric (more → note); no metric → table |
  | table | `values`: dims + metrics |
  | pivot | `rows`/`columns` from `pivot_table.column_split` (matched to breakouts via normalizeClause/sameClause) else rows=dims[0], columns=rest; `values`: metrics |
  | scatter/bubble | ≥2 metrics: x=m0, y=m1, detail=dims, size=m2; else x=dims[0], y=metrics, detail=rest; bubble without size → scatter |
  | pie/funnel/waterfall/box/map_* | x=dims, y=metrics (pie: first only) |
  | default (line/area/column/bar/combo/stacked) | x=dims[0], color=dims[1], y=metrics (>2 dims → note) |

- **Key symbols:** `export async function metabaseDirectToSummary(input, opts)`, `export function typeOf(c)`,
  `export function jsonFiles(p, depth=5, out=[])`; internal `class Reader`, `loadExtras`, `visualEnglish`, `reconcile`;
  constants `ENGINE, DISPLAY, KIND_EN, AGG_EN, RAW_NAME, GRAIN_AGG`.
- **Inputs → Outputs:** reads JSON files under `input`; returns `{summary, residue}`; no writes, no env vars.
- **Depends on:** internal `../metabase/vendor/metabase.mjs` (`loadMetabase`), `../metabase/vendor/pmbql-normalize.mjs`
  (`normalizeClause`, `normalizeDatasetQuery`), `../../core/neutral.mjs` (`N, Residue, render, tidy, english, pretty,
  refsIn, structureEnglish`), `./mbql.mjs`, `./native.mjs`; external `node:fs`, `node:path`, `node:crypto`.
- **Used by:** `BIM_Agents/compile/compile.mjs` (`DIRECT.metabase`, dynamic import); `BIM_Agents/compile/tests/
  frontend-metabase-direct.test.mjs` (fixtures `tests/fixtures-metabase-direct/{ata-estate, retail-hand, …}`).
  `typeOf` and `jsonFiles` exports: grep `jsonFiles|typeOf` over `BIM_Agents/compile` found no external importer.
  **Usage frequency:** every compiled "BI summary" stage of a Metabase-source run (default `--reader auto`).
- **Importance:** 90% (the only Metabase path that avoids DAX; ATA route is fallback only).
- **Dead/unused:** partially — exported `typeOf`, `jsonFiles` only used internally.
- **Warnings / bugs / edge cases:**
  - `metricDef()` when the metric has no formula returns `null` but the name is still in `metricDefs`; `structured()`
    for a metric card uses `this.metricDef(id) || this.metricDefs.get(id)` so an unresolved metric card still shows its
    placeholder metric.
  - `twoStage` re-aggregation line `if (!rest.length && a2[0] !== 'sum' && !['min','max','avg','median'].includes(a2[0]))
    throw new Residue('unexpected')` is unreachable (GRAIN_AGG already restricts ops) — dead guard.
  - Join dedup check `[...scope.joins.values()].some((x) => x.rec === rec && x.alias !== alias)` — a self-join or the
    same table under two aliases is Residue (one copy per table in the summary).
  - Card loading through loadMetabase ignores `{data:[...]}` wrappers (only extras unwrap it).
  - `filterSpec` treats strings matching `^\d{4}-\d{2}-\d{2}` as dates, so a text code starting with a date never
    gets `values` (only cosmetic: condition still exact).
  - `dashboard()` assumes `dc.row` in grid units same as Metabase (no rescale of rows).
  - `templateParam` maps `boolean` template tags to `text` params.

### `BIM_Agents/compile/frontends/metabase-direct/mbql.mjs`
- **Purpose:** MBQL clause (legacy, or pMBQL after normalisation) → neutral AST. Exact Metabase semantics or Residue.
- **How it works:**
  - `isClause(x)` = array with string head. `class Lower(cx, mode='row'|'measure')`, `.e(x) → {a: ast, ty: type, f?}`.
    Literals: null→`N.null()` (ty text), number (integer/number), string, boolean. Aggregation ops (`AGG_OPS`) only in
    `measure` mode (else Residue "an aggregation (...) inside a row-level expression") → `aggInner`.
  - `aggInner(x, cx)`: plain aggregate inline; one with filters/window → `cx.helper(spec)` (hidden helper metric).
  - `aggSpec(x, cx, top)` / `lowerAggregation(x, cx) → {ast, filters?, window?, notes?, named}`.
  - `bucket(unit, x, notes)` / `trunc(unit, x, notes)` / `litRange(v, unit)` (half-open `[lo, hi)` of the unit
    containing a literal: date-only literal → day, with time → minute).
  - `cmp(op, a)`: date-literal vs temporal field → range semantics (with the field's unit; `-of-` units excluded);
    `= null` → IS NULL; `!=` on a field/expression adds `OR x IS NULL` (Metabase keeps empties); multi-value → IN / NOT IN.
  - `strMatch`: options object `{case-sensitive:false}` → LOWER both sides (string literal lowercased in JS);
    `does-not-contain` → `AND` of NOTs `OR x IS NULL`; several values → OR.
  - `timeInterval(a)`: `["time-interval", field, n|'current'|'last'|'next', unit, offN?, offUnit?, {include-current}?]` →
    `x >= lo AND x < hi` over `trunc(unit, CURRENT_TIMESTAMP)`.
- **MBQL → neutral mapping (row level):**

  | MBQL | neutral | type / note |
  |---|---|---|
  | `value` | operand | |
  | `field` | `cx.field` → `${Table.Col}` / derived bucket calc | |
  | `expression` | `cx.expression` → calc field ref | |
  | `segment` | `cx.segment` → segment's filter | boolean |
  | `absolute-datetime` | `CAST('…' AS DATE|TIMESTAMP)` (truncated to 10 chars when unit set and not minute) | timestamp |
  | `relative-datetime` current/0 | `CURRENT_TIMESTAMP()` | else `trunc(unit, DATEADD(unit, n, now))` |
  | `now` / `today` | `CURRENT_TIMESTAMP()` / `CURRENT_DATE()` | |
  | `+`/`-` with `["interval", n, unit]` | `DATEADD('unit', ±n, x)` | units minute…year only |
  | `+ - * /` | binary, unary minus → `N.neg` | `/` → number |
  | `= != < <= > >=`, `in`, `not-in` | see cmp (date ranges, null, IN) | boolean |
  | `between` | date literals on a temporal field → `x >= lo AND x < hi`; else `x >= a AND x <= b` | |
  | `and` / `or` / `not` | AND / OR / NOT | |
  | `is-null` / `not-null` | IS [NOT] NULL | |
  | `is-empty` / `not-empty` | text: `IS NULL OR = ''` / `IS NOT NULL AND <> ''`; else IS [NOT] NULL | |
  | `contains` / `starts-with` / `ends-with` / `does-not-contain` | `CONTAINS` / `STARTSWITH` / `ENDSWITH` | case-insens. via LOWER |
  | `time-interval` | range over truncated now | include-current, offsets |
  | `during` | `[lo, hi)` of the literal at unit | field + date literal only |
  | `inside` | lat/lon bounding box ANDs | |
  | `case` / `if` | `CASE WHEN … THEN … ELSE … END` | type = first non-null branch |
  | `concat` | `CONCAT(...)` | |
  | `substring` | `SUBSTR(s, start[, len])` | |
  | `length` | `LENGTH` | integer |
  | `round` | `ROUND(x)` | integer |
  | `text` / `float` / `date` / `datetime` | `CAST(x AS TEXT/NUMBER/DATE/TIMESTAMP)` | datetime with mode → Residue |
  | `datetime-add` / `datetime-subtract` | `DATEADD('unit', ±n, x)` | |
  | `datetime-diff` | `DATEDIFF('unit', a, b)` | note unless both dates & unit not minute/hour |
  | `get-day-of-week` | `DAYOFWEEK(d)+1` (Sunday=1, note) ; `'iso'` → `MOD(DAYOFWEEK(d)+6, 7)+1` | |
  | `temporal-extract` year/quarter/month/day/hour/minute | `YEAR`…`MINUTE` | else Residue |
  | `get-year/quarter/month/day/hour/minute` | `YEAR/QUARTER/MONTH/DAY/HOUR/MINUTE` | integer |
  | `month-name` | `CASE x WHEN 1 THEN 'January' …` | |
  | `day-name` | `CASE x WHEN 1 THEN 'Sunday' …` (note) | |
  | `quarter-name` | `'Q' || CAST(x AS TEXT)` | |
  | abs ceil floor sqrt exp power upper lower trim replace split-part coalesce | ABS CEIL FLOOR SQRT EXP POWER UPPER LOWER TRIM REPLACE SPLIT_PART COALESCE | |
  | `log` | `LOG10` | base 10 |
  | anything else | Residue `MBQL <op> (no neutral form)` | |

- **Temporal units (`bucket`)**: minute/hour → `DATE_TRUNC` (timestamp); day/month/quarter/year → `DATE_TRUNC` (date);
  week → `DATEADD('day', -DAYOFWEEK(x), DATE_TRUNC('day', x))` + `WEEK_NOTE` (Sunday start); minute-of-hour MINUTE,
  hour-of-day HOUR, day-of-month DAY, month-of-year MONTH, quarter-of-year QUARTER, day-of-week `DAYOFWEEK+1` (+note),
  day-of-year `DATEDIFF('day', DATE_TRUNC('year', x), x) + 1`; else Residue. `UNIT_LABEL` gives display names.
- **Aggregations (`aggSpec`)**:

  | MBQL | neutral |
  |---|---|
  | `count` / `count x` | `COUNT(1)` / `COUNT(val)` |
  | sum avg min max median | SUM AVG MIN MAX MEDIAN |
  | stddev / var | `STDDEV_POP` / `VAR_POP` (population) |
  | distinct | `COUNT_DISTINCT` |
  | percentile x p | `PERCENTILE(val, p)` (p must be a literal) |
  | cum-sum / cum-count | SUM / COUNT + `window:{type:'running_total', order_by:[dim0], partition_by:[rest]}` (only top level) |
  | count-where c | `COUNT(1)` + `filters:[c]` + `EMPTY_NOTE` |
  | sum-where x c | `SUM(x)` + `filters:[c]` |
  | distinct-where x c | `COUNT_DISTINCT(x)` + `filters:[c]` |
  | share c | `${metric:<hidden helper COUNT(1) where c>} / COUNT(1)` |
  | metric id | `${metric:<name>}` |
  | offset | Residue |
  | other (arithmetic over aggregates) | `Lower(cx,'measure')` |

  Operands go through `cx.value(...)` (rowValue). Constants: `WEEK_NOTE`, `DOW_NOTE`, `EMPTY_NOTE`, `UNITS`,
  `DATE_LIT` regex `^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$`, `AGG_FN`, `SAME`, `GET`.
- **Key symbols:** `export class Lower`, `export function lowerAggregation`, `export function bucket`, `export function
  trunc`, `export const isClause, UNIT_LABEL, WEEK_NOTE, EMPTY_NOTE`.
- **Depends on:** `../../core/neutral.mjs` (`N`, `Residue`).
- **Used by:** `metabase-direct/index.mjs`; `tests/frontend-metabase-direct.test.mjs` (`Lower, lowerAggregation, bucket`).
  `trunc`, `WEEK_NOTE`, `EMPTY_NOTE` exports: not imported anywhere else (grep). **Usage:** every Metabase direct run.
- **Importance:** 85% (all Metabase formula semantics live here).
- **Dead/unused:** `trunc/WEEK_NOTE/EMPTY_NOTE` exported but only used internally.
- **Warnings:** `round` is typed `integer` and drops Metabase's optional digits argument (only `a[0]` is used);
  `relative-datetime` check `a[0] === 'current' || a[0] === 0 && !a[1]` relies on operator precedence (intended);
  `inside` assumes argument order `[lat, lon, north, west, south, east]`; `get-day-of-week` iso formula assumes
  neutral DAYOFWEEK is 0=Sunday (comment in `trunc`).

### `BIM_Agents/compile/frontends/metabase-direct/native.mjs`
- **Purpose:** expand a native SQL question's template tags the way Metabase does.
- **How it works:** `expandNative(card, env, depth=0) → {sql, template, unreadable, params, fieldFilters, notes}`;
  `env = {cards, snippets, param(tag, card) → {name}}`. Regexes: `TAG = /\{\{\s*([^}]+?)\s*\}\}/g`,
  `OPT = /\[\[([\s\S]*?)\]\]/g`. Text split into non-optional and `[[…]]` optional chunks; `fill(chunk, optional)`
  substitutes each tag via `sub(name)` returning `[sqlText|null, templateText]`:
  - `snippet: x` / `type:'snippet'` → snippet content (missing → unreadable);
  - `#12-…` / `type:'card'` → referenced **native** question expanded recursively as `( … )` (trailing `;` stripped);
    structured question → unreadable; depth > 5 → unreadable;
  - `type:'dimension'` (field filter) → `1 = 1` (+ note when it has a default), recorded in `fieldFilters`;
  - text/number/date/boolean/untyped variable → `env.param()`; SQL gets `literal(tag, default)` (numbers unquoted when
    finite, else `'…'` with `''` escaping; arrays joined `, `), template gets `${param:<Name>}`; no default → `null`;
  - other tag types → unreadable.
  A missing value in an optional chunk drops the chunk from `sql` (template keeps `[[…]]`); in a required chunk →
  unreadable "a required variable … has no default value". Output trimmed and trailing `;` removed.
- **Key symbols:** `export function expandNative`.
- **Used by:** `metabase-direct/index.mjs` (`sqlTable`), `tests/frontend-metabase-direct.test.mjs`.
- **Importance:** 60%. **Dead:** no.
- **Warnings:** a date variable default is emitted as a text literal (note). `fieldFilters` is returned but not used by
  index.mjs (index re-reads the tag via card template-tags in `dashParams`).

