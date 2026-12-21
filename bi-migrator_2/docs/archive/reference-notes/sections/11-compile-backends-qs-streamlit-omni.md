# 11 Compile backends: QuickSight, Streamlit, Omni

## Scope

All paths relative to R = `bi-migrator_1/`. Bytes/lines from `wc -c -l`.

| Path | Bytes | Lines | Kind | Status |
|---|---|---|---|---|
| `BIM_Agents/compile/backends/quicksight/build.mjs` | 87094 | 1122 | code | read fully |
| `BIM_Agents/compile/backends/quicksight/vendor/quicksight/qskit.mjs` | 51986 | 791 | code (vendored) | read fully |
| `BIM_Agents/compile/backends/quicksight/vendor/quicksight/qsdeploy.mjs` | 10567 | 158 | code (vendored) | read fully |
| `BIM_Agents/compile/backends/quicksight/vendor/powerbi/daxfmt.mjs` | 664 | 11 | code (vendored) | read fully |
| `BIM_Agents/compile/backends/streamlit/build.mjs` | 60986 | 947 | code | read fully |
| `BIM_Agents/compile/backends/streamlit/sql.mjs` | 16356 | 225 | code | read fully |
| `BIM_Agents/compile/backends/streamlit/vendor/ata-convert.mjs` | 508 | 13 | code (vendored shim) | read fully |
| `BIM_Agents/compile/backends/omni/build.mjs` | 49025 | 713 | code | read fully |
| `BIM_Agents/compile/backends/omni/sql.mjs` | 26064 | 427 | code | read fully |
| `BIM_Agents/compile/backends/omni/vendor/omni-model.mjs` | 44233 | 742 | code (vendored) | read fully |
| `BIM_Agents/compile/backends/omni/vendor/powerbi/calctable.mjs` | 5138 | 78 | code (vendored) | read fully |
| `BIM_Agents/compile/backends/omni/vendor/powerbi/daxfmt.mjs` | 664 | 11 | code (vendored) | byte-identical to the QS copy (documented once) |
| `BIM_Agents/compile/backends/omni/vendor/powerbi/daxparse.mjs` | 7078 | 146 | code (vendored) | read fully |
| `BIM_Agents/compile/backends/omni/vendor/powerbi/mparse.mjs` | 5554 | 110 | code (vendored) | read fully |

14 files.

### Byte-identical copies (md5sum)

| File (md5) | Identical copies elsewhere in R |
|---|---|
| `daxfmt.mjs` (`4b359c57…`) | `backends/{quicksight,omni,tableau}/vendor/powerbi/daxfmt.mjs`, `compile/vendor/ata-powerbi/daxfmt.mjs`, `compile/frontends/{domo,gooddata,hex,looker,metabase,microstrategy,mode,omni,qlik,quicksight,sisense,spotfire,streamlit,tableau,thoughtspot}/vendor/powerbi/daxfmt.mjs`, `read/read-powerbi/scripts/lib/powerbi/`, `read/read-tableau/scripts/lib/powerbi/`, `write/write-powerbi/scripts/lib/powerbi/`, `write/write-quicksight/scripts/lib/powerbi/` |
| `qskit.mjs` (`4a2be1fa…`) | `write/write-quicksight/scripts/lib/quicksight/qskit.mjs` |
| `qsdeploy.mjs` (`dae29b2c…`) | `write/write-quicksight/scripts/lib/quicksight/qsdeploy.mjs` |
| `calctable.mjs` (`03ccb65a…`) | `backends/tableau/vendor/powerbi/`, `compile/vendor/ata-powerbi/`, `read/read-powerbi/scripts/lib/powerbi/` |
| `daxparse.mjs` (`c949b921…`) | `backends/tableau/vendor/powerbi/`, `compile/vendor/ata-powerbi/`, `read/read-powerbi/scripts/lib/powerbi/`, and every `compile/frontends/*/vendor/powerbi/daxparse.mjs` except qlik/tableau |
| `mparse.mjs` (`35dd1c36…`) | `backends/tableau/vendor/powerbi/`, `compile/vendor/ata-powerbi/`, `read/read-powerbi/scripts/lib/powerbi/` |
| `omni-model.mjs` (`fc27c511…`) | none (unique) |
| `ata-convert.mjs` (`4a172a1d…`) | none (unique) |

Note: the build.mjs header comment says the write-quicksight copy of qskit "imports a ../powerbi/daxfmt.mjs that isn't there" — in this tree `write/write-quicksight/scripts/lib/powerbi/daxfmt.mjs` now exists (md5 matches), so that comment is stale.

## Overview

The three files `backends/{quicksight,streamlit,omni}/build.mjs` are **compiler backends**: pure, synchronous functions
that turn a neutral `bi-summary.json` (the compiler's tool-agnostic summary; formulas are in a SQL-like neutral
dialect with `${table.column}`, `${metric:Name}`, `${field:Name}`, `${param:Name}`, `${user:…}` references) into a
target project, plus a per-summary-item accounting list.

### Contract with `compile.mjs`

`BIM_Agents/compile/compile.mjs` lines 105-118:

```js
const be = (tool, fn) => () => import(`./backends/${tool}/build.mjs`).then((m) => m[fn]);
const BACKENDS = { powerbi: be('powerbi','summaryToPowerBi'), tableau: be('tableau','summaryToTableau'),
  quicksight: be('quicksight','summaryToQuickSight'), streamlit: be('streamlit','summaryToStreamlit'), omni: be('omni','summaryToOmni') };
```

Call site (`compile()` stage `write`/`all`, line 177): `const { res, items } = await timed('backend', () => backend(summary, { name, connections }));`
- `name = safeName(a.name || summary.source.object_name)`
- `connections = JSON.parse(a.connections).dataSources` (BI Migrator's `connections.json`, resolved at Pre-check) when `--connections` points to an existing file, else `undefined`. Shape used by these backends: `{ <summary data_source id>: { type, host, port, database, schema, warehouse, httpPath, path, complete } }`.
- Return contract (comment at compile.mjs 106-110):
  - `res = { name, files: { 'rel/path': content }, gaps: [{ kind, detail, table?, page?, title?, field? }], warnings: [], parityPlan: [], summary: { tables, measures, relationships, pages, visuals }, entry, label, nextSteps: [..], reportMd? }`
  - `items = [{ id, kind, status: built|adapted|placeholder|skipped, target_name, target_expression?, note? }]` — one per summary id.
- compile.mjs then writes, under `<run>/03-write-<to>/`: `build-plan.md` (buildPlanMd(summary, items, target)), deletes and recreates `build/` and writes every `res.files` entry into `build/<rel>`, `gaps.json` = `{gaps: res.gaps, warnings: res.warnings}`, `parity-plan.json` = `{model: res.name, visuals: res.parityPlan||[]}`, `migration-report.md` = `res.reportMd` or (non-powerbi) the stub `# Migration report: <label>\n\nSee write-report.md.\n`, `write-report.json` (from `writeReport(summary, items, res, summaryPath, target)`) and `write-report.md`; `report.write.entry = build/<res.entry>`.
- None of the three backends set `res.reportMd`, so **for QS/Streamlit/Omni migration-report.md is always the stub**; the human-facing write report comes from compile.mjs's generic `writeReport` (out of this slice) over `items`.
- `target = { key: a.to, label: res.label || a.to, nextSteps: res.nextSteps }`.

All three exported entry points are wrapped with `withSqlParams` (`compile/core/sqlparams.mjs`): before the backend runs,
`${param:X}` inside table SQL (`physical.sql`, `physical.load[].relation.sql`) is replaced by the parameter's default
literal (NULL + gap if none); one `{kind:'parameter', table, detail}` gap per bound table is appended to `res.gaps`.

| Backend | Export | Unbound fn | `res.label` | `res.entry` |
|---|---|---|---|---|
| QuickSight | `summaryToQuickSight` | `summaryToQuickSightUnbound(summary, { name, connections })` | `'Amazon QuickSight'` | `quicksight/analysis.json` |
| Streamlit | `summaryToStreamlit` | see Streamlit section | `'Streamlit'` | `app.py` (see below) |
| Omni | `summaryToOmni` | see Omni section | `'Omni'` | see below |

### Shared building blocks (outside this slice)

- `write/write-powerbi/scripts/lib/powerbi/sqlexpr.mjs` — `parseSql(text, { refs:[REF] })` → neutral AST; `refsOf(ast)` → ref nodes; `TranslationGap` (its own class, re-exported from its own daxfmt copy). AST node shapes used by every backend: `num{v}`, `str{v}`, `null`, `bool{v}`, `paren{a}`, `ref{name}`, `id{name}`, `un{op:'NOT'|'-',a}`, `bin{op,a,b}`, `isnull{a,not}`, `in{a,list,not}`, `between{a,lo,hi,not}`, `like{a,pat,not,ci}`, `case{subject?,whens:[[c,v]],else}`, `cast{a,type}`, `call{fn,args,star?,distinct?}`.
- `compile/core/validate.mjs` — `REF = /^\$\{([^}]+)\}/`.
- `compile/core/sqlparams.mjs` — `withSqlParams`.
- `compile/vendor/ata-powerbi/mparse.mjs` — `parseM` (QS backend imports this copy, not its own vendor).

