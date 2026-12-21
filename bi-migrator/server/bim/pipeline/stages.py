"""The pipeline's stages, and which BIM_Agents agent does each one.

The skills hub (BIM_Agents/README.md) runs Read(source) → BI Summary → Write(target). BI Migrator:

  (read)             no agent for a Qlik app: the Analysis reads it and BI Migrator writes
                     01-read/source-extract.json straight away; other sources: bi-read-handoff
  BI summary         bi-summarizer-agent  → 02-summary/bi-summary.json/.md, review.md
                     (starts by itself as soon as the report has been read, before Start)
  Pre-check          no agent: rebuilds the extract and checks what the summary says the build
                     needs (sources, open questions, Power BI Desktop, the Modeling MCP …).
                     Approving its gate approves the summary.
  Semantic model     bi-write-handoff: build plan + the data model in the target (Power BI: the
                     Power BI Modeling MCP, in two parts around the reviewer's Desktop sign-in)
  Visuals and pages  bi-write-handoff: the report's pages and visuals on that model
  Validation         bi-write-handoff: parity and write-report.json/.md
  Publish            (no agent) files only: the reviewer downloads 03-write-<target>/
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class StageSpec:
    name: str
    #: The BIM_Agents agent role for this stage (paths.AGENT_FILES), or None when no agent runs.
    role: str | None
    goal: str
    produce: str


STAGE_SPECS: tuple[StageSpec, ...] = (
    StageSpec(
        "BI summary", "summarize",
        "Turn 01-read/source-extract.json into the plain-English, tool-neutral BI summary in 02-summary/ "
        "(bi-summary.json, bi-summary.md, review.md) by following the bi-summarizer skill, then self-check it. "
        "The reviewer approves the summary at the Pre-check gate; do not record an approval yourself.",
        "counts (tables, metrics, calculated fields, pages, visuals), exact / interpreted / unresolved, blocker gaps and open questions",
    ),
    StageSpec(
        "Pre-check", None,
        "No agent: BI Migrator rebuilds 01-read/source-extract.json and checks what the summary says the build needs.",
        "the extract, the summary's data sources and open questions, and what the build stages need on this computer",
    ),
    StageSpec(
        "Semantic model", "write",
        "Steps 1 to 4 of your agent definition for the DATA MODEL ONLY: confirm review.md records approval, write "
        "03-write-<target>/build-plan.md mapping every summary item (model and report), then build the data model (tables and "
        "their connections to the actual source, relationships, measures, calculated columns, hierarchies, security) with the "
        "write-<target> skill into 03-write-<target>/build/. Pages and visuals are the next stage. Do not publish.",
        "model items built (built / adapted / placeholder / skipped), the source(s) the reviewer must sign in to, and blockers",
    ),
    StageSpec(
        "Visuals and pages", "write",
        "Build the report's pages and visuals with the write-<target> skill's builders on the data model already in "
        "03-write-<target>/build/ (don't rebuild or change the model). Update build-plan.md statuses for pages and visuals. "
        "Do not publish. Parity and the write report are the next stage.",
        "pages and visuals built (built / adapted / placeholder / skipped), files written, and blockers",
    ),
    StageSpec(
        "Validation", "write",
        "Steps 6 and 7 of your agent definition: run every parity check in the summary against the built target "
        "(or the warehouse with the target's generated queries), save evidence in 03-write-<target>/parity/, and write "
        "write-report.json and write-report.md. Report not_run with the reason when the target can't be queried.",
        "parity checks passed / failed / not run, items by status, and next steps for a person",
    ),
    StageSpec(
        "Publish", None,
        "Files only: the reviewer downloads the built project. Publishing to the target is done by hand for now.",
        "where the files are",
    ),
)
#: The read pass the BI summary stage runs first when no extract exists and BI Migrator can't read the source itself.
READ_SPEC = StageSpec(
    "Read", "read",
    "Extract mode of your agent definition: read the source with the read-<source> skill and write 01-read/ "
    "(raw/, native/, data/ when the source can render numbers per visual, source-extract.json, read-notes.md). "
    "Copy logic verbatim; interpreting it is the summary's job, which runs right after you.",
    "what was read (tables, calculations, pages, visuals), what couldn't be extracted, and anything that blocks the migration",
)
#: Stages that never stop at a review gate (the summary is reviewed at the Pre-check gate).
NO_GATE = {"BI summary"}
SPEC_BY_NAME = {s.name: s for s in STAGE_SPECS}
STAGE_NAMES = [s.name for s in STAGE_SPECS]

# Built-in vendor MCP servers → the platforms they serve. Others (bim-*, Playwright,
# warehouses, user-added) are offered on every route.
MCP_PLATFORMS: dict[str, tuple[str, ...]] = {
    "mv1": ("pb",), "mv2": ("pb",), "mv3": ("tb",), "mv4": ("ql",), "mv5": ("lk",), "mv6": ("ts",),
    "mv7": ("om",), "mv8": ("sg",), "mv9": ("sg",), "mp0": ("sg",), "mv10": ("qs",), "mv11": ("mb",),
    "mv12": ("ms",), "mv13": ("ss",), "mv14": ("gd",), "mv15": ("hx",), "mv16": ("do",),
}

# Built-in utilities the backend runs itself. Everything else in Customize → Utilities with a
# command is run as a command.
BUILTIN_UTILITY_NEEDS = {
    "ut1": None,  # environment doctor: implemented here
    "ut2": "bim-verify warehouse checks", "ut5": "bim-verify lint tools", "ut6": "bim-verify image comparison",
    "ut4": "a DAX formatter", "ut9": "the gap escalation tool", "ut10": "the evidence ledger", "ut11": "the notes writer",
}


def next_stage(stage: str) -> str | None:
    i = STAGE_NAMES.index(stage)
    return STAGE_NAMES[i + 1] if i + 1 < len(STAGE_NAMES) else None
