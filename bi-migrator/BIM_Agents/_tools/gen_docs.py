"""Generate SKILL.md for every read/write skill, README.md, capability-matrix.json and
common/README.md in "Skills Export/". Hand-written files (contracts/, agents/,
bi-summarizer/, */refs/from-bi-summary.md) are never touched.
usage: python gen_docs.py "<Skills Export dir>"   (after build_export.py)"""
import json, os, re, sys

OUT = os.path.abspath(sys.argv[1])
B = json.load(open(os.path.join(OUT, "_tools", "_build.json"), encoding="utf-8"))

DISPLAY = {"tableau": "Tableau", "powerbi": "Power BI", "qlik": "Qlik Sense / Qlik Cloud", "thoughtspot": "ThoughtSpot",
           "quicksight": "Amazon QuickSight", "looker": "Looker", "cognos": "IBM Cognos Analytics",
           "microstrategy": "MicroStrategy (Strategy One)", "sisense": "Sisense", "gooddata": "GoodData", "domo": "Domo",
           "hex": "Hex", "mode": "Mode", "metabase": "Metabase", "streamlit": "Streamlit", "spotfire": "Spotfire",
           "omni": "Omni", "sigma": "Sigma"}
READS = {
    "tableau": "Workbooks (.twb/.twbx), published datasources (.tds/.tdsx), calculated fields, LODs, table calcs, parameters, filters, dashboards and layout zones, custom SQL, view data (CSV) for parity, extracts / published-datasource data (landed to Snowflake or Databricks). Access: Tableau REST with a PAT, Tableau MCP, or local files.",
    "powerbi": "Semantic models (TMSL model.bim / TMDL), DAX measures, calculated columns and tables, Power Query (M), relationships, RLS roles, reports (PBIR / legacy Report-Layout), bookmarks; from .pbix/.pbit/PBIP files or Power BI Service / Fabric workspaces. Import-mode data can be landed to Snowflake.",
    "qlik": "Qlik Sense / Qlik Cloud apps: load script, variables, set-analysis expressions, master items, sheets and objects, data connections (on-prem and cloud).",
    "thoughtspot": "TML for models/worksheets, formulas, Liveboards and Answers; instance inventory through the REST API; rendered source screenshots.",
    "quicksight": "Analysis and dashboard definitions, datasets (joins, custom SQL, data prep), data sources, calculated fields, parameters, FilterGroups, sheets and visuals (AWS CLI / API).",
    "looker": "LookML projects (models, views, explores, joins, dimension groups, measures), LookML / user-defined dashboards and Looks (Looker API), rendered tiles.",
    "cognos": "Data modules, Framework Manager models, report specifications, content-store inventory (Cognos Analytics REST).",
    "microstrategy": "Schema objects (attributes, facts, tables), metrics, cubes, dossiers and reports (MicroStrategy REST).",
    "sisense": "ElastiCube / Live data models, dashboards and widgets, JAQL formulas (Sisense REST).",
    "gooddata": "Workspace logical data model (LDM), MAQL metrics, insights (visualization objects), dashboards, filter contexts (GoodData Cloud / .CN and Platform APIs).",
    "domo": "DataSets (schemas, connector lineage), Beast Modes, cards, pages, rendered card visuals; API/upload DataSets landed to Snowflake.",
    "hex": "Project export file (YAML): SQL cells, single-value / METRIC cells, EXPLORE charts, input parameters, app layout.",
    "mode": "Reports: SQL queries, charts, filters and parameters; live-run column samples (Mode REST API).",
    "metabase": "Questions (MBQL and native SQL), models, dashboards and dashcards, collections (Metabase REST API).",
    "streamlit": "Streamlit app Python source, read statically: queries, transforms, charts, widgets, pages.",
    "spotfire": "Analysis files (.dxp) and the exported manifest + source map: data tables, relations, expressions, visualizations, filtering schemes, document properties.",
    "omni": "Model YAML (views, topics, relationships, measures), dashboards and query views (Omni API, read-only).",
}
WRITES = {
    "sigma": dict(
        what="Sigma data models + workbooks through the Sigma REST API (data model spec, workbook spec, pages, controls, layout, RLS), with readback, warehouse parity and visual QA.",
        readiness="Mature. Includes the canonical Sigma authoring skills (`authoring/`) and the shared Sigma REST, gate and parity scripts used by the original converters.",
        start="Read `authoring/sigma-data-models/SKILL.md` and `authoring/sigma-workbooks/SKILL.md`, authenticate with `authoring/sigma-api/`, then follow `refs/from-bi-summary.md`."),
    "powerbi": dict(
        what="A Power BI Project (PBIP): semantic model (TMSL, Power Query partitions, relationships, DAX measures and calculated columns, what-if parameters, RLS) + PBIR report (pages, visuals, slicers). Optional publish to a Fabric / Power BI workspace; optional local check in Power BI Desktop.",
        readiness="Deterministic builder. `PbiKit` builds the model + report from neutral calls, and `sqlexpr.mjs` translates the summary's neutral formulas to DAX.",
        start="Write a small Node driver that walks `bi-summary.json` and calls `PbiKit` (see `refs/from-bi-summary.md`)."),
    "tableau": dict(
        what="A Tableau workbook (.twb): datasources with object-model relationships, calculated fields (incl. LOD and table calcs), parameters, worksheets, dashboards, filter actions. Optional publish via Tableau REST.",
        readiness="Agent-authored. Ships a Tableau-style XML writer (`xmlw.mjs`) and a REST client (`tableau-rest.mjs`); the agent generates the .twb XML from the summary and validates it by opening or publishing it.",
        start="Follow `refs/from-bi-summary.md`; begin from a Desktop-saved .twb for the same connection type."),
    "quicksight": dict(
        what="Amazon QuickSight data source, datasets (joins, custom SQL, calculated fields), analysis (sheets, visuals, filter groups, controls, parameters) and dashboard, deployed with the AWS CLI.",
        readiness="Deterministic builder. `QsKit` builds the definition from neutral calls; `qsdeploy.mjs` deploys it.",
        start="Write a small Node driver that walks `bi-summary.json` and calls `QsKit` (see `refs/from-bi-summary.md`)."),
    "streamlit": dict(
        what="A multi-page Streamlit app: one warehouse SQL query per visual, Altair charts, sidebar filters and parameters, page layout, plus a parity exporter.",
        readiness="Deterministic builder. `appgen.mjs` turns a neutral app spec into the app files; the neutral formulas are already SQL.",
        start="Convert `bi-summary.json` into the appgen spec (see `refs/from-bi-summary.md`), then call `generateApp` + `writeApp`."),
    "omni": dict(
        what="Omni model files (views, topics, relationships, measures, access filters) published to a new branch, plus dashboards.",
        readiness="Agent-authored. Ships the Omni REST client (`omni-api.mjs`: publish to branch, create dashboard, run query); the agent writes the YAML. Omni measures are SQL, so the neutral formulas map almost directly.",
        start="Follow `refs/from-bi-summary.md`."),
}

read_tools = sorted(k.split("read-")[1] for k in B["counts"] if k.startswith("read/"))
write_tools = sorted(k.split("write-")[1] for k in B["counts"] if k.startswith("write/"))
pair_mat = {}
for p in B["pairs"]:
    pair_mat.setdefault(p["source"], []).append(p["maturity"])
RANK = ["gold", "live", "foundation", "scaffold", "unlisted"]
best = lambda tool: min(pair_mat.get(tool, ["unlisted"]), key=RANK.index)


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    open(path, "w", encoding="utf-8", newline="\n").write(text.rstrip() + "\n")


ENV_RX = re.compile(r"""ENV\[['"]([A-Z][A-Z0-9_]{2,})['"]\]|ENV\.fetch\(['"]([A-Z][A-Z0-9_]{2,})|os\.environ(?:\.get)?[\[(]['"]([A-Z][A-Z0-9_]{2,})|getenv\(['"]([A-Z][A-Z0-9_]{2,})|process\.env\.([A-Z][A-Z0-9_]{2,})|\$\{?([A-Z][A-Z0-9_]*_(?:URL|TOKEN|SECRET|KEY|USER|USERNAME|PASSWORD|SITE|HOST|SERVER|NAME|ID|REGION|PROFILE|ACCOUNT|WORKSPACE|TENANT))\b""")
NOISE = {"HOME", "PATH", "USER", "TMPDIR", "PWD", "LANG", "LC_ALL", "SHELL", "CI", "DEBUG", "NODE_ENV", "PYTHONPATH"}


def env_vars(skill_dir, exclude_prefix=()):
    found = set()
    for cur, _, files in os.walk(skill_dir):
        for f in files:
            if f.endswith((".rb", ".py", ".mjs", ".sh", ".ts", ".ps1")):
                try:
                    t = open(os.path.join(cur, f), encoding="utf-8", errors="replace").read()
                except OSError:
                    continue
                for m in ENV_RX.finditer(t):
                    v = next(g for g in m.groups() if g)
                    if v not in NOISE and not v.startswith(exclude_prefix):
                        found.add(v)
    return sorted(found)


def has(key, d):
    return d in B["has"].get(key, [])


def inv_table(key):
    rows = B["inventory"].get(key, [])
    if not rows:
        return "_No standalone scripts. Use `assessment/` and follow `../../agents/bi-read-handoff.md`._"
    return "| Script | What it does (from its header) |\n|---|---|\n" + "\n".join(rows)


# ---------------------------------------------------------------- read skills
for tool in read_tools:
    key = f"read/read-{tool}"
    d = os.path.join(OUT, "read", f"read-{tool}")
    name = DISPLAY[tool]
    env = env_vars(d)
    src_env = [v for v in env if not v.startswith("SIGMA_")]
    parts = [f"""---
name: read-{tool}
description: Read-only extraction from {name} for the BI hub. Inventories the {name} estate (assessment), extracts a chosen object's model, calculations, visuals, filters, layout and security, and hands them on as source-extract.json for the BI Summarizer. Never writes to {name}.
---

# Read from {name}

**Pipeline position:** `read-{tool}` → `source-extract.json` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → any `write-<tool>`

## What can be read
{READS[tool]}

## How to use
1. **Choose what to migrate** (optional):"""]
    if has(key, "assessment"):
        parts.append("   `assessment/` is a complete read-only skill. `cd assessment` and follow its `SKILL.md` "
                     "to inventory the estate and get a value/cost-ranked shortlist. Its complexity scores were "
                     "calibrated against the original converters' coverage; treat them as relative effort, not a promise.")
    else:
        parts.append("   no assessment skill for this tool; list objects with the discovery scripts below.")
    parts.append(f"""2. **Extract the object.** Run the entry-point scripts below from this folder (`cd read/read-{tool}`).
   Save untouched artifacts to `<run>/01-read/raw/` and script outputs to `<run>/01-read/native/`.""")
    if has(key, "extract-to-warehouse"):
        sub = ", ".join(f"`{x}`" for x in sorted(os.listdir(os.path.join(d, "extract-to-warehouse"))))
        parts.append(f"3. **Land non-warehouse data** (extracts, uploads, Import mode) with `extract-to-warehouse/` ({sub}). Each is a complete skill with its own `SKILL.md`.")
    parts.append(f"""{4 if has(key, 'extract-to-warehouse') else 3}. **Hand off.** Map the native outputs to `<run>/01-read/source-extract.json` per
   [`../../contracts/source-extract.md`](../../contracts/source-extract.md). Copy expressions verbatim and do not interpret them.
   The [`bi-read-handoff`](../../agents/bi-read-handoff.md) agent does this step.
   How {name} constructs read into English is covered in [`../../bi-summarizer/refs/source-constructs.md`](../../bi-summarizer/refs/source-constructs.md).

## Entry points
{inv_table(key)}
""")
    if has(key, "samples"):
        parts.append("`samples/` holds example source artifacts (exports, fixtures) for dry runs without credentials.\n")
    parts.append("## Credentials\n")
    if src_env:
        parts.append(f"Environment variables read by these scripts (set only the ones your access method needs; check each script's header): "
                     + ", ".join(f"`{v}`" for v in src_env) + ".")
    else:
        parts.append("File-based: no credentials are needed when you start from exported files.")
    if len(src_env) != len(env):
        parts.append("\nSome helper scripts also accept `SIGMA_*` variables. They are carried over from the original converters and are **not needed for reading**.")
    parts.append(f"""
## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`, bash for `.sh`. Scripts use
paths relative to this folder. `MANIFEST.json` lists every file and its origin.

Maturity of the logic these readers came from: **{best(tool)}**.""")
    write(os.path.join(d, "SKILL.md"), "\n".join(parts))

# ---------------------------------------------------------------- write skills
for tool in write_tools:
    key = f"write/write-{tool}"
    d = os.path.join(OUT, "write", f"write-{tool}")
    name, w = DISPLAY[tool], WRITES[tool]
    env = env_vars(d)
    parts = [f"""---
name: write-{tool}
description: Build {name} content from an approved BI Summary (bi-summary.json). Translates the summary's plain-English + neutral-formula logic into {name} constructs, builds and optionally publishes, then verifies parity against the summary's checks. Works for any source tool, because it only reads the BI Summary.
---

# Write to {name}

**Pipeline position:** any `read-<tool>` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → `bi-summary.json` → `write-{tool}`

## What gets written
{w['what']}

**Readiness:** {w['readiness']}

## How to use
1. Input: `<run>/02-summary/bi-summary.json` with approval recorded in `review.md` ([contract](../../contracts/bi-summary.md)).
2. Mapping guide: **[`refs/from-bi-summary.md`](refs/from-bi-summary.md)**, neutral formula + grain / filters / window / time intelligence → {name}.
3. {w['start']}
4. Write `<run>/03-write-{tool}/build-plan.md` first (every summary id → target construct), then build into `build/`.
5. Verify `parity_checks` and write `write-report.json` / `.md` per [`../../contracts/write-report.md`](../../contracts/write-report.md).
The [`bi-write-handoff`](../../agents/bi-write-handoff.md) agent runs these steps.

## Building blocks
{inv_table(key)}
"""]
    if tool == "sigma":
        parts.append("### Authoring skills (`authoring/`)\n" + "\n".join(
            f"- [`authoring/{s}/`](authoring/{s}/SKILL.md)" for s in sorted(os.listdir(os.path.join(d, "authoring")))) + "\n")
    if tool != "sigma":
        parts.append("Optional gates shared by the Node builders: [`../../common/`](../../common/README.md).\n")
    parts.append("## Credentials\n")
    parts.append(("Environment variables read by these scripts: " + ", ".join(f"`{v}`" for v in env) + ".")
                 if env else "None for file output; publishing uses the target's own sign-in (see the scripts).")
    parts.append("\n## Runtime\nNode 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`. `MANIFEST.json` lists every file and its origin.")
    write(os.path.join(d, "SKILL.md"), "\n".join(parts))

# ---------------------------------------------------------------- common
write(os.path.join(OUT, "common", "README.md"), """# common/

Gate scripts shared by the Node-based writers (Power BI, Tableau, QuickSight, Streamlit, Omni).
They check a build folder: `doctor.*` (runtime present), `assert-doctor-ran.*`,
`assert-outputs.*` (expected files exist), `assert-gaps-reviewed.*` (every gap acknowledged),
`assert-parity.*` (parity report passes). Python and Ruby versions are equivalent. Use either.
Library: `scripts/lib/node_gates.{py,rb}`. Optional. The write agent may use them as a
pre-publish checklist.""")

# ---------------------------------------------------------------- matrix + README
matrix = {"architecture": "read-<source> -> bi-summary (plain English + neutral formulas) -> write-<target>",
          "read": {t: {"display": DISPLAY[t], "skill": f"read/read-{t}", "reads": READS[t],
                       "assessment": has(f"read/read-{t}", "assessment"),
                       "extract_to_warehouse": has(f"read/read-{t}", "extract-to-warehouse"),
                       "origin_maturity": best(t)} for t in read_tools},
          "write": {t: {"display": DISPLAY[t], "skill": f"write/write-{t}", "writes": WRITES[t]["what"],
                        "readiness": WRITES[t]["readiness"]} for t in write_tools},
          "routes": len(read_tools) * len(write_tools) - len(set(read_tools) & set(write_tools))}
write(os.path.join(OUT, "capability-matrix.json"), json.dumps(matrix, indent=2))

tick = lambda b: "✅" if b else "—"
rows = []
for t in sorted(set(read_tools) | set(write_tools)):
    r, wr = t in read_tools, t in write_tools
    rows.append(f"| {DISPLAY[t]} | " + (f"[`read-{t}`](read/read-{t}/SKILL.md)" if r else "—") + " | "
                + (f"[`write-{t}`](write/write-{t}/SKILL.md)" if wr else "—") + " | "
                + (tick(has(f'read/read-{t}', 'assessment')) if r else "—") + " | "
                + (tick(has(f'read/read-{t}', 'extract-to-warehouse')) if r else "—") + " |")
LABEL = {"sigma": "Mature: canonical authoring specs + Sigma REST, readback and parity scripts",
         "powerbi": "Deterministic builder: PbiKit + neutral-formula → DAX translator, Fabric publish",
         "quicksight": "Deterministic builder: QsKit + AWS CLI deploy",
         "streamlit": "Deterministic builder: appgen (neutral app spec → app), SQL dialects",
         "tableau": "Agent-authored .twb: XML writer + Tableau REST publish",
         "omni": "Agent-authored YAML: Omni REST client, branch publish"}
wrows = "\n".join(f"| {DISPLAY[t]} | {LABEL[t]} |" for t in write_tools)
readme = f"""# Skills Export: BI Read → BI Summary → BI Write

A self-contained set of agent skills for moving BI content between tools through a
**plain-English hub** instead of point-to-point converters:

```
 Read(A, B, C, …)  ──▶  BI Summarizer (plain English + neutral formulas)  ──▶  Write(A, B, C, …)
   read/read-<tool>       bi-summarizer/                                       write/write-<tool>
        │  source-extract.json          │  bi-summary.json / .md                   │  write-report.json
        └──── agents/bi-read-handoff ───┘──── agents/bi-write-handoff ─────────────┘
                         orchestrated by agents/bi-migration-orchestrator
```

**{len(read_tools)} tools can be read** and **{len(write_tools)} can be written**. Any reader can feed any
writer through the summary: **{matrix['routes']} source → target routes**, one summary can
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
{chr(10).join(rows)}

### Writer readiness
| Target | Readiness |
|---|---|
{wrows}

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
2. Every logic item carries plain English **and** a neutral formula (SQL-style with `${{Table.Column}}` refs). Grain, metric filters, windows and period comparisons are structured fields, so no meaning lives only in prose.
3. A human approves the summary before anything is built.
4. Nothing is silently dropped: extract items = summary items + gaps; summary items = write-report items.
5. Parity checks defined once in the summary are verified in every target.

## Provenance and limits
- The reader and builder code was taken from an any-to-any BI migration accelerator and reorganised for this hub. Each skill's `MANIFEST.json` names the original location of every file.
- The original pair-specific translators (for example DAX → Tableau calc) were deliberately **not** carried over. Translation now happens source → English/neutral formula (summarizer) and neutral formula → target (writer).
- The reader scripts emit their own native formats. The `bi-read-handoff` agent maps them to `source-extract.json`, and no reader emits it directly yet.
- Tableau and Omni writers are agent-authored (XML / YAML generation guided by the mapping refs), not deterministic builders yet.
- Assessment scoring was calibrated against the original Sigma converters' coverage.
"""
write(os.path.join(OUT, "README.md"), readme)
os.remove(os.path.join(OUT, "_tools", "_build.json"))
print("docs written:", len(read_tools), "read,", len(write_tools), "write")
