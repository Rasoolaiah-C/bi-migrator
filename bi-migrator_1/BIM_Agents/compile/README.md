# compile/ — the hub without agent sessions (prototype)

Read → BI summary → Write, done by code. A model is called only for the expressions the code
can't lower, and only once per distinct expression (cached).

```
 source export ──frontend──> bi-summary.json ──backend──> target project
   (Qlik)        lowering      (the contract)    driver      (PBIP)
                    │                ▲
                    └─ residue ──> fallback lane (cache → claude -p, answers must parse)
```

This is **not** ATA's design. ATA has one plugin per source→target pair (N×M converters).
Here each source has one frontend and each target one backend (N+M). They meet at the
existing `contracts/bi-summary.md`, so the review gate, bim-verify and the writers stay as they are.

## Run

```powershell
# whole route as a draft (no review gate)
node BIM_Agents/compile/compile.mjs --from qlik --to powerbi --app <qlik unbuild/discovery folder> --run <run folder>

# as BI Migrator would: summary, a person approves it at Pre-check, then write
node BIM_Agents/compile/compile.mjs --from qlik --to powerbi --app <dir> --run <run> --stage summary
node BIM_Agents/compile/compile.mjs --from qlik --to powerbi --run <run> --stage write

# let the model try what the compiler left (cached in ~/.bi-migrator/compile-cache)
... --llm claude --model sonnet
```

Options: `--sources sources.json` (Qlik connection → warehouse, same format as ATA's
`migrate.mjs`), `--data-folder`, `--name`, `--cache-dir`, `--skip-review-gate`.

Output (the run-folder layout BI Migrator already uses):
`02-summary/bi-summary.json|.md`, `review.md` · `03-write-powerbi/build-plan.md`, `build/pbip/…`,
`write-report.json|.md`, `parity-plan.json` · `compile-report.json` (timings, counts, fallback stats).

Tests: `node --test BIM_Agents/compile/tests/`

## Layout

| Path | What |
|---|---|
| `compile.mjs` | CLI + `compile()` for the server to call; stages and review gate (same approval rule as `bim_mcp/verify`) |
| `core/neutral.mjs` | neutral formula AST, renderer, English templates |
| `core/validate.mjs` | summary checks: every formula parses, every `${ref}` resolves, nothing unresolved without a gap |
| `core/fallback.mjs` | the only model call: cache, batched `claude -p` with a JSON schema, validation of answers |
| `core/render.mjs` | bi-summary.md, review.md, build-plan.md, write-report.* (generated, never hand-written) |
| `frontends/qlik/` | `structure.mjs` (ATA's QlikModel with the DAX half switched off), `lower.mjs` (Qlik → neutral), `index.mjs` (→ bi-summary.json) |
| `frontends/qlik/vendor/` | ATA's Qlik reader and parser, copied unchanged (see below) |
| `core/daxlower.mjs` | DAX → neutral formula + grain / filters / window / time intelligence (shared by every frontend that ends in a Power BI model) |
| `core/pbimodel.mjs` | a Power BI model + report (ATA's `pbi-read.mjs` shape) → bi-summary.json: tables and Power Query sources, DAX date tables, parameters, metrics, RLS, pages, visuals, filters, parity checks |
| `core/extract.mjs` | `01-read/source-extract.json` written from what a frontend read (`--write-extract`), so no Read agent is needed |
| `frontends/powerbi/` | a Power BI project / .pbit / model.bim → `core/pbimodel.mjs` |
| `frontends/ata/runner.mjs` | runs any ATA `<source>-to-powerbi` converter, reads its project back, keeps the source tool's own expressions |
| `frontends/<tool>/` | `index.mjs` (the converter call and input discovery) + `vendor/` (ATA's converter lib, unchanged) for tableau, looker, thoughtspot, omni, mode, hex, metabase, streamlit, domo, quicksight, sisense, gooddata, microstrategy, spotfire |
| `vendor/ata-powerbi/` | ATA's Power BI reader, DAX parser, M parser, calculated-table SQL (`shared/lib/powerbi/`, unchanged) |
| `backends/powerbi/build.mjs` | bi-summary.json → PbiKit, i.e. the `build/driver.mjs` the write agent used to author per run |
| `backends/tableau/build.mjs` | bi-summary.json → `.twb` (ATA powerbi-to-tableau's `tds`/`sheets`/`xmlw` in `vendor/`; neutral → Tableau calcs in `formula.mjs`) |
| `backends/quicksight/build.mjs` | bi-summary.json → QuickSight datasets + analysis + dashboard JSON (ATA's QsKit in `vendor/`) |
| `backends/streamlit/build.mjs` | bi-summary.json → Streamlit app, one warehouse SQL query per visual (`sql.mjs`; write-streamlit's appgen) |
| `backends/omni/build.mjs` | bi-summary.json → Omni views / relationships / topics YAML + dashboard documents (`sql.mjs`; ATA's omni-model in `vendor/`) |

Every backend has the same contract (see `BACKENDS` in compile.mjs) and lists every summary id in its items, so
bim-verify's plan/report gates hold for any target.

## Taken from ATA

Every source has a direct reader (`frontends/<tool>-direct/`, or Qlik's and Power BI's own) that reads the tool's files
straight to the neutral summary; ATA's parsers in `frontends/<tool>/vendor/` are used for parsing only. The ATA route
below is kept only as the fallback when a direct reader fails (`--reader auto`); Cognos has no ATA route.

The fallback: each source except Qlik and Cognos can go through ATA's own converter for that tool (copied unchanged into
`frontends/<tool>/vendor/`): it already reads the export and translates the source formula language. The
converter's Power BI model is read back and lowered once, by `core/daxlower.mjs`, so one DAX lowering serves 15
sources. The source tool's expression stays as each item's `source_expression`; what the converter couldn't
translate (a `BLANK()` placeholder) becomes an unresolved item with a gap, for the fallback lane. To pick up ATA
fixes, copy a plugin's `scripts/lib/` again and run the tests (`tests/frontend-<tool>.test.mjs`).


`frontends/qlik/vendor/` = `ATA/plugins/qlik-to-powerbi/skills/qlik-to-powerbi/scripts/lib/`
`qdisc.mjs qvs.mjs qexpr.mjs qmodel.mjs qconn.mjs` + `powerbi/daxfmt.mjs mquery.mjs`, byte for byte.
Only the parser of `qexpr.mjs` and the Qlik half of `qmodel.mjs` are used (via the `QlikStructure`
subclass); their DAX emitters are not. To pick up ATA fixes, copy the files again and run the tests.

## Contract extensions (additive; current readers ignore them)

Also: `PERCENTILE(x, p)`, `MONTHNAME_FULL(d)`, `DAYNAME_FULL(d)`; `metrics[].filter_tables` (only rows related to a
table, Looker's measure over an explore); `tables[].physical.load[].kind` `power_query` (the source's own M, kept for a
Power BI target) and `dax_table` (a DAX date / series table when no warehouse can generate it); a calculated field
may reference a hidden metric with a `fixed` grain (a fixed level of detail per row, Tableau FIXED); window
`moving_average` with `frame`.


| Where | Extension | Why |
|---|---|---|
| neutral functions | `LOOKUP(${Map.Value}, ${Map.Key}, key[, default])`, `MONTHNAME(d)`, `DAYNAME(d)` | Qlik `ApplyMap`, dual month/day names |
| `metrics[].grain` | `keep_selections: true` (with `type: fixed`) | Qlik `TOTAL` / `$(=…)`: ignore the chart's dimensions, keep the user's selections |
| `metrics[].grain` | `aggregate: sum|avg|min|max|median` (with `type: include`) | the outer function of `Avg(Aggr(…))` |
| `metrics[].hidden` | helper metrics a structured sub-expression is split into (`Name (part n)`) | `Sum(X)/Sum(TOTAL X)` keeps one structure per metric |
| `calculated_fields[].sort_by`, `.hidden` | text field sorted by a hidden numeric field | Qlik duals (month names in month order) |
| `tables[].physical.load` | the load steps (warehouse / file / inline / unreadable, filter, unpivot) | concatenated loads, CROSSTABLE, inline tables |
| `filters[].values`, `.exclude` | the value list behind `condition` | visual value filters without re-parsing |
| `review_notes` | converter notes to confirm with parity | |

## In the BI Migrator pipeline

`server/bim/pipeline/compiled.py`, called from `orchestrator.py`, for routes in its `ROUTES`
(every source → every backend target). For a source other than Qlik the
frontend reads the upload itself and writes `01-read/source-extract.json` (`--write-extract`), so no Read agent runs;
if compiling fails, the Read agent and the summarizer run as before:

| Stage | With the compiler | Falls back to the agent when |
|---|---|---|
| BI summary | `--stage summary` (≈1 s; Claude only for the fallback lane, when the agent is Claude) | route not covered, no export on disk, a reviewer's free-text change request, or the summary fails bim-verify |
| Pre-check | unchanged; its build check asks only for Node.js and the compiler | — |
| Semantic model | `--stage write`: model **and** pages, no Power BI Desktop round trip | the summary wasn't written by the compiler (`generated_by` marker) |
| Visuals and pages | nothing left to do (checks the build is there) | same |
| Validation | unchanged: the agent runs parity | — |

- The extract (`01-read/source-extract.json`) is passed in, and every item in it is tied to a summary item
  (`source_refs`), explained in `review_notes`, or listed as a gap, so bim-verify's "nothing lost" check holds.
- The review gate is BI Migrator's: the compiler never writes an approval; `--stage write` refuses without one.
- `BIM_COMPILE=0` switches the compiled route off. A dry run (`BIM_AGENT=dry-run`) never compiles.
- Tests: `server/tests/test_compiled.py` (the job through the real orchestrator and gates).

## Not in this prototype

Other sources/targets; `time_intelligence` in the Power BI backend; parameters/variables as
what-if parameters; Section Access → RLS (reported as a blocker gap); QlikView `.prj` and
map-layer exports (ATA's reader doesn't take them either); LLM polishing of the English text.
