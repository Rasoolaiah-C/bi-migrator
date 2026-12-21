# P09 — BIM_Agents/compile/tests/** (compiler test suite)

ROOT = `bi-migrator_1/`. All paths below are relative to `ROOT/BIM_Agents/compile/tests/` unless stated.
Partition: 353 files (36 top-level `.mjs` files = 5,056 lines; 17 fixture folders).

## 1. Overview

- **Run:** `node --test BIM_Agents/compile/tests/` (README.md line 38; header comment of `compile.test.mjs` and `frontends.test.mjs`). Single file: `node --test BIM_Agents/compile/tests/backend-quicksight.test.mjs` (header of that file).
- **HANDOVER.md line 312:** "Compiler: `node --test BIM_Agents/compile/tests/`: **456 passed** (was 365 before the new readers)." Tests were not run for this reference (they spawn Python, sqlite, write temp dirs; the count is the HANDOVER's claim).
- **Harness:** Node built-in `node:test` (`test`, sometimes `describe`) + `node:assert/strict`. No npm deps, no mocha/jest. ES modules (`.mjs`). Many tests are *generated in loops* (one `test()` per fixture), so the total test count depends on the number of fixture inputs on disk.
- **Shared helpers:**
  - `helpers.mjs` (21 lines) — used by the frontend tests.
    - `roundTrip(summary)`: `validateSummary(summary)` (core/validate.mjs) must have `errors == []`; then `summaryToPowerBi(summary,{name: summary.source.object_name})` (backends/powerbi/build.mjs) must write ≥1 file in `out.res.files`; every metric that has a `formula` must not end up as an item with `status === 'placeholder'`. Returns the backend output.
    - `metric(s,name)`, `field(s,table,name)` (calculated field by table+name), `unresolved(s)` = metrics+calculated_fields with `confidence === 'unresolved'`.
  - `_fixture_summaries.mjs` (40 lines) — used by backend tests (omni, tableau, streamlit?). `FE` map tool → `[frontend folder, exported fn]` for 15 tools: powerbi, looker, tableau, thoughtspot, omni, mode, hex, metabase, streamlit, domo, quicksight, sisense, gooddata, microstrategy, spotfire (NOT qlik, NOT cognos, NOT the `-direct` readers — it imports `../frontends/<tool>/index.mjs`, i.e. the default/ATA-route index). `fixtureInputs()` walks `tests/fixtures/<tool>/<name>` (sorted; skips `sources.json` and `*.csv`), attaches `sources.json` from inside the input folder or from the tool folder. `fixtureSummary(fx)` dynamically imports the frontend, calls `fn(input,{sources})`, caches the `.summary` promise per `tool/name` for the process.
- **External (outside tests/) dependencies of the suite:**
  - `BIM_Agents/read/read-qlik/samples/` (Qlik samples: `retail-orders`, `sales-advanced-unbuild`, `calendar-sheet-unbuild`, `corectl-country-unbuild`, `crosstab-files-unbuild`; folder also has `map-layers`, `qlikview-retail-prj` which are unused) — used by `compile.test.mjs`. There are no Qlik fixtures under tests/.
  - `BIM_Agents/write/write-powerbi/scripts/lib/powerbi/sqlexpr.mjs` (`parseSql`) — imported by `backend-omni.test.mjs` (and others, see below).
  - Python interpreter (`$PYTHON`, `python`, `python3`, `py`) — `backend-streamlit.test.mjs` (py_compile + sqlite execution).

## 2. Tree (file / line counts)

Top-level test files (lines):

| File | Lines |
|---|---|
| _fixture_summaries.mjs | 40 |
| helpers.mjs | 21 |
| compile.test.mjs | 193 |
| frontends.test.mjs | 132 |
| core-sqlparams.test.mjs | 40 |
| backend-omni.test.mjs | 196 |
| backend-quicksight.test.mjs | 132 |
| backend-streamlit.test.mjs | 274 |
| backend-tableau.test.mjs | 122 |
| frontend-cognos-direct.test.mjs | 263 |
| frontend-domo.test.mjs / -direct | 47 / 186 |
| frontend-gooddata.test.mjs / -direct | 45 / 187 |
| frontend-hex.test.mjs / -direct | 48 / 160 |
| frontend-looker-direct.test.mjs | 152 |
| frontend-metabase.test.mjs / -direct | 40 / 240 |
| frontend-microstrategy.test.mjs / -direct | 34 / 168 |
| frontend-mode.test.mjs / -direct | 47 / 188 |
| frontend-omni.test.mjs / -direct | 43 / 300 |
| frontend-quicksight.test.mjs / -direct | 47 / 385 |
| frontend-sisense.test.mjs / -direct | 40 / 235 |
| frontend-spotfire.test.mjs / -direct | 44 / 181 |
| frontend-streamlit.test.mjs / -direct | 40 / 195 |
| frontend-tableau.test.mjs / -direct | 89 / 150 |
| frontend-thoughtspot.test.mjs / -direct | 68 / 284 |
| **total** | **5,056** |

(No `frontend-looker.test.mjs`: the ATA Looker route is tested inside `frontends.test.mjs`. No `frontend-qlik*`/`frontend-powerbi*` file: those are in `compile.test.mjs` / `frontends.test.mjs`. No `backend-powerbi.test.mjs`: Power BI backend is exercised through `helpers.roundTrip` and `compile.test.mjs`.)

Fixture folders (files / total lines; JSON files with 0 lines are single-line minified):

| Folder | Files | Lines |
|---|---|---|
| fixtures/ | 137 | 31,659 |
| fixtures-cognos-direct/ | 15 | 769 |
| fixtures-domo-direct/ | 6 | 119 |
| fixtures-gooddata-direct/ | 2 | 758 |
| fixtures-hex-direct/ | 3 | 236 |
| fixtures-looker-direct/ | 39 | 2,004 |
| fixtures-metabase-direct/ | 17 | 877 |
| fixtures-microstrategy-direct/ | 5 | 1,984 |
| fixtures-mode-direct/ | 6 | 69 |
| fixtures-omni-direct/ | 33 | 2,154 |
| fixtures-quicksight-direct/ | 6 | 2,016 |
| fixtures-sisense-direct/ | 3 | 839 |
| fixtures-spotfire-direct/ | 3 | 651 |
| fixtures-streamlit-direct/ | 18 | 640 |
| fixtures-streamlit/ | 13 | 200 |
| fixtures-tableau-direct/ | 4 | 1,003 |
| fixtures-thoughtspot-direct/ | 6 | 801 |

Full per-file listing (lines, bytes) is in §4 with each fixture folder.

## 3. Test files

### 3.1 compile.test.mjs (193 lines) — Qlik frontend, Power BI backend, validate, fallback, CLI

Imports: `frontends/qlik/index.mjs` (`qlikToSummary`), `backends/powerbi/build.mjs` (`summaryToPowerBi`), `core/validate.mjs` (`validateSummary`, `refUniverse`), `core/fallback.mjs` (`resolveResidue`), `compile.mjs` (`compile`). Inputs: `BIM_Agents/read/read-qlik/samples/<name>` (outside tests/). Module-level: `adv = qlikToSummary(sample('sales-advanced-unbuild'))`, `advPbi = summaryToPowerBi(adv.summary,{name:'Sales Advanced'})`. `measureDax(res,name)` finds a TMSL measure by name or `name (measure)`.

| Line | test() | Asserts |
|---|---|---|
| 26 | plain aggregate -> neutral formula, exact | metric `Sales`.formula = `SUM(${Orders.AMOUNT})`, confidence `exact` |
| 32 | set modifier `=` -> filter + ignore on that field -> overriding CALCULATE filter | `Sales East`.filters = `["${Targets.REGION} = 'East'"]`; grain.ignore_filters_on = `['Targets.REGION']`; DAX matches `^CALCULATE(SUM('Orders'[AMOUNT]), (NOT ISBLANK('Targets'[REGION]) && 'Targets'[REGION] = "East"))$`; no KEEPFILTERS/REMOVEFILTERS |
| 41 | set modifier `-=` -> NOT filter that intersects (KEEPFILTERS) | `Sales excl Other`.filters = `["NOT (${Targets.REGION} = 'Other')"]`, grain undefined, DAX contains `KEEPFILTERS(NOT` |
| 48 | {1<…>} ignores every selection | `Recent Sales` grain.ignore_filters_on `['*']`, filters `['${Orders.ORDER_YEAR} >= 2022']`, DAX contains `REMOVEFILTERS()` |
| 55 | TOTAL inside a ratio -> hidden helper metric with keep_selections grain | `Share of Total`.formula = `SUM(${Orders.AMOUNT}) / ${metric:Share of Total (part 1)}`; helper hidden, grain `{type:'fixed',dimensions:[],keep_selections:true}`; helper DAX = `CALCULATE(SUM('Orders'[AMOUNT]), ALLSELECTED())` |
| 64 | Avg(Aggr(Sum(X), D)) -> include grain, averaged | `Avg Customer Sales` grain `{type:'include',dimensions:['Customers.CUSTOMER_ID'],aggregate:'avg'}`; DAX `AVERAGEX(VALUES('Customers'[CUSTOMER_ID]), CALCULATE(SUM('Orders'[AMOUNT])))` |
| 70 | $(=…) inside a set -> helper evaluated over the selections, hoisted into a VAR | `Sales LY` confidence `interpreted`, filters `['${Orders.ORDER_YEAR} = ${metric:Sales LY (part 1)}']`; helper formula `MAX(${Orders.ORDER_YEAR}) - 1`; DAX starts `VAR __v1 = [Sales LY (part 1)]\nRETURN CALCULATE` |
| 78 | chart functions -> windows over the chart dimensions | `Running Sales`.window.type `running_total`, DAX `^SUMX(WINDOW(1, ABS, 0, REL, ALLSELECTED('Orders'[ORDER_MONTH], 'Orders'[ORDER_MONTH (sort)])`; `Rank`.window.type `rank`; `Share`.formula `${metric:Sales} / ${metric:Share (part 1)}` (Qlik `Column(1)`) |
| 85 | no faithful form -> unresolved + gap + residue, placeholder in the target | for `Sales Possible Segments`, `Top Segment`: formula null, confidence unresolved, a gap with `item === m.id`, in `adv.residue`, DAX = `BLANK()` |
| 96 | LOAD expressions: ApplyMap -> LOOKUP -> LOOKUPVALUE; Month() -> name + hidden sort field | calc field `REGION` = `LOOKUP(${Map - RegionMap.REGION_NAME}, ${Map - RegionMap.REGION_CODE}, ${Orders.REGION_CODE (source)}, 'Other')`; `ORDER_MONTH` = `MONTHNAME(${Orders.ORDER_DATE})`, sort_by `ORDER_MONTH (sort)`; TMSL column sortByColumn `ORDER_MONTH (sort)` |
| 106 | a measure named like a column of its table gets "(measure)", not "(2)" | TMSL measure names include `Target (measure)`; none end with ` (n)` |
| 112 | derived calendar fields keep number types and guard empty dates | calendar-sheet-unbuild: `Order Date Year` type `integer`, formula `CASE WHEN (${Orders.Order Date} IS NULL) THEN NULL ELSE YEAR(${Orders.Order Date}) END` |
| 127 (loop ×5) | `${name}: summary passes its checks and builds (counts match ATA's converter)` | validate errors [] ; `counts.unresolved`; backend `res.summary.measures/visuals/relationships`; items ≥ tables+metrics+calc fields. Expected: retail-orders 13 measures/40 visuals/5 rels/0 unresolved; sales-advanced-unbuild 21/12/2/2; calendar-sheet-unbuild 2/8/0/0; corectl-country-unbuild 1/2/0/0; crosstab-files-unbuild 4/4/0/0 |
| 141 | validate rejects unknown references and unparsable formulas | sets `Sales` to `SUM(${Orders.NOPE})` and `Customers` to `SUM(${Orders.AMOUNT}` → errors match `unknown reference(s): Orders.NOPE` and `metric Customers: does not parse` |
| 150 | fallback cache: a valid cached answer resolves a residue item; an invalid one is rejected | `resolveResidue(..., {mode:'off', cacheDir})` first → cacheHits 0; then writes `fallback-cache.json` keyed by sha1 of `[kind, normalized source_expression, sorted matching column refs]` (re-implements the cache key — brittle); `Top Segment` → `MAX(${Customers.SEGMENT})`, `Sales Possible Segments` → `SUM(${Orders.NOT_A_COLUMN})`; second run: cacheHits 2, rejected 1, `Top Segment` confidence `interpreted` and its gap removed, `Sales Possible Segments` still unresolved, validate errors [] |
| 179 | --stage summary stops for review; --stage write refuses without an approval | `compile({from:'qlik',to:'powerbi',app:corectl-country-unbuild,run,stage:'summary'})` code 0, `02-summary/bi-summary.json` exists, no `03-write-powerbi`; stage write rejects `/records no approval/`; after appending `## Approval (test)\n\n- **Status:** approved` to `02-summary/review.md`, write succeeds, `report.write.pbip` exists, `03-write-powerbi/{build-plan.md,write-report.json,write-report.md}` exist |

Total: 12 + 5 + 3 = **20 tests**.

### 3.2 frontends.test.mjs (132 lines) — core/daxlower, Power BI source, Looker via ATA, connections

Imports: `frontends/powerbi/index.mjs` (`powerbiToSummary`), `frontends/looker/index.mjs` (`lookerToSummary`), `helpers.roundTrip`, `backends/powerbi/build.mjs`, `core/daxlower.mjs` (`DaxLowering`). A tiny model: tables `Sales`(Amount, Region, Status, OrderDate; measure Total), `Date`(Date, Year); relationship Sales→Date.

| Line | test() | Asserts |
|---|---|---|
| 30 | CALCULATE boolean filter replaces the column filter; KEEPFILTERS intersects | `CALCULATE(SUM(Sales[Amount]), Sales[Region] = "East")` → formula `SUM(${Sales.Amount})`, filters `["${Sales.Region} = 'East'"]`, ignore_filters_on `['Sales.Region']`; `CALCULATE([Total], KEEPFILTERS(Sales[Status] IN {"A","B"}))` → `${metric:Total}`, filters `["${Sales.Status} IN ('A', 'B')"]`, grain undefined |
| 41 | ATA sqlexpr NULL guards are dropped | `KEEPFILTERS(NOT ISBLANK(Sales[Status]) && Sales[Status] IN {"X"})` → filters `["${Sales.Status} IN ('X')"]`; `tiny.row('IF(ISBLANK(..)\|\|ISBLANK(..), BLANK(), Sales[Amount]*2)')` → 0 notes |
| 48 | ALL / ALLEXCEPT / ALLSELECTED -> grain; a CALCULATE inside DIVIDE -> hidden helper | `DIVIDE([Total], CALCULATE([Total], ALL(Sales)))` → `${metric:Total} / ${metric:Share (part 1)}`, helper grain `{type:'view',ignore_filters_on:['*']}`; ALLEXCEPT → `{type:'fixed',dimensions:['Sales.Region']}`; ALLSELECTED() → `{type:'fixed',dimensions:[],keep_selections:true}` |
| 58 | time intelligence -> structured field | TOTALYTD → `{type:'ytd',date:'Date.Date'}`; SAMEPERIODLASTYEAR → `prior_year`; DATESINPERIOD(..,-3,MONTH) → `{type:'rolling',date:'Date.Date',n:3,unit:'month'}` |
| 64 | iterator over VALUES -> include grain; RANKX -> window | AVERAGEX(VALUES(Region)) → include/avg; `RANKX(ALL(Sales[Region]),[Total])` → window `{type:'rank',order_by:['Sales.Region'],partition_by:[],direction:'desc'}` |
| 71 | no faithful equivalent -> Residue, never a guess | USERELATIONSHIP and CONCATENATEX throw (message names the function) |
| 77 | Power BI: filter-context fixture lowers fully and builds back | `fixtures/powerbi/fixture_03_filter_context.bim`: 0 unresolved metrics; `Sick Hours`.filters `["${ABSENCE_RECORDS.ABSENCE_TYPE} = 'Sick'"]`; roundTrip |
| 84 | Power BI: DAX date table -> generated SQL table + calculated fields; time intelligence builds | `fixture_02_time_intelligence.bim`: table `DimDate`.physical.sql matches `GENERATOR(ROWCOUNT => 3287)`; field `DimDate.Month` = `MONTHNAME(${DimDate.Date})`, sort_by `MonthNo`; `YTD Absence Hours` TI `{ytd, DimDate.Date}`; built DAX contains `DATESYTD('DimDate'[Date])` |
| 95 | Power BI: PBIP project with report pages, slicers, RLS and parameters | `fixtures/powerbi/complex-pbip`: ≥3 pages, >20 visuals, ≥1 security role, >10 parity_checks; roundTrip |
| 104 | Looker via ATA: LookML expressions kept as source, same coverage as ATA | `fixtures/looker/complex-retail` + `fixtures/looker/sources.json`: source.tool `looker`; `Completed Revenue` source_language `lookml`, filters `["${Order Fact.Order Status} IN ('COMPLETE', 'SHIPPED')"]`; `Customer Count`.filter_tables `['Order Fact']`; field `Order Fact.Order Week` = `DATE_TRUNC('week', ${Order Fact.Order Raw})`; unresolved metrics exactly `['Big Order Count','Channels List','Revenue Yoy Pct','Selected Metric']`; roundTrip |
| 119 | connections.json (resolved at Pre-check) repoints the model at the real warehouse | sources `{'*':{class:'snowflake',server:'<server>',dbname:'RETAIL'}}`; resolved `{type:'snowflake',host:'acme.eu-west-1',database:'RETAIL',warehouse:'BI_WH',complete:true}` → partition M contains `Snowflake.Databases("acme.eu-west-1", "BI_WH")`; `complete:false` → M identical to before |

Total **11 tests**.

### 3.3 core-sqlparams.test.mjs (40 lines) — core/sqlparams.mjs

| Line | test() | Asserts |
|---|---|---|
| 17 | defaults become typed SQL literals; the template is kept; a missing default is NULL with a gap | `bindSqlParams` on params n=5 (number), d='2025-01-01' (date), r="O'Hara", l=['A','B'], x (no default) → SQL `select * from t where a >= 5 and d >= DATE '2025-01-01' and r = 'O''Hara' and c in ('A', 'B') and z = NULL`; `physical.sql_template` keeps original; table without sql untouched (same object); input not mutated; `gaps.length === 2` |
| 28 | mode pipeline-liquid: no backend output carries a raw ${param:...} | `fixtures-mode-direct/pipeline-liquid` via `modeDirectToSummary` (+ its sources.json): summary tables contain `${param:`; for each of the 5 backends (powerbi, tableau, quicksight, streamlit, omni) output files never match `(=|>=|<=|\()\s*\$\{param:`; contain `d.region = 'West'`; `res.gaps` has a `kind:'parameter'` gap whose detail matches `fixed at the default` |

### 3.4 backend-omni.test.mjs (196 lines) — backends/omni/build.mjs + sql.mjs

Imports `summaryToOmni`, `OmniSql`, `parseYaml` (from `frontends/omni/vendor/powerbi/yaml.mjs`), `omniToSummary` (ATA Omni frontend), `parseSql` from `../../write/write-powerbi/scripts/lib/powerbi/sqlexpr.mjs` (outside compile/), `REF` from core/validate. Fixtures: `fixtureInputs()` (every `fixtures/<tool>/<input>` for the 15 FE tools).
- `summaryIds(s)`: ids of tables, calculated_fields, metrics, parameters, filters, interactions, security, page visuals (mirrors bim-verify `summary_items`).
- `checkModel(res,label)`: parses every `*.view`/`*.topic` YAML and `model/relationships.yaml`; each view has `table_name` or `sql`; each dimension/measure has `sql` or `aggregate_type`; every `${view.field}` in sql, every filter key, every `level_of_detail.fixed/always_include` resolves to a defined field; relationships' views exist and `on_sql` refs resolve; topic base_view and nested joins exist; `access_filters[].field` resolves; for each `*.import.json` dashboard: `metadata.layouts.lg.length == tiles`, each tile's `join_paths_from_topic_name` is a topic, tile fields/sorts/filters/pivots resolve.

| Line | test() | Asserts |
|---|---|---|
| 86 (loop over all fixture inputs) | `omni backend: ${tool}/${name}` | res.label `Omni`; entry file exists; every summary id appears in items; status ∈ {built, adapted, placeholder, skipped}; a placeholder metric must have a note and a gap with `field === m.name`; `checkModel` |
| 104 | omni backend: the model and dashboards read back through ATA's Omni reader | for powerbi/complex-pbip, looker/complex-retail, quicksight/complex-retail, domo/beast-mode-matrix, tableau/retail-joins.twb: writes files to tmp (`.import.json` → `.export.json` via `asExport`, skips README.md and `.v2.json`), reads back with `omniToSummary(dir,{sources:{'*':{class:dialect,server:'srv',dbname:'DB'}}})`; all visible measure labels read back by name; count of visible measures == `res.summary.measures`; read-back visuals == tiles == `res.summary.visuals` |
| 128 | omni backend: measures carry filters, levels of detail and derived SQL | powerbi/complex-pbip: `sales.total_sales` = `{label:'Total Sales',aggregate_type:'sum',sql:'${sales.amount}',description,format:'usdcurrency_2'}`; `margin_pct`.sql `${sales.gross_margin} / NULLIF(${sales.total_sales}, 0)`; `online_sales`.filters `{'sales.channel':{is:'Online',cancel_query_filter:true}}`; `share_of_total_part_1`.level_of_detail `{aggregate_type:'sum',fixed:[],cancel_query_filters:true}`; `sales_ytd`.sql `NULL`; item `sales.region_rank` placeholder; a `security` gap. looker/complex-retail: `completed_revenue`.filters `{'order_fact.order_status':{is:['COMPLETE','SHIPPED']}}`; `revenue_per_customer` aggregate sum, LOD `{aggregate_type:'max',always_include:['order_fact.customer_key']}`; `p90_line_value`.percentile 90. quicksight/complex-retail: `revenue_share_total_part_1` LOD `{aggregate_type:'sum',fixed:[]}`; `revenue_share_of_region_part_1` LOD cancel_query_filters true; table item placeholder (no warehouse connection) |
| 162 | omni backend: BI Migrator connections.json repoints schemas and the SQL dialect | tableau/retail-joins.twb with schemas removed; connections `{type:'sqlserver',host:'sql01',database:'Sales',schema:'dbo',complete:true}` → dialect `sqlserver`, `model/orders.view` schema `dbo`, `order_id`.sql `[ORDER_ID]`, README matches `sqlserver at sql01 / Sales`; incomplete → dialect `snowflake` |
| 179 | omni sql: canonical neutral functions in each warehouse dialect | `OmniSql(dialect).row(parseSql(..))`: snowflake `DATEDIFF('day',A,B)` → `DATEDIFF(day, ${t.a}, ${t.b})`; postgres DATEDIFF month → `(CAST(EXTRACT(YEAR FROM b) AS INTEGER) - ...)*12 + ...`; postgres `DATEADD('quarter',1,A)` → `${t.a} + (3 * 1) * INTERVAL '1 month'`; sqlserver `IFF(A>0,TRUE,FALSE)` → `CASE WHEN ${t.a} > 0 THEN 1 ELSE 0 END`; sqlserver `A >= 500` → `CASE WHEN (..) THEN 1 WHEN NOT (..) THEN 0 END`; bigquery `DATE_TRUNC('week',D)` with D date → `DATE_TRUNC(${t.d}, ISOWEEK)`, without type throws `needs a known DATE or TIMESTAMP`; databricks `DAYOFWEEK(D)` → `DAYOFWEEK(${t.d}) - 1`; snowflake `DATE(Y,M,1)` → `DATE_FROM_PARTS(...)`; `MONTHNAME_FULL` → `CASE MONTH(${t.d}) WHEN 1 THEN 'January'...`; `A / B` → `${t.a} / NULLIF(${t.b}, 0)`; bigquery `A || '-'` → `CONCAT(CAST(${t.a} AS STRING), CAST('-' AS STRING))`; sqlserver SPLIT_PART throws; `SUM(A)` in row context throws `aggregate SUM` |

### 3.5 backend-quicksight.test.mjs (132 lines) — backends/quicksight/build.mjs via compile.mjs

Unlike `_fixture_summaries`, this file builds summaries through the **CLI function** `compile({from:tool,to:'quicksight',stage:'summary',app,run,sources,llm:'off','write-extract':true})` (console.error silenced) and reads back `02-summary/bi-summary.json`. Inputs: **every** folder under `fixtures/` (all tools present there — it does not filter by FE map; `fixtures/` contains no qlik/cognos so this is the same 15 tools), skipping `sources.json` and `.csv`; `sources` is the *path* of sources.json. Because `compile()` uses `--reader auto` by default (assumption: direct reader first), these summaries may come from the `-direct` readers, unlike backend-omni/tableau which use `frontends/<tool>/index.mjs`.

| Line | test() | Asserts |
|---|---|---|
| 43 (loop) | `QuickSight: ${tool}/${name} builds a valid definition that accounts for every summary item` | `res.validationErrors == []` (QsKit validator); every `.json` file parses; `res.entry === 'quicksight/analysis.json'`; all ids (tables, calc fields, metrics, parameters, filters, security, visuals) in items; statuses valid; each visual references ≤1 `DataSetIdentifier`; placeholder metrics have a note |
| 67 | QuickSight: metric filters, fixed grain, windows and time intelligence | powerbi/complex-pbip: `Online Sales` = `sum(ifelse({Channel} = "Online", {Amount}, NULL))`; `Share of Total (part 1)` = `min(sumOver({Amount}, [], PRE_FILTER))`; `Region Rank` = `denseRank([{Total Sales} DESC])`; `Sales LY` = `periodOverPeriodLastValue({Total Sales}, {Date}, YEAR, 1)`; `Big Orders` ~ `^sum(ifelse({Amount} >= ${BigOrderThreshold}, {Row count (1 per row)}, NULL))$`. domo/beast-mode-matrix: `Fixed Filter None` = `min(sumOver({Sales}, [{Region}], PRE_FILTER))`; `Fixed By Region` = `sum({Sales}, [{Region}])`; `Fixed Total` = `sumOver(sum({Sales}), [], POST_AGG_FILTER)`; `Fixed Add City` placeholder (INCLUDE has no QS form). tableau/retail-joins.twb: `Running Revenue` = `runningSum(sum({Revenue}), [{Order Date (Year)} ASC])`; `Revenue Rank` = `rank([sum({Revenue}) DESC])`; `Selected Metric` = `ifelse(${MetricChoice} = "Revenue", sum({Revenue}), sum({Units}))` |
| 90 | QuickSight: row-level functions, date parts and a dimension aggregated in a fact dataset | quicksight/complex-retail calc fields: `Order Quarter` = `truncDate('Q', {ORDER_DATE})`; `Days To Ship` = `dateDiff(truncDate('DD', {ORDER_DATE}), truncDate('DD', {SHIP_DATE}), 'DD')`; `Customer Label` = `concat(concat(concat({CUSTOMER_NAME}, " ("), toString({CUSTOMER_KEY})), ")")`; `Channel Group` = `ifelse(in({ORDER_CHANNEL}, ["ONLINE", "APP"]), "Digital", ({ORDER_CHANNEL} = "STORE"), "Retail", "Other")`. looker/complex-retail `Avg List Price` ~ `^avg(min({List Price}, [{...}]))$`, status `adapted` |
| 107 | QuickSight: connections.json resolved at Pre-check repoints the datasets | looker/complex-retail; `quicksight/datasources-needed.json` dataSources all have server `acme.eu-west-1`, database `SALES_DW`; incomplete → no server `x` |
| 119 | QuickSight: compile.mjs --to quicksight writes the build, plan and report | `compile({from:'tableau',to:'quicksight',stage:'all',app:fixtures/tableau/retail-joins.twb,...})` code 0; `03-write-quicksight/build/quicksight/analysis.json` exists; `datasets/` ≥1 file; write-report.json target `quicksight`; build-plan.md matches `→ Amazon QuickSight`; `report.write.entry` path |

### 3.6 backend-streamlit.test.mjs (274 lines) — backends/streamlit/build.mjs (+ sql.mjs) on SQLite

Imports `summaryToStreamlit`. Python discovered at load: first of `$PYTHON`, `python`, `python3`, `py` whose `--version` exits 0 (`PY`). `summaryOf(tool,input)` imports `frontends/<tool>/index.mjs` and calls `<tool>ToSummary` (the default `frontends/<tool>/` index = ATA route, not `-direct`), with sources.json from the input folder or its parent. Fixture list: every `fixtures/<tool>/<entry>` (no sources.json/.csv).

Data used for numeric checks (in-test constants): `CUSTOMERS` = (1 Ann East), (2 Bob West), (3 Cy East), (4 Di West), (5 Ed North); `SALES` 8 rows `[id,date,customer,channel,amount,cost]`: (1,2023-01-15,1,Online,120,70), (1,2023-01-15,1,Online,30,10), (2,2023-02-10,2,Store,80.5,40), (3,2023-02-20,3,Online,200,150), (4,2024-03-05,1,Partner,50,20), (5,2024-03-18,4,Store,300.25,100), (6,2024-07-01,2,Online,99.99,60), (7,2024-07-04,3,Store,15,5). `runQueries(spec, extra)` writes a Python script that creates SQLite tables `CUSTOMERS(CUSTOMER_KEY,NAME,REGION)` and `SALES(ORDER_ID,ORDER_DATE,CUSTOMER_KEY,CHANNEL,AMOUNT,COST)`, replaces `{where}`/`{where:group}` slots (empty unless supplied) and `{{p:name}}` with `:name` bound to parameter defaults, executes every element's SQL and returns rows as JSON. `close()` compares with 1e-6 tolerance (null-safe). `shop(extra)` builds a hand-written bi-summary (`summary_version '1.0'`, data source `ds` postgres, tables Sales/Customer, relationship Sales.CustomerKey→Customer.CustomerKey, calc fields `Year`=`YEAR(${Sales.OrderDate})`, `Month`=`DATE_TRUNC('month', ${Sales.OrderDate})`, `Lifetime`=`${metric:Customer Lifetime}`, metrics `Total`=`SUM(${Sales.Amount})`, hidden `Customer Lifetime` with fixed grain on `Sales.CustomerKey`).

| Line | test() | Asserts |
|---|---|---|
| 36 (loop over fixtures/) | `streamlit backend: ${tool} / ${basename} accounts for every summary item` | all summary ids in items; files `streamlit_app.py`, `queries.py`, `requirements.txt`; entry `streamlit_app.py`; statuses valid; every placeholder has a note; `queries.py` has no `[object Object]` or `undefined`; if Python: every `.py` written to tmp compiles with `python -m compileall -q` (exit 0) |
| 99 | sqlite-pbip (ATA powerbi-to-streamlit fixture) through the summary: the queries return the Power BI numbers (skip if no python) | `fixtures-streamlit/sqlite-pbip` via `powerbiToSummary`; `summaryToStreamlit(s,{dialect:'sqlite'})` → 0 placeholders; element `Total` Total Sales = 995.74 (sum of amounts); `Sales by Region` East/West Total Sales and Online Sales; no North bar; `Region Table` Customers per region (East 2, West 2, North 1), `Avg Order` = total / distinct order ids, `Share` = region / grand total; `Net Sales Trend` per date = amount × 0.9 (SELECTEDVALUE default 0.1); `Margin by Size` (visual filter Channel IN Online,Store; Size Big if amount ≥100) Margin = Σ(amount−cost), Sum of Cost; `Region Rank` West 1, East 2 ("West 480.74 > East 415") |
| 160 | structured fields on SQLite: fixed / include / exclude grain, filter tables, windows, period comparisons, per-row fixed (skip if no python) | metrics: `All Regions` (view grain ignore `*`), `Region Total` (fixed Customer.Region), `Avg Customer Sales` (include Sales.CustomerKey avg), `Year Total` (exclude Customer.Region), `Buying Customers` (`COUNT(1)` on Customer with filter_tables [Sales]), `Running` (running_total by Sales.Month), `Pct` (percent_of_total), `Previous` (lookup offset −1), `Last Year` (prior_year), `YTD` (ytd), `Online` (filter Channel='Online'), `Big Customer Sales` (`SUM(CASE WHEN ${Sales.Lifetime} >= 200 THEN ${Sales.Amount} END)` = per-row FIXED). Visual filter `f-st` on v-reg: Channel <> 'Partner'. Visuals: By Region (table), By Region and Year, By Year (column), By Month (line), Card (kpi). Asserts no placeholder/skipped item (except interactions); By Region: Total respects visual filter, All Regions ignores it, Region Total keeps only region filter, include grain average, Buying Customers = distinct customers with sales, Pct, Online, Big Customer Sales; By Region and Year: Total / Region Total / Year Total; By Year: 2024 Last Year = 2023 sum, 2023 Last Year null; By Month: Total, Running, Previous, YTD; Card: Buying Customers = 4 distinct, Avg Customer Sales = mean lifetime |
| 236 | sidebar filters reach the groups that take them (skip if no python) | metric `All` ignores `Customer.Region`; page filter `f-r` multi_select on Customer.Region; exactly one query group (`e.scopes`) takes the filter; with `AND <filter expr> IN ('East')` injected, Total = East sum, All = grand total |
| 253 | connections.json repoints the app; non-warehouse sources are gaps | data source snowflake + table `File` loaded from `x.qvd` (`kind:'unreadable'`); connections `{host:'acme.eu-west-1',database:'SALES_DW',warehouse:'WH',complete:true}` → `.streamlit/secrets.toml.example` mentions `acme.eu-west-1, database SALES_DW, warehouse WH`; dialect snowflake; table `t-f` placeholder; a `table` gap mentioning `x.qvd`; no `.streamlit/secrets.toml` generated |
| 265 | a page filter that reads ${param:X} binds the parameter instead of skipping the visual | `quicksightDirectToSummary(fixtures/quicksight/complex-retail)`; summary filters contain `${param:`; no item note `unknown field param:`; queries.py contains `:p_asofdate` |

### 3.7 backend-tableau.test.mjs (122 lines) — backends/tableau/build.mjs (+ formula.mjs, vendor tds/sheets/xmlw)

Imports `compile`, `summaryToTableau`, `parseXml`/`findAll` (`frontends/tableau/vendor/xml.mjs`), `tableauToSummary` (ATA Tableau frontend). Inputs: every `fixtures/<tool>/<entry>` plus Qlik samples `sales-advanced-unbuild` and `retail-orders` from `BIM_Agents/read/read-qlik/samples` (if present). Each is run through `compile({from,to:'tableau',app,run,stage:'all',sources?})` — **no `llm`, no `cache-dir`** (defaults: llm off, cache `~/.bi-migrator/compile-cache`), `--reader auto` (direct reader first). Results are stored in module-level `built` map used by later tests (order-dependent).

| Line | test() | Asserts |
|---|---|---|
| 37 (loop) | `${tool}/${name}: compiles to a Tableau workbook that parses and accounts for every summary item` | report.status `ok`; `report.write.entry` ends `.twb` and exists; XML parses with ≥1 `datasource`; `03-write-tableau/write-report.json` target `tableau`; all summary ids present; build-plan.md starts `# Build plan: <object_name> → Tableau`; placeholder metric/calc items have target_expression matching `^// UNTRANSLATED[\s\S]*\nNULL$`; read back with `tableauToSummary(file)`: every non-skipped metric appears by name (or `name (…)`) |
| 73 | Power BI fixture: aggregates, filters, parameters, LOD and table calcs | complex-pbip: `Total Sales` = `SUM([AMOUNT])` built; `Customer Count` = `COUNT([CustomerKey])`; `Online Sales` ~ `^MIN({EXCLUDE [CHANNEL] : SUM(IF ([CHANNEL] = "Online") THEN [AMOUNT] END)})$` status adapted; `Big Orders` references `[Parameters].[Parameter 1]`; `Share of Total (part 1)` ~ `^MIN({FIXED : [Calculation_\d+]})$`; `Region Rank` ~ `^RANK_DENSE([Calculation_\d+], 'desc')$`; `Sales YTD` contains `DATETRUNC('year', {FIXED : MAX([Date])})`; `Order Size` = `IF [AMOUNT] >= 500 THEN "Large" ELSEIF [AMOUNT] >= 100 THEN "Medium" ELSE "Small" END`; `Sales by Ship Date` placeholder; twb contains `<relationship>`, `class='snowflake'`, `<dashboard name='Executive Overview'`, `type-v2='filter'`, `tsc:tsl-filter`; security items statuses `adapted,skipped` (West Managers adapted, Online Only skipped) |
| 96 | Domo + Qlik fixtures: include grain, running total, rank | domo/beast-mode-matrix `Fixed Add City` = `MAX({INCLUDE [City] : SUM([Sales])})`; qlik/sales-advanced-unbuild `Running Sales` = `RUNNING_SUM(SUM([AMOUNT]))`, `Rank` = `RANK(SUM([AMOUNT]), 'desc')` |
| 103 | connections.json (resolved at Pre-check) repoints the workbook at the real warehouse | looker/complex-retail: twb contains `server='acme.eu-west-1'`, `dbname='SALES_DW'`, `warehouse='BI_WH'`; incomplete → not |
| 115 | a table with no warehouse source is kept, on a connection to set, and reported | omni/complex-retail first table status `adapted`; `x.twb` has `class='genericodbc'`; a `connection` gap |

### 3.8 ATA-route frontend tests (frontend-<tool>.test.mjs) — `frontends/<tool>/index.mjs` + vendored ATA converter + core/pbimodel + core/daxlower

Pattern: `<tool>ToSummary(fixtures/<tool>/<input>, {sources})` → assertions on `source.*`, a few metric/calc formulas (neutral language, `${Table.Column}` refs, `${metric:Name}`), the **exact sorted list of unresolved names** (ATA's own `BLANK()` placeholders + what core/daxlower cannot lower), then `roundTrip(summary)` (validate + Power BI backend, no metric with a formula becomes a placeholder). Common sources stub `SF`/`snowflake` = `{'*':{class:'snowflake',server:'acct…',warehouse:'WH',dbname:…}}`.

#### frontend-domo.test.mjs (47) — `frontends/domo/index.mjs`
| Line | test() | Asserts |
|---|---|---|
| 16 | Domo beast-mode-matrix: Beast Modes keep their text; FIXED forms lower to grain | fixtures/domo/beast-mode-matrix, sources `{'*':{snowflake acct/WH/ANALYTICS/PUBLIC}}`; table name `Synthetic Beast Mode Matrix` (T); source.tool `domo`; `Fixed Remove Category` source_language `beast mode`, source_expression ``AVG(AVG(`Unit_Price`) FIXED (REMOVE `Category`))``, grain `{type:'view',ignore_filters_on:['T.Category']}`; `Fixed Add City` grain `{type:'include',dimensions:['T.City'],aggregate:'max'}`; calc `Logic Between` = `CASE WHEN ((${T.Value} >= 10) AND (${T.Value} <= 20)) THEN 'Mid' ELSE 'Other' END`; unresolved = ATA [`Logic Like Single`, `Unsupported Convert Tz`, `Window Lag`, `Window Lead`, `Window Ntile`, `Window Rank`, `Window Running Sum`] + lowering [`Aggregate Sum Distinct`] (8 total); roundTrip |
| 36 | Domo e2e-sales: aggregate Beast Mode -> metric, row Beast Mode -> calculated field | `Margin Pct` = `CASE WHEN (SUM(${Sales.amount}) = 0) THEN 0 ELSE (SUM(${Sales.profit}) / SUM(${Sales.amount})) END`; `Days Open` source ``DATEDIFF(`closed_at`, `created_at`)`` → `DATEDIFF('day', ${Sales.created_at}, ${Sales.closed_at})`; 0 unresolved |

#### frontend-gooddata.test.mjs (45) — `frontends/gooddata/index.mjs`
| Line | test() | Asserts |
|---|---|---|
| 12 | GoodData complex-retail: MAQL WHERE -> filters, BY ALL -> grain; only ATA placeholders unresolved | sources keyed `demo-snowflake`; object_type `workspace`; `Completed Revenue` maql `SELECT SUM({fact/net_revenue}) WHERE {label/status.name} IN ("complete", "shipped")` → `SUM(${Order.Net Revenue (fact)})` + filters `["${Order.Status} IN ('complete', 'shipped')"]`; `Order Count` = `COUNT_DISTINCT(${Order.Order})`; `Region Share (part 1)` grain `{type:'view',ignore_filters_on:['Customer.Region']}`; unresolved [`Revenue LY`,`Revenue Rank`,`Running Revenue`]; first page >20 visuals |
| 30 | GoodData: a single layout file with no dashboards -> model only | `fixtures/gooddata/test_workspace_orders.json`; `Avg Order Value` = `${metric:Net Revenue} / ${metric:Order Count}`; 0 unresolved; 0 pages |
| 39 | GoodData e2e-sales | `Web Revenue`.filters `["${Orders.Channel} = 'web'"]`; 0 unresolved |

#### frontend-hex.test.mjs (48) — `frontends/hex/index.mjs`
| Line | test() | Asserts |
|---|---|---|
| 15 | Hex complex-retail: SQL cells -> tables, explore filters, Python cell reported | object_type `project`, name `Complex Retail`; tables [`monthly`,`orders`,`product_rank`]; `monthly` SQL starts `WITH orders AS`; `Distinct count of ORDER_ID` = `COUNT_DISTINCT(${orders.ORDER_ID})` (source `COUNT(DISTINCT ORDER_ID)`, lang sql); `Count of Records (orders)` source `COUNT(*)`; `ORDER_DATE (Week)` = `DATE_TRUNC('week', …)`; visual filter conditions [`${orders.NET_REVENUE} >= 0`, `${orders.ORDER_DATE} >= '2025-01-01T00:00:00'`, `${orders.REGION} IN ('West', 'East')`]; gap `Python cell forecast not converted`; 0 unresolved; 2 pages |
| 36 | Hex e2e-sales (folder + sources.json) and a single project file | e2e-sales `Average of Orders` = `AVG(${by_region.Orders})`; `commerce-dashboard.hex.yaml`: name `Commerce Dashboard`, `Sum of Revenue` = `SUM(${commerce_joined.Revenue})`, 6 visuals; 0 unresolved each |

#### frontend-metabase.test.mjs (40) — `frontends/metabase/index.mjs`
| Line | test() | Asserts |
|---|---|---|
| 15 | Metabase estate (metadata + dashboards + pMBQL cards): custom expressions keep their MBQL | object_type `dashboard`; `Order Fact.Size Bucket` lang `mbql`, source starts `["case"`, formula `CASE WHEN (${Order Fact.Sales Amount} > 1000) THEN 'Large' ELSE 'Small' END`; `Days to Now` = `DATEDIFF('day', ${Order Fact.Order Date}, CURRENT_TIMESTAMP())`; ≥3 pages; 0 unresolved |
| 29 | Metabase e2e-sales: segment filter, FK aggregation, native SQL question | `Big Orders` = `COUNT(1)` filters `['${Orders.Amount} > 100']`; `Orders.Double` = `${Orders.Amount} * 2` (mbql); table `Region Revenue (SQL)` with physical.sql; 0 unresolved |

#### frontend-microstrategy.test.mjs (34) — `frontends/microstrategy/index.mjs`
| Line | test() | Asserts |
|---|---|---|
| 12 | MicroStrategy bundle: facts on their fact table, metric arithmetic, dossier chapters -> pages | `fixtures/microstrategy/bundle.json`; object_type `dossier`; `Profit Margin Pct` lang `microstrategy`, source `{Total Gross Profit} / {Total Net Revenue}` → `${metric:Total Gross Profit} / ${metric:Total Net Revenue}`; `Units Sold` = `SUM(${ORDER_FACT.QUANTITY_ORDERED})`; 0 unresolved; pages [`Revenue by Region and Category`,`Monthly Revenue Trend`,`Channel Performance`] |
| 26 | MicroStrategy e2e-sales: Count<Distinct=True>; a level metric stays unresolved as in ATA | `Orders` = `COUNT_DISTINCT(${ORDER_FACT.ORDER_ID})`; unresolved [`Region Share`] (source `{Revenue Total} / {~+, Region}`) |

#### frontend-mode.test.mjs (47) — `frontends/mode/index.mjs`
| Line | test() | Asserts |
|---|---|---|
| 15 | Mode e2e-sales (folder + sources.json): each query is a SQL table, chart aggregations are metrics | object_type `report`, name `E2E Sales`; tables [`Monthly`,`Orders`]; Orders SQL contains `where o.amount >= 10`; `Sum of amount` = `SUM(${Orders.amount})` (sql, `SUM(amount)`); `Count of order_id` = `COUNT(${Orders.order_id})`; 0 unresolved |
| 32 | Mode report JSON files: fixture shape and the API shape (_embedded) | `report-fixture.json` metrics [`Sum of revenue`,`Sum of revenue (Region Revenue)`]; `report-r1.json` without sources: name `Monthly Revenue Report`, gap `Mode data source 49894`; 0 unresolved each |
| 45 | Mode: a folder with no report JSON is an error, not an empty summary | input `e2e-sales/sources.json` rejects `/no Mode report JSON/` |

#### frontend-omni.test.mjs (43) — `frontends/omni/index.mjs`
| Line | test() | Asserts |
|---|---|---|
| 15 | Omni complex-retail: measure filters, cross-view measures, same coverage as ATA | object_type `dashboard`; `Completed Revenue` lang `omni sql`, source `${orders.sale_price}` → `SUM(${Orders.Sale Price})` filters `["${Orders.Status} IN ('complete', 'shipped')"]`; `Online Orders` filters `["${Orders.Channel} IN ('ONLINE')", "${Orders.Is Big} IN ('true')"]`; `Revenue per Order` = `${metric:Total Revenue} / ${metric:Order Count}`; `User Count`.filter_tables `['Orders']`; `Created At (Month)` = `DATE(YEAR(..), MONTH(..), 1)`; unresolved [`Channel List`,`P90 Price`,`Running Revenue`]; gap mentioning `access_filters` |
| 35 | Omni e2e-sales (sources.json): fully lowered | `Completed Amount` filters `["${Orders.Status} IN ('complete')"]`; `Unique Users` = `COUNT_DISTINCT(${Orders.User ID})`; 2 visual filters; 0 unresolved |

#### frontend-quicksight.test.mjs (47) — `frontends/quicksight/index.mjs`
| Line | test() | Asserts |
|---|---|---|
| 15 | QuickSight complex-retail: level-aware share -> grain helper, conditional aggregates, calculated fields | sources keyed `snowflake-demo`; object_type `analysis`; `Revenue Share of Region` = `SUM(${Orders Enriched.NET_REVENUE}) / ${metric:Revenue Share of Region (part 1)}`, helper grain `{type:'fixed',dimensions:['Orders Enriched.REGION']}`; `Avg Big Order` = `AVG(CASE WHEN (${Orders Enriched.NET_REVENUE} >= 500) THEN ${Orders Enriched.NET_REVENUE} END)`; `Order Size` CASE Large/Medium/Small; 2 pages; unresolved exactly 11: [`Big Order`,`First Order Channel`,`P90 Line`,`Prev Month Revenue`,`Revenue 3mo Avg`,`Revenue MoM`,`Revenue Rank`,`Running Revenue`,`Target Attainment`,`v15`,`v8`] (lowering list empty) |
| 36 | QuickSight e2e-sales: sumIf and ifelse keep their QuickSight text | `Big Sales` source `sumIf({amount}, {amount} > 100)` → `SUM(CASE WHEN (${Sales.amount} > 100) THEN ${Sales.amount} END)`; `Size` source `ifelse({amount} > 100, 'Big', isNull({amount}), 'Unknown', 'Small')` → CASE with `IS NULL`; 0 unresolved |

#### frontend-sisense.test.mjs (40) — `frontends/sisense/index.mjs`
| Line | test() | Asserts |
|---|---|---|
| 13 | Sisense complex-retail: JAQL formulas, CONTRIBUTION -> selection-total helper, nothing unresolved | `Margin %` jaql `([R] - [C]) / [R]` → `(SUM(${Commerce.Revenue}) - SUM(${Commerce.Cost})) / SUM(${Commerce.Revenue})`; `Orders` = `COUNT_DISTINCT(${Commerce.Visit ID})`; `Share` = `SUM(..)/${metric:Share (part 1)}`, helper grain fixed [] keep_selections; `Date (Months)` = `DATE(YEAR,MONTH,1)`; 0 unresolved; gap mentions `DIFFPAST`; exactly 1 page with >20 visuals |
| 32 | Sisense e2e-sales: DUPCOUNT -> row count, sources from --sources | `Rows` = `COUNT(${Commerce.visit_id})`; `AOV` = `SUM(${Commerce.revenue}) / COUNT_DISTINCT(${Commerce.visit_id})`; tables [`Brand`,`Commerce`] |

#### frontend-spotfire.test.mjs (44) — `frontends/spotfire/index.mjs`
| Line | test() | Asserts |
|---|---|---|
| 14 | Spotfire complex-retail: calculated columns lowered; OVER / Rank / properties stay gaps as in ATA | object_type `analysis`; `Sum(Profit) / Sum(Revenue)` = `SUM(${Sales.Profit}) / SUM(${Sales.Revenue})`; `Size Band` CASE ≥1000 Large / ≥100 Medium; `Days To Ship` DATEDIFF day; 0 unresolved; calc gaps exactly [`calc:Sales.Is Big`,`calc:Sales.Levenshtein`,`calc:Sales.Prev Revenue`,`calc:Sales.Region Share`,`calc:Sales.Revenue Rank`,`calc:Sales.Running Revenue`]; a `blocker` gap on security |
| 31 | Spotfire e2e-sales: SN() -> COALESCE; an upload folder holding the export is found | copies e2e-sales into `tmp/export/e2e-sales`, name `E2E: Sales`; `Sum(SN(Revenue, 0))` = `SUM(COALESCE(${Sales.Revenue}, 0))`; `Net` = `COALESCE(..Revenue,0) - COALESCE(..Cost,0)`; 2 pages |

#### frontend-streamlit.test.mjs (40) — `frontends/streamlit/index.mjs` (`streamlitToSummary`, `locateApp`)
| Line | test() | Asserts |
|---|---|---|
| 16 | Streamlit complex-retail: pandas ratios keep their Python, multipage app, row filter stays a gap | object_type `app`; `Sum of NET_REVENUE / Distinct count of ORDER_ID` lang `python`, source contains `df["NET_REVENUE"].sum()`, formula ratio of two metrics; `ORDER_DATE (W)` DATE_TRUNC week; 2 pages; gap `row filter df = df[df["IS_BIG"]]`; 0 unresolved |
| 31 | Streamlit e2e-app: the entry script or an upload folder holding the app are accepted too | input `e2e-app/streamlit_app.py`; name `E2E Sales`; `Distinct count of order_id` COUNT_DISTINCT; `month` = `DATE(YEAR(${orders.created_at}), MONTH(..), 1)`; `locateApp(fixtures/streamlit).dir === fixtures/streamlit/complex-retail` (shallowest folder with an entry script) |

#### frontend-tableau.test.mjs (89) — `frontends/tableau/index.mjs`
| Line | test() | Asserts |
|---|---|---|
| 17 | Tableau: joins, parameters, rank and visual filters; Tableau formulas kept as source | `retail-joins.twb`: tool tableau, object_type `workbook`, name `retail-joins`; `Avg Order Value` source `SUM([REVENUE]) / COUNTD([ORDER_ID])` → `SUM(${ORDERS.Revenue}) / COUNT_DISTINCT(${ORDERS.ORDER_ID})`; `Revenue Rank` window `{rank, order_by ['PRODUCTS.Category'], partition_by [], desc}`; filter `${CUSTOMERS.Segment} IN ('Consumer', 'Corporate')`; 2 relationships; unresolved [`Regex Code`] with its own gap |
| 38 | Tableau: TOTAL() -> exclude grain; table calcs and SCRIPT_ left unresolved | `weekly-behavior-monitor.twb`: `Revenue Share` source `SUM([Net Revenue]) / TOTAL(SUM([Net Revenue]))` → helper grain `{type:'exclude',dimensions:['Master.Region']}`; `Script Revenue` source `SCRIPT_REAL([Net Revenue])`; unresolved [`Script Revenue`,`Window Median`]; `WoW Change % (part 1)` window lookup |
| 52 | Tableau: groups -> CASE fields; an upload folder with several workbooks needs the workbook option | `tableauToSummary(fixtures/tableau)` rejects `/3 workbooks/`; with `{workbook:'group-fields.twb',name:'Officers'}`: `OFFICER_ACTIVITY.Officer Name (group)` = `CASE WHEN (.. IN ('Alice', 'Bob')) THEN 'Team North' WHEN (.. IN ('Carol')) THEN 'Carol' ELSE ${OFFICER_ACTIVITY.Officer Name} END`; `Name Has Ali` source `CONTAINS(UPPER([Officer Name (group)]), "ALI")`; unresolved [`Name Search`] |
| 63 | Tableau: a .twbx package in an upload folder is found and unzipped | builds `upload/Officers.twbx` in tmp with in-test `makeZip` (deflate; entries `Data/extract.hyper`, `Officers.twb`); name `Officers`; unresolved [`Name Search`] |

#### frontend-thoughtspot.test.mjs (68) — `frontends/thoughtspot/index.mjs`
| Line | test() | Asserts |
|---|---|---|
| 13 | ThoughtSpot complex-retail: formulas kept as source, same coverage as ATA | object_type `liveboard`, name `Complex Retail Overview`; `Completed Revenue` lang `thoughtspot formula`, source starts `sum_if (`, formula `SUM(CASE WHEN ((${ORDER_FACT.Order Status} = 'COMPLETE') OR (.. = 'SHIPPED')) THEN ${ORDER_FACT.Net Revenue} END)`; `Order Count` COUNT_DISTINCT Order ID; `Channel Group` nested CASE (`IN ('EMAIL', 'SMS', 'APP')` → Digital, STORE → Retail); visual filter `${ORDER_FACT.Order Status} NOT IN ('cancelled')`; unresolved [`Big Order`,`Edit Dist`,`Region Share`,`Revenue 3mo Avg`,`Revenue Local`,`Revenue Rank`,`Running Revenue`]; 7 tables; 17 visuals |
| 38 | ThoughtSpot e2e-sales (sources.json): fully lowered | name `E2E Sales`; `Avg Ticket` = `CASE WHEN ((COUNT(${ORDERS.Order ID}) IS NULL) OR (COUNT(..) = 0)) THEN 0 ELSE (SUM(${ORDERS.Amount}) / COUNT(..)) END`; `Total Margin` source `sum([ORDERS::AMOUNT] - [ORDERS::COST])`; `Band` source `if ( [ORDERS::AMOUNT] >= 100 ) then "High" else if ( [ORDERS::AMOUNT] in { 40 , 60 } ) then "Mid" else "Low"`; 0 unresolved |
| 51 | a join on two columns stays two column pairs, and every target builds it | relationship to `STORE_DIM.STORE_KEY`: from [`ORDER_FACT.ORDER_STORE_KEY`,`ORDER_FACT.Region Code`], to [`STORE_DIM.STORE_KEY`,`STORE_DIM.REGION_CODE`]; no calc field ending ` key`; item id `rel:<from>-><to>` is `built` in all 5 backends; tableau XML `<expression op='AND'>…<expression op='[ORDER_STORE_KEY]' />`; omni `order_store_key} = ${store_dim.store_key} AND ${order_fact.region_code} = ${store_dim.region_code}`; powerbi text has `STORE_DIM key` and `& "|" &` (concatenated key built in the PBI backend) |

