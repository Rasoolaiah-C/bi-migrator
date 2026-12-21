# P06 — Frontends A: Cognos / Domo / GoodData / Hex / Looker / Metabase / MicroStrategy direct readers, Qlik, Power BI, ATA runner

Root: `bi-migrator_1/BIM_Agents/compile/` (all paths below are relative to it unless absolute).
Scope: `frontends/cognos-direct/`, `frontends/domo-direct/`, `frontends/gooddata-direct/`, `frontends/hex-direct/`,
`frontends/looker-direct/`, `frontends/metabase-direct/`, `frontends/microstrategy-direct/`, `frontends/qlik/` (+ `vendor/`),
`frontends/powerbi/`, `frontends/ata/runner.mjs`.

> Written section by section (the file is appended as each tool is read). Section numbers follow the brief:
> 1 Overview · 2 Tree · 3 File-by-file · 4 Flows · 5 Dependency edges · 6 Glossary · 7 Warnings · 8 Assumptions.
> Because the file is appended per tool, sections 3–8 for each tool appear in that tool's block ("Part X"),
> and the cross-tool sections 5–8 are consolidated at the end.

---

## 1. Overview — the frontend interface contract

### 1.1 How `compile.mjs` calls a frontend

`compile.mjs` keeps two registries:

| Registry | Line | Shape | Members in this partition |
|---|---|---|---|
| `FRONTENDS` | compile.mjs:34-51 | `tool -> () => import('./frontends/<tool>/index.mjs').then(m => m[fn])` (lazy loader built by `fe(tool, fn)`, compile.mjs:33) | `qlik → qlikToSummary`, `powerbi → powerbiToSummary`, `looker → lookerToSummary`, `hex → hexToSummary`, `metabase → metabaseToSummary`, `domo → domoToSummary`, `gooddata → gooddataToSummary`, `microstrategy → microstrategyToSummary` (the ATA-route `frontends/<tool>/index.mjs`, outside this partition except qlik/powerbi) |
| `DIRECT` | compile.mjs:56-73 | `tool -> { dir, fn }` | `looker → looker-direct/lookerDirectToSummary`, `hex → hex-direct/hexDirectToSummary`, `metabase → metabase-direct/metabaseDirectToSummary`, `domo → domo-direct/domoDirectToSummary`, `gooddata → gooddata-direct/gooddataDirectToSummary`, `microstrategy → microstrategy-direct/microstrategyDirectToSummary`, `cognos → cognos-direct/cognosDirectToSummary` (Cognos has **only** a direct reader) |

`hasDirect(tool)` (compile.mjs:77) = the tool is in `DIRECT` **and** `frontends/<dir>/index.mjs` exists on disk.
`FRONTEND_TOOLS` (compile.mjs:75) = union of both registries' keys (17 tools).

`readSource(a, opts, report)` (compile.mjs:79-104):

1. `mode = a.reader || 'auto'` (`auto | direct | ata`).
2. If `mode === 'ata'` or no direct reader → `viaAta()` (throws for `mode === 'direct'`).
3. Otherwise imports the direct reader and calls `fn(app, opts)`; **then runs `validateSummary(res.summary)`**; if it fails
   it throws `summary checks failed: <first 3 errors>`.
4. On any throw: `mode === 'direct'` rethrows; `auto` logs `fallback: the direct <tool> reader failed (...)` and calls the
   ATA route (`report.reader = { used: 'ata', direct_failed: why }`). For Cognos the ATA route does not exist, so
   `viaAta` throws `the direct cognos reader failed: <why>`.
5. Success sets `report.reader = { used: 'direct' }`.

`opts` passed to every frontend (compile.mjs:139): `{ sources, dataFolder, name, extract }`
- `sources` — parsed `--sources sources.json` (connection name → warehouse mapping; Qlik/ATA format), may be `undefined`.
- `dataFolder` — `--data-folder` (Qlik only uses it).
- `name` — `--name` (forced object name).
- `extract` — BI Migrator's `01-read/source-extract.json` when present (every item must be accounted for: `source_refs`,
  `review_notes`, or a gap).
Some readers also accept `dialect` (domo, gooddata, hex, microstrategy, cognos) or `model` (looker) — never passed by
compile.mjs; only tests use them.

### 1.2 What a frontend must return

Every frontend returns (sync or async — `compile.mjs` `await`s) an object:

```js
{ summary, residue }            // plus optional extras some readers add (e.g. stats)
```

- `summary` — the **bi-summary.json** object (contract `contracts/bi-summary.md`). Fields populated by readers in
  this partition (not every reader fills all): `schema_version`, `source { tool, object_type, object_name, path,
  language, ... }`, `tables[]` (`id`, `name`, `columns[]` with `name/type/format/hidden/...`, `physical { kind, database,
  schema, table, sql, load[] }`, `source_refs`), `relationships[]` (`from`, `to`, `cardinality`, `cross_filter`,
  `active`), `calculated_fields[]` (row-level; `formula` neutral text, `source_expression`, `english`, `sort_by`,
  `hidden`), `metrics[]` (`formula`, `source_expression`, `english`, `grain`, `filters`, `window`, `time_intelligence`,
  `format`, `hidden`, `filter_tables`, `status: resolved|unresolved`), `parameters[]`, `filters[]` (`scope`, `field`,
  `condition`, `values`, `exclude`), `pages[]` (`visuals[]` with `type`, `title`, `fields{...}`, `metrics`, `filters`,
  `layout`), `security[]`/RLS, `gaps[]` (`kind`, `severity`, `detail`, `item`), `review_notes[]`, `parity_checks[]`,
  `counts`.
- `residue` — array of items the frontend could not lower (each `{ id, kind, name, source_expression, reason,
  context }`), passed to `core/fallback.mjs resolveResidue()` (the LLM lane; off by default). Every residue item is
  also an `unresolved` metric/field **with a gap**, which is what `core/validate.mjs` requires ("nothing unresolved
  without a gap").

`compile.mjs` then stamps `summary.generated_by` (compile.mjs:143), runs the fallback lane, `validateSummary`, and
writes `02-summary/`.

### 1.3 Shared helpers used by readers in this partition

| Helper | Defined in | Used by (this partition) |
|---|---|---|
| `N` (AST constructors), `render`, `tidy`, `english`, `pretty`, `refsIn`, `walkN`, `structureEnglish`, `Residue` | `core/neutral.mjs` | every direct reader, qlik |
| `filesUnder(dir, depth=5)` | `frontends/ata/runner.mjs:46` | domo-direct (and many ATA-route frontends) |
| `readPowerBi` | `vendor/ata-powerbi/pbi-read.mjs` | powerbi, ata/runner |
| `pbiToSummary` | `core/pbimodel.mjs` | powerbi, ata/runner |
| `lowerSql(text, ctx)` | `frontends/looker-direct/sql.mjs:34` | looker-direct; also reused by **mode-direct/common.mjs:15, omni-direct/sql.mjs:12, streamlit-direct/index.mjs:32** (and thus indirectly hex-direct via mode-direct/common.mjs) |
| `SqlReader, filesUnder, neutralType, aggWord, opCondition, selectExprTypes` | `frontends/mode-direct/common.mjs` (outside partition) | hex-direct |
| `bindTemplate, typeOfValue` | `frontends/mode-direct/template.mjs` (outside partition) | hex-direct |
| `parseSql` | `write/write-powerbi/scripts/lib/powerbi/sqlexpr.mjs` (looker) / `frontends/domo/vendor/powerbi/sqlexpr.mjs` (domo copy) | looker-direct/sql.mjs, domo-direct/beast.mjs |
| ATA vendor loaders (`loadDomo`, `rewriteBeast`, `loadWorkspace`, `loadHex`, `selectOutputColumns`, `warehouseName`, `parseLookml`, `parseLookerFilter`, `parseYaml`, `loadMetabase`, `normalizeClause`, `normalizeDatasetQuery`, `loadMstr`) | `frontends/<tool>/vendor/` (ATA code, outside partition) | the matching direct reader — used **for parsing/loading only**, never for the Power BI emission |

Each direct reader has a private `hash`/`id` helper (`createHash('sha1')…slice(0,8)`) to build stable ids like
`metric:<slug>-<hash>`; ids are referenced by `${…}` refs in neutral formulas.

---

## 2. Tree with line counts

```
frontends/
├── ata/
│   └── runner.mjs                       54
├── powerbi/
│   └── index.mjs                        45
├── cognos-direct/                     1958
│   ├── core.mjs                        276
│   ├── expr.mjs                        249
│   ├── index.mjs                       158
│   ├── lower.mjs                       265
│   ├── model.mjs                       449
│   ├── report.mjs                      455
│   ├── xml.mjs                          74
│   └── zip.mjs                          32
├── domo-direct/                       1125
│   ├── beast.mjs                       392
│   └── index.mjs                       733
├── gooddata-direct/                   1386
│   ├── index.mjs                       943
│   ├── lower.mjs                       207
│   └── maql.mjs                        236
├── hex-direct/
│   └── index.mjs                       328
├── looker-direct/                     1455
│   ├── index.mjs                      1268
│   └── sql.mjs                         187
├── metabase-direct/                   1500
│   ├── index.mjs                      1060
│   ├── mbql.mjs                        346
│   └── native.mjs                       94
├── microstrategy-direct/              1609
│   ├── expr.mjs                        254
│   ├── index.mjs                       897
│   ├── lower.mjs                       328
│   └── qualify.mjs                     130
└── qlik/                              3182
    ├── index.mjs                       423
    ├── lower.mjs                       497
    ├── structure.mjs                    75
    └── vendor/                        2187
        ├── qconn.mjs                   103
        ├── qdisc.mjs                   212
        ├── qexpr.mjs                   592
        ├── qmodel.mjs                  757
        ├── qvs.mjs                     329
        └── powerbi/
            ├── daxfmt.mjs               11
            └── mquery.mjs              183
TOTAL                                 ≈13,337 lines
```

Tests: `tests/frontend-{cognos,domo,gooddata,hex,looker,metabase,microstrategy}-direct.test.mjs`, `tests/frontends.test.mjs`,
`tests/compile.test.mjs` (Qlik); fixtures `tests/fixtures-cognos-direct/` (`acme-warehouse.fm.xml`,
`banking-risk-crosstab.report.xml`, `features/`, `go-sales/`, `go-sales-performance.report.xml`, `great-outdoors/`,
`great-outdoors.module.json`, `print-layout-blueprint.json`, `print-list.report.xml`, `sales-overview-charts.report.xml`,
`sample-data-module.module.json`, `telco-churn.module.json`), `fixtures-domo-direct/ops-review`,
`fixtures-gooddata-direct/feature-mix`, `fixtures-hex-direct/inputs-and-frames`, `fixtures-looker-direct/`
(`e2e-sales`, `readiness-chain-extends`, `skilltest-course-performance`, `skilltest-derived`, `skilltest-looks`,
`skilltest-orders`, `sources.json`), `fixtures-metabase-direct/` (`ata-estate`, `retail-hand`),
`fixtures-microstrategy-direct/` (`levels-filters`, `reports-only`).

---

## 3. File-by-file — Part P: Power BI and the ATA runner

### frontends/powerbi/index.mjs (45 lines)

**Purpose.** The Power BI frontend (`FRONTENDS.powerbi`, compile.mjs:36). Finds a Power BI artefact in an input path,
reads it with ATA's Power BI reader and lowers it with `core/pbimodel.mjs` (DAX via `core/daxlower.mjs`). There is
no `powerbi-direct`; this *is* the direct reader for Power BI.

**Imports.** `fs`, `path`; `readPowerBi` (`../../vendor/ata-powerbi/pbi-read.mjs`); `pbiToSummary` (`../../core/pbimodel.mjs`).

| Function | Line | Behaviour / edge cases |
|---|---|---|
| `findPowerBiInput(input)` (exported) | 15-29 | Resolves `input`; throws `"<input> not found"` if missing. A **file** is returned as-is (any file: `.pbit`, `.bim`, `.pbix`, …). A **folder** is returned as-is when it contains a `*.SemanticModel` / `*.Report` child, a `*.bim`, or `report-bundle.json`, or when the folder itself ends in `.SemanticModel`/`.Report`. Otherwise it walks (depth ≤ 4, `walk`) and takes the first hit in priority order `.pbip` (returns its **directory**), `.pbit`, `.bim`, `.pbix` (returns the file). Finally it looks for an immediate sub-folder containing a `.SemanticModel`/`.Report`. Else throws `"<input>: no Power BI project, .pbit, model.bim or .pbix found"`. Note the `.pbip` detection is `re.source.includes('pbip')`. |
| `walk(dir, depth=0, out=[])` (private) | 31-38 | Recursive file list, max depth 4, skips `node_modules` and `.git`. Order is `readdirSync` order (file-system order; not sorted ⇒ on multiple candidates the "first" is FS-dependent). |
| `powerbiToSummary(input, { name, extract } = {})` (exported) | 40-45 | `src = findPowerBiInput(input)`, `pbi = readPowerBi(src)`, sets `pbi.path = src`, returns `pbiToSummary(pbi, { tool: 'powerbi', language: 'dax', objectType: 'report', name, extract })`. Ignores `sources`/`dataFolder`. Synchronous. |

**Input formats.** PBIP folder (`<name>.pbip` + `<name>.SemanticModel/` (TMDL or model.bim) + `<name>.Report/`),
a `.SemanticModel` or `.Report` folder, `model.bim`, `.pbit` (zip with DataModelSchema), an extraction folder
(`model.bim` + `report-bundle.json`), or a `.pbix` (report only — the model is binary/VertiPaq; per header comment the summary says so).

**Output.** Whatever `pbiToSummary` populates (tables + Power Query M sources, DAX date tables, parameters, metrics, RLS,
pages, visuals, filters, parity checks) — documented in the core part of the reference.

**Reverse deps.** compile.mjs:36 (`FRONTENDS.powerbi`); tests (`tests/frontends.test.mjs`). `findPowerBiInput` is
exported but only used internally (dead as an export unless imported elsewhere — grep shows no other importer).
**Importance:** 70% (Power BI as a source; also the shape every ATA fallback lands in). **Usage:** every `--from powerbi` run.

### frontends/ata/runner.mjs (54 lines)

**Purpose.** Adapter that makes any ATA `<source>-to-powerbi` converter a compiler frontend: run the converter, write its
in-memory PBIP files to a temp folder, read them back with `readPowerBi`, lower with `pbiToSummary`, preserving the
source tool's own expression per measure.

| Function | Line | Behaviour / edge cases |
|---|---|---|
| `ataToSummary(spec, input, opts = {})` (exported, async) | 21-43 | `spec = { tool, language, objectType?, convert(input, opts), columnSources?(res) }`. Calls `spec.convert(path.resolve(input), opts)`; throws `"<tool>: the converter returned no project files"` if `res.files` missing. Creates `os.tmpdir()/bim-<tool>-XXXX`, writes every `res.files[rel]` (strings verbatim, objects `JSON.stringify(...,null,2)`), `readPowerBi(tmp)`, sets `pbi.path = path.resolve(input)` (so the summary points at the original upload, not the temp dir). Builds `measureSources: Map<'table|name', sourceExpr>` from `res.measures[].source` (PbiKit's measure log) and adds `spec.columnSources(res)` entries. Calls `pbiToSummary(pbi, { tool, language, objectType: spec.objectType || 'report', name: opts.name || res.name, measureSources, toolGaps: res.gaps || [], warnings: res.warnings || [], extract: opts.extract })`. `finally` removes the temp dir (even on error). |
| `filesUnder(dir, depth = 5, out = [])` (exported) | 46-54 | Returns `[]` for a missing path, `[dir]` for a file, else recursive file list (depth-limited, skipping `node_modules`, `.git`, `__pycache__`). Unsorted. |

**Reverse deps.** `ataToSummary`: every ATA-route `frontends/<tool>/index.mjs` (looker, tableau, thoughtspot, omni, mode,
hex, metabase, streamlit, domo, quicksight, sisense, gooddata, microstrategy, spotfire). `filesUnder`: ATA-route
frontends and **domo-direct/index.mjs:25**. **Importance:** 60% (fallback route only; Cognos and Qlik never use it).
**Edge cases:** converter `BLANK()` placeholders become unresolved items inside `pbiToSummary` (not here); the converter's
`res.name` is used when `--name` is absent; a converter that writes binary content (Buffer) would be written via
`JSON.stringify` (Buffer → JSON object) — only strings/JSON objects are expected.

---
