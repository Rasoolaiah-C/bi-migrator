"""Agent runners: Claude Code CLI per stage (t2p's approach), or a dry-run stand-in.

The agent does the migration work, by following BIM_Agents. Per stage, ClaudeCodeAgent:

1. builds a plugin for this run (`<stage run>/bim-skills/`) holding exactly the skills switched on
   in Customize that apply to the route and to this stage's role (read-<source>, bi-summarizer or
   write-<target>, plus the person's own): built-ins are linked to their folder in BIM_Agents (no
   copies), the person's own skills are written out as SKILL.md with their instructions;
2. gives Claude Code the stage's agent definition from BIM_Agents/agents/ (bi-read-handoff,
   bi-summarizer-agent or bi-write-handoff) as its brief, and starts it in the migration's run
   folder (WORK: 01-read/, 02-summary/, 03-write-<target>/), with SKILLS_HOME = BIM_Agents:

    claude -p --output-format stream-json --verbose --plugin-dir <stage run>/bim-skills
           --mcp-config <stage run>/mcp.json --strict-mcp-config --model <id> --max-turns <n>
           --permission-mode acceptEdits --add-dir <stage run> <WORK> <input> <BIM_Agents>
           --allowedTools mcp__<server>… Read Write Edit Glob Grep Skill Bash(node:*) Bash(python:*)…
           --disallowedTools PowerShell WebFetch WebSearch Bash(rm:*) Bash(curl:*) …

   The shell runs the skills' interpreters (node, python, ruby) and basic folder commands only.
   Prompt on stdin.

Secrets: mcp.json only holds ${BIM_SECRET_n} placeholders; the values are set in the CLI's
environment for that one run, so they are never on disk, in the prompt, or in the transcript we keep.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol

from ..settings import MODELS, Settings
from .stages import READ_SPEC, SPEC_BY_NAME

Emit = Callable[[str, str, dict[str, Any] | None], None]


@dataclass
class McpServer:
    name: str
    transport: str  # Local command | Remote URL
    endpoint: str
    env: dict[str, str] = field(default_factory=dict)  # decrypted secrets, backend only
    plain_env: dict[str, str] = field(default_factory=dict)  # non-secret settings, written into mcp.json
    argv: list[str] | None = None  # exact command line, instead of splitting `endpoint`


@dataclass
class SkillRef:
    """A skill for this run: a folder in BIM_Agents (built-in), or instructions (the person's own)."""

    name: str
    description: str = ""
    folder: Path | None = None
    instructions: str | None = None

    @property
    def slug(self) -> str:
        return re.sub(r"[^a-z0-9]+", "-", self.name.lower()).strip("-") or "skill"


@dataclass
class StageContext:
    job_id: str
    job_name: str
    stage: str
    attempt: int
    source: str
    target: str
    source_name: str
    target_name: str
    publish_to: str | None
    #: The route through the hub, e.g. "read-qlik → bi-summarizer → write-powerbi".
    route: str | None
    maturity: str | None
    feedback: str | None
    settings: Settings
    #: This stage attempt's own folder (transcript, mcp.json, stage-result.json, the skills plugin).
    run_dir: Path
    excluded: list[str]
    #: The migration's run folder in the hub's terms (01-read/, 02-summary/, 03-write-<target>/),
    #: shared by every stage and checked by the gates.
    work_dir: Path
    mcp: list[McpServer]
    #: Skills switched on in Customize for this route and this stage's role.
    skills: list[SkillRef]
    #: The uploaded source export (unzipped), when the person gave one. Read-only.
    input_dir: Path | None = None
    #: The export folder inside input_dir, when the reader recognises one (Qlik today).
    export_dir: Path | None = None
    #: BIM_Agents (SKILLS_HOME).
    agents_dir: Path | None = None
    #: The matrix tool keys of the route's reader and writer (qlik, powerbi …).
    read_key: str | None = None
    write_key: str | None = None
    #: The stage's agent role (read, summarize, write) and its definition in BIM_Agents/agents/.
    role: str | None = None
    agent_file: Path | None = None
    #: A saved connection's sign-in as the skill's environment variables (decrypted; process env only,
    #: never written anywhere) and the connection's name, for the prompt.
    signin: dict[str, str] = field(default_factory=dict)
    signin_from: str | None = None
    #: The report picked from the source connection ({id, name, kind, folder}), when not uploaded.
    source_object: dict[str, Any] | None = None
    #: The reviewer's answers to the summary's open questions ("Q: … / A: …"), given in the app.
    answers: list[str] = field(default_factory=list)
    #: Power BI: the reviewer confirmed the project is open in Power BI Desktop, signed in and refreshed.
    desktop_connected: dict[str, Any] | None = None


@dataclass
class AgentResult:
    ok: bool
    summary: str
    stats: dict[str, Any] = field(default_factory=dict)
    error: str | None = None
    cancelled: bool = False


class Agent(Protocol):
    name: str

    def run(self, ctx: StageContext, emit: Emit, cancel: threading.Event) -> AgentResult: ...


# ---------------------------------------------------------------- skills for the run


#: Shell commands the skills' scripts need: their interpreters, and moving around the run folder.
SHELL_ALLOWED = ["node", "python", "python3", "py", "ruby", "bundle", "cd", "mkdir", "cp", "ls", "cat", "unzip"]
#: Never: deleting, fetching from the web, PowerShell, pushing anywhere.
DENIED = ["PowerShell", "WebFetch", "WebSearch", "Bash(rm:*)", "Bash(rmdir:*)", "Bash(curl:*)", "Bash(wget:*)",
          "Bash(git push:*)", "Bash(powershell:*)", "Bash(pwsh:*)"]


def shell_tools() -> list[str]:
    return [f"Bash({c}:*)" for c in SHELL_ALLOWED]


def agent_brief(agent_file: Path | None) -> str:
    """The agent definition's body (without its frontmatter)."""
    if not agent_file or not agent_file.is_file():
        return ""
    text = agent_file.read_text(encoding="utf-8", errors="replace")
    if text.startswith("---"):
        end = text.find("\n---", 3)
        text = text[end + 4:] if end != -1 else text
    return text.strip()


def _link(target: Path, link: Path) -> None:
    """Link a skill folder into the run's plugin (a junction on Windows, a symlink elsewhere)."""
    if os.name == "nt":
        import _winapi  # noqa: PLC0415 — Windows only; junctions need no admin rights

        _winapi.CreateJunction(str(target), str(link))
    else:
        link.symlink_to(target, target_is_directory=True)


def build_skills_plugin(skills: list[SkillRef], dest: Path) -> list[str]:
    """Write <dest>/.claude-plugin/plugin.json and skills/<name>/; returns the skill names it holds."""
    if dest.exists():
        shutil.rmtree(dest)
    (dest / ".claude-plugin").mkdir(parents=True)
    (dest / ".claude-plugin" / "plugin.json").write_text(json.dumps({
        "name": "bim-skills", "version": "1.0.0",
        "description": "The skills switched on in BI Migrator's Customize for this migration stage.",
    }, indent=2), encoding="utf-8")
    (dest / "skills").mkdir()
    names: list[str] = []
    for s in skills:
        target = dest / "skills" / (s.folder.name if s.folder else s.slug)
        if target.exists():
            continue
        if s.folder:
            try:
                _link(s.folder.resolve(), target)
            except OSError:
                shutil.copytree(s.folder, target, ignore=shutil.ignore_patterns("fixtures", "tests", "node_modules"))
        else:
            target.mkdir()
            desc = (s.description or s.name).replace("\n", " ").strip()
            (target / "SKILL.md").write_text(f"---\nname: {s.slug}\ndescription: {desc}\n---\n\n{s.instructions or desc}\n", encoding="utf-8")
        names.append(target.name)
    return names


def build_prompt(ctx: StageContext) -> str:
    spec = READ_SPEC if ctx.role == "read" else SPEC_BY_NAME[ctx.stage]
    s = ctx.settings
    result_file = ctx.run_dir / "stage-result.json"
    agent_name = ctx.agent_file.stem if ctx.agent_file else None
    brief = agent_brief(ctx.agent_file)
    built_in = [k for k in ctx.skills if k.folder]
    own = [k.name for k in ctx.skills if not k.folder]
    home = ctx.agents_dir
    lines = [
        f"You are BI Migrator's migration agent, working on the stage “{ctx.stage}” of migration {ctx.job_id} "
        f"(“{ctx.job_name}”), {ctx.source_name} → {ctx.target_name}"
        + (" (to be published to Microsoft Fabric later)" if ctx.publish_to == "fabric" else "") + ".",
        f"The route goes through the BI skills hub: {ctx.route or 'unknown'} (maturity: {ctx.maturity or 'unknown'}).",
        "",
    ]
    if brief:
        lines += [
            f"In this stage you are the `{agent_name}` agent. Its definition, from BIM_Agents/agents/{ctx.agent_file.name}:",
            "",
            "<agent-definition>",
            brief,
            "</agent-definition>",
            "",
        ]
    else:
        lines += ["The agent definition for this stage isn't in BIM_Agents/agents/, so follow the skills below and the contracts.", ""]
    lines += [
        f"This stage only: {spec.goal}",
        "",
        "Where things are:",
        f"- SKILLS_HOME (BIM_Agents, read-only): {home}" if home else "- SKILLS_HOME: BIM_Agents is missing; report that the skills aren't installed.",
        f"- <run>, the run folder the contracts talk about, and your working directory: {ctx.work_dir}",
        f"- Source tool: `{ctx.read_key}` (read/read-{ctx.read_key}). Target tool: `{ctx.write_key}` (write/write-{ctx.write_key}).",
    ]
    if built_in:
        lines.append("- Skills loaded for this stage (also under SKILLS_HOME): "
                     + ", ".join(f"{k.name}" for k in built_in) + ". Open each one's SKILL.md before using its scripts.")
    if own:
        lines.append(f"- The reviewer's own skills, which apply on top: {', '.join(own)}.")
    so = ctx.source_object
    fetched = bool(ctx.export_dir and (ctx.export_dir / "bim-fetch.json").is_file())
    if so:
        lines.append(f"- The report to migrate: “{so.get('name')}” ({so.get('kind') or 'object'} id {so.get('id')}"
                     + (f", in {so.get('folder')}" if so.get("folder") else "") + "). It was picked from the source connection; "
                     + ("BI Migrator has already fetched its whole definition (see below)." if ctx.role == "read" and fetched else
                        "read it through the source's API with the sign-in below (the skill's discovery/export scripts), "
                        "saving what you fetch in 01-read/raw/." if ctx.role == "read" else "it is the object_id in the source extract."))
    if ctx.role == "read":
        if ctx.export_dir:
            lines.append(f"- The source export is already copied, untouched, to {ctx.work_dir / '01-read' / 'raw' / 'export'} "
                         f"(original, read-only: {ctx.export_dir}). Don't copy it again; work from that folder.")
            if fetched:
                lines.append("- It is a complete live fetch by BI Migrator (bim-fetch.json): load script, connections, variables, "
                             "master items and every sheet's full property tree. Don't run the skill's discovery scripts or qlik-cli "
                             "(they aren't needed and qlik-cli isn't installed). What isn't in it isn't in the app: say so plainly, "
                             "don't ask the reviewer to install tools or fetch it again.")
        elif ctx.input_dir:
            lines.append(f"- The source the reviewer uploaded (read-only; copy what you need into 01-read/raw/): {ctx.input_dir}")
            from bim_mcp.read import uploads  # noqa: PLC0415

            notes = (uploads.described(ctx.input_dir) or {}).get("notes") or []
            if notes:
                lines.append("- BI Migrator already unpacked the packed files (read the unpacked copies; the packed file can't be "
                             "read as it is): " + " ".join(notes))
        elif not so:
            lines.append("- No source file was uploaded and no report was picked. Read through the source's API with the sign-in "
                         "below; if there is none, stop and say the reviewer needs to upload an export or pick a report.")
    if ctx.signin:
        lines.append(f"- Signed in for you with the saved connection “{ctx.signin_from}”: these environment variables are set "
                     f"for the skill's scripts: {', '.join(sorted(ctx.signin))}. Use them as the skill says; never print, "
                     "echo or write their values.")
    lines += [
        "- MCP tools: bim-verify checks each hand-off against the contracts (check_extract, check_summary, check_plan, "
        "check_report, check_parity); bim-read describes an uploaded Qlik export. Vendor servers may help where they connect.",
        "",
        "Rules:",
        "- Use the Bash tool to run the skills' scripts (node, python, ruby) and cd, mkdir, cp, ls. PowerShell, deleting files "
        "and downloading from the web aren't allowed.",
        "- Never change anything in SKILLS_HOME. Write only inside the run folder.",
        f"- Put any helper scripts or scratch files you write in {ctx.run_dir / 'scratch'}, not a temp or scratchpad "
        "folder, so the reviewer can see everything that ran.",
        "- Never publish, sign in interactively, or write to the source or target system: files only.",
        "- Never record an approval in 02-summary/review.md or a decision in signoff.json: approving the summary and "
        "signing off gaps and parity differences are the reviewer's decisions, made in BI Migrator.",
        "- Never edit generated files to pass a check: fix the cause and run the step again.",
        "- Do not ask for or print credentials.",
        f"- When something can't be carried over: {'build a clearly named placeholder and list it' if s.on_unconvertible == 'placeholder' else 'stop and report it'}.",
        f"- Number check tolerance: {s.number_tolerance}. Look-alike threshold: {s.look_alike}%.",
        {"structure": "- You may read structure only (names, types, formulas), never data values.",
         "samples": "- You may read structure and small data samples (up to 100 rows) to check results.",
         "results": "- You may read structure, samples and query results."}[s.agent_sees],
    ]
    lines += connection_rules(ctx)
    if ctx.excluded:
        lines.append(f"- The reviewer left these out of scope (record them as 'not migrated: out of scope', never silently drop them): "
                     f"{', '.join(ctx.excluded[:200])}.")
    if ctx.answers:
        lines += ["", "The reviewer answered these open questions in BI Migrator. Treat them as answered (including blocking "
                  "ones), follow the answers, and, if you write or revise the summary, record each answer in its open_questions entry:",
                  *ctx.answers]
    if ctx.feedback:
        lines += ["", "The reviewer asked for this on the previous attempt (change only what they asked, keep ids stable):", ctx.feedback]
    lines += [
        "",
        f"When you finish, write {result_file}: "
        f'{{"summary": "<one or two plain sentences>", "stats": {{...}}, "issues": [{{"item": "...", "problem": "..."}}]}} '
        f"covering {spec.produce}. stats holds at most 6 headline figures for the reviewer, with plain-English "
        f'labels and short values, e.g. {{"Tables": 4, "Metrics": 13, "Unresolved": 2}}; details belong in issues. '
        f"Then reply with the summary.",
    ]
    return "\n".join(lines)


CONNECTION_FIELDS = ("id, type, host (server, account or URL), port, database, schema, warehouse, path (file, folder or "
                     "library location), auth (the sign-in method only, e.g. 'SQL login', 'Microsoft Entra', 'key pair'), note")


def connection_rules(ctx: StageContext) -> list[str]:
    """Data sources: carried from the source report to the target as connection details, never as data or secrets."""
    out: list[str] = []
    if ctx.role == "read":
        out += [
            f"- Data sources: record every source the report reads in source-extract.json `connections[]` with {CONNECTION_FIELDS}, "
            "and point each table's `connection`/`physical` at it. Take them from the report's connections and load script "
            "(for Qlik: 01-read/raw/…/connections.yml and data-references.json: LIB CONNECT targets, SQL tables, lib:// files). "
            "Never record a password, token, key or connection-string secret (they are masked as ***). "
            "If the data lives only inside the source tool (for example files in Qlik Cloud storage), say so in `note`.",
        ]
    if ctx.role == "summarize":
        out += [
            f"- Data sources: carry each connection into bi-summary.json `data_sources[]` with the same details ({CONNECTION_FIELDS}) "
            "so the writer can connect the target to the actual source; tables keep `physical` {database, schema, table} or {sql}. "
            "Never secrets. If a source can't be reached from other tools (data only inside the source tool), add a blocking "
            "open question asking where the target should read it from.",
        ]
    if ctx.role == "write" and (ctx.work_dir / "connections.json").is_file():
        out += [
            f"- Where the data is: {ctx.work_dir / 'connections.json'} `dataSources` has, per summary data source id, the details "
            "BI Migrator resolved at Pre-check (host, port, database, schema, warehouse, httpPath, path, sign-in method; `from` says "
            "where they came from). Use them over the summary's data_sources when they differ; entries with `complete: false` have "
            "no server yet, so give that source a clearly named location parameter. Never secrets.",
        ]
    if ctx.role == "write" and ctx.write_key == "powerbi":
        name = re.sub(r"[^A-Za-z0-9 _-]+", "", ctx.job_name).strip() or "Model"
        build = ctx.work_dir / "03-write-powerbi" / "build"
        conn = ctx.desktop_connected or {}
        if ctx.stage == "Semantic model" and not conn:
            out += [
                "- Power BI semantic model, part 1 of 2 (this attempt): connect to the ACTUAL source, read no data.",
                "  1. Build the semantic model with the Power BI Modeling MCP tools (the server named “Power BI Modeling MCP”): "
                "create a new offline model, add Power Query parameters (named_expression_operations CreateParameter) holding each "
                "data source's real connection details from the summary's data_sources (server/host, database, schema, warehouse, "
                "path), then one table per summary table with its columns and an import-mode M partition that reads the real source "
                "table or SQL through those parameters with the matching Power BI connector (Sql.Database, Snowflake.Databases, "
                "Databricks.Catalogs, GoogleBigQuery.Database, PostgreSQL.Database, Odbc …; files: Csv.Document(File.Contents(…)) "
                "or Folder/SharePoint). Never put a user name or password in M: Power BI Desktop asks for the sign-in on refresh. "
                "If a source has no Power BI connector (e.g. Qlik Cloud data files, QVD), give it a location parameter and a clearly "
                "named placeholder partition, and list it as a gap. Do NOT add relationships, measures, calculated columns, "
                "hierarchies or RLS yet: they are part 2, done in the open model after the reviewer connects.",
                f"  2. Export the model as TMDL (database_operations ExportToTmdlFolder) to {build / (name + '.SemanticModel') / 'definition'}, "
                "with a definition.pbism (version 4.0 or later) beside it.",
                f"  3. So the project opens in Power BI Desktop: a minimal report ({build / (name + '.Report')}, one blank page, bound "
                f"byPath to that model) and {build / (name + '.pbip')}. Pages and visuals come in the next stage.",
                "  4. Don't refresh, query or read any data. List in stage issues which source(s) the reviewer will need to sign in "
                "to. BI Migrator then asks the reviewer to open the project in Power BI Desktop, sign in and refresh.",
            ]
        elif ctx.stage == "Semantic model":
            out += [
                "- Power BI semantic model, part 2 of 2 (this attempt): finish the model in the open, connected project with the "
                "Power BI Modeling MCP.",
                (f"  1. BI Migrator opened {conn.get('pbip') or build / (name + '.pbip')} in Power BI Desktop itself (the sources need "
                 "no sign-in). Connect to it with the MCP (connection_operations: connect to Power BI Desktop, by that file name; if it "
                 "isn't listed yet, wait a few seconds and look again, up to about a minute), then refresh the model through the MCP so "
                 "the tables load (Power BI reads the files; you read no data). If a refresh fails, say which table and why."
                 if conn.get("auto") else
                 f"  1. The reviewer opened {conn.get('pbip') or build / (name + '.pbip')} in Power BI Desktop, signed in to the source "
                 "and refreshed. Connect to it with the MCP (connection_operations: connect to Power BI Desktop, by that file name). "
                 "If it isn't open, stop and say so: don't build anything offline instead."),
                "  2. From 02-summary/bi-summary.json, send the parsed model to the MCP: relationships (cardinality, direction, "
                "active), calculated columns, measures (translate each neutral formula to DAX; the skill's sqlexpr.mjs helps; keep "
                "names, formats and display folders), hierarchies, RLS roles, descriptions. Use transactions; fix and retry any "
                "object the engine rejects.",
                "  3. Validate: every measure and calculated column must compile (dax_query_operations validate, or a query that "
                "returns no rows). Don't read data values.",
                "  4. Export the finished model as TMDL (database_operations ExportToTmdlFolder) to "
                f"{ctx.work_dir / '03-write-powerbi' / 'model-export' / 'definition'}. BI Migrator copies it into the project, so the "
                "reviewer doesn't need to save in Desktop. Update build-plan.md statuses for the model items.",
            ]
        elif ctx.stage == "Visuals and pages":
            out += [
                f"- Power BI report: the model is finished and saved in {build / (name + '.SemanticModel')} (the reviewer saved it "
                "from Power BI Desktop). Don't change or rebuild it: read its TMDL for table, column and measure names.",
                f"  Build the pages and visuals with the write-powerbi skill's builder (PbiKit) into {build / (name + '.Report')} "
                "only, bound byPath to that model, keeping the .pbip. The MCP can't build report pages. Say in the stage summary "
                "that the reviewer should close and reopen the project in Power BI Desktop to see the pages.",
            ]
        elif ctx.stage == "Validation":
            from .datacheck import prompt_lines  # noqa: PLC0415 — datacheck imports this module

            offline = prompt_lines(ctx)
            out += [
                "- Power BI validation: the model and report are built; don't change them. Write write-report.json/.md: every "
                "summary item with its status; " + ("parity checks as below." if offline else
                "parity checks `not_run` with the reason 'reading data isn't allowed in this migration' unless you were "
                "allowed to read query results."),
                *offline,
            ]
    if ctx.role in ("summarize", "write") and ctx.stage != "Validation":
        from .sourcedata import prompt_lines as data_lines  # noqa: PLC0415  (sourcedata imports this module)

        out += data_lines(ctx)
    return out


def build_mcp_config(servers: list[McpServer]) -> tuple[dict[str, Any], dict[str, str]]:
    """Returns (config with ${VAR} placeholders, env values to pass to the CLI process)."""
    config: dict[str, Any] = {"mcpServers": {}}
    env: dict[str, str] = {}
    n = 0
    for srv in servers:
        refs: dict[str, str] = {}
        for k, v in srv.env.items():
            n += 1
            var = f"BIM_SECRET_{n}"
            env[var] = v
            refs[k] = "${" + var + "}"
        key = "".join(c if c.isalnum() or c in "-_" else "-" for c in srv.name.lower()).strip("-") or f"server-{n}"
        if srv.transport == "Remote URL":
            entry: dict[str, Any] = {"type": "http", "url": srv.endpoint}
            if refs:
                # Remote servers take credentials as headers (e.g. Authorization).
                entry["headers"] = refs
        else:
            parts = srv.argv or srv.endpoint.split()
            entry = {"command": parts[0], "args": parts[1:]}
            if refs or srv.plain_env:
                entry["env"] = {**srv.plain_env, **refs}
        config["mcpServers"][key] = entry
    return config, env


# ---------------------------------------------------------------- runners


class DryRunAgent:
    """Walks the stages without doing the work. Used when Claude Code isn't installed."""

    name = "dry-run"

    def __init__(self, delay: float = 0.6, fail_stages: set[str] | None = None):
        self.delay = delay
        self.fail_stages = fail_stages or set()

    def _sleep(self, cancel: threading.Event) -> bool:
        return cancel.wait(self.delay) if self.delay else cancel.is_set()

    def run(self, ctx: StageContext, emit: Emit, cancel: threading.Event) -> AgentResult:
        spec = SPEC_BY_NAME[ctx.stage]
        steps = [
            f"Dry run: starting {ctx.stage} for {ctx.source_name} → {ctx.target_name}"
            + (f" through {ctx.route}." if ctx.route else "."),
            (f"Agent for this stage: {ctx.agent_file.stem}." if ctx.agent_file else "No agent runs at this stage (files only)."),
            f"Skills loaded for this stage: {', '.join(s.name for s in ctx.skills) or 'none'}.",
            f"MCP servers offered for this stage: {', '.join(s.name for s in ctx.mcp) or 'none'}.",
            f"Would now: {spec.goal.split('. ')[0].rstrip('.')}.",
        ]
        if ctx.feedback:
            steps.insert(1, f"Taking the reviewer’s note into account: “{ctx.feedback[:200]}”.")
        for text in steps:
            if self._sleep(cancel):
                return AgentResult(False, "Stopped", cancelled=True)
            emit("agent", text, None)
        if ctx.stage in self.fail_stages:
            return AgentResult(False, f"{ctx.stage} failed (dry run).", error="Simulated failure")
        return AgentResult(True, f"{ctx.stage} finished. The agent was a dry-run stand-in, so nothing was converted; "
                                 "the checks in the chat ran for real.", {"dryRun": True})


class ClaudeCodeAgent:
    name = "claude"

    def __init__(self, claude_bin: str = "claude", timeout: int = 1800):
        self.claude_bin = claude_bin
        self.timeout = timeout

    def command(self, ctx: StageContext, exe: str, cfg_path: Path, plugin: Path, mcp_keys: list[str]) -> list[str]:
        allowed = [f"mcp__{k}" for k in mcp_keys] + ["Read", "Write", "Edit", "Glob", "Grep", "Skill", *shell_tools()]
        cmd = [
            exe, "-p", "--output-format", "stream-json", "--verbose",
            "--plugin-dir", str(plugin),
            "--mcp-config", str(cfg_path), "--strict-mcp-config",
            "--model", MODELS[ctx.settings.migration_model], "--max-turns", str(ctx.settings.max_turns),
            "--permission-mode", "acceptEdits",
        ]
        dirs = [ctx.run_dir, ctx.work_dir, *([ctx.input_dir] if ctx.input_dir else []), *([ctx.agents_dir] if ctx.agents_dir else [])]
        for d in dirs:
            cmd += ["--add-dir", str(d)]
        return [*cmd, "--allowedTools", *allowed, "--disallowedTools", *DENIED]

    def run(self, ctx: StageContext, emit: Emit, cancel: threading.Event) -> AgentResult:
        exe = shutil.which(self.claude_bin)
        if not exe:
            return AgentResult(False, "Claude Code isn’t installed.", error=f"{self.claude_bin} not found on PATH")
        run = ctx.run_dir
        run.mkdir(parents=True, exist_ok=True)
        ctx.work_dir.mkdir(parents=True, exist_ok=True)
        config, secret_env = build_mcp_config(ctx.mcp)
        cfg_path = run / "mcp.json"
        cfg_path.write_text(json.dumps(config, indent=2), encoding="utf-8")
        loaded = build_skills_plugin(ctx.skills, run / "bim-skills")
        cmd = self.command(ctx, exe, cfg_path, run / "bim-skills", list(config["mcpServers"]))
        env = {**os.environ, **secret_env, **ctx.signin, **({"SKILLS_HOME": str(ctx.agents_dir)} if ctx.agents_dir else {})}
        transcript = run / "transcript.jsonl"
        emit("system", f"Started Claude Code ({ctx.settings.migration_model}, up to {ctx.settings.max_turns} steps) "
                       f"with the skills {', '.join(loaded) or 'none'}"
                       + (f", signed in with the connection “{ctx.signin_from}”" if ctx.signin else "") + ".",
             {"skills": loaded, "signinVars": sorted(ctx.signin)})
        try:
            proc = subprocess.Popen(
                cmd, cwd=ctx.work_dir, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                text=True, encoding="utf-8", errors="replace",
            )
        except OSError as e:
            return AgentResult(False, "Couldn’t start Claude Code.", error=str(e))

        started = time.monotonic()
        timed_out = threading.Event()

        def _watch() -> None:
            while proc.poll() is None:
                if cancel.wait(0.5):
                    proc.terminate()
                    return
                if time.monotonic() - started > self.timeout:
                    timed_out.set()
                    proc.terminate()
                    return

        threading.Thread(target=_watch, daemon=True).start()
        assert proc.stdin and proc.stdout and proc.stderr
        proc.stdin.write(build_prompt(ctx))
        proc.stdin.close()
        stderr_tail: list[str] = []
        threading.Thread(target=lambda: stderr_tail.extend(proc.stderr.readlines()[-20:]), daemon=True).start()

        result: dict[str, Any] = {}
        # Secret values never reach the transcript or the chat, even if the agent echoes one.
        hidden = sorted({v for v in (*ctx.signin.values(), *secret_env.values()) if len(v) >= 6}, key=len, reverse=True)
        with transcript.open("w", encoding="utf-8") as log:
            for line in proc.stdout:
                for v in hidden:
                    if v in line:
                        line = line.replace(v, "***")
                log.write(line)
                try:
                    ev = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if ev.get("type") == "assistant":
                    for block in ev.get("message", {}).get("content", []):
                        if block.get("type") == "text" and block.get("text", "").strip():
                            emit("agent", block["text"].strip(), None)
                        elif block.get("type") == "tool_use":
                            emit("tool", _tool_line(block), {"tool": block.get("name")})
                elif ev.get("type") == "result":
                    result = ev
        code = proc.wait()
        if cancel.is_set():
            return AgentResult(False, "Stopped", cancelled=True)
        if timed_out.is_set():
            return AgentResult(False, f"Stopped after {self.timeout // 60} minutes.", error=f"The stage ran longer than {self.timeout} s (BIM_STAGE_TIMEOUT).")
        stage_file = run / "stage-result.json"
        stage_out: dict[str, Any] = {}
        if stage_file.exists():
            try:
                stage_out = json.loads(stage_file.read_text(encoding="utf-8"))
            except (json.JSONDecodeError, OSError):
                emit("system", "stage-result.json couldn’t be read.", None)
        stats = {
            **(stage_out.get("stats") or {}),
            "issues": stage_out.get("issues") or [],
            "turns": result.get("num_turns"), "costUsd": result.get("total_cost_usd"),
            "seconds": round(time.monotonic() - started, 1),
        }
        ok = code == 0 and result.get("subtype") == "success" and not result.get("is_error")
        stats["stopReason"] = result.get("subtype") or ("no-result" if not ok else "success")
        stats["maxTurns"] = ctx.settings.max_turns
        error = None if ok else why_stopped(result, "".join(stderr_tail), code, ctx.settings.max_turns)
        summary = stage_out.get("summary") or (result.get("result") or "").strip()[:500] or ("Finished" if ok else error.split(". ")[0] + ".")
        return AgentResult(ok, summary, stats, error)


def why_stopped(result: dict[str, Any], stderr: str, code: int, max_turns: int) -> str:
    """Why the agent didn't finish, in plain words, with what to do about it."""
    sub = result.get("subtype") or ""
    turns = result.get("num_turns")
    if sub == "error_max_turns":
        return (f"The agent ran out of steps: it used all {max_turns} it is allowed{f' ({turns} turns)' if turns else ''} before "
                "it finished. Raise “Agent steps per stage” in Settings (80 is a good start for real reports), then re-run.")
    if sub == "error_during_execution":
        return "The agent hit an error while working and stopped. Its last steps are in Agent activity; re-run the stage to try again."
    text = (result.get("result") or "").strip()
    if text:
        return text[:1000]
    tail = stderr.strip()[-600:]
    if "credit" in tail.lower() or "rate limit" in tail.lower() or "429" in tail:
        return f"Claude Code was refused (usage or rate limit): {tail}"
    return f"Claude Code stopped without a result (exit code {code}).{(' ' + tail) if tail else ''}"


def _tool_line(block: dict[str, Any]) -> str:
    """'Used Bash: node scripts/x.mjs …' — what a tool call did, short, for the chat."""
    name = block.get("name") or "a tool"
    inp = block.get("input") or {}
    detail = inp.get("command") or inp.get("skill") or inp.get("file_path") or inp.get("pattern") or ""
    detail = str(detail).replace("\n", " ")
    return f"Used {name}" + (f": {detail[:160]}" if detail else "")
