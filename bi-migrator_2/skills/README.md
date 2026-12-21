# skills/: what the AI agent follows

**What's here:** a self-contained set of agent skills that move BI content between tools through a
plain-English hub instead of point-to-point converters.

**Who uses it:** the backend hands this folder to Claude Code as `SKILLS_HOME` for every agent stage
(`server/bim/pipeline/agent.py`). The code converter in [`../engine/`](../engine/README.md) imports a few
parsers from `read/*/scripts/lib/` and reads `contracts/` for its AI fallback.

**What it writes:** nothing by itself. Agents following these skills write the run folder:
`01-read/` → `02-summary/` → `03-write-<target>/`.

```
 Read(A, B, C, …)  ──▶  BI Summarizer (plain English + neutral formulas)  ──▶  Write(A, B, C, …)
   read/read-<tool>       bi-summarizer/                                       write/write-<tool>
        │  source-extract.json          │  bi-summary.json / .md                   │  write-report.json
        └──── agents/bi-read-handoff ───┘──── agents/bi-write-handoff ─────────────┘
                      the stages are run by BI Migrator itself (server/bim/pipeline/)
```

**17 tools can be read** and **5 can be written**. Any reader can feed any writer through the summary:
**80 routes** (17 × 5, minus a tool onto itself). One summary can feed several targets, and adding a tool
means adding one reader or one writer, not one converter per pair.

## Layout

| Folder | What it is |
|---|---|
| [`contracts/`](contracts/) | **The middle layer.** The hand-off formats between stages: [`source-extract`](contracts/source-extract.md) (Read → Summarizer), [`bi-summary`](contracts/bi-summary.md) (Summarizer → Write), [`neutral-formula`](contracts/neutral-formula.md), [`write-report`](contracts/write-report.md), with JSON schemas. |
| [`read/`](read/) | One skill per source tool: discovery, auth, parsers, warehouse landing, and an `assessment/` sub-skill that inventories a whole estate. Read-only. |
| [`bi-summarizer/`](bi-summarizer/SKILL.md) | The hub skill: procedure, review template, source-construct guide. |
| [`write/`](write/) | One skill per target tool: source-neutral builders and a `refs/from-bi-summary.md` mapping guide. |
| [`agents/`](agents/) | The arrows: `bi-read-handoff`, `bi-summarizer-agent`, `bi-write-handoff`. |
| [`capability-matrix.json`](capability-matrix.json) | Every reader and writer, their maturity and the routes. The backend builds its platform list from it. |

`contracts/` stays inside `skills/` on purpose: every skill and agent links to `../../contracts/…`, and the
agent receives this one folder as `SKILLS_HOME`.

Example exports for each tool are not in the skills any more; they are in [`../test-data/`](../test-data/README.md).

## How BI Migrator runs a migration with these skills

| BI Migrator stage | Agent (`agents/`) | Skills | Run folder |
| --- | --- | --- | --- |
| Read (only when BI Migrator can't read the upload itself) | `bi-read-handoff` | `read/read-<source>` | `01-read/` |
| BI summary | `bi-summarizer-agent` | `bi-summarizer` | `02-summary/` |
| Pre-check | none: BI Migrator rebuilds the extract and checks what the build needs. Approving its gate approves the summary. | | `01-read/`, `02-summary/review.md` |
| Semantic model | `bi-write-handoff`, steps 1–4, data model only | `write/write-<target>` | `03-write-<target>/build-plan.md`, `build/` |
| Visuals and pages | `bi-write-handoff` | `write/write-<target>` | `03-write-<target>/build/` |
| Validation | `bi-write-handoff`, steps 6–7 | `write/write-<target>` | `03-write-<target>/parity/`, `write-report.*` |
| Publish | none | none | files only: the reviewer downloads `03-write-<target>/` |

The table comes from `server/bim/pipeline/stages.py`. When the code converter covers a route
(`engine/compile.mjs`), BI summary, Semantic model and Visuals and pages are done in code and no agent runs.

- Each agent stage runs Claude Code with the agent's definition as its brief, `SKILLS_HOME` set to this
  folder, and the stage's skills linked (not copied) into a per-run plugin. Edit an agent or a skill here and
  the next run uses it.
- **The summary approval the hub requires is the Pre-check gate.** Approving it appends an approval record to
  `02-summary/review.md`. Agents never write approvals themselves.
- Gaps and parity checks that didn't pass are signed off by a person (`signoff.json` in the run folder)
  before Publish.
- The backend's `bim-verify` checks each hand-off against `contracts/*.schema.json`: source extract, summary
  (schema, nothing silently lost, unresolved items have gaps), build plan, write report and parity.

## Tools

| Tool | Read | Write | Extract-to-warehouse |
|---|---|---|---|
| IBM Cognos Analytics | [`read-cognos`](read/read-cognos/SKILL.md) | — | — |
| Domo | [`read-domo`](read/read-domo/SKILL.md) | — | ✅ |
| GoodData | [`read-gooddata`](read/read-gooddata/SKILL.md) | — | — |
| Hex | [`read-hex`](read/read-hex/SKILL.md) | — | — |
| Looker | [`read-looker`](read/read-looker/SKILL.md) | — | — |
| Metabase | [`read-metabase`](read/read-metabase/SKILL.md) | — | — |
| MicroStrategy (Strategy One) | [`read-microstrategy`](read/read-microstrategy/SKILL.md) | — | — |
| Mode | [`read-mode`](read/read-mode/SKILL.md) | — | — |
| Omni | [`read-omni`](read/read-omni/SKILL.md) | [`write-omni`](write/write-omni/SKILL.md) | — |
| Power BI | [`read-powerbi`](read/read-powerbi/SKILL.md) | [`write-powerbi`](write/write-powerbi/SKILL.md) | ✅ |
| Qlik Sense / Qlik Cloud | [`read-qlik`](read/read-qlik/SKILL.md) | — | — |
| Amazon QuickSight | [`read-quicksight`](read/read-quicksight/SKILL.md) | [`write-quicksight`](write/write-quicksight/SKILL.md) | — |
| Sisense | [`read-sisense`](read/read-sisense/SKILL.md) | — | — |
| Spotfire | [`read-spotfire`](read/read-spotfire/SKILL.md) | — | — |
| Streamlit | [`read-streamlit`](read/read-streamlit/SKILL.md) | [`write-streamlit`](write/write-streamlit/SKILL.md) | — |
| Tableau | [`read-tableau`](read/read-tableau/SKILL.md) | [`write-tableau`](write/write-tableau/SKILL.md) | ✅ |
| ThoughtSpot | [`read-thoughtspot`](read/read-thoughtspot/SKILL.md) | — | — |

Every reader has an `assessment/` sub-skill.

| Target | Readiness |
|---|---|
| Power BI | Deterministic builder: PbiKit + neutral-formula → DAX translator, Fabric publish |
| Amazon QuickSight | Deterministic builder: QsKit + AWS CLI deploy |
| Streamlit | Deterministic builder: appgen (neutral app spec → app), SQL dialects |
| Omni | Agent-authored YAML: Omni REST client, branch publish |
| Tableau | Agent-authored .twb: XML writer + Tableau REST publish |

## Customizing

- Switch skills on or off, or add your own, in BI Migrator's Customize → Skills. Built-ins are matched to a
  stage by where they live here (`read/`, `bi-summarizer/`, `write/`).
- To change how a stage works, edit its agent in `agents/`. To change a hand-off format, edit `contracts/`
  (the checks follow the schemas).
- `BIM_SKILLS_DIR` points the backend at another copy of this folder; a copy is valid when
  `capability-matrix.json` is in it. Nothing is read from skills installed elsewhere on the machine.

## Design rules

1. Readers copy faithfully; only the summarizer interprets; writers build faithfully from the summary alone.
2. Every logic item carries plain English **and** a neutral formula (SQL-style with `${Table.Column}` refs).
   Grain, metric filters, windows and period comparisons are structured fields, so no meaning lives only in prose.
3. A human approves the summary before anything is built.
4. Nothing is silently dropped: extract items = summary items + gaps; summary items = write-report items.
5. Parity checks defined once in the summary are verified in every target.

## Provenance and limits

- The reader and builder code came from an any-to-any BI migration accelerator (ATA) and was reorganised
  for this hub. Each skill's `MANIFEST.json` names the original location of every file it still holds.
- Skills ship their own copy of shared libraries (for example `scripts/lib/powerbi/`), because the agent gets
  each skill folder on its own. `tools/check_shared_libs.py` keeps those copies in step with
  `engine/lib/powerbi/`.
- This folder is maintained here; it is no longer regenerated from the upstream export (the export's build
  scripts were left out, and Sigma was removed on 2026-12-09).
- The reader scripts emit their own native formats. The `bi-read-handoff` agent maps them to
  `source-extract.json`.
- Tableau and Omni writers are agent-authored (XML / YAML generation guided by the mapping refs), not
  deterministic builders yet.
- Runtimes: Node 18+, Python 3.10+, Ruby 3.x (some Tableau and Power BI scripts), bash. Each skill's
  `SKILL.md` lists the environment variables its scripts read.
