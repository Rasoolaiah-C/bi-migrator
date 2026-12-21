# P05 — BIM_Agents/compile: CLI, core, vendor, backends

Scope: `BIM_Agents/compile/compile.mjs`, `compile/README.md`, `compile/core/**` (8 files), `compile/vendor/**` (7 files),
`compile/backends/**` (25 files incl. vendor copies). Contracts consulted: `BIM_Agents/contracts/bi-summary.md`,
`neutral-formula.md`, `source-extract.md`, `write-report.md` (+ schemas). Callers checked: `server/bim/pipeline/compiled.py`,
`compile/tests/*`, `compile/frontends/*`.

All paths below are relative to `bi-migrator_1/BIM_Agents/compile/` unless stated otherwise. Line numbers are 1-based
from the files as read on 2026-12-14.

---

## 1. Overview of the compiler architecture

### 1.1 N+M design

```
 source export ──frontend──> bi-summary.json ──backend──> target project
  (17 tools)     lowering      (the contract)    builder     (5 targets)
                    │                ▲
                    └─ residue ──> fallback lane (cache → `claude -p`, answers must parse + resolve)
```

* **Frontends** (one per source tool, `frontends/<tool>/` and `frontends/<tool>-direct/`; not in this partition) read a
  tool's export and return `{ summary, residue }`. `summary` follows `contracts/bi-summary.md`; `residue` is the list of
  expressions the frontend could not lower (each one already present in the summary as an `unresolved` item + a gap).
* **The contract** is `bi-summary.json` (`summary_version: '1.0'`). Formulas inside it are in the *neutral formula
  language* (`contracts/neutral-formula.md`): ANSI-style SQL with `${Table.Column}`, `${metric:Name}`, `${param:Name}`,
  `${field:Name}` and `${user:email}` references.
* **Backends** (one per target, `backends/<target>/build.mjs`) read only the summary and produce target files.
  All share the contract (compile.mjs:236-241):
  `backend(summary, { name, connections }) -> { res, items }` where
  `res = { name, files: {'rel/path': content}, gaps: [{kind, detail, table?, page?, title?, field?}], warnings: [], parityPlan: [], summary: {tables, measures, relationships, pages, visuals}, entry, label, nextSteps, reportMd? }`
  and `items = [{ id, kind, status: built|adapted|placeholder|skipped, target_name, target_expression?, note? }]` — one per summary id.
* 17 sources (`FRONTENDS` keys ∪ `DIRECT` keys): qlik, powerbi, looker, tableau, thoughtspot, omni, mode, hex, metabase,
  streamlit, domo, quicksight, sisense, gooddata, microstrategy, spotfire, cognos. 5 targets (`BACKENDS`): powerbi,
  tableau, quicksight, streamlit, omni. 17×5 = 85 routes with 22 components instead of 85 converters (the README contrasts
  this with ATA's N×M per-pair plugins).
* Shared DAX lowering: every frontend that ends in a Power BI model (the Power BI source itself, and the ATA fallback route
  for 15 tools, `frontends/ata/runner.mjs`) uses `core/pbimodel.mjs` + `core/daxlower.mjs`, so "one DAX lowering serves 15 sources".

### 1.2 Stages (`compile()` in compile.mjs:126-198)

| Stage flag | What it does | Writes |
|---|---|---|
| `--stage summary` | frontend (direct reader, else ATA route) → `generated_by` stamp → fallback lane → `validateSummary` → render | `02-summary/bi-summary.json`, `02-summary/bi-summary.md`, `02-summary/review.md` (only if absent), optional `01-read/source-extract.json` + `01-read/read-notes.md` (`--write-extract`), `compile-report.json` |
| `--stage write` | review gate (approval regex on `02-summary/review.md`) → backend → write files | `03-write-<target>/build-plan.md`, `build/**` (wiped first), `gaps.json`, `parity-plan.json`, `migration-report.md`, `write-report.json`, `write-report.md`, `compile-report.json` |
| `--stage all` (default) | both, **no review gate** (draft); `report.write.draft = true` | all of the above |

### 1.3 Review gate

The compiler never writes an approval. `reviewMd()` writes `Status: **AWAITING REVIEW**` (render.mjs:38); BI Migrator's
`record_approval()` replaces that marker. `--stage write` (without `--skip-review-gate`) requires `02-summary/review.md` to
match (compile.mjs:169):

```js
/^\s*(?:[-*]\s*)?(?:\*\*)?(?:status|decision)(?:\*\*)?\s*:\s*(?:\*\*)?\s*approved\b/im
```

i.e. a line like `Status: approved`, `- **Decision**: **Approved**`, case-insensitive, multiline. Comment says it is the
same rule as `server/bim_mcp/verify/core.py APPROVED`. The gate is **not** applied for `--stage all` (draft).
`compiled.py build()` additionally checks `verify.summary_approved()` before running `--stage write`.

### 1.4 Fallback lane

`core/fallback.mjs#resolveResidue` is the **only** place a model is called. Residue items are hashed
(`sha1(JSON([kind, whitespace-normalised source_expression, bindable column refs]))`) into a content-addressed cache
`<cacheDir>/fallback-cache.json`, default `~/.bi-migrator/compile-cache/fallback-cache.json` (`os.homedir()`). Cache hits
are applied in every mode (even `--llm off`). With `--llm claude`, misses go to `claude -p` in batches of 8 (`BATCH`), 4
batches concurrently (`PARALLEL`), with a JSON schema for structured output; every answer is validated with the neutral
parser and reference universe before use; accepted answers become `confidence: 'interpreted'` and add `review_notes`.
Valid answers *and* `formula: null` verdicts are cached.

### 1.5 Where it is used

* `server/bim/pipeline/compiled.py` (`summarize()` / `build()`) runs
  `node compile.mjs --from <frontend> --to <target> --run <work_dir> ...` via `subprocess.run` (timeout 600 s, cwd = work dir).
  It passes: `--stage summary --app <source_dir> [--sources compile-sources.json] [--write-extract] [--data-folder <qvf data>] [--llm claude --claude-bin <bin> --model <model>]`,
  and `--stage write [--connections <work>/connections.json]`. It never passes `--reader`, `--name`, `--cache-dir`,
  `--skip-review-gate`, `--extract`. It reads `compile-report.json` (`summary.errors`, `fallback`, `reader.used`,
  `write.model`, `write.counts`, `timings_ms`), forwards stderr lines starting with `fallback:` to the UI, and checks
  `generated_by.tool == 'bim-compile'` (`built_by_compiler`) before taking the compiled write path.
  `ROUTES` = every source id in `FRONTEND_SOURCES` ("ql","pb","tb","lk","ts","om","md","hx","mb","st","do","qs","ss","gd","ms","sf","cg") × `BACKEND_TARGETS`.
  `BIM_COMPILE=0|false|off|no` disables it.
* Tests: `tests/compile.test.mjs` (Qlik end-to-end), `tests/backend-*.test.mjs`, `tests/core-sqlparams.test.mjs`,
  `tests/frontend*-*.test.mjs`; server side `server/tests/test_compiled.py`.

---

## 2. Tree with line counts

```
compile/
├── README.md                                   131
├── compile.mjs                                 217
├── core/
│   ├── neutral.mjs                             124
│   ├── validate.mjs                             69
│   ├── fallback.mjs                            153
│   ├── render.mjs                               67
│   ├── extract.mjs                              43
│   ├── sqlparams.mjs                            52
│   ├── daxlower.mjs                            809
│   └── pbimodel.mjs                            574
├── vendor/ata-powerbi/
│   ├── pbi-read.mjs                            306
│   ├── tmdl.mjs                                145
│   ├── mparse.mjs                              110
│   ├── daxparse.mjs                            146
│   ├── daxfmt.mjs                               11
│   ├── calctable.mjs                            78
│   └── zip.mjs                                  48
└── backends/
    ├── powerbi/build.mjs                       418
    ├── tableau/
    │   ├── build.mjs                           710
    │   ├── formula.mjs                         338
    │   └── vendor/
    │       ├── calc.mjs                        767
    │       ├── sheets.mjs                      429
    │       ├── tds.mjs                         316
    │       ├── xmlw.mjs                         36
    │       └── powerbi/{calctable 78, daxfmt 11, daxparse 146, mparse 110}
    ├── quicksight/
    │   ├── build.mjs                          1122
    │   └── vendor/
    │       ├── powerbi/daxfmt.mjs               11
    │       └── quicksight/{qskit 791, qsdeploy 158}
    ├── streamlit/
    │   ├── build.mjs                           947
    │   ├── sql.mjs                             225
    │   └── vendor/ata-convert.mjs               13
    └── omni/
        ├── build.mjs                           713
        ├── sql.mjs                             427
        └── vendor/
            ├── omni-model.mjs                  742
            └── powerbi/{calctable 78, daxfmt 11, daxparse 146, mparse 110}
TOTAL (this partition)                       11 936
```

### 2.1 Vendor copies — md5 identity

| md5 | Identical files |
|---|---|
| `03ccb65a…` | `vendor/ata-powerbi/calctable.mjs` = `backends/tableau/vendor/powerbi/calctable.mjs` = `backends/omni/vendor/powerbi/calctable.mjs` |
| `35dd1c36…` | `vendor/ata-powerbi/mparse.mjs` = `backends/tableau/vendor/powerbi/mparse.mjs` = `backends/omni/vendor/powerbi/mparse.mjs` |
| `c949b927…` | `vendor/ata-powerbi/daxparse.mjs` = `backends/tableau/vendor/powerbi/daxparse.mjs` = `backends/omni/vendor/powerbi/daxparse.mjs` |
| `4b359c57…` | `vendor/ata-powerbi/daxfmt.mjs` = `backends/tableau/vendor/powerbi/daxfmt.mjs` = `backends/omni/vendor/powerbi/daxfmt.mjs` = `backends/quicksight/vendor/powerbi/daxfmt.mjs` |
| unique | `pbi-read.mjs`, `tmdl.mjs`, `zip.mjs` (only in `vendor/ata-powerbi/`), `tableau/vendor/{calc,sheets,tds,xmlw}.mjs`, `quicksight/vendor/quicksight/{qskit,qsdeploy}.mjs`, `streamlit/vendor/ata-convert.mjs`, `omni/vendor/omni-model.mjs` |

So 4 distinct "powerbi lib" files exist in 4 places (10 redundant copies). Each says "Canonical copy: shared/lib/powerbi/".

---

## 3. File-by-file deep analysis

### 3.1 `README.md` (131 lines)

* Purpose: describes the compile hub ("Read → BI summary → Write, done by code"); run commands; output layout; layout
  table; ATA provenance; contract extensions; pipeline integration; "Not in this prototype".
* Run examples (README:19-29): `--from qlik --to powerbi --app <dir> --run <run>`, `--stage summary`, `--stage write`,
  `--llm claude --model sonnet` (cached in `~/.bi-migrator/compile-cache`).
* Options listed: `--sources sources.json` (Qlik connection → warehouse, same format as ATA `migrate.mjs`),
  `--data-folder`, `--name`, `--cache-dir`, `--skip-review-gate` (does not list `--reader`, `--write-extract`,
  `--connections`, `--claude-bin`, `--extract`).
* Contract extensions (README:86-104): neutral `PERCENTILE(x,p)`, `MONTHNAME_FULL(d)`, `DAYNAME_FULL(d)`,
  `LOOKUP(${Map.Value}, ${Map.Key}, key[, default])`, `MONTHNAME(d)`, `DAYNAME(d)`; `metrics[].filter_tables`;
  `tables[].physical.load[].kind` `power_query` / `dax_table`; calc field may reference a hidden `fixed`-grain metric;
  window `moving_average` with `frame`; `grain.keep_selections` (with `fixed`); `grain.aggregate` (with `include`);
  `metrics[].hidden` helper metrics `Name (part n)`; `calculated_fields[].sort_by`, `.hidden`; `tables[].physical.load`
  steps (warehouse / file / inline / unreadable, filter, unpivot); `filters[].values`, `.exclude`; `review_notes`.
* Pipeline table: summary falls back to the agent when route not covered / no export / reviewer free-text request /
  summary fails bim-verify; write falls back when the summary wasn't written by the compiler (`generated_by`).
* "Not in this prototype" (README:127-131): other sources/targets; `time_intelligence` in the Power BI backend;
  parameters/variables as what-if parameters; Section Access → RLS (blocker gap); QlikView `.prj`/map layers; LLM polishing.
  **Partly stale** — see §7 (Power BI backend *does* build time intelligence and what-if parameters).
* Importance: 60% (only documentation; but the authoritative description of the contract extensions).

### 3.2 `compile.mjs` (217 lines) — CLI + `compile()`

**Purpose.** Entry point for the server and humans. Picks the frontend (direct reader or ATA route), runs the fallback
lane, validates, renders, enforces the review gate, runs a backend, writes the run-folder layout and `compile-report.json`.

**Imports.** `node:fs`, `node:path`, `node:url#fileURLToPath`; `../write/write-powerbi/scripts/lib/powerbi/args.mjs#parseArgs`;
`../write/write-powerbi/scripts/lib/powerbi/kit.mjs#{safeName, migrationReportMd}`; `./core/validate.mjs#validateSummary`;
`./core/fallback.mjs#resolveResidue`; `./core/render.mjs#{summaryMd, reviewMd, buildPlanMd, writeReport, writeReportMd}`;
dynamic: `./frontends/<tool>/index.mjs`, `./frontends/<tool>-direct/index.mjs`, `./backends/<tool>/build.mjs`,
`./core/extract.mjs` (only with `--write-extract`).

**Constants / registries.**

* `AGENTS` (l.30) = `BIM_Agents/` (parent of compile/). Passed to fallback as `agentsDir` (to read `contracts/neutral-formula.md`).
* `fe(tool, fn)` (l.33) lazy importer → `import('./frontends/${tool}/index.mjs').then(m => m[fn])`.
* `FRONTENDS` (l.34-51) — the ATA/own-reader route, 16 keys:
  `qlik→qlikToSummary`, `powerbi→powerbiToSummary`, `looker→lookerToSummary`, `tableau→tableauToSummary`,
  `thoughtspot→thoughtspotToSummary`, `omni→omniToSummary`, `mode→modeToSummary`, `hex→hexToSummary`,
  `metabase→metabaseToSummary`, `streamlit→streamlitToSummary`, `domo→domoToSummary`, `quicksight→quicksightToSummary`,
  `sisense→sisenseToSummary`, `gooddata→gooddataToSummary`, `microstrategy→microstrategyToSummary`, `spotfire→spotfireToSummary`.
* `DIRECT` (l.56-73) — 15 direct readers `{dir, fn}`: tableau-direct/`tableauDirectToSummary`, looker-direct,
  thoughtspot-direct, quicksight-direct, omni-direct, mode-direct, hex-direct, metabase-direct, streamlit-direct,
  domo-direct, sisense-direct, gooddata-direct, microstrategy-direct, spotfire-direct, cognos-direct/`cognosDirectToSummary`
  (Cognos has *only* a direct reader). Qlik and powerbi are not in `DIRECT` (their own readers are in `FRONTENDS`).
* `export FRONTEND_TOOLS` (l.75) = union of keys (17).
* `HERE` (l.76) = compile dir. `export hasDirect(tool)` (l.77) = `!!DIRECT[tool] && exists(frontends/<dir>/index.mjs)`.
* `be(tool, fn)` (l.111) lazy backend importer. `BACKENDS` (l.112-118): `powerbi→summaryToPowerBi`,
  `tableau→summaryToTableau`, `quicksight→summaryToQuickSight`, `streamlit→summaryToStreamlit`, `omni→summaryToOmni`.
  `export BACKEND_TOOLS` (l.119).
* Module state `timings` (l.121) — **module-level object**, accumulates across calls in one process (see §7).
* `timed(label, fn)` (l.122) — `performance.now()` around `fn`, stores rounded ms in `timings[label]` (in `finally`, so
  also on throw).
* `writeJson(p,o)` (l.123) — mkdir -p + `JSON.stringify(o, null, 2) + '\n'`. `writeText(p,s)` (l.124).

**`async function readSource(a, opts, report)` (l.79-104)** — reader selection:

1. `app = path.resolve(a.app)`; `mode = a.reader || 'auto'`.
2. `viaAta(why)`: if `!FRONTENDS[a.from]` throw (`the direct X reader failed: why` or `no reader for 'X'`); else call the
   ATA/own frontend `(app, opts)`; set `report.reader = { used: 'ata', direct_failed?: why }`.
3. If `mode === 'ata'` or no direct reader on disk → if `mode === 'direct'` throw `no direct reader for 'X'`, else `viaAta()`.
   (Note: for qlik/powerbi, `report.reader.used` is reported as `'ata'` even though they are the compiler's own readers.)
4. Else try direct: import, call `fn(app, opts)`, run `validateSummary(res.summary)`; if not ok throw
   `summary checks failed: <first 3 errors>`; set `report.reader = { used: 'direct' }`.
5. On any exception: if `mode === 'direct'` rethrow; else `console.error('fallback: the direct X reader failed (...300 chars); using the ATA route')`
   and `viaAta(message.slice(0,500))`. Note this stderr line starts with `fallback:` so compiled.py shows it in the UI.
   Note: the direct reader's residue is validated *before* the fallback lane runs (a direct summary failing checks →
   ATA route even though the LLM lane could have fixed it).

**`export async function compile(a)` (l.126-198).** `a` is the parsed-args object.

* `run = resolve(a.run)`, `stage = a.stage || 'all'`, `summaryPath = run/02-summary/bi-summary.json`,
  `report = { route: '<from> -> bi-summary -> <to>', stage, started: ISO }`.
* Summary stage (`summary`|`all`):
  1. throw `no compiler frontend for 'X' (have: ...)` if neither FRONTENDS nor hasDirect.
  2. `sources` = JSON of `--sources` file (else undefined).
  3. `exPath = a.extract || run/01-read/source-extract.json` (undocumented `--extract` flag); `extract` = parsed if exists.
  4. `feOpts = { sources, dataFolder: a['data-folder'], name: a.name, extract }`.
  5. `fe = await timed('frontend', readSource(...))`; `summary = fe.summary`.
  6. stamps `summary.generated_by = { tool: 'bim-compile', route: '<from>-><to>', at: ISO }` (the marker compiled.py checks).
  7. `report.fallback = await timed('fallback', resolveResidue(summary, fe.residue, { mode: a.llm || 'off', model: a.model || 'sonnet', claude: a['claude-bin'] || 'claude', cacheDir: a['cache-dir'], agentsDir: AGENTS, log: console.error }))`.
     **Edge:** if a frontend returns no `residue`, `residue.length` throws (all frontends return an array).
  8. `check = timed('validate', validateSummary(summary))`.
  9. `timed('render-summary')`: write bi-summary.json, bi-summary.md (`summaryMd(summary, check)`), review.md only if
     missing (`reviewMd(summary)`) — so an existing approval is never overwritten.
  10. `report.summary = { path, ok, errors, warnings, counts }`.
  11. If `!check.ok`: `status='summary_checks_failed'`, `finish()`, return `{ code: 4 }` (the summary files are still written).
  12. If `--write-extract` and no extract existed: `summaryToExtract(summary, { reader: 'bim-compile (<from> frontend)' })`;
      writes `exPath` and `01-read/read-notes.md`; `report.extract = { path, tables, calculations }`.
* Write stage (`write`|`all`):
  1. `summary ||= JSON.parse(read(summaryPath))` (throws ENOENT if absent → exit 1).
  2. Review gate (only when `stage === 'write'` and no `--skip-review-gate`); throws
     `02-summary/review.md records no approval; approve the summary first (or pass --skip-review-gate for a draft)`.
  3. throw `no compiler backend for 'X' (have: ...)` if unknown `--to`.
  4. `name = safeName(a.name || summary.source.object_name)` (kit.mjs).
  5. `connections = JSON(a.connections).dataSources` if the file exists (else undefined; a missing file is silently ignored).
  6. `{res, items} = await timed('backend', backend(summary, {name, connections}))`.
  7. `out = run/03-write-<to>`; `target = { key: a.to, label: res.label || a.to, nextSteps: res.nextSteps }`.
  8. `timed('write-files')`: `build-plan.md` (`buildPlanMd`); `rmSync(out/build, recursive, force)`; each `res.files`
     entry → `out/build/<rel>`; `gaps.json` = `{gaps: res.gaps, warnings: res.warnings}`; `parity-plan.json` =
     `{model: res.name, visuals: res.parityPlan || []}`; `migration-report.md` = `res.reportMd` ||
     (powerbi: `migrationReportMd(res, {tool:'BI summary', source: summaryPath})`) || a 3-line stub pointing at
     write-report.md; `write-report.json` (`writeReport(...)`), `write-report.md` (`writeReportMd`).
     `report.write = { target, entry: out/build/<res.entry || name.pbip>, pbip?: entry (powerbi only), counts: wr.counts, model: res.summary, draft: stage==='all' }`.
* `report.status = 'ok'`, `finish()`, return `{ code: 0, report }`.

**`function finish(run, report)` (l.200-203)** — `timings_ms = {...timings, total: sum}`; writes `run/compile-report.json`.

**CLI main (l.205-217).** `isMain` = argv[1] resolves to this file. `parseArgs` (write-powerbi args.mjs): `--key value`
pairs; a flag followed by nothing or another `--x` becomes `true`; non-flags go to `a._`. Usage error (exit **2**) when
`--help`, or missing `--from`, `--to`, `--run`, or (stage ≠ write and no `--app`). On success prints JSON
`{status, timings_ms, summary: {ok, counts, errors[0..10]}, fallback, write}` to stdout and exits with `code` (0 or 4).
Uncaught error → `error: <stack>` on stderr, exit **1**. The header comment documents `Exit: 0 ok · 1 error · 2 usage · 4 summary checks failed`.

**All CLI flags** (read from `a[...]`):

| Flag | Default | Used at | Effect |
|---|---|---|---|
| `--from <tool>` | required | l.80,134 | source key (FRONTENDS/DIRECT) |
| `--to <target>` | required | l.172 | backend key |
| `--app <dir>` | required unless `--stage write` | l.80 | export / upload folder for the frontend |
| `--run <dir>` | required | l.127 | run folder |
| `--stage summary\|write\|all` | `all` | l.128 | stages |
| `--reader auto\|direct\|ata` | `auto` | l.81 | reader selection (not in README Options; only in usage) |
| `--sources <file>` | none | l.135 | Qlik connection → warehouse map (also used by ATA route frontends) |
| `--data-folder <path>` | none | l.139 | frontend option `dataFolder` |
| `--name <name>` | `summary.source.object_name` | l.139,174 | forced object name (frontend) and project name (backend, through `safeName`) |
| `--extract <file>` | `<run>/01-read/source-extract.json` | l.137 | undocumented; extract to reconcile / write |
| `--write-extract` | off | l.155 | write `01-read/source-extract.json` + `read-notes.md` when absent |
| `--connections <file>` | none | l.176 | BI Migrator `connections.json` → `.dataSources` |
| `--llm off\|claude` | `off` | l.144 | fallback lane mode |
| `--model <m>` | `sonnet` | l.144 | `claude --model` |
| `--claude-bin <exe>` | `claude` | l.144 | path of the claude CLI (passed by compiled.py; not in usage text) |
| `--cache-dir <dir>` | `~/.bi-migrator/compile-cache` | l.144 | fallback cache dir |
| `--skip-review-gate` | off | l.166 | write without approval |
| `--help` | | l.208 | usage, exit 2 |

**Reverse deps.** `server/bim/pipeline/compiled.py` (subprocess), `tests/compile.test.mjs` and `tests/frontends.test.mjs`
(import `compile`, `FRONTEND_TOOLS`, `BACKEND_TOOLS`, `hasDirect` — exports used by tests). Importance: **100%**.

### 3.3 `core/neutral.mjs` (124 lines) — neutral AST, renderer, English

**Purpose.** The AST every frontend lowers to; renders to the textual neutral formula that `write-powerbi/.../sqlexpr.mjs#parseSql`
parses back. Fully parenthesised rendering guarantees round-trip.

**Exports.**

* `class Residue extends Error` (l.12-15) — `name = 'Residue'`. Thrown by lowering code for "no faithful equivalent"; callers
  turn it into an `unresolved` item + gap + residue entry.
* `N` (l.17-32) node constructors (AST node types):

| Constructor | Node | Render (l.36-54) |
|---|---|---|
| `N.num(v)` | `{t:'num', v:Number(v)}` | `String(v)`; non-finite → `NULL` |
| `N.str(v)` | `{t:'str', v}` | `'...'` with `'` doubled (`q`) |
| `N.null()` | `{t:'null'}` | `NULL` |
| `N.bool(v)` | `{t:'bool', v}` | `TRUE` / `FALSE` |
| `N.ref(name)` | `{t:'ref', name}` | `${name}` |
| `N.bin(op,l,r)` | `{t:'bin', op, l, r}` | `(l op r)` |
| `N.not(e)` | `{t:'not', e}` | `(NOT e)` |
| `N.neg(e)` | `{t:'neg', e}` | `(-e)` |
| `N.call(fn,args,extra)` | `{t:'call', fn, args, ...extra}` (extra e.g. `distinct:true`) | `FN(DISTINCT? a, b)` |
| `N.case(whens, else, subject)` | `{t:'case', whens:[[c,v]], else, subject}` | `CASE [subject] WHEN c THEN v ... [ELSE e] END` |
| `N.in(e, list, not)` | `{t:'in', e, list, not}` | `(e [NOT] IN (a, b))` |
| `N.like(e, pat, not)` | `{t:'like', ...}` | `(e [NOT] LIKE pat)` |
| `N.isnull(e, not)` | `{t:'isnull', e, not}` | `(e IS [NOT] NULL)` |
| `N.cast(e, type)` | `{t:'cast', e, type}` | `CAST(e AS type)` |

  Unknown node → `throw Error('neutral render: unknown node X')`.
* `render(n)` (l.36). `tidy(s)` (l.57) strips one redundant outer `( … )` if the inside is balanced (display only).
  `balanced(s)` internal.
* `walkN(n, fn)` (l.60-67) — pre-order walk over node objects and arrays (incl. `whens` pairs: arrays of arrays).
* `refsIn(n)` (l.69) — unique `ref` names in a tree.
* `pretty(name)` (l.74-78) — display name: drop prefix up to last `.`, `_`/`-` → space, split camelCase, `id|ytd|mtd|qtd|kpi|sku|ly|py` upper-cased,
  ALL-CAPS words → Capitalised (e.g. `SALES_AMOUNT → Sales Amount`, `CUSTOMER_ID → Customer ID`).
* `refWords` (internal, l.80) — `metric:X → "X"`, `field:X → pretty(X)`, `T.C → pretty(C)`.
* `AGG_EN` (l.81): SUM total, AVG average, MIN lowest, MAX highest, COUNT number of, COUNT_DISTINCT number of distinct,
  MEDIAN median, STDDEV standard deviation of. `OP_EN` (l.82): `+ plus, - minus, * times, / divided by, = is, <> is not,
  < is below, <= is at most, > is above, >= is at least, AND and, OR or, || followed by`.
* `english(n)` (l.84-108) — English template per node: num → digits; str → `"v"`; null → `nothing`; ref → refWords; bin →
  `l <op words> r`; not → `not (…)`; neg → `minus …`; in → `x is one of a, b` / `is not`; like → `matches` / `doesn't match`;
  isnull → `is empty` / `is not empty`; cast → inner; case with one WHEN → `v when c[, otherwise e]`, else
  `a choice between N values depending on <subject or first condition>`; call: `COUNT(1)` → `number of rows`, AGG_EN
  prefix, `COALESCE(a,b)` → `a (or b when empty)`, else `fn(args)` lowercase.
* `structureEnglish({filters, grain, window}, filterAsts)` (l.110-124) — clause list joined by `, `:
  `only where …` (from ASTs or raw filter text), `ignoring all selections` (`*`) / `ignoring selections on …`,
  fixed+keep_selections → `per X only, whatever else the chart is split by` or `for everything selected, whatever the chart is split by`,
  fixed → `per X, whatever the view shows`, include → `worked out per X, then averaged|the highest taken|the lowest taken|added up`,
  window → `as a running total along X` / `as a rank across X` / `for the previous|next [Nth] X` (lookup), other types → the type name
  (so `moving_average`, `dense_rank` etc. print raw).

**Neutral function universe** (as used across this partition; the textual grammar is defined in `contracts/neutral-formula.md` and parsed by
`write-powerbi/.../sqlexpr.mjs#parseSql`): aggregates `SUM AVG MIN MAX COUNT COUNT_DISTINCT (also COUNT(DISTINCT x)) MEDIAN STDDEV STDDEV_POP VARIANCE VAR_POP PERCENTILE(x,p)`;
scalar `COALESCE ABS SQRT EXP LN LOG(base,x) LOG10 SIGN POWER ROUND(x,d) TRUNC CEIL FLOOR MOD GREATEST LEAST UPPER LOWER TRIM LENGTH LEFT RIGHT SUBSTR REPLACE CONTAINS STARTSWITH POSITION SPLIT_PART`;
date `CURRENT_DATE CURRENT_TIMESTAMP YEAR QUARTER MONTH DAY HOUR MINUTE SECOND WEEK DAYOFWEEK (0=Sunday) DATE(y,m,d) DATE_TRUNC('unit', d) DATEADD('unit', n, d) DATEDIFF('unit', a, b)`;
extensions `LOOKUP MONTHNAME DAYNAME MONTHNAME_FULL DAYNAME_FULL`; operators `+ - * / || = <> < <= > >= AND OR NOT IN LIKE IS [NOT] NULL CASE CAST(x AS TEXT|NUMBER|INTEGER|DATE|TIMESTAMP|BOOLEAN)`.
Divide is "divide-by-zero safe" (NULL) per daxlower notes.

**Reverse deps.** daxlower, pbimodel, all frontends (Qlik `lower.mjs`, direct readers). Importance: **95%**. No dead code
(`N.like` is unused inside this partition but used by frontends).

### 3.4 `core/validate.mjs` (69 lines) — summary checks

**Imports.** `parseSql, refsOf` from `../../write/write-powerbi/scripts/lib/powerbi/sqlexpr.mjs`.

**Exports.**

* `REF = /^\$\{([^}]+)\}/` (l.7) — the reference token pattern given to `parseSql({refs:[REF]})`; reused by every backend.
* `REQUIRED` (internal, l.8): `summary_version, source, purpose, data_sources, tables, relationships, calculated_fields, metrics, pages, parity_checks, gaps`
  (note: `filters`, `parameters`, `security`, `interactions`, `open_questions` optional).
* `refUniverse(s)` (l.10-15) → `{ columns: Set('T.C' for table columns ∪ calculated fields), metrics: Set(names), params: Set(names) }`.
  **Edge:** throws if `tables`/`calculated_fields`/`metrics` is missing (before the REQUIRED errors can be reported).
* `refOk(name, u)` (l.17-22): `metric:X` ∈ metrics; `param:X` ∈ params; `field:X` → any column ending in `.X`; else exact `T.C`.
  **Note:** `user:email` (emitted by daxlower for `USERPRINCIPALNAME()`) is *not* accepted → treated as unknown column
  (fine for `security[].rule`, which is not validated; would fail if it appeared in a metric/field formula).
* `checkFormula(text, u)` (l.25-31) → `null` or problem string: `does not parse: <msg>`; `uses a bare identifier instead of a ${...} reference`
  (any non-`ref` entry from `refsOf`); `unknown reference(s): a, b`. Called with a 3rd arg `mode` by fallback.mjs — ignored.
* `validateSummary(s)` (l.33-69) → `{ ok, errors, warnings, counts }`. Checks, in order:
  1. every REQUIRED key present → `missing section K`;
  2. per metric: `formula` parses/resolves (`metric N: …`); each `filters[]` (`metric N filter: …`); every
     `grain.dimensions`, `window.order_by`, `grain.ignore_filters_on` (except `*`) resolves (`metric N: unknown dimension D`);
     `!formula` and no gap whose `item` is the metric `id` or `name` → `metric N is unresolved with no gap`;
  3. per calculated field: formula parses/resolves (`field T.N: …`), or unresolved with gap (`field T.N is unresolved with no gap`);
  4. per relationship: every end (`from`/`to` string or list) resolves (`relationship A -> B: unknown X`); list lengths equal;
  5. per page visual: every ref in every `fields` role resolves (`visual V role: unknown R`); `position.col + width > 12` → **warning** `overflows the 12-column grid`;
  6. per filter: `field` resolves (`filter F: unknown X`) — the filter `condition` text is **not** parsed;
  7. per parity check: `metric` ∈ metrics (`parity P: unknown metric M`).
  Not checked: `window.partition_by`, `time_intelligence.date`, `sort_by`, `security[].rule`, `parameters`, `filter_tables`,
  duplicate ids/names, `top_n`, `sort[].by`.
  `counts`: tables, relationships, calculated_fields, metrics, helper_metrics (`hidden`), exact, interpreted, unresolved
  (metrics + calc fields by `confidence`), pages, visuals, parity_checks, gaps.

**Reverse deps.** compile.mjs (validate, direct-reader acceptance), fallback.mjs, all 5 backends (`REF`), tests. Importance **95%**.

### 3.5 `core/fallback.mjs` (153 lines) — the only model call

**Imports.** `node:fs`, `node:os`, `node:path`, `node:child_process#spawn`, `node:crypto#createHash`, `./validate.mjs#{checkFormula, refUniverse}`.

**Constants.** `BATCH = 8` items per call; `PARALLEL = 4` concurrent calls; `SCHEMA` (l.22-28):
```json
{ "type":"object", "required":["items"], "properties": { "items": { "type":"array", "items": { "type":"object",
  "required":["id","formula"], "properties": { "id":{"type":"string"}, "formula":{"type":["string","null"]},
  "english":{"type":"string"}, "filters":{"type":"array","items":{"type":"string"}}, "grain":{"type":"object"},
  "window":{"type":"object"}, "reason":{"type":"string"} } } } } }
```

**`export async function resolveResidue(summary, residue, { mode='off', cacheDir, model='sonnet', agentsDir, claude='claude', log })` (l.30-71).**
1. `stats = { items, cacheHits, modelResolved, rejected, unresolved, calls, costUsd }`; return immediately if no residue.
2. Cache file `<cacheDir || ~/.bi-migrator/compile-cache>/fallback-cache.json`; read (errors → `{}`).
3. `universe = refUniverse(summary)`. `keyOf(r) = sha1(JSON.stringify([r.kind, String(r.source_expression) whitespace-collapsed+trimmed, bindable(r, universe)]))` hex.
4. Each residue: cache hit → `cacheHits++` and `apply(..., 'cache')`; else `pending`.
   Note: a cached `formula:null` verdict counts as a cache hit but `apply` returns false (stays unresolved).
5. If `mode === 'claude'` and pending: `rules = readRules(agentsDir)` (= `BIM_Agents/contracts/neutral-formula.md`, or `''`);
   chunks of 8; for each batch `callClaude(claude, model, prompt(...), SCHEMA)` → `calls++`, `costUsd += cost`, log
   `fallback: N item(s) in X.Ys`; for each answer whose `id` matches a batch item, `apply(..., 'model')`; cache it when
   applied **or** `formula === null` (`{...ans, id: undefined, at: ISO, model}`). Batch errors → log `fallback: batch failed: <msg>` (never throws).
   Batches run in groups of 4 with `Promise.all`. Cache written (`JSON.stringify(cache, null, 1)`) only in claude mode.
6. `stats.unresolved` = residue items whose summary item is still `confidence: 'unresolved'`.

**`apply(summary, r, ans, universe, stats, via)` (l.74-92).** Returns false on null/undefined formula or item not found.
Validates `checkFormula(ans.formula)` and every `ans.filters[]`; on any problem `rejected++` and push review note
`fallback answer for <name> rejected: <problem>`. Otherwise patches the item: `formula`, `filters` (if any), `grain`/`window`
(metrics only; **not validated**), `english` (answer or kept), `confidence: 'interpreted'`, `notes: 'formula proposed by the fallback lane (<via>); original could not be lowered automatically: <reason>'`;
removes gaps whose `item === r.id` (gaps keyed by name are left); pushes review note
`Metric|Field "<name>": formula from the fallback lane (<via>) — check it at review.`; `modelResolved++` only for `via==='model'`.
Note: a cached answer is re-validated against the *current* summary's universe (safe).

**Internals.** `findItem` (metric by id in `metrics`, else calculated field by id). `bindable(r, universe)` — sorted
column refs whose column part (upper-cased) appears as a substring in the upper-cased source expression (cheap; short
column names like `ID` match many expressions → cache key includes many refs). `readRules`. `prompt(summary, items, rules)` —
lines: `Translate each <tool> expression below into the neutral formula language. Reply with one entry per id.`; rules
paragraph ("use ${Table.Column} / ${metric:Name} references exactly as listed; put metric filters, grain and windows in their
structured fields…; set "formula": null with a short "reason" when there is no faithful translation. Never approximate.");
`## Neutral formula language` + the contract; `## Columns` (`- T: c (type), …`); `## Calculated fields` (resolved ones);
`## Metrics` (resolved ones, `- metric:Name`); `## Items` JSON of `{id, kind, name, table, expression, why_not_automatic, chart_dimensions: r.chart?.dims}`.
`resolveExe(exe)` — on win32 without extension, searches PATH for `<exe>.exe` (the npm `claude.cmd` shim would need a shell).

**`callClaude(exe, model, input, schema)` (l.131-153)** — exact argv:
```
claude -p --output-format json --model <model> --tools "" --strict-mcp-config --mcp-config {"mcpServers":{}} --json-schema <JSON schema>
```
`spawn(..., { shell: false, windowsHide: true })` (no shell, so the schema arg isn't re-quoted by cmd.exe); prompt on
**stdin**; 240 000 ms timeout → kill + reject `timed out`. On close: parse stdout JSON; `is_error` → reject with
`result`; `structured_output` or the first `{…}` in `result`; resolve `{ obj, cost: total_cost_usd }`. Parse failure →
reject with stderr/stdout (300 chars).

Importance **70%** (default `--llm off`; BI Migrator passes `--llm claude` when the agent is Claude). Reverse deps: compile.mjs.

### 3.6 `core/render.mjs` (67 lines) — generated Markdown / report JSON

Helpers `esc` (pipes escaped, newlines → space), `code` (backticked). Constants `PBI = {key:'powerbi', label:'Power BI'}`,
`PBI_NEXT` (3 next steps: open `build/<name>.pbip`, set credentials + Refresh; fix every placeholder (BLANK() measures keep
the source expression in their description); run parity).

| Function | Output | Content |
|---|---|---|
| `summaryMd(s, check)` (l.7-34) | `02-summary/bi-summary.md` | `# BI summary: <object>`; source line (tool, type, "generated by the compiler", count of items with notes matching `/fallback lane/` → "(N item(s) from the fallback lane — check them)" else "(no model call)", "checks passed" or "**N check error(s)**"); `## Purpose`; `## At a glance` table of `check.counts`; `## Tables` (name, hidden, english, #columns); `## Relationships` (english, inactive); `## Metrics` table (name, `(helper)`, english, formula + filters/grain/window JSON, confidence + notes); `## Calculated fields`; `## Pages` (`### page`, english, bullet per visual); `## Gaps` (item, english, severity) or None.; `## Open questions` (`**(blocking)**`); `## Review notes (converted; confirm with parity)`; `## Check errors` when failed |
| `reviewMd(s)` (l.36-39) | `02-summary/review.md` | `# Review: <object>`, `Status: **AWAITING REVIEW**`, "A person approves this summary in BI Migrator (Pre-check). Agents and the compiler never write approvals." |
| `buildPlanMd(s, items, target=PBI)` (l.44-50) | `03-write-<t>/build-plan.md` | `# Build plan: <object> → <label>`, "Generated from bi-summary.json by compile/backends/<key> (not written by an agent)."; table Summary id / Kind / Target / Status / Expression (truncated to 157 chars + `…`) + note; `## Blockers` = summary gaps with `severity==='blocker'` |
| `writeReport(s, items, res, summaryPath, target=PBI)` (l.52-60) | `write-report.json` | `{ target, summary, published: null, counts: {status: n}, items, parity: [{id, status:'not_run', expected, actual:null, diff:null, note}], gaps: res.gaps → {item: [table,page,title,field].join(' / ') or kind, english: detail, severity: kind==='visual' ? 'cosmetic' : 'degraded'}, next_steps: target.nextSteps || PBI_NEXT (powerbi) || generic 2 steps }` |
| `writeReportMd(r, target)` (l.62-67) | `write-report.md` | `# Write report: <label>`, status counts, item table, `## Gaps found while building`, `## Next steps` numbered |

Note: write-report gap severities are only `cosmetic`/`degraded` (never `blocker`, even for a skipped RLS role).
Importance **80%**.

### 3.7 `core/extract.mjs` (43 lines) — `01-read/source-extract.json` from a summary

`export summaryToExtract(s, { reader='bim-compile' })` (l.7-39) → `{ extract, notes }`.
Extract (`extract_version: '1.0'`, see `contracts/source-extract.md`):
* `source`: tool, object_type (default `report`), object_name, `extracted_at` ISO, reader.
* `connections`: per data source `{id, type || 'unknown', database?, schema?}`.
* `tables`: `{ id: source_ref || name, name, connection: data_source?, physical: only string `database|schema|table|sql`, columns: {name, source_name: physical_name?, type, hidden?} }`.
* `relationships`: `{from, to, cardinality, active}`.
* `calculations`: metrics (excluding hidden `… (part N)` helpers — filter `!/ \(part \d+\)$/.test(name) || !hidden`) as `kind:'measure'` + calc fields as `kind:'row'`; `calc(x, kind)` = `{id: source_ref || id, name, table?, kind, expression: source_expression || formula || '', language: source_language || 'neutral', format?}`; **de-duplicated by id** (so implicit-aggregation metrics sharing a source_ref, and derived hidden row fields sharing their parent's source_ref, collapse to the first).
* `parameters` `{id, name}`, `filters` `{id, scope}`, `pages` `{id, name, visuals: {id, title, native_type: kind}}`, `security` `{english, expression?}`,
  `unsupported` = non-cosmetic gaps `{item, reason}`.
`notes` = `read-notes.md` text (counts of tables, calculations, pages, visuals, unsupported).
Ids equal the summary's `source_ref`, so bim-verify's "nothing silently lost" check ties every extract item to a summary item.
Importance **55%** (only for `--write-extract`, i.e. every non-Qlik route in BI Migrator when no Read agent ran).

### 3.8 `core/sqlparams.mjs` (52 lines) — `${param:X}` in table SQL

* `PARAM = /\$\{param:([^}]+)\}/g`.
* `literal(p)` (l.10-22): parameter default → SQL literal by `p.type`: number/integer/decimal → number text (non-finite → null),
  boolean → `TRUE`/`FALSE` (`true|1|yes`), date → `DATE 'yyyy-mm-dd'`, datetime/timestamp → `TIMESTAMP '…'` (T→space),
  else quoted string. Arrays → comma list. Missing/empty default → `null`.
* `export bindSqlParams(summary)` (l.24-44) → `{ summary: copy, gaps }` (input not mutated). Quick exit if no `${param:` in
  `tables`. For each table whose `physical` mentions a param: `physical.sql` → bound text (original kept in
  `physical.sql_template ??=`), each `load[].relation.sql` bound; unknown/no-default param → `NULL` + gap
  `{kind:'parameter', table, detail: '<T>: parameter X in the table's SQL has no default value to run with; NULL is used — set it in the target.'}`;
  each bound table also gets gap `<T>: its SQL reads parameter(s) …; the query is fixed at the default value(s) (see physical.sql_template) — re-wire to a query parameter in the target…`.
* `export withSqlParams(backend)` (l.47-52) → wrapper `(summary, opts) => { bound = bindSqlParams; out = backend(bound, opts); out.res.gaps += gaps }`.
  **Synchronous**: if a backend were `async`, `out` would be a Promise, `out?.res` undefined, and the parameter gaps would be silently dropped (see §7).
Used by all 5 backends (`export const summaryTo<X> = withSqlParams(summaryTo<X>Unbound)`). Tested by `tests/core-sqlparams.test.mjs`. Importance **60%**.

### 3.9 `core/daxlower.mjs` (809 lines) — DAX → neutral + structure

**Imports.** `parseDax` (`../vendor/ata-powerbi/daxparse.mjs`), `N, Residue, render, tidy` (`./neutral.mjs`). A private
`refsIn` is redefined at l.795 (identical to neutral's).

**Constants.**
* `AGG` (l.34): `SUM→SUM, AVERAGE/AVERAGEA→AVG, MIN/MINA→MIN, MAX/MAXA→MAX, COUNT/COUNTA→COUNT, MEDIAN, STDEV.S→STDDEV, STDEV.P→STDDEV_POP, VAR.S→VARIANCE, VAR.P→VAR_POP, DISTINCTCOUNT/DISTINCTCOUNTNOBLANK→COUNT_DISTINCT`.
* `ITER` (l.35): `SUMX→SUM, AVERAGEX→AVG, MINX, MAXX, COUNTX/COUNTAX→COUNT, MEDIANX, STDEVX.S→STDDEV, STDEVX.P→STDDEV_POP, VARX.S→VARIANCE, VARX.P→VAR_POP`.
* `GRAIN_AGG` (l.36): SUM sum, AVG avg, MIN min, MAX max, MEDIAN median.
* `UNIT` (l.37): DAY day, WEEK week, MONTH month, QUARTER quarter, YEAR year, HOUR, MINUTE, SECOND.
* `CMP` (l.38): `= == <> < <= > >=` (== → =).
* `NO_EQUIV` (l.39-53) → immediate `Residue` with the listed reason: USERELATIONSHIP, CROSSFILTER, TREATAS, HASONEVALUE,
  HASONEFILTER, ISFILTERED, ISCROSSFILTERED, ISINSCOPE, EARLIER, EARLIEST, CONCATENATEX, TOPN, SUMMARIZECOLUMNS, ADDCOLUMNS,
  GENERATE, PATH, PATHITEM, PATHCONTAINS, PATHLENGTH, PERCENTILEX.EXC, PERCENTILE.EXC, PRODUCTX, GEOMEANX, INDEX, OFFSET
  (as an expression), WINDOW (as an expression), ROWNUMBER, NAMEOF, PARALLELPERIOD, PREVIOUSYEAR/QUARTER/MONTH/DAY,
  NEXTYEAR/QUARTER/MONTH/DAY, OPENINGBALANCE{YEAR,MONTH}, CLOSINGBALANCE{YEAR,MONTH}, FIRSTNONBLANK, LASTNONBLANK,
  ISERROR, IFERROR, REPT, UNICHAR.

**`export class DaxLowering`.**
* `constructor(model, {params})` (l.58-65): `tables` Map lower-name → table; `measures` Map lower-name → `{table, name}`;
  `oneSide` = set of lower-cased `toTable` of every relationship (the "dimension" tables); `paramMeasures`
  (lower measure name → param), `paramColumns` (lower `table.column` → param).
* `measure(dax, {name})` (l.69-74) → `{ ast, filterAsts, filters, grain?, window?, time_intelligence?, home_table?, filter_tables?, formula, helpers, fields, notes }`.
* `row(dax, {table, column})` / `rowAst(ast, …)` (l.76-82) → `{ ast, helpers, fields, notes }`; lowers in `mode:'row'`, `calcColumn:true`.
* `structured(ast, vars)` (l.87-104) — state `s = {filters, ignore:Set, grain, window, ti, home, tables, notes}`; `core = top(ast)`;
  if anything was ignored and no grain, grain = `{type:'view'}`; `ignore_filters_on = ['*']` or the list.
* `top(n, s, vars)` (l.108-159) — outermost structure:
  * `CALCULATE(x, f1, …)`: each filter through `filterArg`; pending `VALUES` columns → `keepToFixed`; recurse into `x`.
  * `TOTALYTD/TOTALQTD/TOTALMTD(x, date[, filter])` → `time_intelligence {type: ytd|qtd|mtd, date}` (+ optional filter).
  * `RANKX` → `rankx`.
  * Iterator over a "grain table" (`VALUES(col)`, `DISTINCT(col)`, `SUMMARIZE(T, cols…)`) → `grain {type:'include', dimensions, aggregate}`
    (only SUMX/AVERAGEX/MINX/MAXX/MEDIANX; others Residue; Residue if a grain exists or inner has structure).
  * Iterator over `WINDOW(...)`: `SUMX(WINDOW(1,ABS,0,REL,…), m)` → `window {type:'running_total', order_by, partition_by:[]}`;
    `AVERAGEX(WINDOW(-k,REL,j,REL,…), m)` → `window {type:'moving_average', frame:{preceding:k, following:j}}`; else Residue.
  * `COUNTROWS(FILTER(DISTINCT(SELECTCOLUMNS(T,"v",expr)), NOT ISBLANK([v])))` (ATA's COUNT DISTINCT idiom, `distinctCountOf`) → `COUNT_DISTINCT(expr)`.
  * Other iterators / `COUNTROWS(T | FILTER(T,c) | VALUES(col) | ALL(T))` → `iterTable` then `COUNT(1)` (home = T) or
    `COUNT_DISTINCT(col)` (VALUES, with a note about the blank row) or `AGG(row-expr)` with `onTable` (a row expression
    reading another table becomes a hidden calculated field on the iterated table, named `<col> (<Table>)` or `<metric> (row value)`).
  * else `lower(n, {mode:'agg'})`.
* `windowArgs` / `orderCols` (l.162-176): literal bounds required; ORDERBY required if given; `DESC` → Residue; cols from
  ORDERBY or from `ALL/ALLSELECTED/VALUES` table arg.
* `onTable` (l.180-192), `countRows` (l.194-199; Residue if COUNTROWS of a second table), `iterTable` (l.202-223),
  `isGrainTable`, `grainDims`.
* `rankx` (l.232-243): `RANKX(ALL(cols|T), expr, , order, ties)` → `window {type: 'rank'|'dense_rank', order_by, partition_by:[], direction: desc (default/DESC/0/FALSE) | asc}`.
* `filterArg(f, s, keep, vars)` (l.247-321) — CALCULATE filter arguments:

| DAX filter argument | Summary effect |
|---|---|
| `KEEPFILTERS(x)` | recurse with `keep=true` (filter intersects; no ignore) |
| `ALL()/REMOVEFILTERS()/ALLNOBLANKROW()/ALLCROSSFILTERED()` no args | `ignore_filters_on: ['*']` |
| `ALL(T[c], …)` | ignore those columns |
| `ALL(fact table)` (table not on the one-side of any relationship) | `*` |
| `ALL(dimension table)` | ignore all its columns |
| `ALLEXCEPT(T, cols)` | `grain {type:'fixed', dimensions: cols}` (note if T is a dimension table); Residue if T is an expression or a grain exists |
| `ALLSELECTED()` | `grain {type:'fixed', dimensions: [], keep_selections: true}` |
| `ALLSELECTED(T)` | same + note "written as ALLSELECTED()" |
| `ALLSELECTED(cols)` | `grain {type:'exclude', dimensions: cols}` + note |
| `FILTER(T \| ALL(...) \| VALUES(col), cond)` | `filters += cond`; with ALL: `applyAll` unless KEEPFILTERS |
| `VALUES(col)` / `DISTINCT(col)` | pushed to `keepCols` → after all args `keepToFixed`: with `fixed` grain without dims → dims; with `*` ignore → `fixed` on those cols; else Residue |
| `OFFSET(k, rel, ORDERBY(...))` | `window {type:'lookup', offset:k, order_by, partition_by:[]}` |
| `SAMEPERIODLASTYEAR(d)` | `time_intelligence {type:'prior_year', date}` |
| `DATEADD(d, -n, unit)` | `-1 YEAR` → prior_year; else `{type:'prior_period', date, n, unit}`; positive shift → Residue |
| `DATESYTD/DATESQTD/DATESMTD(d)` | `{type: ytd|qtd|mtd, date}` |
| `DATESINPERIOD(d, MAX(d)\|LASTDATE(d), -n, unit)` | `{type:'rolling', date, n, unit}`; other end → Residue |
| a NO_EQUIV function | Residue with reason |
| a bare table `'T'` | `filter_tables += T` (contract extension) |
| any boolean expression | `filters += cond`; unless KEEPFILTERS, every column it references is added to `ignore` (DAX boolean filter replaces the column's filter) |

  Two time-intelligence filters / two windows / two grains → Residue.
* `keepToFixed`, `fixedKeep`, `allArg` (l.337-348, Residue on a non-table/non-column arg), `allCols` (l.350-358), `applyAll` (l.360-369), `setTi` (l.371-374).
* `lower(n, cx)` (l.379-403) — `cx = {mode:'agg'|'row', table, s, vars, calcColumn, filter, guarded}`. Literals; `empty`→NULL;
  `col` → `column()` (Residue in agg mode `column T[c] used outside an aggregate`; parameter column → `${param:X}`);
  `mref` → `mref()`; `TRUE/FALSE` idents; other idents/tables → Residue; unary NOT → `notOf`, unary minus; `bin`; `in` (list only; table → Residue);
  `var`; `call`.
* `mref` (l.412-427): in row mode, `[X]` that is a column of the row table → that column; parameter measure → `${param:X}`;
  unknown → Residue; in a calculated column → Residue (measure in row-level expression); in row mode outside a filter → Residue
  (context transition); in a filter condition → **hidden helper metric** (`helperRef`); else `${metric:Name}`.
* `notOf` / `bin` — drops ATA's `NOT ISBLANK(x) &&` guards (SQL NULL semantics); recognises date idioms:
  `DATE(YEAR(x),MONTH(x),DAY(x)) + TIME(HOUR(x),0|MINUTE(x),0)` → `DATE_TRUNC('hour'|'minute', x)`;
  `DATE(…) - WEEKDAY(x,1) + 1` → `DATEADD('day', -DAYOFWEEK(x), DATE_TRUNC('day', x))`;
  `DATE(…) - WEEKDAY(x,3)` → `DATE_TRUNC('week', x)` (+ note "week starts on Monday"). **These depend on `truncOf`, which
  compares numeric token values with `=== 1` / `=== 3`; daxparse returns number tokens as strings, so these idioms never match (bug, §7).**
  Operators: comparisons; `&` → `||` (with blank note unless guarded); `/` (note: DAX errors on zero); `+ -` (note about blank
  as 0 unless a literal side or guarded); `*`; other → Residue.
* `call(n, cx)` (l.479-641) — DAX function lowering:

| DAX | Neutral |
|---|---|
| AGG functions (1-arg MIN/MAX) | `AGG(${T.c})` — arg must be a column; DISTINCTCOUNT note; row mode → Residue or helper in filters |
| `PATHITEM(SUBSTITUTE(x, sep, "\|"), n)` | `SPLIT_PART(x, sep, n)` |
| iterators / COUNTROWS / CALCULATE / RANKX / TOTAL* nested | hidden helper metric `<name> (part n)`; in a calculated column `CALCULATE(agg, ALLEXCEPT(...))` → `fixedPerRow` (hidden helper `<col> (per dims)` with `fixed` grain — Tableau FIXED); other row contexts → Residue |
| BLANK / TRUE / FALSE | NULL / TRUE / FALSE |
| ISBLANK(x) | `x IS NULL` |
| NOT / AND / OR | NOT / AND / OR |
| IF(c, a[, b]) | `CASE WHEN c THEN a [ELSE b] END`; `IF(ISBLANK(a)\|\|ISBLANK(b), BLANK(), core)` → `core` (guarded) |
| IF.EAGER | same as IF |
| SWITCH(TRUE(), c1, v1, …, else) | searched CASE; `SWITCH(x, v1, r1, …)` → `CASE x WHEN …` |
| COALESCE | COALESCE |
| DIVIDE(x, y[, alt]) | `x / y`, or `CASE WHEN y IS NULL OR y = 0 THEN alt ELSE x / y END` |
| ABS SQRT EXP LN LOG10 SIGN, POWER | same |
| LOG(x[, base]) | `LOG(base, x)` / `LOG10(x)` |
| ROUND(x[, d]) | `ROUND(x, d or 0)` |
| ROUNDDOWN/TRUNC (0 digits only) | `TRUNC(x)` |
| ROUNDUP (0 digits) | `CEIL(x)` + note (differs for negatives) |
| INT | FLOOR |
| FLOOR(x, s) / CEILING(x, s) | `FLOOR(x/s)*s` / `CEIL(x/s)*s` (+ note for FLOOR) |
| MOD | MOD + sign note |
| QUOTIENT | `TRUNC(a/b)` |
| MIN(a,b) / MAX(a,b) | LEAST / GREATEST |
| UPPER LOWER TRIM | same; LEN → LENGTH; LEFT/RIGHT(x[,1]); MID → SUBSTR |
| SUBSTITUTE(x,a,b) | REPLACE (4th arg → Residue) |
| CONCATENATE | `||` + note |
| CONTAINSSTRINGEXACT / CONTAINSSTRING | `CONTAINS(a,b)` / `CONTAINS(LOWER(a), LOWER(b))` |
| EXACT | `=` |
| FIND / SEARCH | `POSITION(a, b)` (SEARCH note: case) |
| VALUE / DATEVALUE | `CAST(x AS NUMBER)` / `CAST(x AS DATE)` (+ locale note) |
| EOMONTH(d, k) | `DATEADD('day', -1, DATEADD('month', k+1, DATE_TRUNC('month', d)))` |
| MROUND(x, m) | `ROUND(x/m, 0)*m` |
| CONVERT(x, STRING\|INTEGER\|INT64\|DOUBLE\|CURRENCY\|DECIMAL\|BOOLEAN\|DATETIME\|DATE) | `CAST(x AS TEXT\|INTEGER\|NUMBER\|BOOLEAN\|TIMESTAMP\|DATE)` |
| FORMAT(d, "MMM"\|"ddd"\|"MMMM"\|"dddd") | MONTHNAME / DAYNAME / MONTHNAME_FULL / DAYNAME_FULL |
| FORMAT(d, "yyyy"\|"yyyy-MM"\|"yyyy-MM-dd") | text built from `CAST(YEAR(x) AS TEXT) \|\| '-' \|\| RIGHT('0' \|\| CAST(MONTH(x) AS TEXT), 2) …` |
| other FORMAT | Residue "set the format on the field instead" |
| TODAY / NOW / UTCNOW | CURRENT_DATE / CURRENT_TIMESTAMP |
| YEAR MONTH DAY QUARTER HOUR MINUTE SECOND | same |
| WEEKNUM | WEEK + note |
| WEEKDAY(x[,1\|2\|3]) | `DAYOFWEEK(x)+1` / `MOD(DAYOFWEEK(x)+6,7)+1` / `MOD(DAYOFWEEK(x)+6,7)`; other → Residue |
| PERCENTILE.INC(col, p) / PERCENTILEX.INC(T, col, p) | `PERCENTILE(${col}, p)` (agg only) |
| DATE(y,m,d) | `DATE_TRUNC(unit, x)` when the args are `YEAR(x), MONTH(x)/1, DAY(x)/1, quarter formula` (**never matches, see bug**) else `DATE(y, m, d)` |
| EDATE(d, k) | `DATEADD('month', k, d)` |
| DATEDIFF(a, b, unit) | `DATEDIFF('unit', a, b)` |
| RELATED(col) | `${T.c}` (row mode only) |
| LOOKUPVALUE(res, key, val[, default]) | `LOOKUP(${res}, ${key}, val[, default])`; several search columns → Residue |
| SELECTEDVALUE(param column) | `${param:X}`; other columns → Residue |
| USERPRINCIPALNAME / USERNAME / USEROBJECTID | `${user:email}` |
| anything else | Residue `DAX function F()` |

* `helperRef(n, cx, why)` (l.644-651) — `structured(n)` → hidden helper `<metric> (part k)`, referenced as `${metric:…}`; note when used inside a row-level condition.
* `fixedPerRow` (l.653-662) — only a pure `fixed` (no keep_selections) with nothing else; name `<col> (per d1, d2)` / `(per all rows)`; dedup suffix `(k)`.
* `condition(n, table, vars)` → `lower(n, {mode:'row', filter:true})`.
* `nullGuard`, `truncOf([y,m,d])` (year/month/day/quarter detection), `dateCol` (must be a column), `colRef` (case-insensitive
  resolution to `Table.Column`; Residue for unknown table, unknown column, or "measure used as a column"), `tableName`,
  `tableCols`, `int` (literal integers incl. unary minus), `note`, `bindVars`, `unvar` (VAR/RETURN inlined; a non-constant VAR
  used under a context change (CALCULATE/CALCULATETABLE/iterator/FILTER/RANKX) → Residue).
* Module helpers: `distinctCountOf`, `parseOrResidue` (parse error → `Residue('DAX does not parse: …')`), `isLit`, `isNotBlank`,
  `same0` (JSON equality), `mentions`, `flatten`, `isConstant` (only literals and BLANK/TRUE/FALSE/DATE/TODAY/NOW calls),
  `usedUnderContextChange`, `substitute`, `refsIn`, `splitRef`, `export describe(n)` (for messages).

**What becomes unresolved (Residue)**: every NO_EQUIV function; columns outside an aggregate in a measure; measures in
calculated columns / RLS; context transitions in iterators; FILTER over table expressions; nested grain/window/TI; descending
windows; non-literal window bounds/shifts; future DATEADD; DATESINPERIOD not ending at MAX(date); FORMAT with other format
strings; WEEKDAY type ≠ 1/2/3; SUBSTITUTE with instance; ROUND* to digits; LOOKUPVALUE with several keys; SELECTEDVALUE of a
non-parameter; parse failures; unknown tables/columns/measures; `IN` a table; VAR evaluated before a context change.

Reverse deps: `core/pbimodel.mjs`; frontends that end in Power BI. Importance **85%**.

### 3.10 `core/pbimodel.mjs` (574 lines) — Power BI model + report → bi-summary.json

**Imports.** `node:crypto#createHash`; vendor `mparse#{parseM, mParameters}`, `daxparse#parseDax`, `calctable#{calcTableSource, warehouseLike}`;
`./daxlower#DaxLowering`; `./neutral#{Residue, render, tidy, pretty, english, structureEnglish}`.

**Constants.** `TYPE` (TMSL dataType → summary type: `string→text, int64→integer, double→number, decimal→number, dateTime→date, boolean→boolean`; others → text);
`KEYISH = /(^id$|_id$|_key$|^key$|_code$| id$| key$)/i`; `slug` (lower, non-alnum → `-`, 40 chars); `hash(...)` = sha1 first 8 hex;
`AUTO_DATE = /^(LocalDateTable_|DateTableTemplate_)/`; `IMPLICIT` (PBIR aggregation codes: `0 SUM 'Sum of'`, `1 AVG 'Average of'`,
`2 COUNT_DISTINCT 'Count of'`, `3 MIN`, `4 MAX`, `5 COUNT 'Count of'`, `6 MEDIAN`); `KIND` (PBI visualType → summary kind, below);
`DECOR = {shape, basicShape, pageNavigator, bookmarkNavigator}`; `LEVELS` (date hierarchy levels: year→YEAR int, quarter→QUARTER int, month→MONTHNAME text, day→DAY int).

**`export pbiToSummary(pbi, { tool='powerbi', language='dax', objectType='report', measureSources=Map, toolGaps=[], warnings=[], extract, name })` (l.41-470)**
`pbi` = `{ name, model: {tables, relationships, roles, expressions}, report: {pages}, notes, path? }` (pbi-read shape).
Field-by-field mapping:

| bi-summary field | Built from |
|---|---|
| `summary_version` | `'1.0'` |
| `source` | `{tool, object_type: objectType, object_name: name, extract?: pbi.path}` |
| `purpose` | `{english: '<Pretty tool> <type> "<name>": N page(s) (first 8 names) over T table(s), with M metric(s).', audience: ''}` (M = non-hidden metrics) |
| `parameters` | `paramOf(t)` for calculated tables with ≤2 columns: `GENERATESERIES(lo, hi[, step])` → `{id 'prm-…', name: table, type:'number', default: SELECTEDVALUE default or lo, allowed:{kind:'range', min, max, step}, used_by:[], source_ref}`; `DATATABLE(...)` → `{type: number|text, allowed:{kind:'list', values}}`. The `<name> Value` measure and the column map to the param (DaxLowering `params`) |
| `data_sources` | one per distinct connection (`class, server, warehouse, dbname, httpPath`): `{id 'ds-N', type: class, host?, database?, schema?, warehouse?, english, connection}` |
| `tables[]` | non-param, non-auto-date tables. `physical`: M parsed by `parseM` — warehouse `table` → `{database?, schema?, table, load:[{kind:'warehouse', data_source, relation:{kind:'table',…}}]}`; `sql` → `{sql, load:[{…relation:{kind:'sql', sql}}]}` (+ gap if non-replayable M steps); otherwise `{load:[{kind:'power_query', m: lines}]}` + gap (cosmetic for a Power BI source, degraded otherwise) or "no readable source query" gap. `columns`: non-calculated columns `{name, physical_name? (M renames or sourceColumn), type, role: key (KEYISH) | date | measure_base (numeric & summarizeBy≠none) | dimension, hidden?, format?}`; no columns → table dropped + gap. `id 't-<slug>-<hash>'`, `english`, `data_source?`, `hidden?`, `source_ref: name` |
| calculated DAX tables | `calcTableOf`: `CALENDAR(DATE(..),DATE(..))` / `GENERATESERIES(lo,hi[,step])` optionally in `ADDCOLUMNS(base,"Name",expr,…)` → `addCalcTable`: warehouse SQL from `calcTableSource(base, like)` (`like` = first warehouse table's connection) or `{load:[{kind:'dax_table', dax: base}]}` + gap; one base column (`Date` / `Value`); each ADDCOLUMNS column → calculated field via `L.rowAst`. Other calculated tables → skipped + gap "isn't migrated" |
| `calculated_fields[]` | each `type:'calculated'` column: `L.row(expression)` → `{id 'cf-…', name, table, type, english, formula, confidence exact/interpreted (notes), notes?, source_expression (measureSources or DAX), source_language, source_ref 'T.C', hidden?, format?}`. ATA placeholder (`BLANK()` + description matching /untranslated/) → unresolved + residue + gap. Residue → unresolved + residue + gap. Plus derived hidden fields from lowering (`addDerived`), date-level fields (`<col> Year/Quarter/Month/Day`, month with a hidden `(sort)` field and `sort_by`) |
| `metrics[]` | every measure (skipping auto-date tables and param value measures): `L.measure` → `{id 'm-<slug>-<hash>', name, home_table?, english (metricEnglish), formula, filters?, grain?, window?, time_intelligence?, home_table?, filter_tables?, confidence, notes?, source_expression, source_language, source_ref 'T.M', hidden?, format?}`; hidden helper metrics from `helpers` (`notes: 'part of <parent>'`); ATA placeholders/Residue → unresolved + residue + gap. Implicit visual aggregations → extra metrics `"<Sum of|Average of|…> <col>"` (COUNT_DISTINCT ones `interpreted` with blank note) |
| `relationships[]` | from `model.relationships` where both tables kept: `{from, to, cardinality: one_to_one | many_to_many (if toCardinality many, or both many) | many_to_one, active, english}`. ATA composite keys (hidden calc field that is only `${a} || '|' || ${b}` on both ends) → list endpoints; unused composite key fields are removed. Relationships to dropped tables → cosmetic gap (except to auto-date tables) |
| `security[]` | each role × tablePermission with a filterExpression: `L.row` → `{kind:'row_level', english, rule, applies_to:[table], source_expression, source_ref 'role:<name>'}`; Residue → `rule:null` + **blocker** gap `security:<role>` |
| `pages[]` | per report page: `{id 'p-<slug>-<hash>', name, english 'N visual(s): titles', visuals, source_ref}`; visuals sorted by y then x |
| `pages[].visuals[]` | `{id 'v-<page>-<visual>', title, kind, english (visualEnglish), fields, position: 12-col grid (col = round(x/pw*12), row = round(y/40), width, height = round(h/40)), format?, sort?, filters?, top_n?, source_ref}`; textbox → `kind:'text'` with `text`; image/actionButton → placeholder visual + cosmetic gap; DECOR → skipped + cosmetic gap; unknown visual type → `table` + degraded gap; no bindable fields → dropped + gap |
| `filters[]` | slicer (`filter_control`) → `{id 'f-<visual>', scope:'page', applies_to:[page], field, english, condition:null, control:{kind:'multi_select'}}` (slicer on a metric → gap); visual/page filters (`visualFilter`): include/exclude → `condition '${f} [NOT] IN (…)'`, `values`, `exclude`; notBlank → `IS NOT NULL`; range → `>=`/`>`/`<=`/`<`; text contains/startsWith (`CONTAINS`/`STARTSWITH`, NOT); relativeDate → `DATEADD('<unit>', k, DATE_TRUNC('<unit>', CURRENT_DATE))` bounds + `control:{kind:'relative_date'}` + cosmetic gap; unsupported → gap; TopN → visual `top_n {n, by, field}` |
| `interactions` | `[{kind:'cross_filter', from:'*', english}]` when pages exist |
| `parity_checks[]` | per visual with metrics (not slicers): `{id 'pc-…', english '<title>: metrics by dims.', metric: first metric, by: non-tooltip dims, source_ref: visual id}` |
| `gaps[]` | `{item, english, severity: blocker|degraded|cosmetic, suggestion?}`; `toolGaps` (converter gaps; `calc` gaps for an unresolved item just refine its english; `security` → blocker); `pbi.notes` → degraded |
| `open_questions` | per data source without host: `Which server should the <type> connection (<db>) use? It isn't in the source.` (non-blocking) |
| `review_notes` | unique `warnings` |

Visual kind map `KIND`: card/cardVisual/multiRowCard/kpi→`kpi`; gauge; clusteredColumnChart→`column`; columnChart,
hundredPercentStackedColumnChart, ribbonChart→`stacked_column`; clusteredBarChart→`bar`; barChart,
hundredPercentStackedBarChart→`stacked_bar`; lineChart→`line`; areaChart, stackedAreaChart, hundredPercentStackedAreaChart→`area`;
lineClusteredColumnComboChart, lineStackedColumnComboChart→`combo`; pieChart→`pie`; donutChart→`donut`; funnel; waterfallChart→`waterfall`;
treemap; scatterChart→`scatter`; map, azureMap→`map_point`; filledMap, shapeMap→`map_filled`; tableEx/table→`table`;
pivotTable/matrix→`pivot`; slicer/advancedSlicerVisual→`filter_control`; textbox→`text`; image; actionButton→`button`.
Role binding per kind (l.341-358): kpi values ← Values+Indicator+Fields+Data; gauge y ← Y+TargetValue; column/bar/line/area
x←Category, y←Y, color←Series, tooltip←Tooltips (+ `format.percent` for hundredPercent, `format.stacked` for stacked area);
combo y ← Y then Y2 with `format.measure_series` bar/line; pie/donut/funnel/waterfall x ← Category+Series, y ← Y; treemap x←Group,
detail←Details, y←Values; scatter detail←Category+Details, x←X, y←Y, size, color←Series; map_point x←Category+Location, size, color;
map_filled x←Category+Location, y←Values+Color; pivot rows/columns/values; filter_control values←Values+Category; else every role → values.

Internal: `bindField` (measure → `metric:` or param gap; aggregation → implicit metric; column → `T.C` or date-level field; hierarchy → gap),
`levelField`, `visualFilter`, `paramOf`, `calcTableOf`, `inferType` (text/integer/date/boolean/number by node), `structure(r)`,
`TI_EN`, `metricEnglish` (TI phrases: prior_year "for the same period last year", ytd/qtd/mtd "year/quarter/month to date",
rolling "over the last n unit(s)", prior_period "for the n unit(s) before"; filter_tables "over rows that have X data"),
`KIND_EN`, `visualEnglish`, `describeSource`, `oneLine` (200 chars).

**`export reconcile(s, ex)` (l.555-573)** — ties every extract item (`tables`, `calculations`, `parameters`, `filters`,
`pages`, `pages[].visuals`) to a summary item: already mentioned (id string appears in the JSON) → ok; else matched by name
(case-insensitive; visuals by `title`) → append id to the item's `source_refs[]`; else push gap
`{item: id, english: 'Source <what> has no counterpart in this summary: the compiler doesn't migrate it yet.', severity:'degraded', suggestion}` (`lost`).
Filters are never matched by name (only by id appearing in the JSON).

Reverse deps: `frontends/powerbi`, `frontends/ata/runner.mjs`, and others that build a Power BI model. Importance **85%**.

### 3.11 `vendor/ata-powerbi/*` (ATA `shared/lib/powerbi/`, copied unchanged)

#### `pbi-read.mjs` (306) — Power BI reader
* `export readPowerBi(input, {model, report})` (l.257-300): accepts a PBIP folder (`*.SemanticModel` with `model.bim` or TMDL
  `definition/`, `*.Report` with PBIR `definition/pages` or `report.json`, the report's `definition.pbir` `datasetReference.byPath`
  followed to its model), a `.SemanticModel`/`.Report` folder alone, an extraction folder (`*.bim` or `model.json` + `report-bundle.json`/`report.json`),
  a `.bim`/JSON file, a `.pbit` (zip: `DataModelSchema` + `Report/Layout`), a `.pbix` (report only + note "model is binary (VertiPaq)").
  Throws when no model. Returns `{ name, model, report: resolveHierarchies(report), notes }`.
* `export calcTableColumns(t)` — calculated-table columns `[Name]` → plain data columns.
* `export normalizeTmsl(bim)` — TMSL → `{name, tables[{name,isHidden,columns,measures,partitions,hierarchies}], relationships, roles, expressions}`; drops `rowNumber` columns; joins array expressions.
* `export fieldOf(expr, aliases)` — SQExpr → `{kind: column|measure|aggregation|hierarchy, table, name, func?, level?}` (date variation → column with `level`).
* `filterOf(f, aliases)` (internal) → `{field, include|exclude|range|notBlank|topN|relativeDate|text|unsupported}` (ComparisonKind 0 `=`, 1 `>`, 2 `>=`, 3 `<`, 4 `<=`; TimeUnit 0 day 1 week 2 month 3 year).
* `export resolveHierarchies(report, model)` — hierarchy levels → their column.
* `export readPbirParts(parts)` — PBIR pages/visuals (id, type, x,y,w,h, title, roles from `queryState`, sort, filters, textbox text).
* `export readLegacyLayout(layout)` — `report.json`/`Report/Layout` sections → pages (no sort, no page filters).
* `export fromFabricParts({modelParts, reportParts, name})`.
* Node: `fs`, `path`. Importance 75% (Power BI source frontend).

#### `tmdl.mjs` (145) — `export parseTmdl(files)`, `export splitQualified(ref)`
Indentation-based TMDL reader (tabs = 1, space = ¼), `///` descriptions, property lines `k: v`, expression properties `k = …`
(multi-line or ``` fenced), bare flags (`isHidden`). Produces tables (columns with dataType default `string`, sourceColumn,
isHidden, formatString, summarizeBy, displayFolder, description, dataCategory, isKey, calculated expression), measures,
hierarchies, partitions (`source` property as expression; type from the `=` value: `m`/`calculated`), relationships
(fromColumn/toColumn split; `isActive`, `crossFilteringBehavior`, `fromCardinality`, `toCardinality` raw — TMDL defaults are not filled), roles (tablePermission expressions), expressions.

#### `mparse.mjs` (110) — `export parseM(expr, params)`, `export mParameters(expressions)`
Connectors: Snowflake.Databases→snowflake, Sql.Database(s)→sqlserver, PostgreSQL.Database→postgres, AmazonRedshift.Database→redshift,
MySQL.Database→mysql, Oracle.Database→oracle, GoogleBigQuery.Database→bigquery, Databricks.Catalogs/Contents→databricks,
Teradata.Database→teradata. File/other sources (Excel, Csv, File.Contents, SharePoint, Web, Folder, Json, Xml, OData, Odbc,
Dataflows, Lakehouse, CDS, Salesforce, AnalysisServices) → `{kind:'file', detail}`. Replayable steps: RenameColumns,
TransformColumnTypes, SelectColumns, RemoveColumns, ReorderColumns (others listed in `steps`). Returns
`{kind: table|sql|file|unsupported, class, server, warehouse (snowflake 2nd arg), httpPath (databricks), database, schema, table|sql, renames (new→old), steps}`.
Native SQL via `Value.NativeQuery` or `[Query="…"]`. Navigation records `{[Name=…,Kind=…]}`/`{[Schema=…,Item=…]}`.
`mParameters`: `"value" meta [IsParameterQuery…]` expressions → `{name: value}`.

#### `daxparse.mjs` (146) — `export tokenize`, `export parseDax`, `export walk`, re-export `TranslationGap`
Tokens: str, `'T'[c]`/`T[c]` col, `[x]` bracket (mref), `'T'` tab, num (**value kept as string**), id, kw (`VAR RETURN IN ASC DESC`), ops
`&& || <> <= >= == + - * / ^ & = < > ( ) , { }`; comments `--`, `//`, `/* */`. Precedence: VAR/RETURN → `||` → `&&` → NOT
(looser than comparison) → comparisons / `IN {…}` / `NOT IN` → `&` → `+ -` → `* /` → `^` (as `POWER`) → unary → primary.
Nodes: `num, str, col{table,name}, mref{name}, tab{name}, ident{name}, call{fn (upper), args}, empty, bin{op}, un{op:'-'|'NOT'}, in{e,list,not}, list{items}, tableref{e}, var{vars,ret}`.
Errors are `TranslationGap`.

#### `daxfmt.mjs` (11) — `daxTable`, `daxCol`, `daxMeasure`, `daxStr` quoting; `class TranslationGap extends Error`.

#### `calctable.mjs` (78) — `export calcTableSource(expression, like)`, `export warehouseLike(tables, parseM, params)`
SQL generators for `CALENDAR(DATE(y,m,d), DATE(y,m,d))` (column `Date`) and `GENERATESERIES(lo, hi[, step])` (column `Value`, ≤ 1 000 000 rows)
per dialect: snowflake (GENERATOR/SEQ4), postgres/redshift (generate_series), bigquery (GENERATE_DATE_ARRAY / GENERATE_ARRAY),
databricks (explode(sequence)), sqlserver (TOP n ROW_NUMBER over sys.all_objects cross join), mysql (recursive CTE), oracle (CONNECT BY LEVEL);
others (e.g. teradata) → null. Returns a parseM-shaped `{kind:'sql', class, server, …, sql, renames:{}, steps:[], synthesized, columns}`.

#### `zip.mjs` (48) — `export readZip(buf)` (EOCD scan, central directory, store/deflate via `zlib.inflateRawSync`; no zip64),
`export isZip(buf)`, `export workbookXmlFromBuffer(buf)` (the `.twb`/`.tds` inside a `.twbx`/`.tdsx`).

Dead code within this partition: `walk` (daxparse), `daxMeasure`/`daxStr` (used by other copies), `workbookXmlFromBuffer`, `fromFabricParts`
(used by frontends, not core).

### 3.12 `backends/powerbi/build.mjs` (418 lines) — bi-summary → PBIP

**Imports.** `PbiKit, daxCol, daxTable, daxStr` (`../../../write/write-powerbi/scripts/lib/powerbi/kit.mjs`); `parseSql, toDax, refsOf, TranslationGap` (`…/sqlexpr.mjs`);
`partitionM, M_TYPE` (`…/mquery.mjs`); `REF` (validate); `withSqlParams` (sqlparams). It reuses the write-powerbi plugin's
kit — the deterministic version of the `build/driver.mjs` the write agent used to author (`write-powerbi/refs/from-bi-summary.md`).

**Constants.** `DATA_TYPE` (text→string, number→double, integer→int64, date/timestamp→dateTime, boolean→boolean);
`SQL_TY` (string→str, double/decimal→num, int64→int, dateTime→date, boolean→bool); `ITER` (sum SUMX, avg AVERAGEX, min MINX, max MAXX, median MEDIANX);
`pbiFormat(f)` (drops empty or `#+`, escapes `$` as `\$`).

**`summaryToPowerBiUnbound(summary, {name, connections})` (l.20-324) build flow & mapping:**

| bi-summary | Power BI artefact |
|---|---|
| `tables[]` | `kit.addTable({name, m, hidden, description: english, calc?})`; columns `kit.addColumn({name, dataType, sourceColumn: physical_name||name, hidden, summarizeBy:'none'})`. `dax_table` load → calculated table (`calc: dax`) with `calculatedTableColumn` columns `[Source]`. M from `mFor`: `inline` → `#table(...)`; `power_query` → kept as is; `unreadable` → `error "..."` M + problem; `warehouse`/`file` → `partitionM(conn, relation, null, types (file only), {filter, unpivot, matchNames})`; several loads → `Table.Combine({S1,…})`. Problems → `kit.gap('connection')`, item `adapted` |
| `data_sources` + `connections.json` | `withConnection(d, r)` when `r.complete`: overlays class (KIND_TO_CLASS), server=host, port, dbname, schema, warehouse, httpPath, filename (path when no host) |
| `relationships[]` | `kit.addRelationship({from:[T,c], to:[T,c], active, bothDirections: cardinality==='many_to_many'})`; multi-column joins → hidden calc key column `<other> key` = `T[a] & "|" & T[b]` on each side; unknown table → skipped; kit may deactivate (ambiguous path) → `adapted` with note `inactive` |
| `parameters[]` | `kit.addParameter({name, dataType, values (list or [default] for free), min, max, step, current: default})` → what-if/list table + `<name> Value` measure; free entry with no default → skipped + gap; free entry with default → adapted (fixed at default) + gap |
| `calculated_fields[]` | dependency-ordered (`order`), `toDax(parse(formula), ctx('row', table))` → `kit.addCalcColumn`; unresolved/TranslationGap → `BLANK()` placeholder (string type) + `kit.gap('calc')`; fields that read a metric are built after the metrics; `sort_by` → `sortByColumn` (set before and after metrics) |
| `metrics[]` | dependency-ordered; home = `home_table` or `pickHome` of tables referenced (the table not on the one-side of an active relationship) or first visible table; `toDax(…, 'measure')` then `wrap`; name collision with a column → `<name> (measure)`; placeholder → `kit.addPlaceholder` (BLANK() with source + reason) |
| `grain.include` | `<ITER>(VALUES(col) \| SUMMARIZE(home, cols), CALCULATE(base))` |
| `filters` (metric) | each filter → DAX on one table (several tables → TranslationGap); a metric reference inside is hoisted to `VAR __vN = [M]`; if `*` ignored or all its columns in `ignore_filters_on` → plain filter arg (replaces); else `KEEPFILTERS(…)` |
| `ignore_filters_on` | `*` → `REMOVEFILTERS()`; columns not overridden → `REMOVEFILTERS(T[c])` |
| `grain.fixed` | keep_selections → `ALLSELECTED(), VALUES(dims)…`; else `ALLEXCEPT(home, dims)` |
| `grain.exclude` | `REMOVEFILTERS(dim)` per dimension |
| `filter_tables` | table as a CALCULATE filter arg |
| `time_intelligence` | `tiDax`: prior_year `SAMEPERIODLASTYEAR(d)`; prior_period `DATEADD(d, -n, DAY|MONTH|QUARTER|YEAR)` (week = 7 days); ytd/qtd/mtd `DATESYTD/DATESQTD/DATESMTD(d)`; rolling `DATESINPERIOD(d, MAX(d), -n, unit)` |
| `window` | `windowDax`: one table only; order by the column's `sortByColumn` if any; partition `ALLSELECTED(cols)`; `moving_average` → `AVERAGEX(WINDOW(-p, REL, f, REL, …), CALCULATE(x))`; `running_total` → `SUMX(WINDOW(1, ABS, 0, REL, …), CALCULATE(x))`; `lookup` → `CALCULATE(x, OFFSET(k, …))`; `rank`/`dense_rank` → `RANKX(ALLSELECTED(…), CALCULATE(x), , ASC|DESC, Dense|Skip)`; always a warning "addressed … ascending; verify with parity". `partition_by` is **ignored**. `percent_of_total`/`difference` → TranslationGap |
| neutral custom functions (`FNS`) | `LOOKUP` → `LOOKUPVALUE(v, k, key[, def])`; `MONTHNAME`/`DAYNAME`/`MONTHNAME_FULL`/`DAYNAME_FULL` → `FORMAT(x, "MMM"/"ddd"/"MMMM"/"dddd")`; `PERCENTILE` → `PERCENTILEX.INC(home, x, p)` (measure only) |
| `pages[]` | `kit.page(name)` |
| visuals | `PbiKit.grid(position, {cols:12, rowH:40})`; kpi→card; column/bar/stacked → column/bar (stacked, percent); line/area; combo → combo (y/y2 from `format.measure_series`, else first metric as columns + warning) or column/line; pie/donut/funnel/waterfall/treemap; scatter (details, x, y, size); map_point → map (values = size); map_filled → filledMap; pivot → matrix; gauge; text; filter_control → slicer; anything else → table of all fields. `table` uses `values` only. Visual-level value filters (`scope:'visual'` with `values`) → include/exclude; `top_n` → TopN (Descending); `sort[0]`. Item `built`, `adapted` when it fell back to a tableEx, `skipped` when kit returns nothing |
| `filters[]` | item **always `built`** (`visual filter` / `slicer`) whatever was actually built (see §7) |
| `interactions[]` | `cross_filter` → `built` (default cross-filtering); others skipped |
| `security[]` | **always `skipped`** + `kit.gap('security', english)` — RLS is not built for Power BI |
| `parity_checks` with `expected` | `res.parityPlan += {kind:'kpi', title, measure, expected: expected[0].value, dax: 'EVALUATE ROW("value", [M])'}` |

`res = kit.result(name)` + `{label:'Power BI', entry: '<name>.pbip'}`; files are the PBIP project produced by PbiKit (`<name>.pbip`,
`<name>.SemanticModel/…`, `<name>.Report/…` — layout owned by kit.mjs). `nextSteps` not set → render's `PBI_NEXT`.
Helpers: `withConnection`, `inlineM`, `mFor`, `order` (DFS topological; cycles keep source order). Re-exports `daxStr`.
`export const summaryToPowerBi = withSqlParams(summaryToPowerBiUnbound)`. Importance **100%** (primary target).

