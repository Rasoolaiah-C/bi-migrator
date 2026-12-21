"""Validation of a Power BI build, the way ATA (the Any-to-Any Accelerator) validates one, for every source.

ATA runs its offline project check (pbipcheck.mjs) on every Power BI project it builds, whatever the
source, and lists the result. When the uploaded file carries the source's data, the numbers can be
computed on both sides without the source tool or Power BI (sourcedata): a Qlik .qvf holds the data of
the last reload, a Tableau .twbx packages its text and Excel files, and the report reads those files.

  before the agent   bim_mcp/verify/pbi/datacheck.mjs runs the project check (03-write-powerbi/project-check.json)
                     and, with source data, every parity check in the summary: the source formula over the
                     source data (expected) vs the Power BI measure over the file the model reads (actual),
                     in parity/offline-check.json; the agent is told to use them. With source data the model
                     reads, a project check that fails stops the stage there; without it (the data is in a
                     warehouse) the result is listed, as in ATA.
  after the agent    the number check results go into write-report.json (the parity gate reads it) whatever
                     the agent wrote, with parity_counts and parity/parity-results.json to match.

A check that can't be computed offline stays `not_run` with the reason; the Parity gate skips those
unless Settings asks for a sign-off (Settings.parity_not_run). The project check reads model.bim, so a
TMDL-only model isn't checked offline (as in ATA).
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from bim_mcp.verify import core as verify

from . import sourcedata
from .agent import StageContext

SCRIPT = Path(__file__).resolve().parents[2] / "bim_mcp" / "verify" / "pbi" / "datacheck.mjs"
TIMEOUT = 300
OFFLINE = "parity/offline-check.json"
PROJECT = "project-check.json"


def tolerance(text: str) -> float:
    """'± 0.5%' → 0.005; 'exact' → 0."""
    if re.search(r"exact", text or "", re.I):
        return 0.0
    m = re.search(r"(\d+(?:\.\d+)?)\s*%", text or "")
    return float(m.group(1)) / 100 if m else 0.005


def _out(ctx: StageContext) -> Path:
    return verify.write_dir(ctx.work_dir, ctx.write_key or "")


def applies(ctx: StageContext) -> bool:
    """A Power BI build with a model.bim (any source), and Node.js to run the check."""
    build = _out(ctx) / "build"
    return (ctx.stage == "Validation" and ctx.write_key == "powerbi" and any(build.glob("*.SemanticModel/model.bim"))
            and bool(shutil.which("node")))


def _numbers(ctx: StageContext) -> sourcedata.SourceData | None:
    """The source data the number checks are computed from (needs the summary's parity checks too)."""
    return sourcedata.find(ctx) if (ctx.work_dir / verify.SUMMARY).is_file() else None


def run(ctx: StageContext, emit: Any) -> tuple[bool, str]:
    """Runs the checks and writes their files. (False, why) when the project check found a problem in a model that
    reads the source data, or the check couldn't run at all; the stage stops there."""
    src = _numbers(ctx)
    out = _out(ctx)
    (out / OFFLINE).unlink(missing_ok=True)  # never merge an earlier attempt's numbers
    emit("system", "Checking the project offline (ATA’s project check)"
         + (f" and computing every number check from {src.label} (the way ATA validates a {src.kind})." if src else "."), None)
    try:
        p = subprocess.run(["node", str(SCRIPT), str(out / "build"), str(ctx.work_dir / verify.SUMMARY) if src else "-",
                            str(src.folder) if src else "-", str(tolerance(ctx.settings.number_tolerance)),
                            src.kind if src else "", TOOL_NAMES.get(ctx.source, "source")],
                           capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=TIMEOUT, stdin=subprocess.DEVNULL)
        res = json.loads(p.stdout or "{}")
    except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError) as e:
        return (False, f"The offline number check couldn’t run: {type(e).__name__}: {e}") if src else (True, "")
    if "error" in res:
        return (False, f"The offline number check couldn’t run: {res['error']}") if src else (True, "")
    project, checks = res.get("project") or {}, res.get("checks") or []
    (out / PROJECT).write_text(json.dumps(project, ensure_ascii=False, indent=2), encoding="utf-8")
    bad = [c for c in project.get("checks") or [] if c.get("status") == "fail"]
    if not src:
        emit("system", f"Project check: {project.get('pass', 0)} passed, {len(bad)} failed"
             + (" (listed in project-check.json, not stopping the migration: the data is read from the warehouse, so the "
                "numbers are checked in Power BI Desktop)" if bad else "") + ".", {"projectCheck": project})
        return True, ""
    (out / "parity").mkdir(parents=True, exist_ok=True)
    (out / OFFLINE).write_text(json.dumps({"tolerance": ctx.settings.number_tolerance, "data": str(src.folder), "kind": src.kind,
                                           "label": src.label, "run_at": _now(), "checks": checks}, ensure_ascii=False, indent=2),
                               encoding="utf-8")
    n = _counts(checks)
    emit("system", f"Project check: {project.get('pass', 0)} passed, {len(bad)} failed. Number checks from the {src.kind} data: "
                   f"{n['pass']} match, {n['fail']} differ, {n['not_run']} need Power BI Desktop.",
         {"projectCheck": project, "parity": n})
    if bad:
        return False, ("The offline project check found problems Power BI would trip over: "
                       + "; ".join(f"{c['name']}: {c['detail']}" for c in bad[:6]))
    return True, ""


#: ToolId → the name the number checks use for the source side.
TOOL_NAMES = {"ql": "Qlik", "tb": "Tableau"}


def prompt_lines(ctx: StageContext) -> list[str]:
    """For the Validation agent: the results are there already; use them, don't mark the checks not_run."""
    off = verify.load_json(_out(ctx) / OFFLINE)
    if not isinstance(off, dict):
        return []
    return [f"- BI Migrator already computed the parity checks from {off.get('label') or 'the source data'}: 03-write-{ctx.write_key}/{OFFLINE} "
            "(status, expected, actual, diff, note per check id) and the offline project check in "
            f"03-write-{ctx.write_key}/{PROJECT}. Copy those results into write-report.json's parity entries as they are; "
            "keep `not_run` only for the checks marked not_run there, with their note. Don't recompute them."]


def merge(ctx: StageContext) -> dict[str, int] | None:
    """Puts the offline results into write-report.json (and parity-results.json), whatever the agent wrote."""
    out = _out(ctx)
    off = verify.load_json(out / OFFLINE)
    report = verify.load_json(out / "write-report.json")
    if not isinstance(off, dict) or not isinstance(report, dict):
        return None
    english = {c.get("id"): c.get("english") for c in (verify.load_json(ctx.work_dir / verify.SUMMARY) or {}).get("parity_checks") or []}
    have = {p.get("id"): p for p in report.get("parity") or [] if isinstance(p, dict)}
    merged = []
    for c in off.get("checks") or []:
        p = have.pop(c["id"], {"id": c["id"], "english": english.get(c["id"])})
        p.update({k: c.get(k) for k in ("status", "expected", "actual", "diff", "note")})
        p.pop("reason", None)
        merged.append(p)
    merged += list(have.values())  # anything the agent added that the summary doesn't list
    counts = _counts(merged)
    report["parity"], report["parity_counts"] = merged, counts
    if not counts["not_run"]:  # nothing left to run by hand in Desktop
        report["next_steps"] = [s for s in report.get("next_steps") or [] if not re.search(r"parity-queries\.dax", str(s), re.I)]
    (out / "write-report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    results = out / "parity" / "parity-results.json"
    (results.parent).mkdir(parents=True, exist_ok=True)
    kind, label = off.get("kind") or ".qvf", off.get("label") or "the data stored in the .qvf"
    results.write_text(json.dumps({"tolerance": off.get("tolerance"), "run_at": off.get("run_at"), "source": label.removeprefix("the "),
                                   "checks": merged}, ensure_ascii=False, indent=2), encoding="utf-8")
    md = out / "write-report.md"
    if md.is_file():
        text = re.sub(r"\n## Number checks from the \.\w+ data\n[\s\S]*$", "", md.read_text(encoding="utf-8"))
        rows = "\n".join(f"| {p['id']} | {p.get('english') or ''} | {p['status']} | {_show(p.get('expected'))} | {_show(p.get('actual'))} | {p.get('note') or ''} |"
                         for p in merged)
        md.write_text(text.rstrip() + f"\n\n## Number checks from the {kind} data\n\n"
                      f"Computed by BI Migrator from {label} ({off.get('data')}), tolerance {off.get('tolerance')}: "
                      f"{counts['pass']} match, {counts['fail']} differ, {counts['not_run']} need Power BI Desktop.\n\n"
                      f"| Check | What | Result | {TOOL_NAMES.get(ctx.source, 'Source')} formula | Power BI measure | Note |\n"
                      "|---|---|---|---|---|---|\n" + rows + "\n", encoding="utf-8")
    return counts


def update_stage_result(ctx: StageContext, counts: dict[str, int]) -> str:
    """The stage's own summary and stats, so the Pipeline page shows the checks that ran."""
    off = verify.load_json(_out(ctx) / OFFLINE)
    label = (off.get("label") if isinstance(off, dict) else None) or "the data stored in the .qvf"
    line = (f"Number checks from {label}: {counts['pass']} match, {counts['fail']} differ"
            + (f", {counts['not_run']} need Power BI Desktop" if counts["not_run"] else "") + ".")
    f = ctx.run_dir / "stage-result.json"
    r = verify.load_json(f)
    if isinstance(r, dict):
        r["stats"] = {**(r.get("stats") or {}), "Parity passed": counts["pass"], "Parity failed": counts["fail"], "Parity not run": counts["not_run"]}
        r["issues"] = [i for i in r.get("issues") or [] if not re.match(r"parity", str(i.get("item") or ""), re.I)]
        r["issues"] += [{"item": c["id"], "problem": c.get("note") or c["status"]} for c in _offline(ctx) if c.get("status") != "pass"]
        r["summary"] = f"{line} {r.get('summary') or ''}".strip()
        f.write_text(json.dumps(r, ensure_ascii=False, indent=1), encoding="utf-8")
    return line


def _offline(ctx: StageContext) -> list[dict[str, Any]]:
    off = verify.load_json(_out(ctx) / OFFLINE)
    return [c for c in (off.get("checks") if isinstance(off, dict) else None) or [] if isinstance(c, dict)]


def _counts(checks: list[dict[str, Any]]) -> dict[str, int]:
    return {k: sum(1 for c in checks if c.get("status") == k) for k in ("pass", "fail", "not_run")}


def _show(v: Any) -> str:
    if isinstance(v, dict):
        return f"{v.get('groups')} groups, total {v.get('total')}"
    return "" if v is None else str(v)


def _now() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")
