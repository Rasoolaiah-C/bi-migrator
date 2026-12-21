# P08: ATA-route frontends (`BIM_Agents/compile/frontends/<tool>/`, 14 tools)

Scope: `BIM_Agents/compile/frontends/{domo,gooddata,hex,looker,metabase,microstrategy,mode,omni,quicksight,sisense,spotfire,streamlit,tableau,thoughtspot}/`
(each `index.mjs` + `vendor/` + `vendor/powerbi/`), 210 files, 49,768 lines. For context this part also covers `frontends/ata/runner.mjs`
(54 lines, the shared driver every index.mjs calls). It also hashes `compile/vendor/ata-powerbi/`, `compile/backends/*/vendor/` and
`frontends/qlik/vendor/` to find copies shared with those folders. Paths below are relative to `bi-migrator_1/BIM_Agents/compile/`
unless they start with `bi-migrator_1/`.

---------------------------------------------------------------------------------------------------------------------------

## 1. Overview: how the ATA route works

### 1.1 Where it sits

`compile.mjs` keeps two reader tables:

* `FRONTENDS` (compile.mjs:34-51): source tool -> lazy `import('./frontends/<tool>/index.mjs')[<tool>ToSummary]`. It holds `qlik`, `powerbi`
  and the 14 ATA-route tools in this part.
* `DIRECT` (compile.mjs:56-73): source tool -> `frontends/<tool>-direct/index.mjs`. All 14 tools here and also `cognos` have one.

`readSource(a, opts, report)` (compile.mjs:79-104) with `--reader auto` (the default):
1. When `hasDirect(tool)` is true (`DIRECT[tool]` exists and its index.mjs is on disk), the direct reader runs first. Its summary
   then goes through `validateSummary` (core/validate.mjs).
2. When the direct reader **throws**, or its summary fails validation, compile.mjs logs
   `fallback: the direct <tool> reader failed (...)` to stderr and calls `viaAta(why)`.
3. `viaAta` runs `FRONTENDS[tool]`, which is the index.mjs in this part. It records
   `report.reader = { used: 'ata', direct_failed: why }` in `compile-report.json`.

`--reader ata` forces this route. `--reader direct` never uses it. For all 14 tools here the ATA route is therefore **the fallback
only**. In production it runs when a direct reader fails. In tests it runs on purpose: `tests/frontend-<tool>.test.mjs` exercise it,
and each `tests/frontend-<tool>-direct.test.mjs` imports it to compare the two readers.

### 1.2 End-to-end pipeline

```
upload / export folder
   │  frontends/<tool>/index.mjs        input discovery (filesUnder / exportInputs / findWorkbook / locateApp / *Inputs)
   │      spec = { tool, language, objectType, convert(input, opts), columnSources?(res) }
   ▼
frontends/ata/runner.mjs  ataToSummary(spec, input, opts)
   │  1. res = await spec.convert(path.resolve(input), opts)          -> ATA converter in frontends/<tool>/vendor/<tool>.mjs
   │        converter: load export -> parse source formula language -> PbiKit (vendor/powerbi/kit.mjs) builds TMSL model,
   │        PBIR report, measure log, gaps -> vendor/powerbi/pbip.mjs serialises a PBIP file map  res.files { 'rel/path': string|object }
   │  2. every res.files entry is written to a temp dir  os.tmpdir()/bim-<tool>-XXXX   (objects -> JSON.stringify(…, null, 2))
   │  3. pbi = readPowerBi(tmp)          (vendor/ata-powerbi/pbi-read.mjs: PBIP -> { name, model, report, notes })
   │     pbi.path = path.resolve(input)
   │  4. measureSources: Map('Table|Name' -> source text)
   │        from res.measures[]  where m.source is set (PbiKit's measure log: the source tool's own expression)
   │        plus spec.columnSources(res)  (tool-specific: calculated columns / chart aggregations the measure log misses)
   │  5. return pbiToSummary(pbi, { tool, language, objectType, name: opts.name || res.name, measureSources,
   │                                toolGaps: res.gaps, warnings: res.warnings, extract: opts.extract })
   │  finally: temp dir removed (fs.rmSync recursive, force)
   ▼
core/pbimodel.mjs pbiToSummary  ->  { summary, residue }     (DAX lowered by core/daxlower.mjs; M by vendor/ata-powerbi/mparse.mjs)
```

### 1.3 What `source_expression` keeps

In `core/pbimodel.mjs`:
* **Metrics** (pbimodel.mjs:198-222). `own = measureSources.get('<table>|<measure>')`. `source_expression = own || ms.expression`
  and `source_language = own ? <spec.language> : 'dax'`. A measure that ATA logged with its source text keeps the Looker / Tableau /
  MAQL / … text. One that was not logged keeps the converter's DAX and is labelled `'dax'`.
* **Calculated columns** (pbimodel.mjs:135-158). Same rule, keyed `'<table>|<column>'`. Values come only from
  `spec.columnSources(res)`, because PbiKit's measure log records measures only.
* `spec.language` per tool: domo `beast mode`, gooddata `maql`, hex `sql`, looker `lookml`, metabase `mbql`, microstrategy
  `microstrategy`, mode `sql`, omni `omni sql`, quicksight `quicksight`, sisense `jaql`, spotfire `spotfire`, streamlit `python`,
  tableau `tableau`, thoughtspot `thoughtspot formula`.

### 1.4 BLANK() placeholders become unresolved items

ATA converters write `BLANK()` as the DAX when they cannot translate a source expression. They put the reason in the description
(e.g. Tableau `UNTRANSLATED Tableau calc — <reason>. Original: <formula>`) and add a `{ kind: 'calc', field, detail }` gap.
`pbimodel.mjs` recognises the placeholder:
* measure: `/^\s*BLANK\(\)\s*$/i` on the expression AND (`own` source exists OR the description matches `/untranslated/i`)
  (pbimodel.mjs:204-209). Result: `metrics[]` entry with `formula: null, confidence: 'unresolved'`,
  english `Not converted automatically: <description>`, a `residue` item `{ id, kind:'metric', name, source_expression, reason }`
  and a `degraded` gap.
* calculated column: `BLANK()` AND description `/untranslated/i` (pbimodel.mjs:141-146). This produces the same three outputs for
  `calc_fields`.
* converter gaps (`toolGaps`, pbimodel.mjs:432-441): a `kind:'calc'` gap whose `field` names an unresolved item is merged into
  that item's English, not duplicated. Every other gap becomes a summary gap `<kind>:<table>.<field>`. Severity is `blocker` when
  `kind==='security'`, otherwise `degraded`. `pbi.notes` (reader notes) also become `degraded` gaps.
* DAX that `daxlower` cannot lower (a `Residue` exception) also becomes `unresolved`, with `source_expression` set to the DAX.
The residue list goes to the fallback lane (`core/fallback.mjs`: cache, then `claude -p`).

---------------------------------------------------------------------------------------------------------------------------

## 2. Duplicate groups and tree

### 2.1 Byte-identical groups (md5, from `md5sum` over the partition + compile/vendor + backends/*/vendor + qlik/vendor + ata)

| # | md5 | lines | copies | paths |
|---|---|---|---|---|
| G1 | 4b359c5734c7f810e4a1b0cf90537774 | 11 | 19 | `powerbi/daxfmt.mjs` in **all 14** `frontends/<tool>/vendor/`, plus `frontends/qlik/vendor/powerbi/`, `backends/{omni,quicksight,tableau}/vendor/powerbi/`, `vendor/ata-powerbi/` |
| G2 | c949b92712bc26ca9e8a86c745786b46 | 146 | 16 | `powerbi/daxparse.mjs` in 13 tools (**all except tableau**), plus `backends/{omni,tableau}/vendor/powerbi/`, `vendor/ata-powerbi/` |
| G3 | f97bc87fb01e265a7cdbd476e140e8af | 183 | 15 | `powerbi/mquery.mjs` in all 14 tools + `frontends/qlik/vendor/powerbi/` |
| G4 | 1b3e124b503d10dc62eeef8cbc5378a1 | 14 | 14 | `powerbi/args.mjs` in all 14 tools |
| G5 | 0cccfb9754802e3b4da0892bf6711240 | 218 | 14 | `powerbi/fabric.mjs` in all 14 tools |
| G6 | 98be03c12da0f87de06d275e8de237c8 | 126 | 14 | `powerbi/parity.mjs` in all 14 tools |
| G7 | feb4570990aed749c86dc14083b49376 | 237 | 14 | `powerbi/pbip.mjs` in all 14 tools |
| G8 | f9b7d0a802cb792e48f850783eeef50d | 658 | 13 | `powerbi/daxeval.mjs` in 13 tools (not tableau) |
| G9 | 3015f4cf2fe6061e494e33f0efd13539 | 507 | 13 | `powerbi/kit.mjs` in 13 tools (not tableau) |
| G10 | 0d155769725ee91b3cb2e78d8ea20d99 | 570 | 13 | `powerbi/sqlexpr.mjs` in 13 tools (not tableau) |
| G11 | bfb74f415d17bedd691714f736f3af5c | 230 | 13 | `powerbi/yaml.mjs` in 13 tools (not tableau) |
| G12 | e3fb9102fdc2894a2f6edc7eace3ee69 | 136 | 10 | `powerbi/sqlreport.mjs` in domo, gooddata, hex, metabase, microstrategy, mode, quicksight, sisense, spotfire, streamlit (not looker, omni, tableau, thoughtspot) |
| G13 | 413a307679ba17efc44f16fab70d7664 | 48 | 2 | `frontends/tableau/vendor/powerbi/zip.mjs`, `vendor/ata-powerbi/zip.mjs` |
| G14 | 03ccb65acc… | 78 | 3 | (outside partition) `powerbi/calctable.mjs` in backends/omni, backends/tableau, vendor/ata-powerbi |
| G15 | 35dd1c3657… | 110 | 3 | (outside partition) `powerbi/mparse.mjs` in backends/omni, backends/tableau, vendor/ata-powerbi |

**No version drift.** Every file name that occurs more than once in the hashed folders (daxfmt, daxparse, mquery, args, fabric,
parity, pbip, daxeval, kit, sqlexpr, yaml, sqlreport, zip, calctable, mparse) has exactly one hash. No two copies with the same name
differ. Every other file in the partition (14 index.mjs + 33 tool-specific vendor files) is unique.

What is missing where:
* `tableau/vendor/powerbi/` has only args, daxfmt, fabric, mquery, parity, pbip and **zip**. It has no kit, daxparse, daxeval,
  sqlexpr, yaml or sqlreport, because ATA's tableau-to-powerbi predates PbiKit and builds TMSL itself (`model.mjs`, `report.mjs`,
  `dax.mjs`).
* `sqlreport.mjs` is absent in looker, omni and thoughtspot, which do not model a query result as a table.
* No `testkit.mjs` anywhere: index.mjs headers say "testkit.mjs left out".

### 2.2 Tree with line counts

Shared powerbi block (identical in the 13 PbiKit tools): args 14 · daxeval 658 · daxfmt 11 · daxparse 146 · fabric 218 · kit 507 ·
mquery 183 · parity 126 · pbip 237 · sqlexpr 570 · yaml 230 = **2,900**, + sqlreport 136 where present = **3,036**.

| tool | index.mjs | tool-specific vendor (lines) | vendor/powerbi | folder total |
|---|---|---|---|---|
| domo | 34 | domo.mjs 408, domo-api.mjs 31 | shared block + sqlreport | 3,509 |
| gooddata | 42 | gooddata.mjs 417 | shared + sqlreport | 3,495 |
| hex | 56 | hex.mjs 287 | shared + sqlreport | 3,379 |
| looker | 18 | looker.mjs 1057, lkml.mjs 152, looker-api.mjs 39 | shared (no sqlreport) | 4,166 |
| metabase | 37 | metabase.mjs 486, pmbql-normalize.mjs 228, metabase-api.mjs 35 | shared + sqlreport | 3,822 |
| microstrategy | 41 | mstr.mjs 283, mstr-api.mjs 38 | shared + sqlreport | 3,398 |
| mode | 57 | mode.mjs 184, mode-api.mjs 46 | shared + sqlreport | 3,323 |
| omni | 47 | omni.mjs 513, omni-api.mjs 35 | shared (no sqlreport) | 3,495 |
| quicksight | 43 | quicksight.mjs 388, qsexpr.mjs 154 | shared + sqlreport | 3,621 |
| sisense | 41 | sisense.mjs 342, sisense-api.mjs 24 | shared + sqlreport | 3,443 |
| spotfire | 41 | spotfire.mjs 342 | shared + sqlreport | 3,419 |
| streamlit | 38 | streamlit.mjs 610 | shared + sqlreport | 3,684 |
| tableau | 61 | dax.mjs 741, model.mjs 613, twb.mjs 407, report.mjs 349, convert.mjs 113, xml.mjs 102, tableau-rest.mjs 71 | args 14, daxfmt 11, fabric 218, mquery 183, parity 126, pbip 237, zip 48 | 3,294 |
| thoughtspot | 42 | thoughtspot.mjs 550, tsformula.mjs 186, ts-api.mjs 42 | shared (no sqlreport) | 3,720 |
| (ata) | runner.mjs 54 | | | 54 |

Unique code in the partition: 14 index.mjs (598 lines), 33 tool-specific vendor files (≈ 9,900 lines), one copy of each
shared powerbi module (3,084 lines incl. zip). About 13.6k unique lines out of 49.8k (**≈ 73 % duplication**).

---------------------------------------------------------------------------------------------------------------------------

## 3. File by file

### 3.0 `frontends/ata/runner.mjs` (54 lines, md5 43ed6b78)

**Purpose:** the one driver for all 14 ATA-route frontends: it runs the converter, writes the PBIP to a temp dir, reads it back and
lowers it. **Importance 95 %** for the fallback route; every ATA-route call passes through it.

| function | line | behaviour |
|---|---|---|
| `ataToSummary(spec, input, opts = {})` (async, exported) | 21-43 | `res = await spec.convert(path.resolve(input), opts)`. Throws `<tool>: the converter returned no project files` when `res.files` is missing. Writes each `res.files[rel]` under `fs.mkdtempSync(os.tmpdir()/bim-<tool>-)`, with non-strings `JSON.stringify`'d at indent 2. Calls `readPowerBi(tmp)` and sets `pbi.path` = the input. Builds `measureSources` from `res.measures[]` (`m.source` set → key `${m.table}|${m.name}`, value `String(m.source)`), then overlays `spec.columnSources?.(res)`. Returns `pbiToSummary(pbi, {tool, language, objectType: spec.objectType || 'report', name: opts.name || res.name, measureSources, toolGaps: res.gaps || [], warnings: res.warnings || [], extract: opts.extract})`. The temp dir is always removed in `finally`. |
| `filesUnder(dir, depth = 5, out = [])` (exported) | 46-54 | Recursive file list, at most 5 directory levels below `dir`. Skips `node_modules`, `.git` and `__pycache__`. Returns `[]` when the path does not exist and `[dir]` when it is a file. |

Deps: `vendor/ata-powerbi/pbi-read.mjs` (`readPowerBi`) and `core/pbimodel.mjs` (`pbiToSummary`). Reverse deps: all 14 index.mjs
files (`filesUnder` only in domo, gooddata, hex, metabase, microstrategy, mode, quicksight, sisense, spotfire, streamlit and tableau).
Notes:
* `opts` is passed whole to `spec.convert`, so keys such as `sources`, `dialect`, `name`, `entry`, `workbook` and `model` reach the converter.
* `warnings` is passed to `pbiToSummary`, but pbimodel's destructured signature (pbimodel.mjs:41) ignores it.
* There is no `opts.dataFolder` pass-through.

### 3.1 The 14 `index.mjs` files

Every index.mjs exports `spec` and `<tool>ToSummary = (input, opts={}) => ataToSummary(spec, input, opts)`. Reverse deps:
`compile.mjs` FRONTENDS (lazy import), `tests/frontend-<tool>.test.mjs` (12 tools, none for looker and tableau? see below), and
`tests/frontend-<tool>-direct.test.mjs` (all 14, for comparison). Also `tests/frontends.test.mjs` (looker), and
`tests/backend-omni.test.mjs` / `tests/backend-tableau.test.mjs` (omni / tableau as input producers). Usage: fallback only.
Importance: 60 % each (needed for the fallback and for the tests).

| file (lines, md5) | spec.tool / language / objectType | input discovery | converter call | columnSources | extra exports |
|---|---|---|---|---|---|
| `domo/index.mjs` (34, 5a39d6cc) | domo / `beast mode` / page | `inputsOf` (l.18): a dir gives every `*.json` from `filesUnder`; a file gives `[input]` | `convertDomo(files, {sources: opts.sources||{}, name})` (l.22). `dialect` is **not** passed. | l.24-31: for each `res.conv.tables` record and each `[name, col]` of `rec.cols`, when `res.conv.beast.get(name)` has `.sql` or `.formula`, sets key `${rec.table}|${col}` to that Beast Mode text | — |
| `gooddata/index.mjs` (42, 10279080) | gooddata / `maql` / workspace | `exportInputs` (l.20-27): `[input]` if it is a file or a dir with top-level `*.json`; otherwise every distinct dirname under it that holds `*.json`; throws `gooddata: no export files` | async l.32-38: `convertGoodData(inputs, {sources, dialect, name: safeName(opts.name)})`. If `safeName(res.name,'GoodData Migration') !== res.name`, the conversion **runs a second time** under the clean name (mirrors ATA migrate.mjs) | — | `exportInputs`, `goodDataToSummary` alias |
| `hex/index.mjs` (56, ca6e3a22) | hex / `sql` / project | `hexInputs` (l.36-42): checks the path exists; for a dir, every `*.yaml|*.yml|*.csv` from `filesUnder`; throws when no yaml | `convert` l.45-52: `convertHex(inputs, o)`. Throws `hex: no Hex project YAML (with cells)` when `res.input.projects` is empty. Safe-name re-run with `'Hex Migration'` | `chartAggregations` (l.22-33) | `chartAggregations`, `hexInputs` |
| `looker/index.mjs` (18, e307feda) | looker / `lookml` / dashboard | none: `[input]` straight to the converter (the converter walks the folder itself) | `convertLooker([input], {sources, dialect, model: opts.model, name})` | — (measure log only) | — |
| `metabase/index.mjs` (37, 8f4746cf) | metabase / `mbql` / dashboard | `inputsOf` as domo | `convertMetabase(files, {sources, dialect, name})` | l.25-34: for each `[key, col]` in `res.conv.exprCols`, key `table|kind|name` with `kind==='expr'`; finds the first card whose `dataset_query.query.expressions[name]` exists and stores `JSON.stringify(<MBQL clause>)` | — |
| `microstrategy/index.mjs` (41, 58025e31) | microstrategy / `microstrategy` / dossier | `exportInputs` (same code as gooddata; message prefix `microstrategy:`) | `convertMstr` + safe-name re-run `'MicroStrategy Migration'` | — | `exportInputs` |
| `mode/index.mjs` (57, 96f05a76) | mode / `sql` / report | `modeInputs` (l.37-43): `*.json|*.csv`; must contain a json | `convertMode`. Throws `mode: no Mode report JSON` when `res.input.reports` is empty. Safe-name re-run `'Mode Migration'` | `chartAggregations` (l.23-34; **same code as hex**) | `chartAggregations`, `modeInputs` |
| `omni/index.mjs` (47, da19b15b) | omni / `omni sql` / dashboard | none: `[input]` | `convertOmni([input], o)` + safe-name re-run `'Omni Migration'` | `omniDimensionSql` (l.19-31): collects the calculated columns of `res.tmsl.model.tables`. For each `res.conv.views` value and each `cv.def.dimensions[dn]` whose `cv.fields.get(dn)` is `{kind:'column'}`, maps `table|column` to `String(d.sql)` when that column is calculated | `omniDimensionSql` |
| `quicksight/index.mjs` (43, 9b323e2a) | quicksight / `quicksight` / analysis | `inputsOf` as domo | `convertQuickSight(files, {sources, dialect, name})` | l.25-40: builds dataset Name → (ColumnName → Expression) from `LogicalTableMap[*].DataTransforms[*].CreateColumnsOperation.Columns`, and `DataSetIdentifier|Name` → Expression from `analyses[].CalculatedFields`. For each `rec` in `res.conv.tables` and `[name,col]` in `rec.cols`, analysis fields take priority over dataset ones | — |
| `sisense/index.mjs` (41, b3a83c26) | sisense / `jaql` / dashboard | `exportInputs` with `EXPORT=/\.(json|dash|smodel)$/i` | `convertSisense` + safe-name re-run `'Sisense Migration'` | — | `exportInputs` |
| `spotfire/index.mjs` (41, bcc40786) | spotfire / `spotfire` / analysis | `exportInputs` (`*.json`) | `convertSpotfire` + safe-name re-run `'Spotfire Migration'` | — | `exportInputs` |
| `streamlit/index.mjs` (38, 77af3e2b) | streamlit / `python` / app | `locateApp(input, entry)` (l.21-28): for a file, `{dir: dirname, entry: entry||basename}`. A dir that holds one of `ENTRIES = streamlit_app.py, app.py, main.py, Home.py` (or when `entry` is given) is used as is. Otherwise picks the shallowest hit under it, ties broken by ENTRIES order. Falls back to `{dir: input}` | `convertStreamlit(app.dir, {sources, dialect, entry: app.entry, name})`, called with a **directory**, not a file list | — | `locateApp` |
| `tableau/index.mjs` (61, ba995c39) | tableau / `tableau` / workbook | `findWorkbook(input, pick)` (l.22-33): a file must be `.twb`/`.twbx`. For a dir: every workbook under it, optionally filtered by `opts.workbook` (abs path, basename, or basename without extension). Throws when 0, or when more than 1 with a list of names | l.53-57: `workbookXmlFromBuffer(fs.readFileSync(file))` (unzips a .twbx), then `convertWorkbook(xml, {name: safeName(opts.name || basename without ext)})`. **No `sources`**: connections come from the workbook | `tableauFormulas` (l.37-49): for each measure or calculated column in `res.tmsl.model.tables`, description `Tableau: <f>` gives `f`; `UNTRANSLATED Tableau calc … . Original: <f>` gives the text after `. Original: ` | `findWorkbook`, `tableauFormulas`; local `safeName` (l.20: replaces `<>:"/\|?*` and control chars, trim, cut to 100 chars, default `'Tableau Migration'`) because tableau has no kit.mjs |
| `thoughtspot/index.mjs` (42, 519ef070) | thoughtspot / `thoughtspot formula` / liveboard | none: `[input]` | `convertThoughtSpot([input], o)` + safe-name re-run `'ThoughtSpot Migration'` | `thoughtspotFormulas` (l.20-26): for each `res.conv.cols` value `c` with `c.f.expr` and `c.out={kind:'column', table, column}`, maps `table|column` to `String(c.f.expr)` | `thoughtspotFormulas` |

`chartAggregations(res)` (hex l.22 / mode l.23): for every `res.measures[]` entry **without** `m.source`, matches the DAX:
| DAX pattern | source_expression written (SQL) |
|---|---|
| `COUNTROWS('T')` | `COUNT(*)` |
| `DISTINCTCOUNT('T'[c])` / `DISTINCTCOUNTNOBLANK('T'[c])` | `COUNT(DISTINCT c)` |
| `SUM`/`AVERAGE`/`MIN`/`MAX`/`COUNT`/`COUNTA`/`MEDIAN`/`STDEV.S`/`VAR.S` `('T'[c])` | `SUM`/`AVG`/`MIN`/`MAX`/`COUNT`/`COUNT`/`MEDIAN`/`STDDEV_SAMP`/`VAR_SAMP` `(c)` |
`sqlId` quotes a name that is not a plain identifier as `"…"`, doubling any `"`. `]]` in the DAX column name is unescaped to `]`.
Any other measure keeps its DAX. Subtlety: these keys go into `measureSources`, which pbimodel uses for metrics too, so the chart
aggregation SQL becomes the metric's `source_expression` with `source_language: 'sql'`.

Test coverage note: `tests/frontend-<tool>.test.mjs` exists for domo, gooddata, hex, metabase, microstrategy, mode, omni, quicksight,
sisense, spotfire, streamlit, tableau and thoughtspot. Looker's ATA route is tested in `tests/frontends.test.mjs`. All 14 also appear
in `-direct` tests.

<!-- SECTIONS 3.2+ appended below -->

### 3.2 Shared `vendor/powerbi/` modules (one description per duplicate group)

All of these say `// Canonical copy: shared/lib/powerbi/ (vendored into every *-to-powerbi plugin)` (ATA repo). Below, "the 13
PbiKit tools" means every tool except tableau. Use on the ATA route:

| module | loaded on the ATA route? | by |
|---|---|---|
| kit.mjs | yes (core) | every converter except tableau; also gooddata/hex/microstrategy/mode/omni/sisense/spotfire/thoughtspot index.mjs (`safeName`) |
| sqlexpr.mjs | yes | domo, gooddata, looker, metabase, mstr, omni, quicksight, sisense, spotfire, thoughtspot (+ qsexpr / tsformula for `TranslationGap`) |
| mquery.mjs | yes | kit.mjs (`partitionM`, `M_TYPE`); tableau model.mjs; `conv.pm = await import('./powerbi/mquery.mjs')` at the end of most converters |
| pbip.mjs | yes | kit.mjs `result()` → `pbipFiles`; tableau convert.mjs |
| daxfmt.mjs | yes | kit.mjs, sqlexpr.mjs, tableau dax.mjs, thoughtspot tsformula.mjs |
| yaml.mjs | yes | hex, looker, omni, thoughtspot |
| sqlreport.mjs | yes | hex, mode, metabase (`addQueryTable` only), streamlit |
| parity.mjs | partly: only `parseCsv` | hex, mode, streamlit (reads result CSVs) |
| zip.mjs (tableau only) | yes | tableau/index.mjs (`workbookXmlFromBuffer`), tableau-rest.mjs (`isZip`) |
| daxparse.mjs | **no** (only daxeval imports it) | none on the route |
| daxeval.mjs | **no**: test-only evaluator | none |
| fabric.mjs | **no**: publishing to the Fabric REST API | none |
| args.mjs | **no**: CLI flag parser | none |

#### G4 `powerbi/args.mjs` (14 lines, 14 copies) — DEAD on this route
`parseArgs(argv)` l.3: `--key value` / `--flag` (true) / positional `_[]`. Used by ATA CLIs (`migrate.mjs`), which were not vendored. Importance 0 %.

#### G1 `powerbi/daxfmt.mjs` (11 lines, 19 copies)
| export | line | behaviour |
|---|---|---|
| `daxTable(t)` | 4 | `'T'` with `'` doubled |
| `daxCol(t,c)` | 5 | `'T'[c]` with `]` doubled |
| `daxMeasure(m)` | 6 | `[m]` |
| `daxStr(s)` | 7 | `"s"` with `"` doubled |
| `class TranslationGap extends Error` | 11 | thrown when there is no faithful DAX; callers turn it into a gap + `BLANK()` placeholder |
Importance 90 % (everything uses it).

#### G2 `powerbi/daxparse.mjs` (146 lines, 16 copies) — unused in the 13 tool folders
`tokenize(src)` l.9, `parseDax(src)` l.59 (VAR/RETURN, operators, function calls, `'T'[c]`, `[m]`, `{…}` lists → AST with
`l/r/e/ret/list/args/items/vars`), `walk(n, fn)` l.139. In tool folders only `daxeval.mjs` imports it. The live copy used by
pbimodel is `compile/vendor/ata-powerbi/daxparse.mjs` (same hash, described in the core part). Importance here 2 %.

#### G8 `powerbi/daxeval.mjs` (658 lines, 13 copies) — DEAD (tests only)
In-memory DAX evaluator for ATA's converter tests: `class DaxModel(tmsl, data)` l.38 loads rows into the generated TMSL, builds
calculated tables/columns (dependency retry ≤10 passes), and evaluates parity-plan `EVALUATE` queries. It handles
filter context over many-to-one relationships, CALCULATE (KEEPFILTERS, ALL/ALLSELECTED/REMOVEFILTERS/TREATAS/FILTER), iterators,
SUMMARIZECOLUMNS, ROW, VAR and BLANK arithmetic. Methods: buildIndexes 78, calcTable 88, outRels 95, valueVia 112, visible 120,
crossOk 152, reachBack 174, query 177, ev 185, colValue 232, tableRef 241, measureValue 246, bin 256, removeCols 284, removeTable 288,
filterArg 294, calculate 337, tableArg 347, iterate 352, columnValues 361, call 368 (≈210 lines of scalar functions),
summarizeColumns 582, hasUnmatched 618. Helpers: isBlank 15, toDate 17 (Excel serial epoch 1899-12-30), num 18, str 19, fmtDate 20,
key 21, truthy 22, eq 24, cmp 32, eq2 629, collectCols 636, coerce 645. Export `plainRows(rows)` l.656. Nothing in compile imports
it; ATA's testkit.mjs was left out. 13 × 658 = **8,554 dead lines**. Importance 0 %.

#### G5 `powerbi/fabric.mjs` (218 lines, 14 copies) — DEAD on this route
Fabric / Power BI REST: `FABRIC`, `PBI` URLs (l.14-15); a device-code sign-in with the public Power BI Desktop client id
`ea0616ba-…` (override with `PBI_CLIENT_ID`; `PBI_TENANT`); refresh-token cache at `~/.tableau-to-powerbi/token-cache.json`
(mode 0600, override `PBI_TOKEN_CACHE`); env tokens `FABRIC_ACCESS_TOKEN` / `POWERBI_ACCESS_TOKEN`. Functions: readCache 27,
writeCache 28, tokenRequest 33, `getToken(audience)` 40, `api(method,url,body,audience)` 81 (retries on 429 up to 5 times using
retry-after), `lro(resp)` 102 (polls a 202 Location up to 240 times with backoff ≤4 s), toParts 120, listAll 122,
`resolveWorkspace(ws)` 133, upsertItem 140, `publishPbip({name, workspace, replace, tmsl, report, refresh})` 153 (semantic model +
report bound byConnection), `refreshDataset` 181, `getItemDefinition` 195, `reportDatasetId` 208, `executeQuery` 213.
Not reachable from runner.mjs; it is network code shipped 14 times. Importance 0 %.

#### G3 `powerbi/mquery.mjs` (183 lines, 15 copies)
Connection + table → Power Query M partition. `SUPPORTED_CLASSES` l.12: snowflake, sqlserver, azure_sql_dw, azure_sqldb,
postgres, redshift, bigquery, databricks, oracle, mysql, teradata, excel-direct, textscan (Tableau connection-class names; other
tools map onto them). `navigate(conn,t)` l.17: per-class navigation steps (e.g. Snowflake `Snowflake.Databases(server, warehouse)` →
Database → Schema → Table/View; SQL Server `Sql.Database("server,port", db)` …). `nativeQuery(conn, sql)` l.90: the same per class
with `Value.NativeQuery` / native query options. `partitionM(conn, t, renames, mTypes, shape)` l.133 → `{ok, expression[] , note}`:
* no conn → `no connection found for this table`
* class `hyper` / `dataengine` → "Tableau extract (.hyper): land the data in a warehouse first…"
* class `sqlproxy` → "published Tableau datasource…"
* unknown class → `connection class 'x' has no Power Query template`

When it fails, the expression is `let Data = error "tableau-to-powerbi: <note>" in Data`; kit.mjs rewrites `tableau-to-powerbi` to
its own tool name. Optional shape steps: `Named` (match names by uppercase alphanumerics), `Filtered` (`List.Contains`),
`Unpivoted`, `Typed` (`Table.TransformColumnTypes`, en-US), `Renamed`. `M_TYPE` l.183. pbimodel reads these M expressions back
through mparse to recover warehouse sources. Importance 85 %.

#### G9 `powerbi/kit.mjs` — `PbiKit` (507 lines, 13 copies) — the core builder
Source-neutral Power BI builder that every converter except tableau fills.
| member | line | behaviour |
|---|---|---|
| `hid(...p)` | 22 | sha1 of the parts joined with `|`, first 20 hex chars (ids for pages/visuals) |
| `DATA_TYPES`, `FORMATS` | 23, 29 | allowed TMSL types; format presets (usd, usd0, eur, gbp, int, decimal0-3, percent0-2, date, datetime) |
| `constructor(tool)` | 38 | tables Map, relationships, measureNames, gaps, warnings, pages, flagged, **measureLog** |
| `gap(kind, detail, extra)` / `gapOnce(key,…)` / `warn(msg)` | 50-52 | gap objects `{kind, detail, table?, field?, page?, title?, formula?}`; warnings are deduplicated |
| `uniqueTable(base)` | 54 | case-insensitive unique name, suffix ` (2)` … |
| `addTable({name, conn, rel, m, columns, hidden, description, source, calc})` | 62 | registers a table; `m` overrides the generated M |
| `uniqueInTable` / `addColumn(table, {...})` | 71 / 78 | invalid dataType becomes string; `summarizeBy` is `sum` for numeric non-key-like columns (`KEYISH`), otherwise none |
| `addCalcColumn(table, {name, dax, dataType,…})` | 92 | `type: 'calculated'`, `expression: dax` (**not** recorded in measureLog, hence `columnSources`) |
| `uniqueMeasure` | 103 | measure names unique model-wide and different from the table's column names; `[]` stripped |
| `addMeasure(table, {name, dax, format, description, hidden, folder, source})` | 110 | pushes to `measureLog {table, name, dax, source}`: **the source of `res.measures`, so of `source_expression`** |
| `addPlaceholder(table, {name, source, reason, format})` | 124 | `gap('calc', reason, {table, field:name, formula: source})` + measure `BLANK()` with description `untranslated (<reason>): <source>`. **This is the BLANK() placeholder pbimodel recognises** |
| `connected(a,b)` | 129 | undirected reachability over relationships |
| `addRelationship({from:[t,c], to:[t,c], active, bothDirections, oneToOne, note})` | 141 | a self-join gives a model gap; duplicates are ignored; added inactive (with a USERELATIONSHIP warning) when the tables are already connected |
| `reaches(from,to)` | 157 | many-to-one path along active relationships (used as `ctx.reaches` in sqlexpr) |
| `addParameter({name, dataType, values, min, max, step, current})` | 172 | calculated table (`DATATABLE` or `GENERATESERIES`) + `<name> Value` = `SELECTEDVALUE(col, default)` |
| `aggMeasure(table, column, agg, {name, format})` | 191 | cached explicit measure: sum→SUM, avg→AVERAGE, min, max, count→COUNT (COUNTA for non-numeric), countd→DISTINCTCOUNTNOBLANK, median, stdev→STDEV.S, var→VAR.S; name `Sum of X` etc. No `source` is passed, so hex/mode need chartAggregations |
| `page(name, {width,height,id})` | 207 | page object (1280×720) |
| `static grid(cell,…)` / `static autoLayout(page,…)` | 218 / 225 | 24-column grid; places visuals without a position 2 per row, 300 px high |
| `visual(page, spec)` | 243 | kind → PBIR visualType: text→textbox, slicer, card/multiRowCard, gauge, column/bar (clustered / stacked / 100%), line, area/stackedArea, combo→lineClusteredColumnComboChart, pie, donut, funnel, waterfall, treemap, scatter, map, filledMap, matrix→pivotTable, anything else → tableEx plus a `visual` gap "<kind> visual rendered as a table". No fields → gap and skipped. A chart without Y becomes tableEx. Keeps filters / parityFilters / topN |
| `parityPlan()` | 296 | per visual with measures: `EVALUATE SUMMARIZECOLUMNS(dims, filters, "m", [m])` or `EVALUATE ROW(...)` |
| `mExpression(t)` | 319 | `t.m`, otherwise `partitionM` (types for csv/excel); a failure gives a `connection` gap (once per table) |
| `toTmsl(name)` | 328 | compatibilityLevel 1567, culture en-US, partitions `m` or `calculated`, annotation `{name: tool, value:'generated'}` |
| `result(name, extraSummary)` | 354 | → `{ name, tmsl, report:{pages}, files: pbipFiles(...), parityPlan, summary, gaps, warnings, measures: measureLog }`: **the `res` shape runner.mjs consumes** (`files`, `measures`, `gaps`, `warnings`, `name`) |
| `daxLiteral(v, dataType)` | 382 | BLANK(), number, TRUE()/FALSE(), DATE(..)+TIME(..), string |
| `filterDax(f)` | 394 | visual filter → KEEPFILTERS(TREATAS/FILTER(ALL…)) for parity |
| `safeName(s, fallback='Migration')` | 412 | replaces `<>:"/\|?*` and control chars with `_`, trims, cuts to 100 chars |
| `writeOutputs(out, res, {reportMd, ir})` | 414 | writes pbip/, gaps.json, parity-plan.json, summary.json, migration-report.md. **Unused** (runner writes `res.files` itself) |
| `migrationReportMd(res, {...})` | 432 | Markdown migration report. **Unused** |
| `runParity({...})` | 462-507 | parity CLI core (CSV per visual vs DAX results / executeQueries). **Unused** |
Importance 95 %. Dead parts: writeOutputs, migrationReportMd, runParity (≈95 lines × 13).

#### G7 `powerbi/pbip.mjs` (237 lines, 14 copies)
Report spec + TMSL → PBIP file map. `litStr` 14, `literal` 15, `gradientFill` 19, fieldExpr 25 (Column / Measure / Aggregation
SourceRef), projection 34, filterLiteral 42, relativeDateFilter 56, visualFilter 73 (Categorical In / Not / range Advanced / not-blank
/ relative date), topNFilter 117, visualJson 139 (visualContainer 1.0.0; textbox paragraphs; queryState projections; title;
slicer dropdown; sortDefinition; objects; filterConfig), `reportParts(report, datasetReference)` 181 (definition.pbir v4.0,
version.json 2.0.0, report.json with base theme `CY24SU10`, pages.json, page.json FitToPage, visual.json),
`semanticModelParts(tmsl)` 211 (definition.pbism v4.2 + **model.bim**), platform 218, `pbipFiles(name, tmsl, report)` 224 →
`<Name>.pbip`, `<Name>.SemanticModel/{definition.pbism, model.bim, .platform}`, `<Name>.Report/{definition.pbir, definition/…,
StaticResources/…, .platform}`. runner.mjs writes exactly this map and `readPowerBi` reads it back (model.bim + PBIR).
Importance 90 %.

#### G6 `powerbi/parity.mjs` (126 lines, 14 copies)
`parseCsv(text)` l.5 (BOM, quotes, `""`, CRLF) is used by hex, mode and streamlit to read query-result CSVs.
`compareVisual(plan, tabRows, pbiRows, tol)` l.85 with helpers norm 27, candidates 31, widen 43 (Tableau Measure Names/Values
pivot), num 56, keyVal 64, close 77 is used only by kit.runParity, so **dead** here. Importance 20 %.

#### G10 `powerbi/sqlexpr.mjs` (570 lines, 13 copies): SQL-like expression → DAX
Shared formula engine of Looker / Omni `sql:`, Domo Beast Mode, Sisense, GoodData (after MAQL rewriting), MicroStrategy,
Spotfire, QuickSight (via qsexpr AST) and ThoughtSpot (via tsformula AST).
* `tokenize(src, {refs})` l.25: `--` and `/* */` comments, custom ref regexes (e.g. `${view.field}`), `'str'` (with `''` and `\'`),
  `"id"` / `` `id` `` quoted identifiers, numbers, identifiers/keywords (`KEYWORDS` l.21), operators `<> != <= >= || :: => - + * / % = < > ( ) , . [ ]`.
  Anything else → TranslationGap.
* `parseSql(src, opts)` l.60 → `class P` (l.67-188) precedence: OR > AND > NOT > cmp (`= <> != < <= > >=`, `IS [NOT] NULL|TRUE|FALSE|DISTINCT FROM`,
  `[NOT] IN (list)` (subquery → gap), `BETWEEN`, `LIKE/ILIKE`) > `||` > `+ -` > `* / %` > unary > postfix (`::type`, `a.b.c`) > primary
  (num, str, ref, NULL, TRUE/FALSE, CASE, INTERVAL, call, paren; `SELECT` → gap). `call` handles `CAST/TRY_CAST(x AS t)`,
  `EXTRACT(part FROM x)`, `DISTINCT`, `*`. `OVER (...)` → gap "window function"; `WITHIN GROUP` → gap.
* `toDax(ast, ctx)` l.194 → `{dax, type, agg}`; a measure that is only a bare row column → gap. `ctx = {mode:'measure'|'row', home, dialect
  (default snowflake), resolve(ref)→binding, reaches, pickHome, warn, fns (tool-specific function hooks)}`.
* `refsOf(ast)` l.562: the refs an expression reads (dependency order).

Translation rules (Emitter l.201-559):
| SQL | DAX | notes |
|---|---|---|
| literal num / 'str' / TRUE / NULL | `n` / `"str"` / `TRUE()` / `BLANK()` | |
| column ref (row) | `'T'[c]`; `RELATED('T'[c])` when T is not the home table (must be reachable many-to-one, else gap) | in a measure a column outside an aggregate → gap |
| measure ref | `[m]` | inside an aggregate → gap |
| `a = b` etc. | `a = b`, guarded `(NOT ISBLANK(a) && …)` for nullable operands | text comparisons warn about case-insensitivity |
| `a + b`, `a - b` | `IF(ISBLANK(a) \|\| ISBLANK(b), BLANK(), a + b)` | keeps SQL NULL propagation |
| `a / b` | `DIVIDE(a, b)`; `QUOTIENT` for int/int on postgres/redshift/sqlserver; `x / NULLIF(y,0)` → `DIVIDE(x,y)` | |
| `a % b`, MOD | `MOD(a,b)` + sign warning | |
| `a \|\| b`, CONCAT | `a & b` (non-text `& ""`); NULL-propagating except CONCAT on postgres/redshift/sqlserver | |
| `IS [NOT] NULL` | `[NOT ]ISBLANK(x)` | |
| `IS [NOT] DISTINCT FROM` | explicit blank-aware equality | |
| `IN (literals)` | `x IN {…}` with a NOT ISBLANK guard; non-literal list → OR chain | |
| `BETWEEN` | `>= && <=` | |
| `LIKE` 'abc' / 'abc%' / '%abc' / '%abc%' | `=` or `EXACT`, `LEFT`, `RIGHT`, `CONTAINSSTRING[EXACT]` | `_` or escapes, or other shapes → gap; case-sensitive unless ILIKE or the dialect is not in CASE_SENSITIVE (snowflake, postgres, redshift, bigquery, databricks, oracle) |
| `CASE` | `IF(…)` for one WHEN, otherwise `SWITCH(TRUE(), …)`; simple CASE becomes `subject = value` | |
| `CAST` | text → `CONVERT(x, STRING)`; int → `INT(VALUE())` from text, `TRUNC` (sqlserver) or `ROUND(x,0)`; numeric → `VALUE`; DATE → `DATEVALUE` / `DATE(Y,M,D)`; TIMESTAMP → `CONVERT(x, DATETIME)`; BOOLEAN → `CONVERT(x, BOOLEAN)` | other types → gap |
| `COUNT(*)`, `COUNT(1)` | `COUNTROWS('home')` | needs a home table |
| `SUM/AVG/MIN/MAX/MEDIAN/STDDEV[_SAMP|_POP]/VARIANCE/VAR_SAMP/VAR_POP(x)` | `SUM('T'[c])` for a plain column, otherwise `SUMX('home', expr)` (AVERAGEX, MINX, MAXX, MEDIANX, STDEVX.S/P, VARX.S/P) | home = `pickHome` of the argument's tables; nested aggregate → gap; an aggregate in row mode → gap |
| `COUNT(x)` | `COUNTA(col)` / `COUNTX` | |
| `COUNT(DISTINCT x)`, COUNT_DISTINCT, COUNTD, APPROX_COUNT_DISTINCT | `DISTINCTCOUNTNOBLANK(col)` or `COUNTROWS(FILTER(DISTINCT(SELECTCOLUMNS(...)), NOT ISBLANK([v])))` | APPROX warns that the count becomes exact; `SUM/AVG(DISTINCT)` → gap |
| COALESCE/IFNULL/NVL/ISNULL | `COALESCE(…)` | ZEROIFNULL → `COALESCE(x,0)`; NULLIFZERO, NULLIF → `IF(...,BLANK(),x)`; DIV0 → `DIVIDE(a,b,0)`; DIV0NULL |
| IF/IFF/IIF | `IF(c, a[, b])` | |
| ABS SQRT EXP LN SIGN LOG10 POWER/POW | same | LOG(x): `LOG10` on postgres/redshift, otherwise `LN`; LOG(a,b) argument order depends on the dialect |
| ROUND, TRUNC(n), FLOOR, CEIL | `ROUND`, `TRUNC`, `ROUNDDOWN/ROUNDUP` with a negative-number correction | `TRUNC(d,'unit')` = date trunc |
| GREATEST/LEAST | nested `MAX/MIN` with blank guards | |
| UPPER LOWER TRIM LENGTH/LEN LEFT RIGHT SUBSTR/MID REPLACE | `UPPER` … `TRIM` (with a warning), `IF(ISBLANK,BLANK,LEN())`, `MID(x, s, n or LEN)`, `SUBSTITUTE` | TRIM(x, chars) → gap |
| CONTAINS / STARTSWITH / ENDSWITH | `CONTAINSSTRINGEXACT`, `EXACT(LEFT/RIGHT)` | |
| POSITION/STRPOS/CHARINDEX/INSTR | `FIND(needle, hay, 1, 0)` | |
| SPLIT_PART | `PATHITEM(SUBSTITUTE(x, d, "|"), n)` + warning | |
| CURRENT_DATE / TODAY | `TODAY()` | NOW / CURRENT_TIMESTAMP / GETDATE / SYSDATE → `NOW()` + time-zone warning |
| YEAR MONTH DAY QUARTER HOUR MINUTE SECOND, EXTRACT, DATE_PART | same DAX functions; WEEK → `WEEKNUM(d,21)` (warning); DOW → `WEEKDAY(d,1)-1` (snowflake/postgres/redshift/databricks) or `WEEKDAY(d,1)`; DOY → `DATEDIFF(...)+1` | |
| DATE_TRUNC (BigQuery argument order swapped) | YEAR → `DATE(Y,1,1)`, QUARTER, MONTH, WEEK (Monday, warning), DAY, HOUR, MINUTE | other units → gap |
| DATEDIFF / DATE_DIFF / TIMESTAMPDIFF | `DATEDIFF(a, b, UNIT)` (BigQuery swaps the arguments) | WEEK warns |
| DATEADD / DATE_ADD / TIMESTAMPADD / ADD_MONTHS | `d + n`, `d + 7*n`, `EDATE(d, n / 3n / 12n)`, `d + n/24` … | |
| TO_DATE / DATE | `DATE(y,m,d)` / `DATEVALUE` | a format argument → gap |
| TO_CHAR / TO_VARCHAR | `CONVERT(x, STRING)` | a format argument → gap |
| TO_NUMBER / TO_DECIMAL / TO_DOUBLE | `VALUE(x)` | |
| COUNTIF / SUMIF | gap: "write it as SUM(CASE WHEN …)" | |
| INTERVAL | gap | |
| any other function | gap `function F()` (unless `ctx.fns[F]` handles it) | |
Importance 90 %.

#### G12 `powerbi/sqlreport.mjs` (136 lines, 10 copies)
Helpers for SQL-first tools. `selectOutputColumns(sql)` l.9: output column names of the outermost SELECT (aliases, `AS`, quoted
names), or null for `SELECT *` or anything unknowable. `warehouseName(col, dialect)` l.69: unquoted names are upper-cased on
snowflake/oracle and lower-cased on postgres/redshift. `inferType(name, values)` l.76: from sample values (int64 / double / dateTime /
boolean / string), else from name heuristics (date-ish → dateTime; amount/count/… → double). `addQueryTable(kit, {name, conn,
sql, columns, description})` l.91: a table with `rel {kind:'sql', sql}`, i.e. a native query. `aggregateRows(rows, dims, measures)`
l.112: source-side parity aggregation (**dead here**). `aggKey(a)` l.133: source aggregation name → kit keyword. Importance 60 %
(hex/mode/streamlit/metabase).

#### G11 `powerbi/yaml.mjs` (230 lines, 13 copies)
Dependency-free YAML reader: `parseYaml(text)` l.7 (first document), `parseYamlAll(text)` l.9 (splits on `---`), stripComment 22,
`class Parser` 33 (block 38, seq 47, map 74, valueAfter 94, plainMulti 121 folds multi-line plain scalars, blockScalar 127 handles
`| |- > >-`), keyMatch 146, balanced 154, closedQuote 164, quoted 173, `scalar(s)` 182 (null/bool/number/string), `class Flow`
191 (flow `[..]` / `{..}`). No anchors, aliases or tags. Used by hex, looker (dashboards .lookml), omni and thoughtspot (TML).
Importance 60 %.

#### G13 `powerbi/zip.mjs` (48 lines, 2 copies: tableau/vendor/powerbi + compile/vendor/ata-powerbi)
`isZip(buf)`, `readZip(buf)` (central-directory walk, inflateRaw) and `workbookXmlFromBuffer(buf)` (a `.twbx` gives its inner
`.twb`; a plain `.twb` is decoded as is). Also used by `frontends/tableau-direct/index.mjs`. Importance 70 % (tableau).

### 3.3 Tool-specific vendor files

Each converter follows the same pattern: a `load<Tool>(inputs)` reader → a `<Tool>Converter` class that owns a `PbiKit` →
`build()` → `result(name)` (= `kit.result` + tool extras) → `convert<Tool>(inputs, opts)`, which returns
`{ ...result, input, conv }`. runner.mjs needs `files`, `measures`, `gaps`, `warnings` and `name`. index.mjs `columnSources` also
reads `input` and `conv`. Each converter sets `conv.pm = await import('./powerbi/mquery.mjs')` before `build()`.

---

#### 3.3.1 DOMO

##### `frontends/domo/vendor/domo.mjs` (408 lines, md5 da528746)
Purpose: Domo DataSets + Beast Modes + cards + pages → Power BI (`PbiKit('domo-to-powerbi')`). Importance 70 % for the Domo
fallback. **Also used by the direct reader:** `domo-direct/index.mjs` imports `loadDomo` and `domo-direct/beast.mjs` imports `rewriteBeast`.

| symbol | line | behaviour |
|---|---|---|
| `REF` | 14 | Beast Mode field reference `` `name` `` (passed to parseSql as a ref) |
| `CHART` | 15-21 | Domo chartType → kit kind: badge_singlevalue→card; badge_vert_bar / stackedbar / 100pct→column; badge_horiz_*→bar; badge_line / symbolline / curvedline→line; area / stackedarea→area; pie; donut; datagrid / table→table; pivot_table / heatmap_table→matrix; line_bar / vert_bar_line→combo; treemap; funnel; waterfall; scatter / bubble→scatter; gauge / filledgauge→gauge; map / us_map / world_map→filledMap |
| `AGG`, `LABEL`, `TYPE`, `GRAIN` | 22-30 | aggregation names (UNIQUE / COUNT_DISTINCT → countd); Domo types → TMSL; date grain → DAX truncation (DAY, WEEK (Sunday start `-WEEKDAY(c,1)+1`), MONTH, QUARTER, YEAR) |
| `readJson(f)` | 31 | JSON or null |
| `fromDefinition(d, id)` | 34-46 | raw `/api/content/v3` card (`definition.subscriptions.main`: columns, groupBy, filters, dateGrain, dateRangeFilter, limit; `big_number` summary; formulas; slicers) → a simplified card |
| `loadDomo(inputs)` (exported) | 48-86 | reads the top level of each folder, or the files given. By name: `cards.json` (array), `pages.json`, `beast-modes.json`, `datasets.json`, `dm-spec.json` (landed paths). By shape: `{definition}` (raw card) or a stacks page `{cards[], page/title, pageLayoutV4}` (card → DataSet, v4 layout). Then fills `card.datasetId` and the layout |
| `BEAST_AGG`, `rewriteBeast(sql)` (exported) | 88-124 | Domo-only syntax rewritten before parsing: `APPROXIMATE_COUNT_DISTINCT`→`APPROX_COUNT_DISTINCT`, `CURDATE()`→`CURRENT_DATE()`, `DATE_ADD/DATE_SUB(d, INTERVAL n UNIT)`→`DATEADD('UNIT', ±n, d)`, `AGG(inner FIXED (BY|ADD|REMOVE cols [FILTER NONE|ALLOW|DENY cols]))` → `DOMO_FIXED(inner, 'OUTER|MODE|FMODE|k', by..., filterCols...)` (at most 20 passes) |
| `MYSQL_FMT` | 125 | MySQL `%Y…` → .NET format tokens |
| `class DomoConverter` constructor | 128-137 | dialect defaults to **mysql**; `beast` Map by name |
| `datasetColumns(id)` | 141-158 | the schema from datasets.json; otherwise columns **inferred** from card / Beast Mode use (types guessed) plus a `connection` gap "no schema in the input" |
| `table(id)` | 160-191 | source mapping `sources[id] ‖ sources[ds.name] ‖ sources['*']`: `{csv|folder}` → textscan, `{class…}` → warehouse table (`table` / `schema` or the dm-spec landed path). Gaps: no landed table, no server (server set to `<server>`), "lives inside Domo — land it". M = partitionM + `Table.SelectColumns` |
| `ctx(t, mode)` | 193-249 | sqlexpr context with `resolve` (dataset column, then Beast Mode) and Domo functions (table below) |
| `beastFor(t, name, formulas)` | 252-278 | cached per table. Text containing SUM / AVG / COUNT / MIN / MAX / MEDIAN / APPROX… → `toDax(measure)` → `addMeasure({source: sql})`. Otherwise → `toDax(row)` → `addCalcColumn` (no source logged). A TranslationGap → `addPlaceholder` (BLANK + gap) |
| `measureOf(t, col, agg, alias, formulas)` | 280-289 | Beast Mode measure, otherwise `kit.aggMeasure` (`Sum of X`…) |
| `grainCol(t, col, grain)` | 291-298 | calculated column `<col> (Month)` = `IF(ISBLANK(c), BLANK(), <truncation>)` |
| `card(card, page, pos)` | 300-362 | image / document cards are skipped (warning); text → textbox; no definition or no DataSet → gap. Columns become measures (aggregation or mapping VALUE / Y, or an aggregate Beast Mode) or dims / series (mapping SERIES); a date grain becomes a grain column. dateRange other than ALL → gap. Filters IN / NOT_IN / EQUALS / NOT_EQUALS (NOT also drops blanks); other operators → gap. limit < 1000 → warning. Per-kind field mapping; summaryNumber → an extra card; slicers. Stores a parity check `{dataset, card, dims, measures, sql}` |
| `sqlFor(check, card)` | 364-373 | Domo-side parity SQL over the DataSet (`FROM table`), DATE_FORMAT for grains (**dead on this route**) |
| `build()` | 375-392 | pages from pages.json (or one `Cards` page); cards not on any page go to an `Other cards` page; grid placement |
| `result(name)` | 394-399 | kit.result with `{cards, dataSets, beastModes}`; attaches `v.domo` checks to the parity plan |
| `convertDomo(inputs, opts)` (exported) | 401-408 | `loadDomo` → converter → `name = opts.name ‖ first page title ‖ 'Domo Migration'` → `{...result, input, conv}` |

Beast Mode → DAX (Domo `fns` hooks on top of sqlexpr):
| Beast Mode | DAX |
|---|---|
| `DATEDIFF(a, b)` (2 args, MySQL) | `DATEDIFF(b, a, DAY)` |
| `DATE_FORMAT(d, '%Y-%m')` | `FORMAT(d, "yyyy-MM")` (tokens `%j %U %u %V %v %X %x %w %D %f %T` → gap; a non-literal format → gap) |
| `STR_TO_DATE(s, fmt)` | `DATEVALUE(s)` + locale warning |
| `WEEKDAY(d)` | `WEEKDAY(d, 3)` (0 = Monday) |
| `LAST_DAY(d)` | `EOMONTH(d, 0)` |
| `MONTHNAME(d)` / `DAYNAME(d)` | `FORMAT(d,"MMMM")` / `FORMAT(d,"dddd")` |
| `SUM(DISTINCT x)` / `AVG(DISTINCT x)` | `SUMX(DISTINCT(x), x)` / `AVERAGEX(DISTINCT(x), x)` |
| `FIXED (ADD cols)` under OUTER | `<OUTER>X(SUMMARIZE('T', cols), CALCULATE(inner))` |
| `FIXED (REMOVE cols)` | `CALCULATE(inner, REMOVEFILTERS(c)…)` |
| `FIXED (BY cols)` / `FIXED ()` | `CALCULATE(inner, ALLSELECTED('T') [or ALL('T') with FILTER NONE/ALLOW], VALUES(by)…, VALUES(allow) / REMOVEFILTERS(deny))` + approximation warning |
| everything else | sqlexpr rules (§3.2 G10), dialect mysql |

Outputs: `res` + `input` (cards, pages, beastModes, datasets, landed, …) + `conv` (`tables` Map id → `{id, table, cols, types}`,
`beast`). Dead code on this route: `sqlFor` and the parity checks (`v.domo`).

##### `frontends/domo/vendor/domo-api.mjs` (31 lines, md5 eb5303f3) — DEAD
Domo public API client: `auth()` l.7 (env `DOMO_ACCESS_TOKEN`, or OAuth client credentials `DOMO_CLIENT_ID` / `DOMO_CLIENT_SECRET`,
scope data), `call(method, p, body)` l.17, `dataset(id)` l.24 (`GET /v1/datasets/:id`), `querySql(id, sql)` l.27 (`POST
/v1/datasets/query/execute/:id` → rows keyed by column). Used by ATA's migrate / parity CLIs only. Nothing in compile imports it. 0 %.

---

#### 3.3.2 GOODDATA

##### `frontends/gooddata/vendor/gooddata.mjs` (417 lines, md5 bc16482e)
Purpose: GoodData Cloud / .CN declarative workspace (LDM + MAQL metrics + insights + dashboards) → Power BI
(`PbiKit('gooddata-to-powerbi')`, default dialect **snowflake**). Also used directly: `gooddata-direct/index.mjs` imports
`loadWorkspace`. Importance 70 %.

| symbol | line | behaviour |
|---|---|---|
| `TYPE` | 15 | STRING, INT, NUMERIC, DATE, TIMESTAMP(_TZ), BOOLEAN → TMSL |
| `GRAN` | 16-20 | date grain → calculated bucket column: day (`Date`), week (Sunday start), month (`Month/Year`), quarter (`Quarter/Year`), year (`YEAR()`, int64), monthOfYear, quarterOfYear, dayOfWeek |
| `VIS` | 21 | visualizationUrl → kind: bar, column, line, area, pie, donut, table, pivotTable→matrix, repeater→table, headline→card, scatter, bubble→scatter, treemap, … (a table with attributes on `columns` → matrix) |
| `AGGN` | 22 | aggregation names (unused helper map) |
| `topSplit(s, word)` | 26-37 | splits at a top-level keyword outside quotes and brackets |
| `maqlToSql(src)` (exported) | 38-67 | MAQL → SQL-expression text: strips `SELECT`, recurses into `(SELECT …)`, `… BY ALL a, b` → `__BYALL(expr, a, b)`, `WHERE cond` → `__WHERE(expr, cond)`, `IF c THEN` → `CASE WHEN c THEN`, drops `WITH PF` / `WITHOUT PF`, `"text"` → `'text'`. Gaps: `BY ALL OTHER`, `BY <attr>` (fixed grain: "rebuild with CALCULATE + ALLEXCEPT"), relative-date WHERE (`THIS`/`PREVIOUS`/`NEXT`) |
| `loadWorkspace(inputs)` (exported) | 70-83 | every `*.json` at the top level of the given folders / files: `ldm` or `logicalModel.ldm` (datasets, dateInstances); `analytics` or `analyticsModel.analytics` (metrics, visualizationObjects → insights, analyticalDashboards, filterContexts) |
| `class GdConverter` constructor | 86-99 | maps: tables, labels, facts, metrics, dates, checks |
| `build()` | 101-109 | datasets → references → metrics → dashboards. Without dashboards, insights go on an `Insights` page. No LDM → model gap |
| `dataset(d)` | 111-149 | `sources[dataSourceId] ‖ sources['*']`. No mapping → gap with an example `--sources`. Missing server → `<server>` placeholder. SQL dataset → `rel {kind:'sql'}`; otherwise table navigation from `dataSourceTableId.path`. Attributes and labels become columns (`labels` map); facts become double columns (suffix ` (fact)` when the name clashes with a metric title); reference source columns become hidden columns. aggregatedFacts → model gap; workspace data filters → **security** gap (blocker in the summary). M = partitionM + column selection |
| `references(d)` | 151-172 | dateInstance refs record date columns (type forced to dateTime). Dataset refs → `kit.addRelationship(from fk, to target grain column)`. Multivalue (many-to-many), composite, or missing target → model gap |
| `dateCol(id, home)` | 174-184 | `<dateInstance>.<grain>` → bucket calc column `<inst> - <label>` = `IF(ISBLANK(c), BLANK(), fx(c))` |
| `label(id, home)` | 186-192 | label / attribute / date-grain lookup, also with a trailing `.label` part |
| `ctx(home)` | 194-232 | sqlexpr context; refs `{metric/x}`, `{fact/x}`, `{attribute/x}`, `{label/x}`, `{dataset/x}`. `pickHome` = the many-most table. Hooks in the table below |
| `metric(id)` | 234-261 | recursive, cached. Home = table of the first fact / attribute ref (or of a referenced metric, or the first table). `parseSql(maqlToSql(maql), {refs:[/^\{([^}]+)\}/]})` → `toDax` → `addMeasure({source: maql, format: gdFormat})`; a TranslationGap → `addPlaceholder` |
| `measureItem(it, page, title)` | 263-281 | insight measure: a metric ref, or an ad-hoc aggregation of a fact / attribute (attribute count = `countd`) → `aggMeasure`. Measure-level filters → gap. arithmeticMeasure and PoP measures → TranslationGap → visual gap |
| `attrItem(it)` | 283-289 | attribute display form → column binding |
| `filterOf(f)` | 291-306 | positive / negative attribute filters (by value; by URI → gap), absoluteDateFilter → range; others → gap |
| `insight(page, id, pos, dashFilters, titleOverride)` | 308-334 | buckets measures / secondary / tertiary / size, view / attribute / trend / rows, stack / segment / columns → kit spec per kind. Dashboard filters go into `parityFilters` only. A headline's second measure is dropped (warning) |
| `dashboard(db)` | 336-397 | page per dashboard. Filter context: attribute filters → dropdown slicers (+ selected values as parity filters); relative date filters → slicer + relativeDate; absolute → range; other date filters → gap (no quarter relative unit). Layout sections on a 12-column grid (gridHeight × 18 px). Widgets: insight, richText → text, kpi → card (comparison → gap), visualizationSwitcher (first view; alternatives → gap), anything else → gap |
| `result(name)` | 399-404 | kit.result + `{datasets, metrics, insights}`; `v.gooddata` parity tag |
| `splitAnd`, `collectRefs`, `gdFormat` | 406-408 | AND split; ref collection; GoodData format → Power BI format (drops `[color]` sections and keeps the first `;` section) |
| `convertGoodData(inputs, opts)` (exported) | 410-417 | name = `opts.name ‖ first dashboard title ‖ 'GoodData Migration'` → `{...result, ws, conv}` (note: **`ws`, not `input`**) |

MAQL → DAX:
| MAQL | DAX |
|---|---|
| `SELECT SUM({fact/amount})` | `SUM('T'[amount])` (sqlexpr) |
| `SELECT COUNT({attribute/customer})` | `DISTINCTCOUNTNOBLANK(...)` (the COUNT hook forces distinct: GoodData COUNT counts distinct attribute values) |
| `… WHERE {label/region} = "West"` | `CALCULATE(core, KEEPFILTERS('T'[region] = "West"))`. Each AND part must use one attribute, otherwise gap. RELATED is stripped inside |
| `… BY ALL {attribute/x}` | `CALCULATE(core, REMOVEFILTERS('T'[x]))` |
| `{metric/other}` | `[Other]` (converted recursively) |
| `IF c THEN a ELSE b END` | `IF(...)` / `SWITCH(TRUE(), …)` (rewritten to CASE) |
| `RUNSUM`, `RANK`, `FORECAST`, `PERCENTILE` | gap (placeholder) |
| `BY <attr>`, `BY ALL OTHER`, `THIS/PREVIOUS` | gap |

Dead code here: `AGGN` and `v.gooddata` parity tags. GoodData has no `-api.mjs` vendored.
