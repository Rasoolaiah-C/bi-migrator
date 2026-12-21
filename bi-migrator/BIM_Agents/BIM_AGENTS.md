# BIM_Agents in BI Migrator

This folder is the **Skills Export** (Read → BI Summary → Write), embedded in the project. BI
Migrator uses this copy only, never skills installed elsewhere on the machine. `BIM_AGENTS_DIR`
points the backend at another copy; the folder is valid when `capability-matrix.json` is in it.

What's in it is described in [`README.md`](README.md). This page says how BI Migrator uses it.

## Routes

`capability-matrix.json` lists 17 readers and 6 writers. BI Migrator offers every reader × writer
except a tool onto itself: **97 routes**, each one
`read-<source> → bi-summarizer → write-<target>`. A route's maturity is the weaker of the
reader's `origin_maturity` and the writer's readiness (Sigma: gold; Power BI, QuickSight,
Streamlit: live, deterministic builders; Omni, Tableau: foundation, agent-authored).

## Stages

| BI Migrator stage | Agent (`agents/`) | Skills | Run folder |
| --- | --- | --- | --- |
| Pre-check | `bi-read-handoff` | `read/read-<source>` (+ `extract-to-warehouse/`) | `01-read/` |
| Semantic model | `bi-summarizer-agent` | `bi-summarizer` | `02-summary/` |
| Visuals and pages | `bi-write-handoff`, steps 1–4 | `write/write-<target>` (+ Sigma `authoring/`) | `03-write-<target>/build-plan.md`, `build/` |
| Validation | `bi-write-handoff`, steps 6–7 | `write/write-<target>` | `03-write-<target>/parity/`, `write-report.*` |
| Publish | none | none | files only |

- Each stage runs Claude Code with the agent's definition as its brief, `SKILLS_HOME` set to
  this folder, and the stage's skills linked (not copied) into a per-run plugin. Edit an agent or
  a skill here and the next run uses it.
- The orchestrator's role (`bi-migration-orchestrator`) is played by BI Migrator itself: it runs
  the stages, keeps the hand-offs as files in the run folder, and holds the review gates.
- **The summary approval the hub requires is the Semantic model gate.** Approving it appends an
  approval record to `02-summary/review.md`; rejecting it appends the reason as a change request.
  Agents never write approvals themselves.
- Gaps (summary and write report) and parity checks that didn't pass are signed off by a person
  in BI Migrator (`signoff.json` in the run folder) before Publish.

## Checks

BI Migrator's bim-verify reads `contracts/*.schema.json` from here and checks each hand-off:
source extract, summary (schema, nothing silently lost, unresolved items have gaps), build plan,
write report and parity. `common/scripts` gates are optional and not run by BI Migrator.

## Customizing

- Switch skills on or off, or add your own, in BI Migrator's Customize → Skills. Built-ins are
  matched to a stage by where they live here (`read/`, `bi-summarizer/`, `write/`); your own
  skills apply to every stage of the routes you scope them to.
- To change how a stage works, edit its agent in `agents/`. To change a hand-off format, edit
  `contracts/` (the checks follow the schemas).
- `_tools/` is provenance only; BI Migrator doesn't use it.
