# One migration, step by step

This page follows one report through BI Migrator, for example a Qlik app (`.qvf`) migrated to Power BI. For each
step: what starts it, which file does the work, and what it leaves in the migration's run folder
(`<BIM_DATA_DIR>/runs/<job>/work/`, default `~/.bi-migrator/runs/<job>/work/`).

The stage list lives in `server/bim/pipeline/stages.py`; the loop that runs it is `Orchestrator._run_job` in
`server/bim/pipeline/orchestrator.py`.

## 1. Create the migration

| | |
|---|---|
| Starts it | The user picks a source and a target tool in the web app (`web/src/app/pages/`) |
| Code | `POST /api/jobs` → `server/bim/api/jobs.py` |
| Writes | A job row in the database (`server/bim/core/models.py`) |

## 2. Upload the source report

| | |
|---|---|
| Starts it | The user uploads the report |
| Code | `PUT /api/jobs/{id}/source` → `upload_source` in `server/bim/api/jobs.py`. A Qlik app is read at once by bim-read (`server/bim_mcp/read/qlik.py`, with `read/qlik/qvf_unbuild.mjs` for a `.qvf` and the read-qlik skill's own parsers); other tools are checked against what each reader accepts (`server/bim_mcp/read/uploads.py`). |
| Writes | The upload in `runs/<job>/input/`; for Qlik, the analysis the Analysis and Scope tabs show (`GET /api/jobs/{id}/analysis`) |

Power BI uploads must be a `.pbip` project (zipped) or a `.pbit` template: a raw `.pbix` holds its data model in a
binary format the reader can't open.

## 3. Read and BI summary (starts by itself once the report is read)

| | |
|---|---|
| Code | `Orchestrator._summary` → `server/bim/pipeline/compiled.py` when the code converter covers the route, else the agent |
| With the code converter | `node engine/compile.mjs --stage summary` (about a second): the reader in `engine/read/<tool>/` reads the upload, `engine/summary/` writes the summary. For sources other than Qlik it also writes the extract (`--write-extract`), so no Read agent runs. |
| With the agent | The Read agent (`skills/agents/bi-read-handoff.md` + `skills/read/read-<tool>/`) writes the extract; then `server/bim/pipeline/summarize.py` or the summarizer agent (`skills/agents/bi-summarizer-agent.md` + `skills/bi-summarizer/`) writes the summary |
| Checked by | bim-verify (`server/bim_mcp/verify/core.py`) against `skills/contracts/source-extract.schema.json` and `bi-summary.schema.json`: schema, every formula parses, nothing in the extract silently lost |
| Writes | `01-read/source-extract.json`, `read-notes.md`; `02-summary/bi-summary.json` (**the middle layer**), `bi-summary.md`, `review.md` |

The BI summary doesn't depend on the target. Migrating the same report to another target reuses the same
`02-summary/bi-summary.json`.

## 4. Pre-check (the review gate)

| | |
|---|---|
| Starts it | The user presses Start |
| Code | `server/bim/pipeline/precheck.py` (no agent): rebuilds the extract (Qlik: `server/bim_mcp/read/qlik_extract.py`) and checks what the build needs (`server/bim/pipeline/needs.py`: sources, open questions, Power BI Desktop, the Modeling MCP) |
| The person | Reviews the summary and its open questions (`GET /api/jobs/{id}/review`, `/questions`), then approves or rejects (`POST /api/jobs/{id}/approve` or `/reject`) |
| Writes | The approval record appended to `02-summary/review.md`. Nothing is built before this approval; agents never write it themselves. |

## 5. Semantic model, then 6. Visuals and pages

| | |
|---|---|
| With the code converter | `node engine/compile.mjs --stage write`: the writer in `engine/write/<target>/build.mjs` builds the model **and** the pages in one go; Visuals and pages then has nothing left to do |
| With the agent | `skills/agents/bi-write-handoff.md` steps 1–4 with `skills/write/write-<target>/` (Power BI: through the Power BI Modeling MCP, around the reviewer's Desktop sign-in), then the pages and visuals |
| Checked by | bim-verify: every summary item appears in the build plan |
| Writes | `03-write-<target>/build-plan.md`, `build/` (the target project), `gaps.json`, `parity-plan.json` |

## 7. Validation

| | |
|---|---|
| Code | The write agent, steps 6–7 (`skills/agents/bi-write-handoff.md`). From a Qlik `.qvf`, BI Migrator first checks the project offline and computes the parity checks from the data stored in the `.qvf` (`server/bim/pipeline/datacheck.py`). |
| Checked by | bim-verify against `skills/contracts/write-report.md`: every summary item has a status, parity results recorded |
| Writes | `03-write-<target>/parity/`, `write-report.json`, `write-report.md` |
| The person | Signs off gaps and failed parity checks (`PUT /api/jobs/{id}/signoff`, written to `signoff.json`) |

## 8. Publish

| | |
|---|---|
| Code | No agent. `GET /api/jobs/{id}/output` in `server/bim/api/jobs.py` |
| Writes | A `.zip` of `03-write-<target>/` (build, plan, parity, write report) with the approved summary and the sign-offs. Publishing into the target tool is done by hand for now. |

## Checking a migration

| To see | Look at |
|---|---|
| What was read | `01-read/source-extract.json`, `read-notes.md`; the Analysis tab |
| The middle layer | `02-summary/bi-summary.md` (readable) and `bi-summary.json` |
| What was built, item by item | `03-write-<target>/build-plan.md` |
| Whether the numbers match | `03-write-<target>/write-report.md` and `parity/` |
| Every check and gate result | `GET /api/jobs/{id}/checks`, `/results`, `/report` |

A job run with `BIM_AGENT=dry-run` goes through every stage but writes no summary and no build, and still ends as
"Published". Use `BIM_AGENT=claude` for a real migration.
