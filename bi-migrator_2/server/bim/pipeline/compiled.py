"""The compiled route: the code converter (engine/) does a stage in code instead of an agent session.

For a route the compiler covers (every source × Power BI, Tableau, QuickSight, Streamlit, Omni) the pipeline runs
`node engine/compile.mjs` for:

  BI summary         --stage summary  → 02-summary/ (bi-summary.json/.md, review.md), in about a second.
                                         Claude is called only for expressions the compiler can't lower
                                         (the fallback lane, cached per expression).
  Semantic model     --stage write    → the whole target project (model, pages, visuals) in
                                         03-write-<target>/build/ + build-plan.md + write-report.json.
  Visuals and pages  nothing left to do: built with the model.
  Validation         the agent writes the write report. From a .qvf, BI Migrator first checks the project
                     offline and computes the parity checks from the data stored in the .qvf (datacheck.py).

A .qvf's data (rebuilt by the .qvf reader into <export>/data/) is copied to the migration's data folder
and passed as --data-folder, so the report reads it instead of a placeholder folder.

Every output goes through the same bim-verify gates as an agent's. When the compiler can't do a
stage (route not covered, a reviewer's free-text change request, a failed check) the stage falls
back to the agent, so switching this on never makes a migration fail that would have worked.
BIM_COMPILE=0 switches it off.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any

from bim_mcp.paths import engine_dir
from bim_mcp.verify import core as verify

from ..core.common import data_folder_for
from ..catalog.platforms import TOOL_IDS
from . import connections
from .agent import AgentResult, StageContext

#: Source tool ids the compiler has a reader for (engine/compile.mjs FRONTENDS / DIRECT): every source
#: is read straight to the neutral summary by its own reader (Qlik and Power BI have their own; the others a
#: engine/read/<tool>/direct/ reader). ATA's converter route stays only as the fallback when a direct reader fails.
FRONTEND_SOURCES = ("ql", "pb", "tb", "lk", "ts", "om", "md", "hx", "mb", "st", "do", "qs", "ss", "gd", "ms", "sf", "cg")
#: Writer keys the compiler has a writer for (engine/write/<key>/build.mjs; a target whose writer
#: file isn't there falls back to its write agent).
BACKEND_TARGETS = ("powerbi", "tableau", "quicksight", "streamlit", "omni")
#: what each backend builds, for messages
TARGET_LABELS = {"powerbi": "Power BI project", "tableau": "Tableau workbook", "quicksight": "Amazon QuickSight analysis",
                 "streamlit": "Streamlit app", "omni": "Omni model and dashboards"}
#: (source tool id, writer key) → (compiler frontend, compiler backend)
ROUTES: dict[tuple[str, str], tuple[str, str]] = {(s, t): (TOOL_IDS[s][0], t) for s in FRONTEND_SOURCES for t in BACKEND_TARGETS}
TIMEOUT = 600  # the compiler takes ~1 s; only the fallback lane's model calls can take longer
REPORT = "compile-report.json"


def enabled() -> bool:
    return os.environ.get("BIM_COMPILE", "1").strip().lower() not in {"0", "false", "off", "no"}


def script() -> Path | None:
    """engine/compile.mjs, or None when the converter isn't there."""
    d = engine_dir()
    return d / "compile.mjs" if d else None


def route(ctx: StageContext) -> tuple[str, str] | None:
    """(frontend, backend) when the compiler can do the whole route: summary and build."""
    r = ROUTES.get((ctx.source, ctx.write_key or ""))
    exe = script()
    return r if r and exe and (exe.parent / "write" / r[1] / "build.mjs").is_file() else None


def frontend(ctx: StageContext) -> str | None:
    """The compiler frontend for the source: the BI summary is target-neutral, so it's compiled for every target."""
    return TOOL_IDS[ctx.source][0] if ctx.source in FRONTEND_SOURCES else None


def _tools() -> bool:
    return enabled() and bool(shutil.which("node"))


def _ready(ctx: StageContext) -> bool:
    return _tools() and bool(route(ctx)) and bool(script())


def source_dir(ctx: StageContext) -> Path | None:
    """What the frontend reads: the Qlik export BI Migrator found, or (other tools) the uploaded input folder."""
    if ctx.source == "ql":
        return ctx.export_dir
    d = ctx.input_dir
    return d if d and d.is_dir() and any(d.iterdir()) else None


def can_summarize(ctx: StageContext) -> bool:
    """The compiler can write this summary: a covered route with the export on disk, and no reviewer's free-text
    change request to apply (that needs the summarizer, which reads it)."""
    return (_tools() and bool(frontend(ctx)) and bool(script()) and bool(source_dir(ctx))
            and not (ctx.feedback or "").strip())


def built_by_compiler(work: Path) -> bool:
    """02-summary/bi-summary.json is the compiler's (an agent rewrite of the summary drops the marker)."""
    s = verify.load_json(work / verify.SUMMARY)
    return isinstance(s, dict) and (s.get("generated_by") or {}).get("tool") == "bim-compile"


def can_build(ctx: StageContext) -> bool:
    return _ready(ctx) and built_by_compiler(ctx.work_dir)


def _run(ctx: StageContext, args: list[str], emit: Any) -> tuple[bool, dict[str, Any], str]:
    src, tgt = route(ctx) or (frontend(ctx) or "", ctx.write_key or "")
    exe = script()
    argv = ["node", str(exe), "--from", src, "--to", tgt, "--run", str(ctx.work_dir), *args]
    ctx.work_dir.mkdir(parents=True, exist_ok=True)  # an upload no read step has touched yet
    try:
        out = subprocess.run(argv, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=TIMEOUT,
                             stdin=subprocess.DEVNULL, cwd=str(ctx.work_dir),
                             env={**os.environ, **({"BIM_SKILLS_DIR": str(ctx.skills_dir)} if ctx.skills_dir else {})})
    except (OSError, subprocess.TimeoutExpired) as e:
        return False, {}, f"{type(e).__name__}: {e}"
    for line in (out.stderr or "").splitlines():
        if line.startswith("fallback:"):
            emit("system", f"Compiler {line}", None)
    report = verify.load_json(ctx.work_dir / REPORT)
    report = report if isinstance(report, dict) else {}
    if out.returncode != 0:
        errs = (report.get("summary") or {}).get("errors") or []
        why = "; ".join(errs[:5]) if errs else (out.stderr or out.stdout or f"exit code {out.returncode}").strip()[-600:]
        return False, report, why
    return True, report, ""


def _write_result(ctx: StageContext, summary: str, stats: dict[str, Any], issues: list[dict[str, Any]]) -> None:
    ctx.run_dir.mkdir(parents=True, exist_ok=True)
    (ctx.run_dir / "stage-result.json").write_text(json.dumps({"summary": summary, "stats": stats, "issues": issues}, ensure_ascii=False, indent=1),
                                                    encoding="utf-8")


def qvf_data(ctx: StageContext) -> Path | None:
    """The data rebuilt from an uploaded .qvf (<export>/data/, written by the .qvf reader), when there is any."""
    d = ctx.export_dir / "data" if ctx.export_dir else None
    return d if d and d.is_dir() and any(f.is_file() for f in d.iterdir()) else None


def publish_qvf_data(ctx: StageContext) -> Path | None:
    """Copy the .qvf's data to the migration's data folder (Documents/BI Migrator data/<name>), so the Power BI
    project reads it there, also after it's downloaded. Returns that folder, or None when there's no .qvf data."""
    src = qvf_data(ctx)
    if not src:
        return None
    dest = data_folder_for(ctx.job_name, ctx.job_id)
    dest.mkdir(parents=True, exist_ok=True)
    for f in src.iterdir():
        if f.is_file():
            shutil.copy2(f, dest / f.name)
    return dest


def summarize(ctx: StageContext, emit: Any, *, use_model: bool, claude_bin: str, model: str,
              db_connections: list[Any] | None = None) -> AgentResult | None:
    """BI summary by the compiler. None when it couldn't (the caller falls back to the summarizer)."""
    started = time.monotonic()
    args = ["--stage", "summary", "--app", str(source_dir(ctx))]
    # which warehouse the source's connections are (picks on the Connect tab, or the only database connection):
    # ATA's converters need it to say which table or SQL each table reads
    # (not for Qlik: its loads often read files inside the app, so only an explicit pick repoints them)
    srcs = connections.sources_for_compiler(ctx.work_dir, db_connections or [], auto_default=ctx.source != "ql")
    if srcs:
        f = ctx.work_dir / "compile-sources.json"
        ctx.work_dir.mkdir(parents=True, exist_ok=True)
        f.write_text(json.dumps(srcs, ensure_ascii=False, indent=2), encoding="utf-8")
        args += ["--sources", str(f)]
        emit("system", "Warehouse for the source's connections: " + "; ".join(
            f"{k} → {v.get('class')} {v.get('server')}{' / ' + v['dbname'] if v.get('dbname') else ''}" for k, v in srcs.items()) + ".", None)
    if not (ctx.work_dir / verify.EXTRACT).is_file():
        # no read agent ran: the compiler writes 01-read/source-extract.json from what its frontend read
        args.append("--write-extract")
    data = publish_qvf_data(ctx)
    if data:
        # the report reads the data stored in the .qvf (Qlik's last reload), not a placeholder folder
        args += ["--data-folder", str(data)]
        emit("system", f"The report will read the data stored in the .qvf, copied to {data}.", None)
    if use_model:
        args += ["--llm", "claude", "--claude-bin", claude_bin, "--model", model]
    emit("system", "Compiling the BI summary from the export (no agent; Claude only for expressions the compiler can't translate).", None)
    ok, report, why = _run(ctx, args, emit)
    g = verify.assert_summary(ctx.work_dir) if ok else None
    if not ok or not g or not g.ok:
        emit("system", f"The compiler couldn't write a summary that passes its checks ({(why or ' '.join(g.lines if g else []))[:300]}); "
                       "falling back.", None)
        return None
    d, fb = g.data, report.get("fallback") or {}
    secs = round(time.monotonic() - started, 1)
    stats = {"Tables": d.get("tables"), "Metrics": d.get("metrics"), "Pages": d.get("pages"), "Visuals": d.get("visuals"),
             "Exact": d.get("exact"), "Open questions": d.get("openQuestions")}
    s = verify.load_json(ctx.work_dir / verify.SUMMARY) or {}
    issues = [{"item": x["item"], "problem": x["english"]} for x in s.get("gaps") or [] if x.get("severity") == "blocker"]
    model_note = (f"; {fb.get('modelResolved', 0)} formula(s) from Claude, {fb.get('cacheHits', 0)} from the cache" if fb.get("items") else "")
    rd = report.get("reader") or {}
    reader = {"direct": f"read directly from the {ctx.source_name} files", "ata": "read through the ATA converter"}.get(rd.get("used"), "")
    summary = (f"Compiled in {secs:.1f} s{f' ({reader})' if reader else ''}: {d.get('tables')} tables, {d.get('metrics')} metrics ({d.get('exact')} exact, "
               f"{d.get('interpreted')} interpreted, {d.get('unresolved')} unresolved), {d.get('pages')} pages, {d.get('visuals')} visuals; "
               f"{d.get('gaps')} gaps ({d.get('blockers')} blocker), {d.get('openQuestions')} blocking question(s){model_note}.")
    _write_result(ctx, summary, stats, issues)
    return AgentResult(True, summary, {**stats, "issues": issues, "agent": "compile", "turns": fb.get("calls", 0),
                                       "costUsd": round(fb.get("costUsd", 0) or 0, 4), "seconds": secs, "stopReason": "success",
                                       "timingsMs": report.get("timings_ms")})


def build(ctx: StageContext, emit: Any) -> AgentResult:
    """Semantic model by the compiler: the model and the report's pages in one go (no Desktop round trip)."""
    started = time.monotonic()
    if not verify.summary_approved(ctx.work_dir):
        msg = "02-summary/review.md records no approval; approve the summary at the Pre-check gate first."
        return AgentResult(False, msg, {"agent": "compile"}, msg)
    what = TARGET_LABELS.get(ctx.write_key or "", "project")
    emit("system", f"Building the {what} from the approved summary (compiler, no agent): model, pages and visuals.", None)
    args = ["--stage", "write"]
    conns = ctx.work_dir / "connections.json"
    if conns.is_file():
        # where each data source really is, resolved at Pre-check (no secrets): the model connects to it
        args += ["--connections", str(conns)]
    ok, report, why = _run(ctx, args, emit)
    if not ok:
        msg = f"The compiler couldn't build the project: {why[:600]}"
        return AgentResult(False, msg, {"agent": "compile"}, msg)
    w = report.get("write") or {}
    m, counts = w.get("model") or {}, w.get("counts") or {}
    secs = round(time.monotonic() - started, 1)
    stats = {"Tables": m.get("tables"), "Measures": m.get("measures"), "Relationships": m.get("relationships"), "Pages": m.get("pages"),
             "Visuals": m.get("visuals"), **{k.capitalize(): v for k, v in counts.items()}}
    summary = (f"Built in {secs:.1f} s by the compiler: {m.get('tables')} tables, {m.get('measures')} measures, {m.get('relationships')} relationships, "
               f"{m.get('pages')} pages, {m.get('visuals')} visuals ("
               + ", ".join(f"{v} {k}" for k, v in counts.items()) + f"). The {what} is in 03-write-{ctx.write_key}/build/.")
    _write_result(ctx, summary, stats, [])
    return AgentResult(True, summary, {**stats, "agent": "compile", "turns": 0, "costUsd": 0, "seconds": secs, "stopReason": "success",
                                       "timingsMs": report.get("timings_ms")})


def pages(ctx: StageContext, emit: Any) -> AgentResult:
    """Visuals and pages: the compiler built them with the model; check they're there."""
    build_dir = verify.write_dir(ctx.work_dir, ctx.write_key or "") / "build"
    report = verify.load_json(ctx.work_dir / REPORT) or {}
    w = report.get("write") or {}
    entry = Path(w["entry"]) if w.get("entry") and w.get("target") == ctx.write_key else None
    if not entry or not entry.exists():
        entry = next(iter(sorted(build_dir.glob("*.pbip"))), None) if build_dir.is_dir() and ctx.write_key == "powerbi" else None
    if not entry or not entry.exists():
        msg = "Nothing was built; re-run Semantic model."
        return AgentResult(False, msg, {"agent": "compile"}, msg)
    m = w.get("model") or {}
    summary = f"Already built with the model by the compiler: {m.get('pages', '?')} pages, {m.get('visuals', '?')} visuals in {entry.name}."
    emit("system", summary, None)
    _write_result(ctx, summary, {"Pages": m.get("pages"), "Visuals": m.get("visuals")}, [])
    return AgentResult(True, summary, {"Pages": m.get("pages"), "Visuals": m.get("visuals"), "agent": "compile", "turns": 0, "costUsd": 0,
                                       "seconds": 0, "stopReason": "success"})


def needs(ctx: StageContext) -> list[dict[str, Any]] | None:
    """What a compiled build stage uses (Node.js and the compiler), instead of the agent's list; None when not compiled."""
    if ctx.stage not in ("Semantic model", "Visuals and pages") or not can_build(ctx):
        return None
    node = shutil.which("node")
    rows = [{"name": "Code converter", "state": "pass", "detail": "engine/compile.mjs builds this stage (no agent)."},
            {"name": "Node.js", "state": "pass" if node else "fail", "detail": node or "Not on PATH."},
            {"name": "Approved BI summary", "state": "pass" if verify.summary_approved(ctx.work_dir) else "fail",
             "detail": "review.md records the approval." if verify.summary_approved(ctx.work_dir) else "Approve the summary at the Pre-check gate."}]
    if ctx.stage == "Visuals and pages":
        b = verify.write_dir(ctx.work_dir, ctx.write_key or "") / "build"
        rows.append({"name": "The model", "state": "pass" if b.is_dir() else "fail", "detail": "There." if b.is_dir() else "Re-run Semantic model."})
    return rows
