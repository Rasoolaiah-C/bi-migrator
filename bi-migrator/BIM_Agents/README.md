# Skills Export: BI Read → BI Summary → BI Write

A self-contained set of agent skills for moving BI content between tools through a
**plain-English hub** instead of point-to-point converters:

```
 Read(A, B, C, …)  ──▶  BI Summarizer (plain English + neutral formulas)  ──▶  Write(A, B, C, …)
   read/read-<tool>       bi-summarizer/                                       write/write-<tool>
        │  source-extract.json          │  bi-summary.json / .md                   │  write-report.json
        └──── agents/bi-read-handoff ───┘──── agents/bi-write-handoff ─────────────┘
                         orchestrated by agents/bi-migration-orchestrator
```

**17 tools can be read** and **6 can be written**. Any reader can feed any
writer through the summary: **97 source → target routes**, one summary can
feed several targets at once, and adding a tool means adding one reader or one writer, not
one converter per pair.

## Layout

| Folder | What it is |
|---|---|
| [`contracts/`](contracts/) | The hand-off formats: [`source-extract`](contracts/source-extract.md) (Read → Summarizer), [`bi-summary`](contracts/bi-summary.md) (Summarizer → Write), [`neutral-formula`](contracts/neutral-formula.md), [`write-report`](contracts/write-report.md). JSON schemas included. |
| [`read/`](read/) | One skill per source tool: assessment, discovery, auth, parsers, warehouse landing. Read-only. |
| [`bi-summarizer/`](bi-summarizer/SKILL.md) | The hub skill: procedure, review template, source-construct guide, worked example. |
| [`write/`](write/) | One skill per target tool: source-neutral builders + `refs/from-bi-summary.md` mapping guide. |
| [`agents/`](agents/) | The arrows: `bi-read-handoff`, `bi-summarizer-agent`, `bi-write-handoff`, and the `bi-migration-orchestrator`. |
| [`common/`](common/README.md) | Gate scripts shared by the Node-based writers. |
| `_tools/` | The scripts that produced this folder (they need the original source repository; kept for provenance). |

## Tools

| Tool | Read | Write | Assessment | Extract-to-warehouse |
|---|---|---|---|---|
| IBM Cognos Analytics | [`read-cognos`](read/read-cognos/SKILL.md) | — | ✅ | — |
| Domo | [`read-domo`](read/read-domo/SKILL.md) | — | ✅ | ✅ |
| GoodData | [`read-gooddata`](read/read-gooddata/SKILL.md) | — | ✅ | — |
| Hex | [`read-hex`](read/read-hex/SKILL.md) | — | ✅ | — |
| Looker | [`read-looker`](read/read-looker/SKILL.md) | — | ✅ | — |
| Metabase | [`read-metabase`](read/read-metabase/SKILL.md) | — | ✅ | — |
| MicroStrategy (Strategy One) | [`read-microstrategy`](read/read-microstrategy/SKILL.md) | — | ✅ | — |
| Mode | [`read-mode`](read/read-mode/SKILL.md) | — | ✅ | — |
| Omni | [`read-omni`](read/read-omni/SKILL.md) | [`write-omni`](write/write-omni/SKILL.md) | ✅ | — |
| Power BI | [`read-powerbi`](read/read-powerbi/SKILL.md) | [`write-powerbi`](write/write-powerbi/SKILL.md) | ✅ | ✅ |
| Qlik Sense / Qlik Cloud | [`read-qlik`](read/read-qlik/SKILL.md) | — | ✅ | — |
| Amazon QuickSight | [`read-quicksight`](read/read-quicksight/SKILL.md) | [`write-quicksight`](write/write-quicksight/SKILL.md) | ✅ | — |
| Sigma | — | [`write-sigma`](write/write-sigma/SKILL.md) | — | — |
| Sisense | [`read-sisense`](read/read-sisense/SKILL.md) | — | ✅ | — |
| Spotfire | [`read-spotfire`](read/read-spotfire/SKILL.md) | — | ✅ | — |
| Streamlit | [`read-streamlit`](read/read-streamlit/SKILL.md) | [`write-streamlit`](write/write-streamlit/SKILL.md) | ✅ | — |
| Tableau | [`read-tableau`](read/read-tableau/SKILL.md) | [`write-tableau`](write/write-tableau/SKILL.md) | ✅ | ✅ |
| ThoughtSpot | [`read-thoughtspot`](read/read-thoughtspot/SKILL.md) | — | ✅ | — |

### Writer readiness
| Target | Readiness |
|---|---|
| Omni | Agent-authored YAML: Omni REST client, branch publish |
| Power BI | Deterministic builder: PbiKit + neutral-formula → DAX translator, Fabric publish |
| Amazon QuickSight | Deterministic builder: QsKit + AWS CLI deploy |
| Sigma | Mature: canonical authoring specs + Sigma REST, readback and parity scripts |
| Streamlit | Deterministic builder: appgen (neutral app spec → app), SQL dialects |
| Tableau | Agent-authored .twb: XML writer + Tableau REST publish |

## Using it

**Claude Code:** copy `agents/*.md` to `<project>/.claude/agents/`. Copy the skill folders
(`read/read-*`, `bi-summarizer`, `write/write-*`) to `<project>/.claude/skills/`, or keep this
folder in the project and tell the orchestrator where it is (`SKILLS_HOME`). Then ask for a
migration, for example: "migrate the Sales Overview Tableau workbook to Power BI and Sigma".

**Any other agent (Cursor, Codex, Cortex Code, …):** read the orchestrator's steps in
`agents/bi-migration-orchestrator.md` and each skill's `SKILL.md`. The skills are plain
markdown + scripts.

**Per run**, everything lands in one folder:
`01-read/` (raw + native + source-extract.json) → `02-summary/` (bi-summary.json/.md, review.md)
→ `03-write-<target>/` (build-plan.md, build/, parity/, write-report.json).

**Runtimes:** Node 18+, Python 3.10+, Ruby 3.x (some readers and Sigma scripts), bash.
Each skill's `SKILL.md` lists the environment variables its scripts read.

## Design rules
1. Readers copy faithfully; only the summarizer interprets; writers build faithfully from the summary alone.
2. Every logic item carries plain English **and** a neutral formula (SQL-style with `${Table.Column}` refs). Grain, metric filters, windows and period comparisons are structured fields, so no meaning lives only in prose.
3. A human approves the summary before anything is built.
4. Nothing is silently dropped: extract items = summary items + gaps; summary items = write-report items.
5. Parity checks defined once in the summary are verified in every target.

## Provenance and limits
- The reader and builder code was taken from an any-to-any BI migration accelerator and reorganised for this hub. Each skill's `MANIFEST.json` names the original location of every file.
- The original pair-specific translators (for example DAX → Tableau calc) were deliberately **not** carried over. Translation now happens source → English/neutral formula (summarizer) and neutral formula → target (writer).
- The reader scripts emit their own native formats. The `bi-read-handoff` agent maps them to `source-extract.json`, and no reader emits it directly yet.
- Tableau and Omni writers are agent-authored (XML / YAML generation guided by the mapping refs), not deterministic builders yet.
- Assessment scoring was calibrated against the original Sigma converters' coverage.
