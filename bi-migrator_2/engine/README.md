# engine/: the code converter

**What's here:** Read → BI summary → Write, done by code instead of an agent session. A model is called only for
the expressions the code can't lower, and only once per distinct expression (cached).

**Who calls it:** the backend's compiled route (`server/bim/pipeline/compiled.py`) runs `node engine/compile.mjs`
for every route it covers. You can also run it by hand (below).

**What it writes:** the same run folder the agents write: `01-read/source-extract.json` (with `--write-extract`),
`02-summary/`, `03-write-<target>/`, plus `compile-report.json`.

```
 source export ──reader──> bi-summary.json ──writer──> target project
   (read/<tool>/)            (the contract,     (write/<target>/)
          │                   skills/contracts/)
          └─ residue ──> fallback lane (cache → claude -p, answers must parse)
```

Each source has one reader and each target one writer (N + M), instead of one converter per pair (N × M).
They meet at `skills/contracts/bi-summary.md`, so the review gate, bim-verify and the agent writers stay as they are.

## Layout

| Path | What |
|---|---|
| `compile.mjs` | CLI and `compile()`: picks the reader and writer, runs the stages, holds the review gate (same approval rule as `server/bim_mcp/verify`) |
| `read/<tool>/direct/` | **Direct readers**: the tool's own files → its syntax tree → neutral summary. Every source has one (Qlik's and Power BI's are their only reader). |
| `read/<tool>/via-powerbi/` | **Fallback readers** (14 tools): ATA's `<tool>-to-powerbi` converter (`vendor/`, copied unchanged), whose Power BI model is read back. Used only when the direct reader fails (`--reader auto`). |
| `read/via-powerbi-runner.mjs` | Runs any ATA converter, reads its Power BI project back, keeps the source tool's own expressions |
| `summary/` | Everything about the BI summary itself, whatever the source or target |
| `summary/neutral.mjs` | Neutral formula AST, renderer, English templates |
| `summary/validate.mjs` | Summary checks: every formula parses, every `${ref}` resolves, nothing unresolved without a gap |
| `summary/daxlower.mjs` | DAX → neutral formula, grain, filters, window, time intelligence (shared by every reader that ends in a Power BI model) |
| `summary/pbimodel.mjs` | A Power BI model and report → bi-summary.json |
| `summary/extract.mjs` | `01-read/source-extract.json` written from what a reader read (`--write-extract`), so no Read agent is needed |
| `summary/fallback.mjs` | The only model call: cache, batched `claude -p` with a JSON schema, validation of answers (rules from `skills/contracts/neutral-formula.md`) |
| `summary/render.mjs` | bi-summary.md, review.md, build-plan.md, write-report.* (generated, never hand-written) |
| `summary/sqlparams.mjs` | Binds `${param:X}` in a table's SQL to the parameter's default, so every writer gets SQL its warehouse can run |
| `write/powerbi/build.mjs` | bi-summary.json → Power BI project (PbiKit) |
| `write/tableau/build.mjs` | bi-summary.json → `.twb` (ATA's `tds`/`sheets` in `vendor/`; neutral → Tableau calcs in `formula.mjs`) |
| `write/quicksight/build.mjs` | bi-summary.json → QuickSight datasets, analysis and dashboard JSON (write-quicksight's QsKit) |
| `write/streamlit/build.mjs` | bi-summary.json → Streamlit app, one warehouse SQL query per visual (`sql.mjs`; write-streamlit's appgen) |
| `write/omni/build.mjs` | bi-summary.json → Omni views, relationships, topics YAML and dashboards (`sql.mjs`; ATA's omni-model in `vendor/`) |
| `lib/powerbi/` | **The one Power BI library** of the converter: DAX parser and formatter, M parser, PbiKit, PBIP files, Power BI reader, SQL expressions |
| `tests/` | `node --test "engine/tests/*.test.mjs"`; example exports come from `../test-data/` (`tests/test-data.mjs`) |

Every writer has the same contract (see `BACKENDS` in `compile.mjs`) and lists every summary id in its items, so
bim-verify's plan and report gates hold for any target.

### Code shared with the skills

The converter imports a few libraries straight from the skills instead of keeping copies: the Tableau workbook and
XML parsers (`skills/read/read-tableau/scripts/lib/`), the LookML parser, the Metabase MBQL normaliser, the Qlik
app reader (`qdisc.mjs`), the Tableau XML writer, QuickSight's QsKit and Streamlit's appgen/sqlgen.

Four skills ship their own copy of the Power BI library (`scripts/lib/powerbi/`), because the agent gets each skill
folder on its own. `python tools/check_shared_libs.py` checks those copies still match `lib/powerbi/`.

`lib/powerbi/kit.mjs` also holds `runParity()`, which runs number checks live against Power BI in Fabric. Only the
write-powerbi skill uses it, so its helper `fabric.mjs` (Power BI service sign-in, publish, queries) lives only in
`skills/write/write-powerbi/scripts/lib/powerbi/`; the converter never calls it.

## Run

```powershell
# whole route as a draft (no review gate)
node engine/compile.mjs --from qlik --to powerbi --app <qlik unbuild/discovery folder> --run <run folder>

# as BI Migrator does it: summary, a person approves it at Pre-check, then write
node engine/compile.mjs --from qlik --to powerbi --app <dir> --run <run> --stage summary
node engine/compile.mjs --from qlik --to powerbi --run <run> --stage write

# let the model try what the converter left (cached in ~/.bi-migrator/compile-cache)
... --llm claude --model sonnet
```

Options: `--sources sources.json` (connection → warehouse), `--data-folder`, `--name`, `--cache-dir`,
`--skip-review-gate`, `--write-extract`, `--connections connections.json`, `--reader auto|direct|ata`.
`BIM_SKILLS_DIR` points it at another skills folder (default `../skills`).

Tests: `node --test "engine/tests/*.test.mjs"` (quote the pattern; a bare folder name fails on Windows).

## Taken from ATA

Every source has a direct reader that reads the tool's files straight to the neutral summary. The ATA route is kept
only as the fallback when a direct reader fails; Cognos has no ATA route.

The fallback: each source except Qlik and Cognos can go through ATA's own converter for that tool (copied unchanged
into `read/<tool>/via-powerbi/vendor/`): it already reads the export and translates the source formula language. The
converter's Power BI model is read back and lowered once, by `summary/daxlower.mjs`, so one DAX lowering serves 15
sources. The source tool's expression stays as each item's `source_expression`; what the converter couldn't translate
(a `BLANK()` placeholder) becomes an unresolved item with a gap, for the fallback lane. To pick up ATA fixes, copy a
plugin's `scripts/lib/` again and run the tests (`tests/read-<tool>-via-powerbi.test.mjs`).

`read/qlik/direct/vendor/` holds ATA's `qvs.mjs`, `qexpr.mjs` and `qmodel.mjs`. Only the parser of `qexpr.mjs` and
the Qlik half of `qmodel.mjs` are used (via the `QlikStructure` subclass); their DAX emitters are not.

## Contract extensions (additive; current readers ignore them)

Also: `PERCENTILE(x, p)`, `MONTHNAME_FULL(d)`, `DAYNAME_FULL(d)`; `metrics[].filter_tables` (only rows related to a
table, Looker's measure over an explore); `tables[].physical.load[].kind` `power_query` (the source's own M, kept for a
Power BI target) and `dax_table` (a DAX date or series table when no warehouse can generate it); a calculated field may
reference a hidden metric with a `fixed` grain (Tableau FIXED); window `moving_average` with `frame`.

| Where | Extension | Why |
|---|---|---|
| neutral functions | `LOOKUP(${Map.Value}, ${Map.Key}, key[, default])`, `MONTHNAME(d)`, `DAYNAME(d)` | Qlik `ApplyMap`, dual month/day names |
| `metrics[].grain` | `keep_selections: true` (with `type: fixed`) | Qlik `TOTAL` / `$(=…)`: ignore the chart's dimensions, keep the user's selections |
| `metrics[].grain` | `aggregate: sum\|avg\|min\|max\|median` (with `type: include`) | the outer function of `Avg(Aggr(…))` |
| `metrics[].hidden` | helper metrics a structured sub-expression is split into (`Name (part n)`) | `Sum(X)/Sum(TOTAL X)` keeps one structure per metric |
| `calculated_fields[].sort_by`, `.hidden` | text field sorted by a hidden numeric field | Qlik duals (month names in month order) |
| `tables[].physical.load` | the load steps (warehouse / file / inline / unreadable, filter, unpivot) | concatenated loads, CROSSTABLE, inline tables |
| `filters[].values`, `.exclude` | the value list behind `condition` | visual value filters without re-parsing |
| `review_notes` | converter notes to confirm with parity | |

## In the BI Migrator pipeline

`server/bim/pipeline/compiled.py`, called from `orchestrator.py`, for every source → every target with a writer here.
For a source other than Qlik the reader reads the upload itself and writes `01-read/source-extract.json`
(`--write-extract`), so no Read agent runs. If compiling fails, the Read agent and the summarizer run as before:

| Stage | With the converter | Falls back to the agent when |
|---|---|---|
| BI summary | `--stage summary` (≈1 s; Claude only for the fallback lane, when the agent is Claude) | route not covered, no export on disk, a reviewer's free-text change request, or the summary fails bim-verify |
| Pre-check | unchanged; its build check asks only for Node.js and the converter | — |
| Semantic model | `--stage write`: model **and** pages, no Power BI Desktop round trip | the summary wasn't written by the converter (`generated_by` marker) |
| Visuals and pages | nothing left to do (checks the build is there) | same |
| Validation | unchanged: the agent runs parity | — |

- Every item in the extract is tied to a summary item (`source_refs`), explained in `review_notes`, or listed as a
  gap, so bim-verify's "nothing lost" check holds.
- The review gate is BI Migrator's: the converter never writes an approval; `--stage write` refuses without one.
- `BIM_COMPILE=0` switches the compiled route off. A dry run (`BIM_AGENT=dry-run`) never compiles.
- Server tests: `server/tests/test_compiled*.py` (the job through the real orchestrator and gates).

## Not covered yet

`time_intelligence` in the Power BI writer; parameters and variables as what-if parameters; Section Access → RLS
(reported as a blocker gap); QlikView `.prj` and map-layer exports; LLM polishing of the English text.
