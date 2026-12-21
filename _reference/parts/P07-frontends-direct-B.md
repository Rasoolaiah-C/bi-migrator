# P07 — Direct frontends, part B (Mode, Omni, QuickSight, Sisense, Spotfire, Streamlit, Tableau, ThoughtSpot)

Scope: `BIM_Agents/compile/frontends/{mode,omni,quicksight,sisense,spotfire,streamlit,tableau,thoughtspot}-direct/` (24 files, 12,198 lines).
All paths below are relative to `bi-migrator_1/BIM_Agents/compile/` unless absolute. `file:line` refers to the line in that file.

---

## 1. Overview

### 1.1 Where these readers sit

```
 source export ──(direct reader: frontends/<tool>-direct/index.mjs)──> bi-summary.json ──backend──> target
                 └─ fallback when the direct reader throws or its summary fails validateSummary:
                    frontends/<tool>/index.mjs (ATA converter -> Power BI model -> core/pbimodel + core/daxlower)
```

`compile.mjs` holds two registries:

* `FRONTENDS` (compile.mjs:34-51) — the ATA route (`frontends/<tool>/index.mjs`, e.g. `modeToSummary`).
* `DIRECT` (compile.mjs:56-73) — the direct readers. For this partition:

| tool key | dir | exported entry function |
|---|---|---|
| `tableau` | `tableau-direct` | `tableauDirectToSummary` |
| `thoughtspot` | `thoughtspot-direct` | `thoughtspotDirectToSummary` |
| `quicksight` | `quicksight-direct` | `quicksightDirectToSummary` |
| `omni` | `omni-direct` | `omniDirectToSummary` |
| `mode` | `mode-direct` | `modeDirectToSummary` |
| `streamlit` | `streamlit-direct` | `streamlitDirectToSummary` |
| `sisense` | `sisense-direct` | `sisenseDirectToSummary` |
| `spotfire` | `spotfire-direct` | `spotfireDirectToSummary` |

`readSource()` (compile.mjs:79-104): `--reader auto` (default) tries the direct reader first: dynamic `import('./frontends/<dir>/index.mjs')[fn](app, opts)`, then `validateSummary(res.summary)`; any thrown error or failing check → prints `fallback: the direct <tool> reader failed (...)` and runs the ATA route, recording `report.reader = { used: 'ata', direct_failed }`. `--reader direct` re-throws; `--reader ata` skips the direct reader. `hasDirect(tool)` (compile.mjs:77) also checks the `index.mjs` file exists on disk.

### 1.2 Frontend interface contract (as used by every reader in this partition)

```js
const { summary, residue } = await <tool>DirectToSummary(input, { sources, dialect, name, extract, dataFolder? });
```

* `input` — absolute path (compile.mjs resolves `--app`) to a file or a folder (an upload). Each reader decides which files it accepts (see per-file sections).
* `opts.sources` — parsed `--sources` JSON (same format as ATA's `migrate.mjs`): maps a connection id / name / `'*'` to `{ class, server, dbname, warehouse, schema, httpPath, port, adapter? }`.
* `opts.dialect` — optional forced SQL dialect (only some readers read it; compile.mjs itself never passes `dialect` — `feOpts = { sources, dataFolder, name, extract }`, compile.mjs:139). **So `dialect` is effectively test-only / API-only.**
* `opts.name` — forced `source.object_name`.
* `opts.extract` — BI Migrator's `01-read/source-extract.json` if it exists; each reader calls a `reconcile(summary, extract)` so every extract item is tied (`source_refs`) or becomes a `degraded` gap "Source X has no counterpart in this summary".
* Returns `summary` (bi-summary.json v1.0 object) and `residue` (array of `{ id, kind: 'metric'|'calculated_field'|…, name, table?, source_expression, reason }`) for `core/fallback.mjs` (`resolveResidue`, the LLM lane).

Summary shape every reader emits (keys in this order in most readers):

```
summary_version '1.0'
source { tool, object_type, object_name, extract: <abs input path> }
purpose { english, audience: '' }
data_sources [ { id: 'ds-N', type: <class>, host?, database?, schema?, warehouse?, english, connection: { class, server?, warehouse?, dbname?, httpPath?, port? } } ]
tables [ { id 't-<slug>-<hash8>', name, english, data_source?, physical { sql? | database?/schema?/table, load:[{kind:'warehouse'|'unreadable'|…, data_source, relation:{kind:'sql'|'table',…}}] }, columns [{ name, type, role, physical_name?, hidden?, format?, english? }], source_ref } ]
relationships [ { from, to (string or string[] for composite keys), cardinality, join?, active, english, source_ref? } ]
calculated_fields [ { id 'cf-…', name, table, type, english, formula|null, confidence exact|interpreted|unresolved, source_expression, source_language, source_ref, hidden?, format?, notes?, sort_by? } ]
metrics [ { id 'm-…', name, home_table, english, formula|null, confidence, source_expression, source_language, source_ref, filters?, grain?, window?, filter_tables?, hidden?, format?, notes? } ]
parameters [ { id 'prm-…', name, english, type, default, allowed {kind:any|list|range}, used_by[], source_ref } ]
filters [ { id 'f-…', scope visual|page|report, applies_to[], field, english, condition|null, control {kind,…}, source_ref } ]
pages [ { id 'p-…', name, english, visuals [ { id 'v-…', title, kind, english, fields{role:[ref]}, sort?, top_n?, format?, position?, filters?, text?, source_ref } ], source_ref } ]
interactions [], security [], parity_checks [ { id 'pc-…', english, metric, by[], filters?, source_ref } ]
gaps [ { item, english, severity blocker|degraded|cosmetic, suggestion? } ]
open_questions [ { question, blocking:false, answer:null } ]
review_notes [ string ]
```

Reference syntax used in neutral formulas / fields: `${Table.Column}`, `${metric:Name}`, `${param:Name}`, `${user:attribute:X}` (security rules). Field lists in visuals use bare refs `Table.Column` and `metric:Name`.

Conventions common to all readers:

* **Never guess silently.** Anything without an exact neutral form → item with `formula: null`, `confidence: 'unresolved'`, a `residue[]` entry and a `degraded` gap "has no automatic translation".
* A translation that rests on an assumption → `confidence: 'interpreted'` with `notes`.
* Gaps are de-duplicated on `(item, english)`; notes de-duplicated by text.
* Ids: `<prefix>-<slug(name) ≤40 chars>-<sha1(…) first 8 hex>`.

### 1.3 Shared helpers imported by these readers

| Helper | From | Used by |
|---|---|---|
| `N`, `Residue`, `render`, `tidy`, `english`, `pretty`, `refsIn`, `walkN`, `structureEnglish` | `core/neutral.mjs` | all 8 |
| `lowerSql(text, ctx)` (SQL expression → neutral AST; binds `${TABLE}.col` via `ctx.tableCol` and `${x}` via `ctx.ref`; throws `Residue`) | `frontends/looker-direct/sql.mjs:34` | mode-direct/common, omni-direct/sql, (and others outside partition) |
| `SqlReader`, `filesUnder`, `neutralType`, `selectExprTypes`, `aggWord`, `opCondition`, `gridPosition`, `reconcile`, `visualEnglish` | `mode-direct/common.mjs` | mode-direct, **hex-direct** (outside partition) |
| `bindTemplate`, `typeOfValue` | `mode-direct/template.mjs` | mode-direct, **hex-direct** |
| ATA vendor loaders (unchanged copies) | `frontends/<tool>/vendor/…` | each reader for parsing only (details per tool) |
| `inferType`, `aggKey`, `selectOutputColumns`, `warehouseName` | `frontends/mode/vendor/powerbi/sqlreport.mjs` | mode-direct |
| `parseYaml` | `frontends/mode/vendor/powerbi/yaml.mjs` | mode-direct (form blocks) |
| `loadReport` | `frontends/mode/vendor/mode.mjs:22` | mode-direct |
| `loadOmni` | `frontends/omni/vendor/omni.mjs:51` | omni-direct/load |

(QuickSight, Sisense, Spotfire, Streamlit, Tableau and ThoughtSpot vendor imports are listed in their sections.)

---

## 2. Tree with line counts

```
frontends/
├── mode-direct/            681
│   ├── common.mjs          374   SqlReader base class + helpers shared with hex-direct
│   ├── index.mjs           248   Mode report JSON -> summary
│   └── template.mjs         59   Liquid/Jinja {{ }} -> ${param:…} binding
├── omni-direct/           1240
│   ├── index.mjs          1028   Omni model + dashboards -> summary (Reader class)
│   ├── load.mjs             66   ATA loadOmni + 2 extra dashboard document shapes
│   └── sql.mjs             146   bare-column binding, Omni filter objects
├── quicksight-direct/     1687
│   ├── index.mjs           878   analysis + datasets -> summary
│   ├── lower.mjs           440   QuickSight calc language -> neutral (QsLowering)
│   └── model.mjs           369   datasets -> star of tables + relationships (QsModel)
├── sisense-direct/        1330
│   ├── index.mjs           730   .smodel/.ecdata + .dash -> summary
│   ├── jaql.mjs            498   JAQL measures/formulas/filters -> neutral
│   └── model.mjs           102   Sisense data model -> tables/relationships
├── spotfire-direct/       1170
│   ├── expr.mjs            186   Spotfire expression parser
│   ├── index.mjs           520   .dxp / analysis XML -> summary
│   └── lower.mjs           464   Spotfire expression -> neutral (OVER, windows)
├── streamlit-direct/      2737
│   ├── index.mjs          1968   Streamlit app.py static read -> summary
│   ├── lower.mjs           289   pandas expressions -> neutral
│   └── py.mjs              480   Python tokenizer / expression parser
├── tableau-direct/        1832
│   ├── calc.mjs            254   Tableau calc parser
│   ├── index.mjs           530   .twb/.twbx -> summary
│   ├── lower.mjs           754   Tableau calc -> neutral (LOD, table calcs)
│   └── model.mjs           294   datasources / object graph -> tables / relationships
└── thoughtspot-direct/    1540
    ├── formula.mjs         343   TML formula language -> neutral
    ├── index.mjs          1088   TML (tables, worksheets/models, answers, liveboards) -> summary
    └── search.mjs          109   ThoughtSpot search query tokens -> fields/filters
                          -----
                          12198
```

Tests (reverse deps): `tests/frontend-<tool>-direct.test.mjs` (mode 188, omni 300, quicksight 385, sisense 235, spotfire 181, streamlit 195, tableau 150, thoughtspot 284 lines), fixtures in `tests/fixtures-<tool>-direct/` (mode: api-select-star, pipeline-liquid; omni: joins-filters, orders-overview, roundtrip-looker-retail; quicksight: joins-params, orders-overview; sisense: live-model; spotfire: over-features; streamlit: patterns, retail-fulfillment-control-tower, simple-retail; tableau: complex-retail.twb, direct-features.twb, join-object-graph.twb, role-playing-objectgraph.twb; thoughtspot: retail-analytics, worksheet-answer). Also `tests/core-sqlparams.test.mjs` (mode), `tests/backend-streamlit.test.mjs:266` (quicksight-direct as input to the Streamlit backend). Every per-tool test asserts: valid summary, no DAX inside, every backend builds it, and "no more unresolved than the ATA route".

---

## 3. File-by-file

### 3.1 Mode

#### 3.1.1 `frontends/mode-direct/common.mjs` — 374 lines

**Purpose.** Base class and helpers for the "SQL-first" tools (Mode, Hex): each query → a table whose physical SQL is the query; chart encodings → metrics as plain aggregations over the query's output columns; date buckets → calculated fields; filters/pages/visuals/parity. Imported by `mode-direct/index.mjs` and `hex-direct/index.mjs` (outside partition) — **importance 85%** (two sources depend on it).

Imports: `fs`, `path`, `crypto.createHash`; `N, Residue, render, tidy, english, pretty` (core/neutral); `lowerSql` (looker-direct/sql.mjs); `inferType, aggKey` (mode/vendor/powerbi/sqlreport.mjs).

| Symbol | Line | Behaviour / edge cases |
|---|---|---|
| `slug(s)` | 18 | lower-case, non-alnum → `-`, trim dashes, max 40, `'x'` if empty. |
| `hash(...p)` | 19 | sha1 of `p.join('|')`, first 8 hex. |
| `sqlId(s)` | 20 | bare identifier if `^[A-Za-z_][A-Za-z0-9_]*$`, else `"…"` with `"` doubled. |
| `KEYISH` | 21 | `/(^id$|_id$|_key$|^key$|_code$| id$| key$)/i` → role `key`. |
| `cap`, `oneLine(s,n=160)` | 22-23 | capitalise; collapse whitespace and cut. `oneLine` re-exported at 355. |
| `filesUnder(dir, depth=5, out=[])` | 26-34 | Recursive listing (max depth 5), skips `node_modules`, `.git`, `__pycache__`. Non-existent → `[]`; a file → `[dir]`. |
| `neutralType(name, declared, values=[])` | 39-56 | Declared type text: `bool`→boolean; `timestamp|datetime`→timestamp; `date`→date; `time`→timestamp; `int`→integer; `float|double|number|numeric|decimal|real`→number; else text. Without declared: ATA `inferType(name, values)`: `int64`→integer, `double`→number, `boolean`, `dateTime`→timestamp if any sampled value has `hh:mm`, else date; otherwise text. Edge: `inferType` treats names starting `is_` as `double` (ATA heuristic), so an un-typed `is_active` with no sample becomes number. |
| `selectExprTypes(sql)` | 60-92 | Scans for the **last** `SELECT` at paren depth 0 (skips quotes and `--` comments; **not** `/* */`), splits the list on depth-0 commas until depth-0 `FROM`; for each item with an alias whose expression contains `(`: `count/row_number/rank/dense_rank/ntile/datediff/…/year/quarter/month/day/hour/minute/dayofweek/extract/date_part/length/len(`→integer; `sum/avg/average/stddev*/variance/var_*/median/percentile*/round/abs/ln/log*/sqrt/power/exp(`→number; `date_trunc/to_date/date/dateadd/date_add/last_day(`→date; `to_timestamp/current_timestamp/now(`→timestamp. Returns `{alias: type}`; `{}` when unsplittable. Strips leading `DISTINCT`. |
| `roleOf(name, type)` | 94 | key (KEYISH) > date (date/timestamp) > measure_base (number/integer) > dimension. |
| `AGG` | 99-109 | agg word → `{ sql(c), label }`: sum `SUM`, avg `AVG`, min, max, count `COUNT(c)`, countd `COUNT(DISTINCT c)`, median, stddev `STDDEV`, variance `VARIANCE`. Labels "Sum of", "Average of", "Min of", "Max of", "Count of", "Distinct count of", "Median of", "Std dev of", "Variance of". |
| `aggWord(a)` | 110-116 | null/''/undefined → `null`. ATA `aggKey` first (sum/total, avg/average/mean, min/minimum, max/maximum, count, countdistinct/distinct/countd/uniquecount → countd, median, none, rows/countrows). Then extra map: stddev/stdev/standarddeviation/stddevsamp → stddev; variance/var/varsamp → variance; distinctcount/countunique/unique → countd; mean → avg; records/countrecords/countall → rows. Anything else → `'?<original>'` (unknown marker). |

**class `SqlReader`** (120-304)

| Method | Line | Behaviour |
|---|---|---|
| `constructor(tool, { sources={}, dialect })` | 121-127 | state arrays: gaps, notes, residue, openQuestions, tables, calcFields, metrics, parameters, filters, pages, parity, dataSources; maps `dsKey`, `metricKey`, `buckets`; sets `tableNames`, `metricNames`. |
| `gap(item, text, severity='degraded', suggestion)` | 129 | de-dup on (item, english). |
| `note(t)` | 130 | de-dup. |
| `connection(ids, label, adapters={})` | 133-153 | `keys` = non-empty ids as strings; first key found in `sources`, else `'*'`. None → gap `connection:<id0>` "the export doesn't say which warehouse it is…" and returns `null`. Class = `pick.class` or `adapters[pick.adapter]`; none → gap "no warehouse class in sources" → `null`. First time per `id0`: registers `ds-N` data source (`type`=class, host/database/schema/warehouse, `connection` sub-object without secrets) and, when no `server`, an open question "Which server should …". Returns `{ conn, ds: 'ds-N', dialect: dialectOpt || class }`. |
| `uniqueTable(label)` | 155 | case-insensitive uniqueness, suffix ` (2)`, ` (3)` … |
| `addTable({ name, sql, columns, ds, english, sourceRef })` | 158-165 | builds table `{ id t-…, name, english (default "<n>: the result of a SQL query."), data_source?, physical { sql, load:[{kind:'warehouse', data_source, relation:{kind:'sql', sql}}] (only with ds) }, columns [{name,type,role,hidden?}], source_ref }`. Returns `{ name, summary, cols }`. |
| `colOf(t, name)` | 168-171 | exact match, then case-insensitive; `null` if none. |
| `uniqueMetric(base, table)` | 173-179 | clash → `base (table)`, then ` (2)`… |
| `aggMetric(t, col, agg, { rowsLabel='Count of rows', note, sourceRef })` | 183-210 | Cache key `table|col|agg|note`. `col==='*'` or `agg==='rows'` → `"Count of rows (<table>)"`, source `COUNT(*)`. Known AGG → name `"<label> <col>"`, source `AGG.sql(sqlId(col))`. Unknown (`?x`) → name `"x of col"`, source `X(col)`, reason "the aggregation "x" has no neutral form". Known → lowers `AGG.sql('${col}')` (or `COUNT(*)`) with `lowerSql(text, { mode:'measure', ref: r => N.ref('<table>.<r>'), tableCol: () => throw Residue('table column') })`. Unresolved → metric `formula:null, confidence:'unresolved'`, residue entry, gap. Resolved → `english` capitalised from `english(ast)`, `formula: tidy(render(ast))`, `confidence: note ? 'interpreted' : 'exact'`, `notes`. Metric fields: `id m-<slug>-<hash(table,name)>`, `home_table`, `source_expression`, `source_language:'sql'`, `source_ref` (default `<table>.<name>`). Returns `'metric:<Name>'`. |
| `bucket(t, col, unit, { source })` | 213-236 | Date truncation as calc field `"<col> (<Unit>)"` (unique within table's columns + calc fields). Known units year/quarter/month/week/day/hour/minute/second → `DATE_TRUNC('<u>', ${T.col})`, type `timestamp` for hour/minute/second or a timestamp column else `date`; english notes **"(weeks start on Monday)"** for week — an assumption, but confidence stays `exact`. Unknown unit → unresolved text field + residue + gap. `source_expression` default `DATE_TRUNC('u', col)`, `source_language:'sql'`. Cached per (table,col,unit). Used by Hex (truncUnit); Mode's index never calls it. |
| `addParameter({ name, label, type, def, allowed, sourceRef, multi })` | 239-245 | idempotent by name. English "Parameter <label> (<name>), several values at once: one of …(first 8) / : min to max (default …)." `allowed` default `{kind:'any'}`; `used_by: []`. |
| `page(name, sourceRef)` | 247-251 | new page, id hashed on tool + sourceRef. |
| `addVisual(page, { key, title, kind, fields, position, sort, topN, format, text, sourceRef })` | 254-266 | Drops empty roles, de-dups refs. Non-text visual with no fields → gap `visual:<id>` "no field could be shown; the visual isn't migrated." and returns `null`. Adds a parity check when at least one metric (non-tooltip) has a formula: `{ english "<title>: m1, m2 by d1, d2.", metric: first ok metric, by: dimension refs (no metric:/param:), source_ref: visual id }`. |
| `visualFilter(v, field, cond, sourceRef)` | 269-274 | visual-scope filter, `control {kind:'none'}`, pushes id onto `v.filters`. |
| `finishPages()` | 276-281 | page english "N visual(s): t1, t2 … (max 6)". |
| `summary({ name, objectType, toolLabel, input, extract })` | 283-303 | assembles the summary (relationships `[]`, interactions `[]`, security `[]`); open questions de-duplicated by text; `reconcile` when extract. Purpose english "<Tool> <type> "<name>": N page(s) (…) over N quer(y|ies), with N metric(s)." |

| Function | Line | Behaviour |
|---|---|---|
| `opCondition(x, op, values, type)` | 310-340 | Operator normalised: upper-case, spaces/dashes → `_`. Literal typing: number/integer → `N.num` (NaN/'' → Residue); date/timestamp → `CAST('yyyy-mm-dd' AS DATE)`, `CAST('…T…' AS TIMESTAMP)`, midnight ISO `…T00:00:00Z` → DATE; other date strings → Residue; boolean → `true|1|yes`; else string. Operators: `IN/EQUALS/EQUAL/IS/ONE_OF/EQ/=` → `=` (1 value) or `IN` (several), empty list → `null` (no filter); `NOT_IN/NOT_EQUALS/NOT_EQUAL/IS_NOT/NONE_OF/NEQ/!=` → `<>`/`NOT IN`; `IS_NULL/NULL/IS_EMPTY` → `IS NULL`; `IS_NOT_NULL/NOT_NULL/IS_NOT_EMPTY`; `GREATER_THAN/GT/AFTER/>` → `>`; `GTE/ON_OR_AFTER` `>=`; `LESS_THAN/LT/BEFORE` `<`; `LTE/ON_OR_BEFORE` `<=`; `BETWEEN/RANGE` (2 values) → `x >= a AND x <= b`; `CONTAINS` → `LIKE '%v%'`, `STARTS_WITH/BEGINS_WITH` → `'v%'`, `ENDS_WITH` → `'%v'` — only for one value with no `%`/`_` in it (else undefined). Returns `undefined` for anything else (= no exact neutral form). Note: `CONTAINS` → LIKE is case-sensitive in the neutral language; Mode/Hex semantics may be case-insensitive — not flagged. Note `>`/`'>'` after upper-casing and `[\s-]+`→`_` replacement: `'>='` survives. |
| `KIND_EN`, `visualEnglish(kind, fields)` | 344-350 | "<Kind> of "m1", "m2" by d1 and d2." (tooltip role ignored). |
| `gridPosition(i, { per=2, height=7 })` | 353 | 12-column grid: `{ col: (i%per)*(12/per), row: floor(i/per)*height, width: 12/per, height }`. |
| `reconcile(s, ex)` | 358-374 | Text-search of the JSON summary for each extract id (`seen`); else tie by case-insensitive name (tables by name, calculations to metrics or calc fields, parameters, pages by name/title, visuals by title) appending to `source_refs`; else push gap "Source <what> has no counterpart in this summary: the compiler doesn't migrate it yet." (`degraded`). Extract filters are only matched by id (never by name). Same function is **copy-pasted** in omni-direct/index.mjs:1012 and (likely) other readers. |

Dead code / unused within partition: `bucket()` and `visualFilter()` are not called by Mode (used by hex-direct). `oneLine` export only used by hex. `aggMetric`'s `rowsLabel` option unused by Mode.

#### 3.1.2 `frontends/mode-direct/template.mjs` — 59 lines

**Purpose.** Bind templated query SQL to `${param:Name}` where exact. Used by Mode (Liquid) and Hex (Jinja). Importance 70%.

| Symbol | Line | Behaviour |
|---|---|---|
| `TAG` | 12 | `/('?)\{\{\s*([A-Za-z_][A-Za-z0-9_.]*)\s*((?:\|[^}]*)?)\}\}('?)/g` — optional quote before/after, name, optional `| filter` chain. |
| `bindTemplate(sql, { style:'mode'|'hex', param })` | 14-35 | If the text contains `{%` anywhere → return SQL unchanged with `raw:true` and a problem "Liquid/Jinja control flow ({% ... %}) can't be expressed in the query". Else for each tag: `param(name)` returns `{ name, type, def, multi }` or null; null → problem "{{ x }} isn't a parameter or input of the report/project" (tag left as written). Exactness: no filter and not multi; **Mode**: exact when `quoted ? type !== 'number' : type === 'number'` (a quoted literal of a text/date param, or a bare number param); **Hex**: exact when not quoted (Jinja binds as a bind variable). Exact → `${param:Name}` (quotes removed when the tag was wrapped in quotes on both sides; a one-sided quote is kept). Non-exact with no default → problem "has no default value". Non-exact with default → fixed (`fixed.push({ name, why })`), with `why` = filter changes text / holds several values / number written inside quotes / Mode pastes text as code / Hex: sits inside a quoted literal; text replaced by `renderDefault`. Returns `{ sql, used:[names], fixed, problems, raw:false }`. |
| `renderDefault(v, style, quoted)` | 38-44 | quoted → `join(',')`/String; Mode → multiselect values as `'a','b'` (numbers bare); Hex → `'x'`, numbers bare, booleans TRUE/FALSE, arrays `(a, b)`. |
| `typeOfValue(v, declared)` | 47-58 | declared contains number/numeric/int/float/decimal/slider → number; date/time → date; bool/checkbox/toggle/switch → boolean; any other non-select/dropdown/text/string/multi declared type → text. Else from value: number or numeric string → number; boolean; `yyyy-mm-dd…` string → date; else text. |

Edge cases: the `{%` check is global — one `{% if %}` anywhere makes the whole query raw (none of its `{{ }}` bound). The `{% form %}` block is removed by mode-direct before calling (`body = raw_query.replace(FORM,'')`), so a form alone doesn't trigger raw.

#### 3.1.3 `frontends/mode-direct/index.mjs` — 248 lines

**Purpose.** Mode report JSON → summary. Entry `modeDirectToSummary`. Importance 80% (Mode source route).

Imports: `loadReport` (mode/vendor/mode.mjs), `selectOutputColumns, warehouseName` (vendor sqlreport), `parseYaml` (vendor yaml), neutral helpers, common.mjs, template.mjs.

**Accepted input.**
* A single `.json` file, or a folder (searched recursively to depth 5 via `filesUnder`) of `.json` + `.csv`. Folder without any `.json` → `Error('mode: no report .json under …')`; missing path → error.
* `loadReport(files)` (vendor mode.mjs:22-36) recognises two JSON shapes:
  1. **Export/fixture shape** `{ report:{token,name,…}, queries:[{token,name,raw_query,data_source_id,data_source_name?,data_source_token?,columns?,charts?}], charts?:[{token,query_token,view:{…},chart_type?,title?}], filters?:[…], parameters?:[…] }` — charts taken from `j.charts` or flattened from `queries[].charts` (with `query_token`); `params` from `j.parameters || j.report.parameters`.
  2. **API shape** `{ token, name, _embedded:{ queries:{ _embedded:{ queries:[…, _embedded:{charts:{_embedded:{charts:[…]}}}] } } } }` — filters and params are **always empty** in this shape.
* `*.csv` → result sets keyed by basename (`<query token>.csv` or `<query name>.csv`); used for output columns and type sampling (first 200 rows).
* Notebooks: any JSON with `notebook|notebooks|report.notebook|_embedded.notebook(s)`.
* No report found → `Error('mode: no Mode report JSON …')`.

**Constants.** `CHART` (29-33): bar/column→column; horizontal bar→bar; stacked bar→stacked_column; horizontal stacked bar / stacked horizontal bar→stacked_bar; line; area; stacked area→area (+`format.stacked`); pie; donut; scatter, bubble→scatter; big number / big value→kpi; table; pivot table / pivot→pivot; line plus bar / bar line / bar plus line→combo; funnel; histogram; heatmap. `ADAPTER` (34): snowflake, postgres/postgresql→postgres, redshift, bigquery, mysql, sqlserver, databricks, oracle. `FORM` (35): `{% form %}…{% endform %}` (with optional `-` trimming). `arr(x)`.

| Function | Line | Behaviour |
|---|---|---|
| `modeFiles(input)` | 38-44 | see input. |
| `modeDirectToSummary(input, { sources, dialect, name, extract })` | 46-54 | load → `ModeReader` → `notebooks(f)` for each JSON → `report(rep)` for each report → `summary({ name: forced || first report name || 'Mode Migration', objectType:'report', toolLabel:'Mode', input })`. Multiple reports → multiple pages in one summary. |
| `ModeReader.constructor` | 57 | `super('mode', opts)`; `queries` Map token→table (or null). |
| `notebooks(f)` | 60-65 | Gap `notebook:<file>` "The report's Python notebook (N cell(s)) isn't converted…" (degraded). |
| `paramDefs(rep)` | 68-90 | Cached on `rep.$params`. Sources in order: `rep.params` ('report parameter'), `rep.filters` **with a name but no column/field** ('report filter'), and every `{% form %}` block in each query parsed as YAML (`name: {type, default, options, label, …}` or `name: <default>`); YAML parse error → gap `query:<token>` "its {% form %} block doesn't parse". For each def: default = `default ?? default_value ?? value ?? defaultValue`; options from `options` / `options.values` / `values`; multi when type/input_type matches `/multi/i` or default is an array; type via `typeOfValue(def ?? opts[0], o.type || o.input_type)`; numeric conversion of default/options when type number; `allowed` = list (only scalar options), range (min/max), else any. First definition of a name wins. |
| `param(rep, name)` | 92-97 | lazily `addParameter` (source_ref `<report token>:<name>`); returns `{ name, type, def, multi }` for `bindTemplate`. |
| `query(rep, q, chartCols)` | 99-135 | Cached by token. Connection via `this.connection([data_source_id, data_source_name, data_source_token], 'Mode data source', ADAPTER)`. Body = raw_query minus `{% form %}` blocks; `bindTemplate(body, { style:'mode' })`; trailing `;` removed. **Output columns priority:** `q.columns` (declared, with types) > result CSV header > `selectOutputColumns(sql)` (ATA SELECT-list reader; names passed through `warehouseName(col, dialect)`: snowflake/oracle upper-case unquoted names, postgres/redshift lower-case) > columns charts/filters name (`partial=true`). None → gap `table:<name>` "its output columns are unknown (SELECT *), so it isn't migrated." and `null`. Column types: declared → `neutralType`; else the SELECT expression type (`selectExprTypes`, only when no CSV) wins over the name/value inference. Table english "<name>: the Mode query "<name>" (<dialect> SQL), one row per result row; it reads ${param:…}". Physical SQL = bound SQL, or the **original body** when `raw`. Each bound param gets `used_by` += table. Gaps: fixed params (degraded, "is fixed at its default (…) because …; in Mode people could change it"), problems (**blocker** when raw, else degraded), partial columns (cosmetic). No dialect → note. |
| `chartColumns(rep, token)` | 138-149 | Column names read by charts on that query: `view.x/xAxis/category/rows`, `color/series/group/columns`, `y/yAxis/values/field` (object → `.column||.name`; `*` skipped) + report filters on that query. |
| `report(rep)` | 151-224 | One page per report. Registers every param def as a parameter up-front (so unused ones are still listed). Builds every query. For each chart: title = `view.chartTitle || title || name || query name`; type = `view.selectedChart || chart_type || type || 'table'` lower-cased. Notebook/python/`r` types → gap; missing query → gap; un-migrated query → gap. Unknown chart type → `table` + cosmetic gap. `col(n)` → `Table.Col` or gap "column n isn't in query"; `meas(n, agg)`: `*` → Count of rows; `aggWord(agg)`; **no aggregation → SUM** (KPI note "Mode's big number shows the column's value; the summary sums it (the same for a one-row result)" → `interpreted`); `none` → SUM with note "Mode plots these values without aggregating them…" (interpreted); `rows` → count rows. ys from `view.y/yAxis/values/field` (object items carry `aggregate|aggregation|agg`; scalar items use `view.aggregate|aggregation`); xs; color. Field mapping per kind: kpi → `values` = first y (note if more; cosmetic gap for comparison/compare/trend); table → `values` = xs+color+ys or **all columns** when nothing encoded (note about duplicate rows); pivot → rows/columns/values; scatter → detail = color or text-typed xs, x/y = first two ys (or y only); histogram → x = xs, y = Count of rows, cosmetic gap about bins; pie/donut/funnel → x = xs+color, y; default → x, y, color. `format.stacked` for stacked area; `format.percent` when `view.stacking|stackType` mentions percent/100%. Position `gridPosition(i)` (2 per row, height 7). Afterwards every query with no chart → a `table` visual of all its columns titled with the query name (+ note). Then `reportFilters`. |
| `reportFilters(rep, page)` | 227-244 | For report filters with `column|field`: table = the filter's `query_token|query` or the first migrated query having the column; none → gap `filter:<fid>`. Applies to visuals whose fields read that table or a metric homed on it (else the page id). Control: date/timestamp → `date_range`; number/integer → `range`; `type` matching /single/ → `single_select`; else `multi_select`; default values (non-date) as strings. Condition via `opCondition` when `f.operator`; `undefined` → cosmetic gap "has no exact neutral form; it is a control with no preset condition". Scope `page`. |
| `renderCond`, `exprOf` | 247-248 | tidy(render); case-insensitive map lookup. |

**Mode → neutral translation rules.**

| Mode construct | Neutral |
|---|---|
| query SQL | `tables[].physical.sql` + warehouse load relation `{kind:'sql'}` (SQL itself not translated) |
| `{{ p }}` bare, number param | `${param:p}` |
| `'{{ p }}'` text/date param | `${param:p}` (quotes dropped) |
| `{{ p }}` text param bare / number in quotes / multi / with `| filter` | default value pasted in; gap "fixed at its default" |
| `{% if … %}` etc. | whole SQL kept raw; **blocker** gap |
| `{% form %}` YAML | parameters (type/default/options/range) |
| chart y with agg sum/avg/min/max/count/countd/median/stddev/variance | `SUM(${T.c})` … `COUNT(DISTINCT ${T.c})`, `STDDEV`, `VARIANCE` metric |
| y with no agg / `none` | `SUM` (interpreted) |
| `*` or `rows`/`count records` | `COUNT(*)` "Count of rows (T)" |
| unknown agg | unresolved metric + residue |
| report filter with operator | page filter condition via `opCondition` |
| named report filter w/o column | parameter |

**Gaps produced:** connection (degraded), notebook (degraded), form parse, SELECT * unknown columns, fixed parameter, template problems (blocker if raw), partial columns (cosmetic), unknown chart type (cosmetic), notebook chart, missing query, column not in query, KPI comparison (cosmetic), histogram bins (cosmetic), no field shown, report filter not on a column / no exact form.

Dead code: `ModeReader.param()` return field `def` used only by bindTemplate; nothing dead of note. `selectExprTypes` only used when no result CSV.

**Edge cases / quirks.**
* `fid` for report filters uses `page.id` + slugified name but no hash: two filters with the same name on the same page collide (ids not de-duplicated).
* In the API shape filters/params are lost (vendor loader sets `[]`).
* `meas()` for KPI: `note` only set when `!a`; so a big number with explicit agg is exact.
* Histogram: `fields.x = xs.length ? xs : ys.length ? [] : []` — always xs or `[]` (dead ternary); with no xs the y values (the column to bin) are dropped, so the visual is just a count of rows.

---

### 3.2 Omni

#### 3.2.1 `frontends/omni-direct/load.mjs` — 66 lines

**Purpose.** Load an Omni export into `{ views: Map, topics: Map, relationships: [], model: {}, dashboards: [], gaps: [], root }`. Importance 60%.

| Function | Line | Behaviour |
|---|---|---|
| `walk(p, out)` | 14-19 | recursive file list; skips dot-files and `node_modules`. |
| `normaliseDashboard(j, file)` | 22-42 | `null` when `j.dashboard.queryPresentations` exists (ATA loader reads that shape). **Import/export shape** `dashboard.queryPresentationCollection.queryPresentationCollectionMemberships[].queryPresentation` → ATA shape `{ file, document:{name, identifier}, dashboard:{ queryPresentations, metadata }, filterConfig }` (`filterConfig` from `j.filterConfig || coll.filterConfig || j.dashboard.filterConfig`). **v2 document** `{ name, queryPresentations:{ data:{ <id>: {...} } }, metadata?, filterConfig? }` → same shape with `v2:true`. |
| `qpOf(q)` | 44 | id = `q.id ?? miniUuid ?? queryIdentifierMapKey`; `visConfig = q.visConfig || q.query.visConfig || {}`. |
| `loadProject(input)` | 46-66 | `loadOmni([root])` (ATA vendor, omni.mjs:51): `*.view` (YAML; key = file basename; `schemaDir` = parent folder name; `file` = path), `*.topic` (YAML), `relationships`/`relationships.yaml`, `model`/`model.yaml`, JSON dashboards `{dashboard:{queryPresentations}}` (deduped by dashboard id), JSON `{ files: { name: yaml } }` (GET /models/:id/yaml). YAML parse errors → `proj.gaps`. Then adds the extra dashboard shapes, import documents before v2, skipping a document name already present (so a v2 doc of the same dashboard is read once). Finally sets `v.folderSchema` = the parent folder name **unless** the view file sits directly in the input root (or `schemaDir === '.'`). |

Accepted layout: `<root>/[<SCHEMA>/]<view>.view`, `<root>/*.topic`, `<root>/relationships.yaml`, `<root>/model.yaml`, `<root>/**/*.json` dashboards. **Assumption:** the folder a view sits in is its warehouse schema.

#### 3.2.2 `frontends/omni-direct/sql.mjs` — 146 lines

**Purpose.** Omni SQL → neutral (via looker-direct's `lowerSql`), and Omni filter objects → conditions. Importance 65%.

| Symbol | Line | Behaviour |
|---|---|---|
| `TEMPLATED` | 14 | `/\{\{|\{%/` |
| `KEYWORDS` | 15 | SQL keywords left bare (AND, OR, NOT, IS, NULL, IN, BETWEEN, LIKE, ILIKE, CASE…END, TRUE, FALSE, DISTINCT, AS, OVER, INTERVAL, FROM, SELECT, PARTITION, BY, ORDER, ROWS, RANGE, ASC, DESC). |
| `WORDS` | 16-17 | date-part words and niladic date functions (YEAR, MM, DAY, DOW, EPOCH, CURRENT_DATE, GETDATE, NOW, TODAY, PRECISION, …). |
| `bindColumns(text)` | 20-58 | Tokeniser that rewrites bare column names of the view's own table to `${TABLE}.<name>`: keeps comments, `${…}` refs, single-quoted strings (handles `''` and `\'`), numbers, operators. Quoted identifiers `"X"`/`` `X` `` → `${TABLE}."X"` unless preceded by `.`/`::` or followed by `.`. Bare identifiers kept when a keyword/word, followed by `(` or `.`, preceded by `.`/`::`, or after `AS`. Edge: a column literally named like a date word (`DAY`, `D`, `MM`) or a keyword is never bound → `lowerSql` then throws "bare identifier"; type names after `AS` in `CAST(x AS VARCHAR)` stay bare (intended). |
| `lowerOmniSql(text, ctx)` | 61-65 | Residue for templating ("it uses Omni templating ({{ }} / {% %}: user attributes or filter values)") and for any `OVER (` ("a window function … inside the SQL"); else `lowerSql(bindColumns(text), ctx)`. |
| `ISO_DATE`, `isTime` | 69-70 | |
| `literal(v, type)` | 73-85 | null → NULL; JS number/boolean kept; numeric strings for number/integer; `true/false` for boolean; date/timestamp must be ISO (`yyyy-mm-dd[ hh:mm[:ss]]`) → `CAST(… AS DATE|TIMESTAMP)`; anything else for a time type → Residue "a relative or named period has no exact neutral form"; else string. |
| `orNull`, `and` | 87-88 | `c OR x IS NULL`; AND-reduce. |
| `valueList(x, vals, type, exclude)` | 91-101 | `is`: `=`/`IN`; null in the list → `OR x IS NULL`; empty → FALSE (or `IS NULL`). `not`: `NOT(=/IN)` **OR x IS NULL** (Omni's "is not" keeps empties) unless null is in the exclusion list, then `AND x IS NOT NULL`; empty → TRUE. |
| `CMP` | 103 | greater_than `>`, less_than `<`, greater_than_or_equal_to `>=`, less_than_or_equal_to `<=`, on_or_after `>=`, on_or_before `<=`, before `<`, after `>`. |
| `MATCH` | 104 | contains `%v%`, starts_with `v%`, ends_with `%v`, does_not_contain/not_contains, does_not_start_with, does_not_end_with. |
| `omniFilter(x, cond, type)` | 107-146 | Scalar/array cond → `{ is: cond }`. `not:true` with other keys, or `negated/is_negated:true` → negate the whole result as `NOT(…) OR x IS NULL`. `kind` (relative period) → Residue. `is_null` / `not_null` booleans. CMP ops: array/object value → Residue; before/after add a note "read as strictly before/after". `between`/`not_between`: `[lo,hi]` → `>= lo AND <= hi` (note "including both ends"); not_between → `NOT(…) OR IS NULL`. MATCH: `LOWER(x) LIKE lower(pattern)` OR-ed across values (note "case-insensitive match"); negative forms `NOT(…) OR IS NULL`. Unknown key → Residue. Returns `{ ast (AND of parts, or null), notes }`. Edge: `%`/`_` inside a contains value are not escaped. |

#### 3.2.3 `frontends/omni-direct/index.mjs` — 1028 lines

**Purpose.** Omni model (views, topics, relationships, model.yaml) + dashboard documents → summary. Entry `omniDirectToSummary`; exports `humanize`, `Reader`, `binCase`, `splitAnd`. Importance 80%.

Constants: `LANG='omni sql'`; `FIELD = /^(?:(view)\.)?(field)(?:\[(timeframe)\])?$/` (33); `PLAIN` — a bare or quoted single identifier (34); `QUOTE` bigquery/mysql/databricks → backtick; `FMT` Omni named formats → Excel formats (usdcurrency[_0/_1/_2], currency, eur/gbp, number[_0…_4], percent[_0…_4], id `0`); `DAYS` sunday=0…saturday=6.

**Timeframes `TF` (48-67)** — Omni `field[tf]` → calc field `"<label> (<Label>)"`:

| tf | label | type | neutral |
|---|---|---|---|
| date | Date | date | `DATE_TRUNC('day', b)` |
| week | Week | date | Monday start: `DATE_TRUNC('week', b)`; other `week_start_day` ws: `DATEADD('day', -MOD(DAYOFWEEK(b) + (7-ws), 7), DATE_TRUNC('day', b))`; unknown start → note "weeks start on Monday…" (interpreted) |
| month / quarter | | date | `DATE_TRUNC('month'|'quarter', b)` |
| year | Year | **integer** | `YEAR(b)` |
| hour / minute | | timestamp (or base type) | `DATE_TRUNC('hour'|'minute', b)` |
| month_name | Month Name | text | `MONTHNAME_FULL(b)`, `sort_by` = month_num helper |
| day_of_week_name | Day of Week | text | `DAYNAME_FULL(b)`, sorted by day_of_week |
| month_num | Month Number | integer | `MONTH(b)` |
| hour_of_day | | integer | `HOUR(b)` |
| day_of_week | Day of Week Number | integer | `MOD(DAYOFWEEK(b)+6, 7) + 1` (Mon=1…Sun=7) |
| day_of_month | | integer | `DAY(b)` |
| day_of_year | | integer | `DATEDIFF('day', DATE_TRUNC('year', b), b) + 1` |
| quarter_of_year, quarter_num | | integer | `QUARTER(b)` |
| year_num | | integer | `YEAR(b)` |
| other | — | — | unresolved "the timeframe X has no neutral form" |

`CHART` (68-73): line, bar, column, area, scatter/point/pointsizecolor→scatter, pie, donut, kpi/singlevalue/single_value→kpi, table, pivot, heatmap, map→map_point, regionmap→map_filled, funnel, treemap, columnstacked/stacked-column→stacked_column, barstacked/stacked-bar→stacked_bar, areastacked→area(+stacked), linestacked→line(+stacked), barline/columnline→combo, markdown/text→text. `AGG` (75), `OUTER` (76), `NUMERIC_AGG` (77).

**Entry** `omniDirectToSummary(input, { sources, dialect, name, extract })` (81-88): `loadProject`; no views and no dashboards → Error. Name = forced / first dashboard document name / first topic label / 'Omni Migration'.

**class `Reader`** — method table:

| Method | Line | Behaviour |
|---|---|---|
| `constructor(proj, {sources, dialect})` | 91-99 | state; each loader parse gap → gap `parse` "Couldn't read …". |
| `build()` | 105-156 | **Usage analysis:** views used = topic base_view + all (nested) join keys, relationship ends, dashboard `query.table`, `query.fields`/`filters` keys/`sorts.column_name`, `filterConfig[].field`, `tileFilterMap` values. Timeframes used (`view.field[tf]`) tracked in `tfUse`. No usage at all → all views. Unused views → note (left out). Referenced but missing view → gap `view:<v>`. `bases` = topic base views + dashboard query tables. `numeric` = dims used as the value of numeric aggregates. `joinedViews` = topic joins + dashboard fields of another view. `weekStart` from `model.week_start_day`. Then: `materialize` each used view; dims pass 1 (plain columns), pass 2 (expressions); declared/used timeframes; relationships; **baked base**: a view joined (never a base) under exactly one base → `cv.bakedBase` (its measures get `filter_tables: [base table]`); all measures; topics; `model.access_grants` → **blocker** gap `security:access_grants`; dashboards; no dashboards → cosmetic gap `report`; `finalizeTable` each view. |
| `numericDims()` | 159-167 | dims referenced as `${view.dim}` / `${dim}` by measures with numeric aggregate types. |
| `conn()` | 170-185 | One connection for the whole model: `sources[model.connection || model.connection_id || '*'] || sources['*'] || first source`. None → gap `connection` (degraded), null. Data source `ds-1` (english "(the Omni model's connection)"), open question when no server. |
| `uniqueTable` | 187 | |
| `materialize(name)` | 189-205 | `cv` record: label = view `label` or `humanize(name sans .query)`; `dialect` = forced or conn class. Source: query view (`def.query` without `sql`) → unreadable "it's a query view"; `sql` without `table_name` → `{sql}` (templated → unreadable); `table_name` → `[catalog|database, schema|folderSchema, table_name]`; else `[viewname]` as table. Unreadable → gap `table:<T>`. `required_access_grants` → gap `grant:<T>`. |
| `phys(cv, col, quoted)` | 207-212 | case-fold unquoted names: snowflake/oracle upper, postgres/redshift lower. |
| `labelsOf`, `dimLabel` | 214-219 | |
| `uniqueColumn(cv, base)` | 221-225 | unique across columns + calc fields of that table. |
| `rawColumn(cv, col, quoted, {name,type,hidden=true,format,role})` | 228-237 | Warehouse column made on first use (`byPhys`); a hidden raw column gets name `<phys>` or `<phys> (raw)` if it clashes with a dimension label. Type `text` with `guessed:true` until a hint upgrades it (also upgrades a later typed request). |
| `finalizeTable(cv)` | 240-264 | Physical: unreadable → `load:[{kind:'unreadable', path, format:'Omni view'}]`; with computed columns → `SELECT <view>.<tok> AS "<phys>", …, <sql> AS "<phys>" FROM <table|(sql)> AS <view>` (relation kind sql); SQL view → its SQL; else `{database (or conn dbname), schema, table, load:[{relation:{kind:'table',…}}]}`. No columns → hidden `Row` integer column (`physical_name:'1'`) + cosmetic gap. |
| `dimsOf(cv, plainOnly)` | 267-272 | swallows Residue per dim. |
| `isPlain`, `dimSql` | 274-275 | plain = single identifier, not TRUE/FALSE/NULL, no bins/groups; default SQL = `"<dimname>"`. |
| `dimType(cv, dn, d)` | 278-288 | declared type mapping (string/text, number…, date, time/timestamp/datetime, boolean/yesno/bool); else timeframes / tf usage / name `(_at|_date|_time|^date|_ts)$` → timestamp; numeric-agg usage / currency-number-percent format / numeric-ish name suffix → number; else null. |
| `dim(cv, fname, tf)` | 291-300 | timeframe dispatch; cache; unknown → Residue; cycle → Residue. |
| `makeDim(cv, dn, d)` | 302-346 | Access-grant gap. **Plain:** if the physical column already exists → a calc field equal to it (second dimension on the same column); else a named column (role key for `primary_key` or `^id|_id|_key`). **Expression:** templating → Residue; `lower(cv, sql, 'row')`; `bin_boundaries` → `binCase` (text, interpreted note about labels); `groups` → `groupCase` (text; note when no `else`); else type from declared or `typeOf(ast)`. If the view is joined and the formula absorbs NULL (COALESCE/IS NULL/CASE ELSE) → note about joined-row semantics (interpreted). On Residue: try `computedColumn` (warehouse computes the Omni SQL; exact) else `unresolvedField`. |
| `groupCase(x, d, xType)` | 348-358 | each group `{name, filter|is}` → `omniFilter`; notes in a group → Residue (no interpretation allowed); CASE WHEN … THEN 'name' ELSE else. |
| `computedColumn(...)` | 361-371 | Only for non-bin/group dims of a readable view with a data source, no templating, whose SQL references only same-view dims (`sqlText` inline-expands `${dim}` recursively). Adds a `computed` column `physical_name = dimension name`; note "the warehouse computes it with the Omni SQL as written (<why>)". |
| `sqlText(cv, sql, stack)` | 374-385 | Omni textual expansion; another view / timeframe / unknown / cycle → Residue. |
| `calcField(cv, {...})` | 387-395 | creates calc field; `source_language: 'omni sql'`, `source_ref <view>.<omniName>`; confidence interpreted when notes. |
| `unresolvedField(...)` | 397-402 | unresolved calc field + residue + gap. |
| `declaredTimeframes(cv)` | 405-410 | builds every declared + used timeframe (except raw). |
| `timeframe(cv, dn, tf, helper)` | 412-443 | see TF table; base column type forced to date/timestamp; sort helper fields hidden unless also wanted. |
| `ctx(cv, mode, base)` | 446-468 | lowerSql context: `tableCol` → raw column (type hint); `ref(name)` → `${view.measure}` in measure mode → `${metric:…}` (row mode → Residue "measure used in a row-level expression"); dimension → its ref (type hint upgrades guessed columns). |
| `lower(cv, sql, mode, base)` | 470 | `lowerOmniSql`. |
| `typeOf(n)` | 472-499 | type inference over neutral AST (arith → number, date ± → date, `||` → text, comparisons → boolean, casts, CASE first typed branch, call families). Unknown calls default to `number`. |
| `addRelationships()` | 502-535 | per relationships.yaml entry: missing view → gap; `cross` join → gap; `joinPairs` → Residue → gap. Cardinality: `relationship_type` default many_to_one; **one_to_many flips** sides (note); one_to_one; many_to_many. Join: inner/full/left (`always_left` default). Duplicate pairs skipped; a second relationship between the same two tables → `active:false`. `where_sql/where` → gap (not applied). |
| `joinPairs(r, from, to)` | 538-551 | `on_sql` must be `${a.x} = ${b.y}` AND-ed (BETWEEN/OR → Residue); sides re-ordered; dims must be converted. |
| `uniqueMetric` | 554-560 | |
| `measure(cv, mn, base)` | 563-595 | Per (measure, ctxBase) cache; ctxBase = query base if different from the view and its baked base. Name gets ` (<Base label>)` suffix for per-base variants. Item: format, hidden, `source_expression` = sql or `aggregate_type: X`. `measureLogic` → formula, filters, grain, `filter_tables: [base table]` (english "…, over the T rows that join to B rows (the topic's rows)."). Residue for a per-base variant → no metric (returns null); for the plain variant → unresolved metric + residue + gap. |
| `rowValue(cv, sql, metricName)` | 598-604 | row value; if it reads other tables → hidden calc field `"<metric> (value)"` on this table. |
| `measureLogic(cv, mn, m, name, base)` | 606-683 | see table below. |
| `measureFilters(cv, m, notes)` | 686-700 | `filters: { view.field: cond }` → `omniFilter` ASTs (filter on a measure → Residue). |
| `topicNamed(n)` | 703-708 | by key or label (case-insensitive). |
| `topics()` | 710-759 | `access_filters` → `security[]` row_level rule `${T.c} = ${user:attribute:<attr>}`, `applies_to: [T]`; `values_for_unfiltered` → degraded gap (bypass not modelled); unconvertible → **blocker** gap. `required_access_grants` → gap. `default_filters` → cosmetic gap. `fields` → note. `always_where_sql` (lowered in row mode on the base view) and `always_where_filters` (no notes allowed) → `topicFilters` (applied as visual filters on visuals of that topic) + cosmetic gap explaining that metrics don't carry them. |
| `bind(ref, base)` | 763-776 | `view.field[tf]` → `T.C` or `metric:Name` (per-base measure). |
| `typeOfRef(r)` | 778 | |
| `dashboard(d)` | 780-860 | One page per document. Layout from `metadata.layouts.lg || md` (Omni 24-column grid halved to 12: col = round(x/2), width = round(w/2), height = h, default 6). Markdown tile → `text` visual (HTML/markdown stripped). SQL tiles (`isSql`, `userEditedSQL`, `query.sql`) → gap. Unknown chart → table + cosmetic gap. Fields split into dims / measures / pivots; unbindable → gap. `query.calculations` (table calcs) → gap each. table with pivots → pivot. Role mapping per kind (kpi values; table values; pivot rows/columns/values; scatter detail/color/x/y/size; heatmap x/y/color; map_point x/size/color; map_filled x/y; pie/donut/funnel/treemap x/y; default x/y/color). Sorts → `sort`; `limit` + first sort desc on a metric + a dim + limit < 500 → `top_n {n, by, field}`. Tile filters → visual filters (`omniFilter`; on measures → gap; notes → review note). Topic always-where filters added. Parity check per visual with measures (includes filter conditions). |
| `addVisualFilter` | 862-867 | dedup by id hash. |
| `dashboardFilters(d, page, where)` | 870-911 | `filterConfig` entries → page filters with `condition: null` + control (date_range / range / single_select when `multiple:false` / multi_select), applies to tiles in `tileFilterMap` that listen (else page). Several different fields per tile → cosmetic gap. Default `{is:[…]}` → `control.default`; other defaults (relative date `kind`) → `relative_date` control kind + cosmetic gap "set that default by hand". Filter controls inserted as `filter_control` visuals in a band at the top (max 4 per row, height 2), existing visuals shifted down. |
| `summary(name, input, extract)` | 914-933 | `source.object_type: 'dashboard'`. Parameters always `[]`, interactions `[]`. |

**`measureLogic` (606-683) — Omni measure → neutral:**

| aggregate_type | Neutral | Notes |
|---|---|---|
| (none) + `sql` | `lower(sql, 'measure')` — must contain an aggregate or `${metric:…}`, no bare row refs, no filters, no LOD | measures over measures |
| count (no sql) | `COUNT(1)` | |
| count + sql | `COUNT(value)` | interpreted note "counting the rows where the SQL value is not empty" |
| sum / average / avg / min / max / median / count_distinct | `SUM/AVG/MIN/MAX/MEDIAN/COUNT_DISTINCT(value)` | |
| percentile | `PERCENTILE(value, p/100)` | non-numeric `percentile` → Residue |
| sum_distinct_on / average_distinct_on | `MAX(value)` with grain `{type:'include', dimensions:[key], aggregate: sum|avg}` | key from `custom_primary_key_sql` = `${field}`; with LOD → Residue |
| median_distinct_on / percentile_distinct_on / list / other | Residue | (`list` has a specific message) |
| `level_of_detail.fixed: [dims]` | grain `{type:'fixed', dimensions, keep_selections: true}` (omitted when `cancel_query_filters`) | inner aggregate_type with fixed → Residue; interpreted note |
| `level_of_detail.always_include: [dims]` (+ `aggregate_type` inner) | inner `AGG(value)` with grain `{type:'include', dimensions, aggregate: outer}` | outer must be sum/avg/min/max/median |
| `filters:` | `metric.filters[]` (rendered conditions) | omniFilter notes → interpreted |

Helpers (938-1028): `flatJoins` (nested join tree keys), `tableOf`, `hintType`, `binCase(x, bounds)` → `CASE WHEN x IS NULL THEN NULL WHEN x < b0 THEN '< b0' WHEN x < b1 THEN '>= b0 and < b1' … ELSE '>= bn' END`, `splitAnd(sql)` (top-level AND split respecting quotes/parens), `absorbsNull`, `AGGS`, `bareFields`, `hasAggOrMetric`, `visualEnglish` (local copy of common's, extra kinds), `stripMarkdown`, `dedupe`, `reconcile` (copy of common's).

**Quirks / dead code.**
* `if (flip && join === 'inner') rel.join = 'inner';` (524) is a no-op.
* `this.parameters` and `this.interactions` are never filled.
* Per-base metric failure returns `null` silently (caller reports "measure isn't converted" as a visual gap only).
* The `same` relationship check compares `from/to` JSON in both orders, but a relationship between the same tables on different columns is kept as inactive.
* `typeOf` default `'number'` for unknown function calls can mistype text-returning functions (e.g. `INITCAP`).


---

### 3.3 QuickSight

Vendor deps: `loadQs` (`frontends/quicksight/vendor/quicksight.mjs:28`), `parseQs` (`frontends/quicksight/vendor/qsexpr.mjs`, ATA calc parser; call nodes carry `fn: 'QS_<NAME>'`), `TranslationGap` (`frontends/quicksight/vendor/powerbi/sqlexpr.mjs`).

**Accepted input.** A file or folder; `jsonFiles()` (index.mjs:38-46) collects every `*.json` recursively (depth 6, skipping node_modules/.git/__pycache__). `loadQs` classifies each JSON: `{ DataSet: {...} }` (describe-data-set) → `datasets` keyed by Arn/DataSetId; `{ DataSource: {...} }` (describe-data-source) → `dataSources` keyed by Arn; `{ Definition: { Sheets } , AnalysisId|DashboardId, Name }` (describe-analysis-definition / describe-dashboard-definition) → `analyses[]` (`id` = AnalysisId/DashboardId/file basename). No analysis and no dataset → Error.

#### 3.3.1 `frontends/quicksight-direct/model.mjs` — 369 lines

**Purpose.** Datasets → star of tables (one per logical-table leaf) + relationships (one per join) + data sources; data transforms; row filters pushed into a leaf's SQL. Importance 75%.

Exports: `slug`, `hash`, `arnId(a)` (last `/` segment), `titleCase(s)`, `TYPE` (STRING→text, INTEGER→integer, DECIMAL→number, DATETIME→timestamp, BOOLEAN/BIT→boolean, JSON→text), `CAST_TYPE` (neutral type → CAST keyword), `QsModel`, `sqlCondition`. Private: `DS_CLASS` (SNOWFLAKE, POSTGRESQL/AURORA_POSTGRESQL→postgres, REDSHIFT, SQLSERVER, MYSQL/AURORA/MARIADB→mysql, ORACLE, DATABRICKS, BIGQUERY, TERADATA, ATHENA, PRESTO, TRINO), `DS_PARAMS` (15 `<Engine>Parameters` keys), `QUOTE`, `JOIN` (LEFT, INNER, OUTER/FULL→full, RIGHT), `roleOf(c, leaf)`.

| Method | Line | Behaviour |
|---|---|---|
| `constructor(input, { sources, dialect, gap, note, question })` | 28-35 | callbacks into the reader. |
| `connection(arn)` | 38-63 | Cached by ARN id. `pick` = `sources[arnId] || sources[DataSource.Name] || sources['*']`; class from `pick.class` or the data source `Type`. Neither → gap `connection:<id>` (degraded), null. Fills server/dbname/warehouse/port from the data source's `DataSourceParameters.<Engine>Parameters` (`Host`, `Database`, `Warehouse`, `Port`) when sources don't. Registers `ds-N`; open question when no server. Returns `{ id, conn, dialect: forced || class }`. |
| `uniqueTable(base, dsName)` | 66-73 | clash → `base (dataset)`, then `… 2`, `… 3`. |
| `dataset(arn)` | 75-145 | Cached. Missing definition → gap `dataset:<id>` "describe-data-set JSON isn't in the export". SPICE → note. **Root** of `LogicalTableMap` = the logical table no join references. `walk(lid)` (depth ≤ 40): `Source.PhysicalTableId` → `leaf()`; `Source.JoinInstruction` → walk Left, Right, then `join()`; `Source.DataSetArn` (dataset built on another dataset) → Residue; no source → Residue. After each node `transforms()`. Residue anywhere → whole dataset dropped (gap, table names released, `null`). Afterwards: `rec.root` = first leaf; projected set from `ProjectOperation` or `OutputColumns` → other columns `hidden`; row filters (`rowFilter`); **casts** the warehouse doesn't do (type change other than integer→number widening) → original column renamed `<name> (as loaded)` and hidden, `rec.casts` entry (a calculated field is made later by the reader); `finishLeaf` each leaf; push relationships. |
| `leaf(rec, lid, l, p, pid)` | 147-156 | physical = `RelationalTable | CustomSql | S3Source`; connection from its `DataSourceArn`; **first leaf takes the dataset's name**, others `titleCase(Alias || table name || lid)`; columns from `InputColumns`/`Columns` with `TYPE`. |
| `find(node, name)` | 159-162 | leftmost leaf column of that name (QuickSight's duplicate resolution). |
| `join(rec, node, byId)` | 164-187 | `onPairs` (Residue → gap, no relationship). All pairs must link exactly one table on each side (else gap). Join key columns get role key. RIGHT join → degraded gap (relationship keeps left rows). `RightJoinKeyProperties.UniqueKey` → many_to_one confirmed; both unique → one_to_one; **neither → `rec.assumed=true`** (summary note: "its joins are read as many-to-one… QuickSight flattens the join…"). Edge pushed. |
| `onPairs(node, byId)` | 190-217 | `parseExpr(OnClause)`; must be `{a} = {b}` AND-ed (parens stripped) else Residue. Names can be qualified `<logicalId>.<col>`; tries both orientations; parameters → Residue. |
| `transforms(rec, node, filters)` | 219-249 | `RenameColumnOperation` (column or created column renamed; missing → cosmetic gap), `CastColumnTypeOperation` (sets `castOp`), `CreateColumnsOperation` (→ `rec.created` {name, expression, id}), `FilterOperation` (queued), `ProjectOperation` (→ `rec.projected`), `TagColumnOperation` (description → column english; geographic role kept on `c.geo` but **never emitted**), `UntagColumnOperation` ignored, `OverrideDatasetParameterOperation` → gap, anything else → gap "data transform X isn't migrated". |
| `rowFilter(rec, f, byId)` | 252-277 | Pushes a dataset `FilterOperation` into one leaf's SQL only when: it parses; every ref is a column; all columns on one leaf; every join on the path from the filter's node to the leaf keeps only matched rows on the leaf's side (leaf on left: LEFT/INNER; on right: RIGHT/INNER); the leaf has a connection; `sqlCondition` succeeds. Otherwise degraded gap "isn't applied (…)". Success → note. |
| `finishLeaf(rec, leaf)` | 279-323 | Physical: with filters → `SELECT * FROM <db.schema.table quoted> | (<custom sql>) q WHERE (f1) AND (f2)`; RelationalTable → `{database (Catalog or conn dbname), schema, table}` + table relation; CustomSql → `{ sql }`. No connection / S3 → `{ table: name }` + degraded gap "has no warehouse source"; filters there → gap. Columns: `physical_name` when renamed. Table id `t-<slug>-<hash(dsKey, lid)>`, `source_ref <dataset>:<alias>`. Builds each edge's relationship once both ends have tables: `{ from, to (arrays when composite), cardinality one_to_one|many_to_one, active:true, join: inner|full (left omitted; **right also omitted**), english }`. |
| `homeOf(rec, tables)` | 326-340 | Home table of a row expression: a table from which all others are reachable via many→one edges (earliest leaf wins); else the root if it reaches all; else null. No tables → root. |
| `roleOf(c, leaf)` | 343-348 | date > key (join key or name ending id/key) > measure_base > dimension. |
| `sqlCondition(n, col)` | 351-369 | QuickSight condition → warehouse SQL subset: literals, parens, column refs (quoted physical name), NOT/-, AND OR = <> < <= > >= + - * /, IN with literal lists, `isNull`/`isNotNull`; parameters and any other function → Residue. |

#### 3.3.2 `frontends/quicksight-direct/lower.mjs` — 440 lines

**Purpose.** QuickSight calculated-field AST → neutral formula + grain / window / time intelligence. Importance 75%.

| Symbol | Line | Behaviour |
|---|---|---|
| `PARAM` | 23 | `'\u0001'` marker. |
| `parseExpr(src)` | 26-39 | Rewrites `${Param}` → `{\u0001Param}` outside strings / comments / `{…}` field refs (the vendored parser refuses parameters), then `parseQs`. Empty → Residue; unclosed `${` → Residue; parser `TranslationGap` → Residue "the expression doesn't parse". |
| `AGG`, `AGG_IF`, `OVER`, `INCLUDE_AGG`, `UNIT`, `PERIOD`, `NO_FORM`, `NO_FORM_WHY` | 41-59 | see tables. |
| `isNum`, `strip`, `fnOf` (`fn.slice(3)` drops `QS_`), `lit` (numeric literal incl. unary minus), `word` (string literal upper-cased) | 61-65 | |
| `class QsLowering(cx)` | 67-419 | `cx = { resolve(name), param(name), helper(spec, suffix) → metric name, along: [refs], bucketBase: Map, notes }`. |
| `top(x)` | 74-79 | `structured()` first (→ `{agg:true, ty:'number', ast, grain?, window?, time_intelligence?}`), else `L(x)` → `{ ast, agg, row, ty }`. |
| `L(x, inAgg)` | 82-113 | Recursive lowering returning `{ n, agg, row, ty, lit }`. `!=` → `<>`; `case` (ifelse) → CASE; `in`/`notIn` → IN; `qslist` outside a function → Residue. |
| `mix(parts, n, ty)` | 116-120 | **Residue if an expression mixes aggregated and row-level values** ("it mixes aggregated and row-level values"). |
| `ref(name, inAgg)` | 122-127 | parameter → `${param:Name}` (via `cx.param`); calc resolved as metric → `${metric:…}` (aggregating it again → Residue); column/field → `${Table.Col}`, row-level unless inside an aggregate. |
| `dimRef`, `list` | 130-142 | partition/sort list items must be fields. |
| `call(x, inAgg)` | 145-172 | structured call inside an expression → helper metric `${metric:helper}` (if it has grain/window/TI) or its plain ast; aggregates; `xxxIf`; `percentileCont`; `percentile`/`percentileDisc` → Residue (nearest-rank vs interpolation); `NO_FORM` → Residue; else `scalar`. |
| `aggregate(f, args, inAgg, fn)` | 174-181 | Residue for nested aggregates, no argument, or a 2nd (partition) argument nested in an expression. Types: COUNT* integer; AVG/STD/VAR number; else argument type. |
| `structured(x)` | 185-260 | Level-aware / table calcs (table below). |
| `over(fn, a)` | 263-287 | LAC-W. |
| `composes(x, outer, name)` | 290-298 | Only SUM of SUM/COUNT, MIN of MIN, MAX of MAX (re-aggregation invariant); else Residue. |
| `measure(x, fn)` | 300-304 | argument must be aggregated. |
| `sortCols(x, fn)` | 307-316 | Sort fields → order_by; **DESC → Residue** ("neutral windows run in ascending order"); a date field shown at a granularity on the visual is replaced by its bucket field (via `cx.along` / `bucketBase`). |
| `pop(a, fn)` | 318-327 | period-over-period args `(measure, date, period='YEAR', offset=1)`; YEAR+1 → `{type:'prior_year', date}`, else `{type:'prior_period', date, n, unit}`; hour/minute → Residue. |
| `scalar(fn, x, inAgg)` | 330-418 | scalar function table below. |
| `formatDate(d, pat)` | 422-440 | Java-style pattern → concatenation: yyyy, yy, MMMM (`MONTHNAME_FULL`), MMM (`MONTHNAME`), MM (zero-padded `RIGHT('0'||CAST(MONTH(d) AS TEXT),2)`), M, dd, d, EEEE, EEE, E, HH, H, mm; quoted literals kept; other letters (e.g. `ss`, `a`, `S`) → Residue. |

**QuickSight → neutral: aggregates**

| QuickSight | Neutral |
|---|---|
| `sum/avg/min/max/count/distinct_count/median/stdev/stdevp/var/varp(x)` | `SUM/AVG/MIN/MAX/COUNT/COUNT_DISTINCT/MEDIAN/STDDEV/STDDEV_POP/VARIANCE/VAR_POP(x)` |
| `sumIf(x, c)` (and every `<agg>If`) | `SUM(CASE WHEN c THEN x END)` |
| `percentileCont(x, p)` (0..100 literal) | `PERCENTILE(x, p/100)`; with partition → Residue |
| `percentile`, `percentileDisc` | Residue |
| runningAvg/Min/Max/Count, windowSum/Min/Max/Count, percentileRank, firstValue, lastValue, percentileOver, percentileDiscOver, percentileContOver, medianOver, periodToDate*, periodToDate*OverTime, periodOverPeriodPercentDifferenceOverTime | Residue (`NO_FORM`) |

**Level-aware and table calculations (`structured`)**

| QuickSight | Neutral metric structure | Confidence |
|---|---|---|
| `sum({x}, [{d1},{d2}])` (LAC-A) | `SUM(x)`, grain `{type:'fixed', dimensions:[d…], keep_selections:true}` | interpreted (note) |
| `avg(sum({x}, [{d}]))` | `SUM(x)`, grain `{type:'include', dimensions:[d], aggregate:'avg'}` (outer sum/avg/min/max/median) | interpreted |
| `sumOver(sum(x), [p], POST_AGG_FILTER)` (default level) | `SUM(x)` (via `composes`), grain fixed [p] keep_selections | exact |
| `<agg>Over(x, [p], PRE_FILTER)` | `<AGG>(x)`, grain fixed [p] (**no keep_selections → ignores filters**) | exact |
| `<agg>Over(x, [p], PRE_AGG)` | `<AGG>(x)`, grain fixed [p] keep_selections | interpreted (note) |
| `percentOfTotal(sum(x), [p])` | `SUM(x) / ${metric:<name> (total)}`; hidden helper `SUM(x)` grain fixed [p] keep_selections | exact |
| `runningSum(m, [sort], [part])` | window `{type:'running_total', order_by, partition_by}` | exact |
| `rank / denseRank([m DESC], [part], POST_AGG_FILTER)` | window `{type:'rank'|'dense_rank', order_by: visual dims not in partition (cx.along), partition_by, direction}`; other levels → Residue; no visual → Residue | exact |
| `lag/lead(m, [sort], k, [part])` | window `{type:'lookup', offset:-k|+k, …}` | exact |
| `difference / percentDifference(m, [sort], -1, [part])` | window `{type:'difference'|'percent_difference', offset:-1}`; other offsets → Residue | interpreted (note) |
| `windowAvg(m, [sort], p, f, [part])` | window `{type:'moving_average', frame:{preceding:p, following:f}}` | exact |
| `periodOverPeriodLastValue(m, date, period, k)` | `time_intelligence: prior_year | prior_period` | exact |
| `periodOverPeriodDifference / PercentDifference` | `m - ${metric:<name> (prior year|prior <unit>)}` (÷ prior for percent), helper metric with TI | exact |

**Scalar functions**

| QuickSight | Neutral |
|---|---|
| `isNull(x)` / `isNotNull(x)` | `x IS NULL` / `IS NOT NULL` |
| `coalesce`, `nullIf` | `COALESCE`, `NULLIF` |
| `switch(s, v1, r1, …, else)` | `CASE WHEN s = v1 THEN r1 … ELSE e END` |
| `ifelse(c, v, …, else)` | `CASE WHEN …` (parser node `case`) |
| `abs, ceil, floor, sqrt, exp, ln` | same name |
| `log(x)` | `LOG10(x)` |
| `mod`, `round(x[, d])` | `MOD`, `ROUND(x, d|0)` |
| `decimalToInt(x)` | `TRUNC(x)` |
| `intToDecimal(x)` | `CAST(x AS NUMBER)` |
| `parseInt` / `parseDecimal` | `CAST(x AS INTEGER|NUMBER)` (interpreted: warehouse CAST may fail where QS gives NULL) |
| `toString(x)` | `CAST(x AS TEXT)`; with format → Residue |
| `toLower/toUpper/trim` | `LOWER/UPPER/TRIM` |
| `strlen` | `LENGTH` |
| `left, right` | `LEFT, RIGHT` |
| `substring(s, p, n)` | `SUBSTR` |
| `replace` | `REPLACE` |
| `split(s, d, n)` | `SPLIT_PART` |
| `concat(a, b, …)` | `a || b || …` |
| `contains/startsWith/endsWith(s, sub[, CASE_SENSITIVE|CASE_INSENSITIVE])` | `CONTAINS/STARTSWITH/ENDSWITH`, insensitive → both args `LOWER()` |
| `locate(s, sub)` | `POSITION(sub, s)`; with start → Residue |
| `now()` | `CURRENT_TIMESTAMP()` |
| `dateDiff(d1, d2[, unit='DD'])` | `DATEDIFF('<unit>', d1, d2)`; WK → Residue (Sunday weeks) |
| `addDateTime(k, unit, d)` | `DATEADD('<unit>', k, d)` |
| `truncDate(unit, d)` | `DATE_TRUNC('<unit>', d)`; WK → Sunday week `DATEADD('day', -1, DATE_TRUNC('week', DATEADD('day', 1, d)))` |
| `extract(part, d)` | YYYY→YEAR, Q→QUARTER, MM→MONTH, DD→DAY, HH→HOUR, MI→MINUTE; `WD` → `DAYOFWEEK(d) + 1` (Sunday = 1) |
| `epochDate(n)` | `DATEADD('second', n, CAST('1970-01-01 00:00:00' AS TIMESTAMP))` |
| `formatDate(d[, pat='MM/dd/yyyy'])` | concatenation (see `formatDate`) |
| `parseDate(s[, 'yyyy-MM-dd'])` | `CAST(s AS DATE)`; ISO date-time patterns → TIMESTAMP; other → Residue |
| units `YYYY Q MM WK DD HH MI SS` | year quarter month week day hour minute second |
| anything else | Residue "function x() has no neutral form" |

#### 3.3.3 `frontends/quicksight-direct/index.mjs` — 878 lines

**Purpose.** QuickSight analysis/dashboard definitions + datasets → summary. Exports `quicksightDirectToSummary`, `QuickSightReader`, `PARAM`. Importance 85%.

Constants: `SRC_LANG='quicksight'`; `AGG` field-well aggregation names (SUM, AVERAGE→AVG, MIN, MAX, COUNT, DISTINCT_COUNT, MEDIAN, STDEV, STDEVP, VAR, VARP); `ALABEL`; `QSFN` (neutral → QS name for source_expression); `GRAN` (date granularity → unit/label); `PTYPE` (String/Integer/Decimal/DateTime ParameterDeclaration → text/integer/number/date); `REL_UNIT`; `KIND_EN`.

| Method / function | Line | Behaviour |
|---|---|---|
| `jsonFiles(p, depth=6)` | 38-46 | see input. |
| `quicksightDirectToSummary(input, { sources, name, dialect, extract })` | 48-55 | `loadQs` → reader `build()` → `summary(name || first analysis name || first dataset Name || 'QuickSight Migration')`. |
| `constructor` | 58-67 | `QsModel` with gap/note/question callbacks; maps `implicit`, `buckets`, `bucketBase`, `inline`, `along`, `dsCalcMap`. |
| `uniqueMetric(base, table)` / `uniqueField(table, base)` | 76-93 | metric clash → `base (table)` then `… 2`; field clash with columns or fields → `base (calc)` then `… 2`. |
| `build()` | 96-104 | No analyses → every dataset alone (calcs + security) + cosmetic gap `report`. Else `analysis(a)` per analysis. |
| `analysis(a)` | 106-124 | `DataSetIdentifierDeclarations` → scopes `{ ident, rec, calcs (analysis CalculatedFields of that identifier) }`. Calc fields on an unknown identifier → unresolved metric. Then `params`, `addressing`, dataset calcs + security per scope, define every analysis calc (`quiet` swallows Residue — the item already records itself as unresolved), then `sheet()` per sheet. |
| `dsCalcs(rec)` | 127-134 | dataset `CreateColumnsOperation` columns (origin 'dataset') + casts (origin 'cast'). |
| `resolve(scope, name)` | 139-148 | column (non-cast) → `{kind:'column', ref, type, table}`; dataset calc → define; analysis calc → define; else Residue. |
| `param(a, name)` | 150-155 | must be declared; multi-valued → Residue. |
| `define(entry, scope, parentAlong)` | 158-166 | state machine new→busy→done (cycle → Residue "refers to itself"); unresolved binding → Residue for callers. |
| `lowerCalc(entry, scope, along)` | 168-223 | `QsLowering.top(parseExpr(expression))` with `cx.helper` creating `"<calc> (<suffix|part n>)"` hidden metrics. `mustAgg` (inline visual measures) must aggregate. Aggregated / structured → metric on `homeOf(tables)` (helpers pushed first, hidden, notes "part of <parent>"). Row-level → calc field on `homeOf` table (no home → Residue "reads columns of tables that aren't related one to another"; helpers present → Residue). Params referenced → `used_by`. On Residue: helper names released; if the expression *looks* aggregated (regex of agg/window function names) or there's no home → unresolved metric, else unresolved calc field (type text). |
| `castField(entry, rec)` | 225-234 | text→date/timestamp only with ISO format (else Residue); `CAST(${T.<col> (as loaded)} AS <TYPE>)` calc field; text→number note (interpreted). |
| `pushMetric({...})` | 236-251 | metric with grain/window/time_intelligence, english via `structureEnglish` + `windowEnglish` + TI phrase. |
| `unresolvedItem({...})` | 253-259 | unresolved metric or calc field (type text), residue, gap. |
| `params(a)` | 262-293 | `ParameterDeclarations` → parameters (type, first static default; date sliced to 10 chars; numbers converted; duplicate names suffixed). Multi-valued → degraded gap (formulas reading it unresolved); `DynamicValue` (per-user default) → degraded gap; `RollingDate` default → cosmetic gap. Parameter controls: `SelectableValues` → `allowed:list`; `Slider` → `allowed:range{min,max,step}`. |
| `addressing(a)` | 296-312 | For each visual: its dimension refs become the `along` (addressing) of every calc it shows as a measure (first visual wins) — used for rank's order_by and sort-field bucket substitution. |
| `scopeOf`, `dim(a, f)` | 316-331 | dimension field → ref; `DateDimensionField` with `DateGranularity` → `bucket()`. |
| `bucket(b, gran)` | 333-345 | hidden calc field `"<col> (<Gran>)"`: `DATE_TRUNC(unit, col)`; **week → Sunday-start** (`DATEADD('day',-1, DATE_TRUNC('week', DATEADD('day',1,d)))`), english "(weeks starting on Sunday, as QuickSight)". Type timestamp for hour/minute/second else date. |
| `measure(a, f, v)` | 348-362 | `CalculatedMeasureField` → `inlineMetric`; calc that is a metric → it; else implicit metric: Numerical default SUM, other kinds default COUNT; `PercentileAggregation` → Residue. |
| `implicitMetric(b, fn, colName, format, ref)` | 364-372 | `"<Label> <col>"` metric `<FN>(${T.col})`, english "(the visual's own aggregation)", `source_expression` like `sum({col})`. Cached per (ref, fn). |
| `inlineEntry(a, d, v, count)` / `inlineMetric` | 375-397 | Visual-level calculated measure: dataset scope = one containing all `{refs}` (or the only one); identical (whitespace/case-insensitive) analysis calc reused; else an inline entry named by the field's CustomLabel, or the visual title (if it's the only measure), or `<title> (<FieldId>)`. |
| `sheet(a, sheet)` | 400-463 | Page per sheet. `layoutOf` positions, unplaced visuals stacked full width below. Visuals via `visual()` (Residue → degraded gap). TextBoxes → `text` visuals (HTML stripped); Images → `image` visuals. `sheetFilters` → filter controls band at top (same algorithm as Omni). ParameterControls → cosmetic gap (control not drawn). **Actions → interactions**: FilterOperation → `cross_filter`; NavigationOperation → `navigate` (to page id); URLOperation → `url`; other → cosmetic gap; disabled skipped. Parity checks per visual with metrics (`by` from x/rows/columns/color/detail; visual filter conditions). |
| `visual(a, page, type, body, where)` | 466-564 | Field wells → roles per visual type (table below). Fields failing → degraded gap per field. No field → null. Chart kinds with no metric value → converted to `table` (cosmetic gap). Sort: first of Category/Row/Color sort (FieldSort by FieldId or ColumnSort) → `sort` (only the first kept). Cosmetic gaps: CategoryItemsLimit, ReferenceLines, ConditionalFormatting, small multiples, forecast, KPI target/trend, gauge target, combo colors, waterfall breakdowns, map geo roles, histogram bins, unaggregated table. |
| `sheetFilters(a, sheet, page, built, where)` | 567-612 | FilterControls → control kinds: Dropdown/List → single/multi_select; Slider → range; DateTimePicker → date_range | single_select; RelativeDateTime → relative_date; TextField/TextArea → search. FilterGroups (enabled) scoped to this sheet (AllSheets or SelectedSheets entry): `TopBottomFilter` → `topN`; others → `filterSpec` per dataset scope (CrossDataset ALL_DATASETS → also every other dataset of the sheet having that column). Scope `SELECTED_VISUALS` → visual filters on those visuals; else page filter `applies_to [page.id]`. Filters with no condition and no control are dropped. Controls without migrated filters → cosmetic gap. |
| `filterSpec(a, kind, d)` | 615-729 | see filter table. |
| `topN(a, d, outs, where)` | 731-745 | `TopBottomFilter` → `v.top_n = { n, by: metric, field, direction? }` + `sort` on the visuals in scope; parameter count / bad limit / no sort → Residue; **bottom N (ASC) → degraded gap** asking to check the target keeps lowest. |
| `datasetSecurity(rec)` | 748-754 | RowLevelPermissionDataSet (enabled) → **blocker** gap; RowLevelPermissionTagConfiguration → **blocker** gap; ColumnLevelPermissionRules → degraded gap. `security[]` stays empty. |
| `summary(name, input, extract)` | 757-777 | `assumed` joins note; `object_type:'analysis'`. |
| `titleOf(v)` | 782 | PlainText or RichText stripped. |
| `likeEsc` | 783 | escapes `%`/`_` with backslash (LIKE escape char not declared — backends must treat `\` as escape). |
| `tsLit(v)` | 784 | `CAST('yyyy-mm-dd hh:mm:ss' AS TIMESTAMP)` (date-only padded 00:00:00). |
| `fieldsOf(v)` | 787-801 | every `*DimensionField` / `*MeasureField` / `UnaggregatedField` in FieldWells. |
| `layoutOf(sheet, note)` | 804-824 | GridLayout (36-column QS grid → 12: col/3; row height 18px vs 40px rows), FreeFormLayout (pixels → 12 cols of canvas width, rows 40px), SectionBasedLayout → cosmetic note. |
| `fmtOf(fc)` | 827-838 | Percentage → `0.00%`; Currency → `$#,##0.00` (USD/EUR/GBP/JPY/INR symbols); Number → prefix/suffix/thousands/decimals. |
| `windowEnglish(w)` | 840-850 | |
| `visualEnglish`, `reconcile` | 852-876 | local copies (reconcile's gap text lacks "the compiler doesn't migrate it yet"). |

**Visual type → kind / roles**

| QuickSight visual | kind | roles |
|---|---|---|
| KPIVisual | kpi | values = first Value |
| GaugeChartVisual | gauge | y |
| BarChartVisual | bar / column / stacked_bar / stacked_column (Orientation, BarsArrangement STACKED*; STACKED_PERCENT → format.percent) | x=Category, y=Values, color=Colors |
| LineChartVisual | line / area (Type contains AREA; STACKED_AREA → stacked) | x, y, color |
| ComboChartVisual | combo | x, y = BarValues+LineValues, `format.measure_series` ['bar'…,'line'…] |
| PieChartVisual | pie / donut (ArcThickness ≠ WHOLE) | x, y (first) |
| TableVisual | table | values = GroupBy + Values; unaggregated wells → dims only + cosmetic gap |
| PivotTableVisual | pivot | rows, columns, values |
| ScatterPlotVisual | scatter | x, y (measures), detail=Category, size, label; unaggregated → Residue |
| HeatMapVisual | heatmap | x=Columns, y=Rows, color=Values |
| TreeMapVisual | treemap | x=Groups, y=Sizes, color=Colors (metric) |
| FunnelChartVisual | funnel | x, y |
| WaterfallVisual | waterfall | x=Categories, y |
| FilledMapVisual | map_filled | x=Geospatial, y |
| GeospatialMapVisual | map_point | x=Geospatial, size, color |
| BoxPlotVisual | box | x=GroupBy, y |
| HistogramVisual | histogram | x = the value column as a dimension |
| InsightVisual | — (cosmetic gap) | |
| EmptyVisual | — | |
| other | table of all fields (cosmetic gap) | |

**Filters (`filterSpec`)**

| QuickSight filter | Neutral condition |
|---|---|
| CategoryFilter, FilterList with `SelectAllOptions: FILTER_ALL_VALUES` | `null` (control only) |
| FilterList MatchOperator CONTAINS/EQUALS (list) | `x IN (v…)`, `values`, NullOption ALL_VALUES adds `OR x IS NULL` only when not an include list (i.e. for exclude lists) |
| DOES_NOT_CONTAIN / DOES_NOT_EQUAL | `x NOT IN (…)`, `exclude:true` |
| STARTS_WITH / ENDS_WITH (list) | `x LIKE 'v%'` OR … (escaped) |
| NullOption NULLS_ONLY | `x IS NULL` |
| CustomFilterConfiguration EQUALS / DOES_NOT_EQUAL / CONTAINS / DOES_NOT_CONTAIN / STARTS_WITH / ENDS_WITH (value or parameter) | `=`, `<>`, `CONTAINS(x,v)`, `NOT CONTAINS`, `STARTSWITH`, `ENDSWITH` |
| NumericRangeFilter / TimeRangeFilter | `x >= lo AND x <= hi` (`>`/`<` when IncludeMinimum/Maximum false); bounds: static, `${param:…}`, RollingDate expression lowered by QsLowering; TimeGranularity → both sides `DATE_TRUNC(unit, …)`; ExcludePeriodConfiguration → Residue |
| NumericEqualityFilter / TimeEqualityFilter | `=` / `<>` (MatchOperator DOES_NOT_EQUAL), optional DATE_TRUNC |
| RelativeDatesFilter (THIS/NOW, PREVIOUS, LAST n, NEXT n by YEAR…MINUTE, anchor NOW or a parameter) | `x >= start AND x < end` with `start = DATEADD(unit, k, trunc(anchor))`, anchor `CURRENT_DATE()` (or `CURRENT_TIMESTAMP()` for hour/minute); week trunc Sunday-based |
| filter with AggregationFunction | condition on an implicit metric (`metric:` field) |
| TopBottomFilter | `top_n` on visuals |
| other | Residue → degraded gap |

**Gaps/unresolved:** connection, dataset missing, dataset-on-dataset, join ON not equalities, joins spanning tables, RIGHT join, transforms not migrated, row filters not pushable, S3 / no-connection tables, multi-valued / dynamic / rolling parameters, every Residue above, RLS (blocker), CLS, visuals and options listed, actions not supported, filter controls orphaned.

**Edge cases / quirks.**
* `leaf()` names the **first leaf** after the dataset; `rec.root = rec.leaves[0]` — the leftmost leaf, which is the "fact" side only if the dataset author put the fact table leftmost.
* `finishLeaf` relationship: RIGHT join type isn't passed as `join` (only inner/full), consistent with the gap.
* `sheet()` parity ids `pc-<slug(v.id)>` without hash: slug truncation at 40 chars could make two parity ids collide for long visual ids.
* `topN` overwrites `v.sort` of the targets.
* `addressing` only records the first visual's dims for a calc used on several visuals (rank order differs by visual in QS).


---

### 3.4 Sisense

Vendor deps: `loadSisense` (`frontends/sisense/vendor/sisense.mjs:28`), `parseSql` (`frontends/sisense/vendor/powerbi/sqlexpr.mjs`, parsing only; `refs: [/^\[([^\]]+)\]/]`).

**Accepted input.** `exportInputs(input)` (index.mjs:66-75): a file → `[file]`; a folder holding `*.json|*.dash|*.smodel` directly → `[folder]`; else every sub-folder (any depth) holding one; none → Error. `loadSisense` reads every such file (JSON; arrays allowed): an object with `datasets` **and** `relations` → data model (`.smodel` / `/api/v2/datamodel-exports/schema`); one with `widgets` or `layout.columns` → dashboard (`.dash`). Model shape used: `{ title, oid, type, datasets:[{ type ('live'|'extract'), connection:{ provider, parameters:{Server, Database, Schema, Warehouse, files[]} }, schemaName, database, schema:{ tables:[{ id, name, type ('custom'?), expression?, schemaName, columns:[{ oid, id, name, type (code), hidden, description, isCustom?, expression? }] }] } }], relations:[{ oid, columns:[{ column: <oid> }] }] }`. Dashboard shape: `{ oid|_id, title, desc, datasource:{title, fullname}, layout:{ columns:[{ width, cells:[{ subcells:[{ width, elements:[{ widgetid, height }] }] }] }] }, filters:[{ jaql | levels[], disabled }], widgets:[{ oid, title, type, subtype, datasource, options:{dashboardFiltersMode}, metadata:{ panels:[{ name, items:[{ jaql:{ dim, table, column, datatype, level, agg, formula, context, filter, sort, title, format:{mask} }, disabled }] }], ignore:{ dimensions, all } }, style:{content:{html,text}} }] }`.

#### 3.4.1 `frontends/sisense-direct/model.mjs` — 102 lines

**Purpose.** Sisense model helpers: column type codes, providers, ElastiCube custom-column SQL lowering, relation direction guess. Importance 55%.

| Symbol | Line | Behaviour |
|---|---|---|
| `TYPE` | 14 | type codes: 18 text; 8, 11 integer; 5, 6, 7 number; 4 timestamp; 31 date; 3 boolean. |
| `JAQL_TYPE` | 16 | numeric→number, datetime→timestamp, text→text (columns only seen in widgets). |
| `PROVIDER` | 18 | snowflake, postgresql/postgres→postgres, redshift, sqlserver/mssql→sqlserver, mysql, bigquery/googlebigquery→bigquery, databricks, oracle. |
| `FILE_PROVIDERS` | 19 | csv, excel, json. |
| `lowerCustomColumn(text, ctx)` | 29-36 | `[Table].[Column]` → `[Table.Column]`; `parseSql`; `Lower.e`. Returns `{ ast, notes }`. |
| `Lower.e(n)` | 41-69 | literals; `[ref]` → `ctx.ref(name).ref`; bare identifier → Residue; NOT/neg; `%` → MOD; arithmetic/comparison/AND/OR/`||`; IS NULL; IN; BETWEEN → `>= AND <=` (NOT); LIKE (ILIKE → Residue); CASE; CAST to VARCHAR/TEXT/STRING/INT/INTEGER/BIGINT/FLOAT/DOUBLE/DECIMAL/NUMERIC/DATE/DATETIME/TIMESTAMP/BOOLEAN. |
| `Lower.call(n)` | 71-94 | Aggregates SUM/AVG/MIN/MAX/COUNT → Residue (row context). `ROUND(x)` → `ROUND(x,0)`. Same-name map (`SAME`): ABS, ROUND, CEILING/CEIL→CEIL, FLOOR, SQRT, POWER, MOD, EXP, LN, LOG10, SIGN, LOWER/LCASE, UPPER/UCASE, TRIM, LEFT, RIGHT, LENGTH/LEN, REPLACE, GETYEAR/YEAR→YEAR, GETMONTH/MONTH, GETDAY/DAY, GETHOUR→HOUR, GETMINUTE→MINUTE, COALESCE, NULLIF. Casts TOSTRING/TOTEXT→TEXT, TOINT/TOINTEGER→INTEGER, TODOUBLE/TONUMBER→NUMBER. CONCAT (≥2) → `||`. SUBSTRING/SUBSTR/MID (3 args) → SUBSTR. IF/IIF → CASE. IFNULL / ISNULL(a,b) → COALESCE; ISNULL(a) → IS NULL. ADDYEARS/ADDMONTHS/ADDDAYS/ADDHOURS/ADDMINUTES/ADDSECONDS(d, n) → `DATEADD(unit, n, d)`. YEARDIFF…SECONDDIFF(a, b) → `DATEDIFF(unit, b, a)` with an **interpreted note** (boundaries vs whole units). NOW/GETDATE/CURRENT_TIMESTAMP → CURRENT_TIMESTAMP; TODAY/CURRENT_DATE → CURRENT_DATE. Else Residue. |
| `oneSide(cols)` | 98-102 | **Relation direction guess** (Sisense relations are undirected groups of equal columns): sort by (1) "key-ish" — column name ending `id`/`key` **and** table has ≤ max(3, smallest column count) columns; (2) not "fact-ish" (table name matching fact/sales/orders/commerce/transactions/events/lines); (3) fewer columns. First = the "one" side. |

#### 3.4.2 `frontends/sisense-direct/jaql.mjs` — 498 lines

**Purpose.** JAQL widget items, dashboard formulas and filters → neutral. Importance 80%.

Constants: `AGG` (exported; widget `agg` → neutral: sum, avg/average, min, max, **count → COUNT_DISTINCT**, countdistinct, **countduplicates/dupcount → COUNT**, median, stdev→STDDEV, stdevp→STDDEV_POP, var→VARIANCE, varp→VAR_POP); `FAGG` (formula functions, COUNT → COUNT_DISTINCT, DUPCOUNT → COUNT); `SCALAR` (ABS, ROUND, CEILING→CEIL, FLOOR, SQRT, EXP, LN, LOG10, POWER, MOD, SIGN); `LEVEL_UNIT` (years…days); `PAST` (PASTYEAR…PASTDAY); `TODATE` (YTDSUM→ytd, QTDSUM→qtd, MTDSUM→mtd); `STRUCT` (RSUM, RAVG, RANK, CONTRIBUTION, PREV, NEXT, PASTPERIOD, DIFFPASTPERIOD, GROWTH, GROWTHPASTPERIOD, GROWTHRATE).

| Function / method | Line | Behaviour |
|---|---|---|
| `parseFormula(text)` | 38-54 | Replaces each **measured value tuple** `([Measure], [Filter1], ALL([F2]) …)` — a `(` not preceded by an identifier char, whose first top-level part is a single `[ref]` and which has >1 part — with a synthetic `[__mvN]`; then `parseSql`. Returns `{ ast, tuples:[{ name, measure, args, text }] }`. |
| `findTuple`, `matchParen`, `splitTop` | 57-95 | bracket/quote-aware scanning. |
| `lowerMeasure(j, ctx)` | 100-108 | formula → `Lower.top`; else `plainItem`. Returns `{ ast, filters?, grain?, window?, time_intelligence?, notes }`. |
| `plainItem(j, ctx, notes)` | 111-120 | `{dim, agg, filter?}` → `AGG(${ref})`; unknown/no agg → Residue; non-numeric column with an agg other than COUNT/COUNT_DISTINCT/MIN/MAX → Residue; item filter → metric `filters` (ranking filter → Residue). |
| `Lower.constructor / item(name)` | 123-136 | formula context lookup `[name]` (case-insensitive). |
| `top(n)` | 139-151 | whole-formula: structured call → structure on the metric itself; multi-pass → grain; a tuple ref → `tuple()`; a context item → its plain/formula measure; else `{ ast: agg(n) }`. |
| `isStructured(fn)` | 153-155 | STRUCT, PAST*, (DIFF|GROWTH)PAST*, `[YQMW]TD(SUM|AVG)`. |
| `asNode(spec, text)` | 158-162 | inline when no structure, else `${metric:<helper>}` via `ctx.helper`. |
| `agg(n)` | 165-188 | aggregate-level expression: refs to items must be measures (a bare column → Residue "used outside an aggregation"). |
| `row(n)` | 191-215 | row-level inside an aggregate: item must be a plain dimension (aggregated / filtered → Residue); nested aggregates → Residue. |
| `bin`, `scalar` | 217-237 | ops; `%` → MOD; SCALAR; `ROUND(x)`→`ROUND(x,0)`; IF → CASE; ISNULL(x); `LOG(x)` → `LN(x)`. |
| `call(n)` | 239-250 | structured → helper; FAGG: `(*)` → Residue; multi-pass; 1 arg → `AGG(row(x))`; `PERCENTILE(x, p)` with numeric literal p → `PERCENTILE(x, p)` (p passed unchanged — Sisense p is already 0..1). |
| `isMultiPass`, `multiPass(n)` | 252-262 | `SUM|AVG|MIN|MAX([Dim], expr)` → expr's spec with grain `{type:'include', dimensions:[dim], aggregate: fn}`; dim must be a plain item; inner structure → Residue. |
| `tuple(t)` | 265-285 | Measured value: base measure (no grain/window/TI) + each `[F]` arg's item filter → metric `filters` (no filter on F → Residue; ranking → Residue); `ALL([F])` → grain `{type:'view', ignore_filters_on:[raw ref]}`. |
| `inner(x, fn)` | 288-292 | inner measure of a structured call (helper if structured). |
| `axisDims`, `axisDate` | 294-304 | require widget dimensions / a date on the axis (else Residue). |
| `structured(n)` | 306-357 | table below. |
| `compare(args, fn, priorSpec, how)` | 360-366 | `x - ${metric:prior helper}` or `(x - prior) / prior`. |
| `priorSpec(x, fn, k)` | 369-374 | TI from the axis date level: years → prior_year (k=1) or prior_period year n; else prior_period unit n. |
| `pastSpec(x, fn, unit)` | 377-380 | PASTYEAR etc. with fixed unit. |
| `fnText(n)` | 384-398 | AST back to approximate Sisense text (helper source_expression). |
| `lowerFilter(b, f, level, notes)` | 405-471 | see filter table. |
| `literal(b, v, notes)` | 474-498 | years level on integer column → year number; date/timestamp → `CAST(… AS DATE|TIMESTAMP)` (a time on a date column → Residue); numbers; booleans; else string. |

**JAQL formula → neutral**

| Sisense | Neutral |
|---|---|
| widget item `{dim, agg:'sum'}` | `SUM(${T.c})` |
| `agg:'count'` / formula `COUNT([x])` | `COUNT_DISTINCT(x)` (Sisense COUNT is distinct) |
| `agg:'countduplicates'` / `DUPCOUNT([x])` | `COUNT(x)` |
| `SUM([R]) / COUNT([v])` | arithmetic over aggregates |
| `SUM([Dim], expr)` (multi-pass) | grain include [Dim], aggregate sum/avg/min/max |
| `([Total], [Region])` measured value | metric `filters: [Region filter condition]` |
| `([Total], ALL([Region]))` | grain `{type:'view', ignore_filters_on:[Region]}` |
| `RSUM(m)` | window `{running_total, order_by: widget dims, partition_by: []}`; with reset arg → Residue |
| `CONTRIBUTION(m)` | window `{type:'percent_of_total', partition_by: []}` |
| `RANK(m[, 'ASC'|'DESC'[, '1224'|'1223'[, groups…]]])` | window rank / dense_rank, order_by = widget dims minus groups, partition_by = groups; default DESC (interpreted note); other rank types (1234, 1334) → Residue |
| `PREV(m[, k])`, `PASTPERIOD(m)` | time_intelligence prior period at the axis date level |
| `PASTYEAR/QUARTER/MONTH/WEEK/DAY(m)` | prior_year / prior_period unit |
| `DIFFPASTPERIOD(m)`, `GROWTHPASTPERIOD(m)`, `GROWTH(m)` | `m - prior`, `(m - prior)/prior` with helper |
| `DIFFPASTYEAR(m)`, `GROWTHPASTMONTH(m)` … | same with fixed unit |
| `YTDSUM/QTDSUM/MTDSUM(m)` | time_intelligence ytd/qtd/mtd on the axis date (only over plain SUM/COUNT) |
| `WTDSUM`, `*TDAVG`, `NEXT`, `RAVG`, `GROWTHRATE` | Residue |
| `IF(c, a, b)` | CASE |
| `LOG(x)` | `LN(x)` |
| `PERCENTILE(x, p)` | `PERCENTILE(x, p)` |

**JAQL filter → neutral (`lowerFilter`)**

| JAQL filter | Result |
|---|---|
| none / `all` / `turnedOff` / only ignorable keys (explicit, multiSelection, custom, datatype, …) | `{ all: true }` (no condition) |
| `{top|bottom: {count, by}}` or `{top: N, by}` | `{ rank: { n, by, end } }` → visual `top_n` (widgets) / control-only gap (dashboard) |
| `and` / `or` lists | AND / OR of parts |
| `exclude: {…}` | negated (`NOT IN`, `<>`, or `NOT(…)`) |
| `members: [...]` | `=` / `IN`, `values`; non-numeric members on a numeric column → compared as text `CAST(x AS TEXT) IN (…)` + note |
| `last` / `next: {count, offset}` at level (default days) | `raw >= DATEADD(unit, first, DATE_TRUNC(unit, CURRENT_DATE())) AND raw < DATEADD(unit, last+1, …)`, `relative:{unit, first, last}`; notes (week start Monday vs Sisense Sunday; reading of the period; confirm with parity) |
| `from` / `to` / `fromNotEqual` / `toNotEqual` / `equals` / `doesntEqual` | `>=`, `<=`, `>`, `<`, `=`, `<>` (AND-ed), `range` for controls |
| `contains` / `startsWith` / `endsWith` (+ doesnt…) on text | `CONTAINS/STARTSWITH/ENDSWITH(LOWER(x), 'lower')` (case-insensitive note); non-text → Residue |
| anything else | Residue |

#### 3.4.3 `frontends/sisense-direct/index.mjs` — 730 lines

**Purpose.** Reader: model → tables/relationships/custom columns; dashboards → pages/visuals/filters. Exports `sisenseDirectToSummary`, `exportInputs`, `Reader`, `AGG`, `AGG_LABEL`. Importance 85%.

Constants: `EXPORT` (json|dash|smodel); `CHART` (widget type/subtype → kind: indicator/numeric & ticker → kpi, indicator/gauge → gauge, chart/column, chart/bar, chart/line, chart/area, chart/pie, chart/funnel, chart/scatter, chart/waterfall, chart/boxplot → box, pivot/pivot2 → pivot, tablewidget/tablewidgetagg → table, treemap/sunburst → treemap, map/area → map_filled, map/scatter → map_point, chart/polar → column, histogramwidget, richtexteditor → text); `DIM_PANELS`, `SERIES_PANELS`, `VALUE_PANELS`; `LEVEL` (date level bucket: years → `YEAR(x)` integer, quarters/months/weeks/days → `DATE_TRUNC`, hours → timestamp); `AGG_LABEL` (exported, unused inside).

| Method | Line | Behaviour |
|---|---|---|
| `sisenseDirectToSummary(input, {sources, dialect, name, extract})` | 56-63 | name = forced / first dashboard title / first model title / 'Sisense Migration'. `dialect` is stored on the reader but **never used**. |
| `build()` | 94-102 | models → tables; no model → degraded gap `model` (tables inferred from dashboards, types guessed); relations; custom columns; dashboards (none → cosmetic gap); finalize tables. |
| `model(m)` | 107-130 | Each dataset table → `rec` { sname, unique name, model title, modelType (live/extract), provider, schema (table/dataset/parameters), database, `physTable` (id minus .csv/.xls(x)), `file` for csv/excel/json providers, `sqlTable` (custom table / expression) }. Columns: custom ones queued, others added with `TYPE[code]` (unknown code: name containing date/time → timestamp else text); `oid` registered. `place(rec)`. |
| `addColumn(rec, {...})` | 132-137 | role key (`id`/`key` suffix), date, measure_base (number only — **integer columns get role dimension**), dimension. |
| `place(rec)` | 140-187 | `pick = sources[table name] || sources[provider] || sources['*']`. Custom SQL table: live model → `physical.sql` (note: check it runs on the warehouse); ElastiCube → degraded gap (rebuild as warehouse view). File providers: `pick.folder` → `textscan` data source, file load relation; a warehouse pick → read as warehouse table of the same name + degraded gap (land the file); none → gap. Otherwise class = pick.class or `PROVIDER[provider]`; none → gap `connection:<provider>`. Data source from pick + connection parameters (Server, Warehouse) + database; open question when no server. |
| `dataSource(conn, key, label)` | 189-197 | de-duplicated by key. |
| `relations(m)` | 200-213 | Each relation (group of equal columns by oid): fewer than 2 tables → gap. `one = oneSide(cols)`; every other column → relationship `many.col → one.col`, many_to_one, join left; a second relationship between the same pair → inactive. Columns become role key. Review note: "the many-to-one direction is inferred from the column names and table sizes. Check it in the target model." |
| `pickHome(tables)` | 218-227 | table reaching all others via active many→one relationships. |
| `customColumns(rec)` | 230-243 | custom ElastiCube columns → calc fields (`source_language: 'elasticube sql'`) via `lowerCustomColumn`; reading another table → Residue (ElastiCube lookups). |
| `modelRef(rec, name)` | 246-257 | own column / earlier converted calc field / `[Table.Column]` of same table; other table → Residue. |
| `dim(j, dsTitle)` | 261-295 | `[Table.Column]` (or `table`/`column`) binding; strips ` (Calendar)` / ` (Fiscal)`. Unknown table → **inferred table** (warehouse table of the same name from `sources[table]||'*'`) + degraded gap; unknown column on an inferred table → added with `JAQL_TYPE[datatype]` (or text, marked guessed; a numeric agg later upgrades to number). Unknown column on a modelled table → Residue. A date column with `level` → `bucketField`. Returns `{ ref, type, raw, rawType, level, table, name }`. |
| `bucketField(table, col, level)` | 297-305 | calc field `"<col> (Years|Quarters|Months|Weeks|Days|Hours)"` with format (`mmm yyyy`, `yyyy "Q"q`, `yyyy-mm-dd`); **weeks: Monday start, interpreted note "Sisense starts them on the server's week start (Sunday by default)"**. |
| `calcField`, `uniqueField`, `unresolvedField` | 308-332 | |
| `uniqueMetric`, `metricHome(spec)` | 334-347 | home = pickHome of tables referenced in ast/filters/grain/window order_by, else referenced metrics' homes, else first table. |
| `metric(title, spec, {...})` | 350-374 | dedup by (title, logic JSON). English adds window phrase (percent_of_total / dense_rank) or `structureEnglish`, TI phrase. `source_language: 'jaql'`. |
| `unresolvedMetric(...)` | 376-386 | home = first table. |
| `measure(j, {dsTitle, axis, where, sourceRef})` | 389-407 | `lowerMeasure` with helper `"<title> (part n)"` hidden metrics; on Residue the helpers created since `mark` are removed and an unresolved metric is created. source = formula or `AGG([dim])`. Format from `format.mask`. |
| `layout(d)` | 410-433 | Sisense column/cell/subcell widths (%) → 12-col grid; heights px/40. |
| `dashboard(d)` | 435-465 | page per dashboard; dashboard filters first; widgets positioned (unplaced stacked); filter controls band; page filters' `applies_to` narrowed to widgets not ignoring dashboard filters; page filter conditions appended to parity checks; page english prefixed with `desc`. |
| `dashboardFilters(d, page, dsTitle)` | 468-508 | each filter (or each `levels[]` of a cascading filter) → page filter + control (relative_date / date_range / range / multi_select). Disabled → note. Aggregated filter → gap. Residue → degraded gap, control without selection. Rank → degraded gap, control only. `values`/`exclude`/`default` set from the condition shape; notes → review notes. |
| `widget(w, page, {...})` | 510-628 | richtexteditor → text (HTML → text). Unknown type (e.g. BloX) → table of all panels + degraded gap. sunburst/polar cosmetic gaps. subtype stacked/donut/ring/100 → kinds/format. Panels: unknown non-empty panel → cosmetic gap. Dimension items bound first (their own filters → `widgetFilter`, sort → `sort`); `axis = { dims, date }` from them. Roles: kpi/gauge → values (first), tooltip (rest + secondary), min/max literal → `format.axis`; table → columns/rows/values; pivot; scatter (size → `bubble`); maps; default x/y/color. Widget filters panel. Top N → `top_n` + sort; bottom → note. `dashboardFiltersMode: 'none'` → visual excluded from page filters + cosmetic gap; `metadata.ignore.dimensions` → degraded gap. Parity check from the first converted metric. |
| `widgetFilter(j, b, {...})` | 631-656 | `lowerFilter`; rank → `measure(by)` then `setTop`; condition → visual filter (relative_date control kind or none). |
| `finalizeTable(rec)` | 659-668 | warehouse load relation (sql or table) when data source; empty → hidden `Row` column + cosmetic gap. |
| `summary(name, input, extract)` | 670-690 | parameters `[]`; **one generic interaction** `{kind:'cross_filter', from:'*'}` when there are pages. |
| `fmt(mask)` | 696-702 | percent / currency (pre/post) / decimals. |
| `visualEnglish`, `reconcile` | 704-730 | copies. |

**Gaps / unresolved summary:** no model (degraded), no dashboards (cosmetic), custom ElastiCube tables, file extracts, unknown provider, broken relations, inferred tables, custom columns reading other tables, every JAQL Residue, unknown widget types, panels, ignored dashboard filters, filters with no neutral form, aggregated dashboard filters.

**Edge cases / quirks.**
* **Bug (jaql.mjs:436):** the numeric-string test is `/^-?d+(.d+)?$/` (missing backslashes, matches only literal "d"s). Consequently *any* string member (e.g. `"5"`) on a numeric column is treated as "not a number" → condition `CAST(x AS TEXT) IN ('5')` plus a note claiming no row matches. Members delivered as JSON numbers are unaffected.
* `addColumn` gives integer columns role `dimension` (only `number` → measure_base).
* `dialect` option ignored.
* Relationship direction is a heuristic (HANDOVER flags it): wrong guesses produce reversed many-to-one relationships; only a review note warns.
* Week buckets / relative-week filters assume Monday start (HANDOVER flags week start).


---

### 3.5 Spotfire

Vendor deps: `loadSpotfire` (`frontends/spotfire/vendor/spotfire.mjs:73`) only. The expression parser is **own code** (`expr.mjs`), not ATA's.

**Accepted input.** Not a `.dxp`: a **JSON "neutral manifest"** written by the Spotfire manifest exporter (a .NET tool over `Spotfire.Dxp.Application`) plus an optional **source map** JSON. `exportInputs(input)` (index.mjs:47-55): a file; a folder holding `*.json`; else every sub-folder (depth ≤ 6) holding JSON. `loadSpotfire` classifies: `manifest_type: 'spotfire_neutral_manifest'` or (`model.tables` and `presentation`) → manifest; `{ tables, schema_version }` → source map (last one wins). No manifest → Error ("export it with the spotfire-manifest-exporter").

Manifest shape used: `{ source:{name, export_errors, unsupported}, document_properties:[{ name, value_type, value, values, redacted, source_id, unsupported }], model:{ tables:[{ source_id, name, source:{kind ('embedded'|'on-demand'|'data-function'|'information-link'|…), provider, server, database}, source_operations:[{operation_type, name, details}], columns:[{ source_id, name, external_name, data_type, calculated, expression }] }], relations:[{ source_id, name, relation_type ('ManyToOne'|'OneToMany'|'OneToOne'|'ManyToMany'), left:{table_id, column_ids[]}, right:{…} }] }, presentation:{ filtering_schemes:[{ name, filters[] }], pages:[{ source_id, name, description, filters[], visuals:[{ source_id, name, visual_type, data_table_id, layout:{x,y,width,height (fractions), status}, axes:[{ name, axis_type, expression, sort:{direction, by}, source_id }], filters:[{ name, table, column, filter_type, values, selection_mode, state_summary, expression }], text, mod_id }] }] }, automation:{ scripts, data_functions, mods } | [scripts], bookmarks, security:{ signals[], requires_manual_review }, export:{warnings}, export_errors, unsupported }`. Source map: `{ schema_version, database, schema, tables: { <source_id|name>: { database, schema, table, sql } } }`.

#### 3.5.1 `frontends/spotfire-direct/expr.mjs` — 186 lines

**Purpose.** Spotfire expression tokenizer/parser and axis splitter. Importance 70%.

| Symbol | Line | Behaviour |
|---|---|---|
| `SpotfireSyntaxError` | 17 | thrown for anything the grammar doesn't know (caller → residue). |
| `KEYWORDS` | 19 | AND OR NOT CASE WHEN THEN ELSE END OVER IN IS NULL TRUE FALSE AS NEST CROSS. |
| `tokenize(src)` | 21-60 | `/* */` comments; `[name]` with `]]` escape → `name`; `"…"` / `'…'` strings (backslash and doubled-quote escapes); `${Prop}` → `prop`; `$esc`-style property functions → `dollar` (parse error later); numbers; identifiers; ops `<= >= <> != (→<>) == (→=)` and `+-*/%^&=<>(),.:~!`. |
| `parseExpr(src)` | 62-150 | Precedence: `THEN` (post-aggregation, lowest) > OR > AND > NOT > comparison / `IS [NOT] NULL` / `[NOT] IN (…)` (`~=` regex → error) > `&` concat > `+ -` > `* / %` > `^` (right-assoc) > unary `- +` (`!` → error) > postfix `OVER ( node )` (only after a call) > primary (num, str, prop, `[T].[C]` / `[C]` / bare `Col`, `(expr)`, TRUE/FALSE/NULL, CASE, call `Fn(args)` with `fn` upper-cased and `name` as written). Nodes: num, str, bool, null, col{table?, name}, prop{name, raw}, call{fn, name, args}, over{agg, node}, bin{op,l,r}, not, neg, case{subject?, whens, else}, in, isnull, then. Trailing tokens → error. |
| `splitTop(text, sep)` | 153-170 | top-level split on `,` or a keyword (NEST / CROSS) outside brackets/parens/strings. |
| `splitAxis(expression)` | 173-183 | `<[A] NEST [B]>` (categorical, `<…>`) and `Sum([A]), Sum([B])` → `[{ text, hierarchy, level, cross, categorical }]`. |
| `label(src)` | 186 | `[Products].[Category]` → `Products.Category`; brackets removed. |

#### 3.5.2 `frontends/spotfire-direct/lower.mjs` — 464 lines

**Purpose.** Spotfire AST → neutral; OVER → grain/window. Importance 80%.

Exports: `hash` (sha1 of `String`-mapped parts), `slug`, `AGG`, `TYPE`, `typeOfData(dt)`, `hasAgg(n)`, `unparse(n)`, `SpotfireLowering`, `binByDateTime(text)`.

Constants: `AGG` (Sum, Avg, Min, Max, Count, UniqueCount→COUNT_DISTINCT, Median, StdDev, Var→VARIANCE); `AGG_OTHER` (First, Last, CountBig, Percentile, P10, P90, Q1, Q3, IQR, LAV, UAV, LIF, UIF, LOF, UOF, L95, U95, MostCommon, MeanDeviation, MedianAbsoluteDeviation, Product, Range, StdErr, Outliers, PctOutliers, ValueForMax, ValueForMin, Concatenate (agg), UniqueConcatenate, AvgOfDistinct, SumOfDistinct, CumulativeSum, WeightedAverage, GeometricMean, ConcatenateAll — all → Residue "has no neutral form"); `ROW_WINDOW` (Rank, DenseRank, RankReal, RowId, BaseRowId → Residue); `UNITS` (year/yy/yyyy, quarter/qq/q, month/mm/m, week/wk/ww, day/dd/d, hour/hh, minute/mi/n, second/ss/s); `PART_FN` (DatePart parts); `SIMPLE` + `ARITY` (Upper, Lower, Trim, Len→LENGTH, Left, Right, Abs, Ceiling→CEIL, Floor, Sqrt, Exp, Ln, Log10, Sign, Power, Mod, Year, Quarter, Month, Day, DayOfMonth→DAY, Hour, Minute, DayOfWeek, Substitute→REPLACE); `CAST` (String→TEXT, Real→NUMBER, Integer, Date, DateTime→TIMESTAMP, Boolean); `NAV` (Previous, Next, AllPrevious, AllNext, PreviousPeriod, NextPeriod, ParallelPeriod, LastPeriods, LastValue, FirstValue); `TYPE` (string text; integer/int/long/longinteger integer; real/singlereal/decimal/currency/double number; datetime timestamp; date; time/timespan/binary text; boolean).

| Method | Line | Behaviour |
|---|---|---|
| `constructor(model, { gap })` | 74-78 | `model = { tableOf, params }`. |
| `uniqueMetric`, `uniqueField`, `fieldId`, `metricId` | 81-95 | strip `{}$` from names. Metric id = `m-<slug>-<hash(name)>`. |
| `column(n, cx)` | 98-117 | `[T].[C]`; `[T.C]` as one name; case-insensitive; **row mode reading another table → Residue**; agg mode outside an aggregate reading another table → Residue; cross-table refs recorded in `cx.tables`. |
| `typeOf(n, cx)` | 120-157 | type inference. |
| `L(n, cx)` | 160-188 | col: agg mode outside aggregate → Residue (unless `allowRow`); prop → `param()`; `&` → `||`; `^` → POWER; `%` → MOD; `THEN` → Residue (post-aggregation); over → `over()`. |
| `param(name, raw, cx, substitution)` | 190-197 | Document property → `${param:Name}`; `${Prop}` text substitution is exact only for number/integer/boolean properties (others → Residue); missing → Residue. `DocumentProperty("x")` always allowed. Adds to `used_by`. |
| `call(n, cx)` | 199-237 | aggregates → `aggregate`; ROW_WINDOW → Residue; NAV/All/Intersect/Parent outside OVER → Residue; SIMPLE (with arity check); `If(c, a[, b])` → CASE; `SN(a, b)` → COALESCE; `IsNull`; `Round(x[, d])`; `Mid` → SUBSTR; `Concatenate(…)` → `||` with non-text args `CAST(… AS TEXT)`; casts; `Date(x)` → CAST DATE (3-part → Residue); `Today()` → CURRENT_DATE; `DateTimeNow()` → CURRENT_TIMESTAMP; `Week(d)` → WEEK (interpreted: culture week numbering); `DateTrunc("week", d)` interpreted (culture week start); `DateDiff(unit, a, b)`, `DateAdd(unit, n, d)`; `DatePart(part, d)` → YEAR/QUARTER/MONTH/WEEK/DAY/HOUR/MINUTE/DAYOFWEEK; else Residue. |
| `aggregate(n, cx)` | 239-249 | non-AGG → Residue; nested → Residue; row mode → `rowAggregate`; `Count()` → `COUNT(1)`; multi-argument → Residue. |
| `rowAggregate(o, cx)` | 252-272 | **Aggregation inside a calculated column** = over the whole data table before filtering, or per the OVER columns (`Intersect([A],[B])`, `All()` no args). Axis refs / `All(cols)` / navigation → Residue. Becomes a hidden helper metric with grain `{type:'fixed', dimensions}` (**no keep_selections → ignores filters**, matching "before any filtering"), referenced as `${metric:…}` in the row formula. |
| `helper(cx, n, struct, source, englishText, notes)` | 275-283 | hidden metric `"<label> (part n)"`, dedup by (table, formula, struct). Note: the object literal sets `notes` twice; the trailing `notes:` wins → helpers without notes get `notes: "part of <label>"` while confidence is `exact`. |
| `over(o, cx, top)` | 286-295 | agg mode: aggregate + `node()` structure; whole-expression OVER → structure on the metric itself; nested → helper. |
| `axisDims(name, cx)` | 297-303 | `[Axis.X]` / `[Axis.Color]` … → the visual's dims on that axis (X ↔ Category alias); missing/empty axis → Residue. |
| `node(node, cx, agg, notes)` | 305-340 | see OVER table. |
| `ctx(rec, mode, extra)` | 343 | `{ rec, mode, notes, params, tables, parts, label, sourceRef, axes, visualDims, allowRow }`. |
| `calcColumn(rec, c)` | 346-365 | calculated column → calc field (type from `data_type`), or unresolved + residue + gap (helpers rolled back). |
| `dimension(rec, text, sourceRef)` | 368-398 | non-aggregated axis part → plain column ref, or a derived calc field (`BinByDateTime` normalised to `DateTrunc`), deduped by formula; name from `dimName` ("Order Date (month)") or label; unresolved on failure (type text). |
| `metric(rec, text, {axes, visualDims, sourceRef, name})` | 401-428 | aggregated axis expression → metric; cache key includes the axes when the text mentions `Axis.` (so the same text on visuals with different axes gives different metrics); `Count()` → "Row Count (<table>)"; unresolved on failure. |
| `condition(rec, text)` | 431-435 | visual filter expression (row mode) → condition text + notes. |
| `snapshot`, `rollback`, `conf`, `usedBy`, `unresolved` | 438-448 | |
| `BIN_UNITS`, `binByDateTime(text)` | 452-455 | `BinByDateTime([D], "Year.Month", n)` → `DateTrunc("month", [D])` (finest level; Year, Year.Quarter, Year.Month, Year.Quarter.Month, Year.Week, Year.Month.DayOfMonth/Day, …Hour, …Minute); other level strings left as is (→ unknown function residue). |
| `dimName(ast)` | 458-464 | |

**OVER (agg mode, `node()`)**

| Spotfire OVER node | Neutral |
|---|---|
| `[Axis.X]`, `[Col]`, `Intersect(a, b, …)` | grain `{type:'fixed', dimensions:[…], keep_selections:true}` |
| `All([Axis.X])` / `All()` | contributes no dimension (grain over nothing → grand total keeping selections) |
| `Parent([Axis.X])` | all but the last level of that axis |
| `Previous([Axis.X])` / `Next(…)` | window `{type:'lookup', offset:-1|+1, order_by: axis dims, partition_by: other OVER dims}`; with an offset arg → Residue |
| `AllPrevious([Axis.X])` | window `running_total` (only over `Sum`; else Residue) |
| `PreviousPeriod` / `NextPeriod([Axis.X])` | window lookup ±1, **interpreted** (Spotfire takes the calendar period even if empty) |
| `LastPeriods(k, [Axis.X])` | window `moving_average` frame `{preceding:k-1, following:0}` (only over `Avg`) |
| `AllNext`, `ParallelPeriod`, `FirstValue`, `LastValue`, two navigations | Residue |
| window with other visual dims not in the OVER | interpreted note: Spotfire moves along the axis across every other dim at once; a target restarting per dim differs |

**Calculated column aggregations (row mode)**

| Spotfire | Neutral |
|---|---|
| `Sum([X])` in a calculated column | `${metric:<calc> (part 1)}` with helper `SUM(X)` grain fixed [] (whole table, before filtering) |
| `Sum([X]) OVER ([Region])` / `OVER (Intersect([R],[Y]))` | helper grain fixed [Region(, Y)] |
| OVER on an axis / navigation in a calc column | Residue |

#### 3.5.3 `frontends/spotfire-direct/index.mjs` — 520 lines

**Purpose.** Entry and assembly (one big function, closures instead of a class). Exports `exportInputs`, `spotfireDirectToSummary`, `label`. Importance 80%.

Constants: `EXPORT` (`.json`); `PROVIDER` (snowflake, sql server/sqlserver/microsoft sql server → sqlserver, postgresql/postgres, redshift/amazon redshift, oracle, mysql, bigquery/google bigquery, databricks, teradata); `KIND` (kpi; bar chart → **column** (orientation not exported); line chart; area chart; combination chart → combo; pie; donut; scatter plot & 3d scatter plot → scatter; table, summary table, graphical table → table; cross table → pivot; heat map → heatmap; treemap; map chart → map (resolved later); waterfall (chart); box plot → box; text area → text); `CONTROL` (list/checkbox/hierarchy → multi_select, radio/item → single_select, range, date-range → date_range, text/lookup → search); `AGG_TEXT` (regex fallback for agg detection when a part doesn't parse); `PARAM_TYPE`.

Step by step inside `spotfireDirectToSummary(input, { sources, name, extract })` (57-490; `dialect` accepted but unused):

1. **Document properties → parameters** (71-81): type from `value_type`; default typed (`null` when `redacted` + cosmetic gap); `allowed: list` when >1 value; `unsupported` entries → cosmetic gaps, `export_errors` → notes.
2. **Data tables → tables / data sources** (84-161): `tableOf(x)` resolves by source_id, name, `table:<x>`, or original name. Key columns (in any relation) role key. Source handling: `kind` embedded / on-demand / data-function / information-link **without a source-map entry** → degraded gap (Spotfire holds the rows); unknown provider and no `sources` class → gap; else data source (dedup by connection JSON) and physical from the source map (`sql` → sql relation; else `database.schema.table`); table not in source map nor `sources[..].table` → degraded gap "the warehouse table name is a guess". `source_operations` other than DataSourceOperation (pivot, unpivot, replaced values…) → note (when source-mapped: the mapped table must hold transformed rows) or degraded gap. Columns: non-calculated only; `external_name` → `physical_name`; `time` type → text + note. No columns → gap.
3. **Calculated columns** (164-167): no expression → gap and column removed; else `L.calcColumn`.
4. **Relations → relationships** (170-188): missing table / key columns → gap; self-relation on the same columns → cosmetic gap; self-relation otherwise → degraded gap; unconverted key calc column → gap. `relation_type` ManyToOne (default) keeps left→right; OneToMany flips; ManyToMany / OneToOne cardinalities. **Composite keys**: `from`/`to` arrays. English mentions `A = B` names when they differ. No `join` key set (default).
5. **Filters** (191-273): `controlFilter` (filtering scheme / page filter → control with saved state as `default`: list values (or `{exclude:[…]}`), range `{min,max}`, text search; unknown filter types → multi_select + cosmetic gap; filter expressions → cosmetic gap). Filtering schemes: the first / "Default…" scheme and others all become **`scope: 'global'`** controls with `applies_to: []`; non-default schemes with filters → degraded gap (pages using them unknown). `visualFilter` (visual's own filter, fixed): list → `${T.c} IN (…) [OR ${T.c} IS NULL]` (exclude: `NOT IN … AND IS NOT NULL`), `(Empty)` = null; range → `>= lo AND <= hi`; expression → `L.condition` (notes → cosmetic gap); text search → degraded gap; open filters → nothing. Conditions here are **built as strings**, not via `render()`.
6. **Pages and visuals** (276-450): page filter panel = global controls whose table is used on the page + the page's own filters, drawn as `filter_control` visuals 4 per row (width 3, height 2) at the top; visuals placed from `layout` fractions (x·12, y·18 rows) below; unplaced stacked full width. `visual()`:
   * text area → text; mods → degraded gap; unknown type → table + degraded gap; 3D scatter / graphical table cosmetic gaps; missing data table → gap.
   * Axes: key from `axis_type` (or axis name for Category/Values): category→x, values/cellvalues→y, marker→markerby. Each axis expression split by `splitAxis`; `[Axis.*]` self refs skipped; non-aggregated parts → `L.dimension`; then aggregated parts → `L.metric` with `axes` (Map axisKey → dims) and `visualDims`.
   * Roles per kind: kpi values (+comparison as 2nd value, cosmetic gap); column/line/area/waterfall/combo x/y/color (color dropped with several values, cosmetic gap); pie/donut x (color or x)/y (size or values); scatter x (meas or dim)/y/size/color/detail (markerby); table all axis parts in order (+ note about collapsing identical rows); pivot rows/columns/values; heatmap; treemap (hierarchy → x + detail); box; map → map_point (longitude/latitude) or map_filled (geography). trellis/panels → cosmetic gap; tooltip/label → tooltip; any other axis → cosmetic gap. Charts with no metric → table. Column with color → note (stacked vs side-by-side unknown).
   * Sort: `sort.by` "value" → first metric; else the field whose last segment matches; else the axis's first dim; else cosmetic gap.
   * Visual filters; parity check (`pc-<slug(id)>`).
7. **Automation etc.** (454-465): enabled scripts → degraded gap; data functions → degraded gap; mods → note; bookmarks → cosmetic gap; security signals not absent/none or `requires_manual_review` → **blocker** gap `security`; export errors / warnings → notes; manifest-level `unsupported` → degraded gap.
8. **Summary** (468-489): one interaction `{kind:'highlight', from:'*'}` (Spotfire marking) when any page has >1 data visual; `security: []`; `object_type: 'analysis'`; reconcile.

**Edge cases / quirks.**
* Gaps are **not de-duplicated** here (plain push), and open questions aren't de-duplicated.
* Global filter controls get `scope: 'global'` with `applies_to: []` and are drawn on every page whose visuals use their table.
* `KIND['bar chart'] = 'column'` — horizontal bar charts become column charts.
* Visual filter conditions are hand-built strings (validated later by `core/validate.mjs` parsing only).
* HANDOVER item: "Spotfire `OVER` ignoring axes it doesn't name" — `node()` builds the grain only from the axes/columns named in the OVER; for windows, other visual dims are not partitioned (documented by an interpreted note); for plain OVER grains the unnamed axes are dropped silently (exact).

