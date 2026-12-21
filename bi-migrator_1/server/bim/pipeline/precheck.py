"""The source extract without an agent, and the Pre-check stage (no agent).

Source extract: the Analysis runs the read-qlik skill's parsers over a Qlik export as soon as the
report is picked or uploaded. BI Migrator reshapes that output into 01-read/source-extract.json
(bim_mcp.read.qlik_extract) straight away, so the BI summary can start at once. Other sources are
still read by the bi-read-handoff agent, at the start of the BI summary stage.

Pre-check (after the BI summary): rebuilds the extract from the export, then checks what the summary
says the build needs: the summary still covers the extract, every data source has a location the
target can reach, no blocking question is unanswered, and this computer has what the build stages
use (for Power BI: the writer, Node.js, the Power BI Modeling MCP with its licence, Power BI
Desktop). No agent, no tokens, no data read. Approving its gate approves the summary.
"""

from __future__ import annotations

import json
import shutil
import time
from pathlib import Path
from typing import Any

from bim_mcp.read import qlik as read_qlik
from bim_mcp.read import qlik_extract
from bim_mcp.verify import core as verify

from ..questions import list_questions
from . import connections
from .agent import AgentResult, StageContext

EXTRACT = Path("01-read") / "source-extract.json"
# Source types Power BI has a connector for (the summary's data_sources[].type).
PBI_CONNECTORS = {"sqlserver", "azure-sql", "snowflake", "postgres", "mysql", "oracle", "databricks", "bigquery", "redshift",
                  "teradata", "sap-hana", "db2", "odbc", "oledb", "csv", "excel", "parquet", "sharepoint", "folder", "file", "web",
                  "synapse", "fabric", "lakehouse", "dataverse", "salesforce", "odata"}
UNREACHABLE = {"qlik-cloud-files", "qlik-cloud-datafiles", "qvd", "qvx", "qlik-inline", "inline"}


def local_possible(source: str, export: Path | None) -> bool:
    """BI Migrator can write the extract itself: a Qlik export the Analysis read."""
    return source == "ql" and bool(export)


def build_extract(work: Path, export: Path, *, object_id: str | None, server: str | None) -> dict[str, Any]:
    """Copies the export to 01-read/raw/export and writes source-extract.json, read-notes.md and the parser output."""
    read = work / "01-read"
    raw = read / "raw" / "export"
    if raw.is_dir():
        shutil.rmtree(raw)
    shutil.copytree(export, raw)
    data = read_qlik.extract(raw)
    extract, notes, stats = qlik_extract.build(raw, data, object_id=object_id, server=server)
    (read / "native").mkdir(parents=True, exist_ok=True)
    (read / "native" / "qlik-ir.json").write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    (read / "source-extract.json").write_text(json.dumps(extract, ensure_ascii=False, indent=1), encoding="utf-8")
    (read / "read-notes.md").write_text(notes, encoding="utf-8")
    return {"extract": extract, "stats": stats}


def _row(name: str, state: str, detail: str) -> dict[str, Any]:
    return {"name": name, "state": state, "detail": detail}


def summary_checks(work: Path, target: str | None, resolved: dict[str, dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """What the summary says the build needs: coverage, data sources (as resolved into connections.json), open questions."""
    rows: list[dict[str, Any]] = []
    g = verify.assert_summary(work)
    rows.append(_row("Summary covers the extract", "pass" if g.ok else "fail", g.lines[0] if g.lines else ""))
    s = verify.load_json(work / verify.SUMMARY)
    sources = [d for d in ((s or {}).get("data_sources") or []) if isinstance(d, dict)] if isinstance(s, dict) else []
    if not sources:
        rows.append(_row("Data sources", "warn", "The summary names no data source, so the model can't be connected to one."))
    for d in sources:
        kind = str(d.get("type") or "unknown").lower()
        r = (resolved or {}).get(str(d.get("id")))
        where = (r or {}).get("host") or (r or {}).get("path") if r else d.get("host") or d.get("path") or d.get("database")
        label = f"Data source {d.get('id') or kind}"
        if r and kind not in UNREACHABLE and "qlik" not in kind:
            if r.get("complete"):
                rows.append(_row(label, "pass", connections.describe(r)))
            elif r.get("candidates"):
                rows.append(_row(label, "warn", f"{kind}: no server in the source, and {len(r['candidates'])} of your {kind} connections could be it "
                                 f"({', '.join(c['connectionName'] for c in r['candidates'])}). Pick one on the Connect tab, then re-run Pre-check."))
            else:
                rows.append(_row(label, "warn", f"{kind}: no server or path recorded, and none of your database connections (Connections → Databases) "
                                 f"is a {kind} one. Add it there or pick details on the Connect tab, then re-run Pre-check."))
            continue
        if kind in UNREACHABLE or "qlik" in kind:
            rows.append(_row(label, "warn", f"{kind}: the data lives inside the source tool, so the target can't connect to it. "
                             "The model gets a location parameter and a placeholder until you say where the data is."))
        elif kind in PBI_CONNECTORS or target != "powerbi":
            rows.append(_row(label, "pass" if where else "warn", f"{kind}" + (f" at {where}" if where else ": no server or path recorded")
                             + (f"; sign-in: {d['auth']}" if d.get("auth") else "")))
        else:
            rows.append(_row(label, "warn", f"{kind}: no Power BI connector is known for it; the model may need an ODBC connection."))
    open_blocking = [q for q in list_questions(work) if q["blocking"] and not q.get("answer")]
    rows.append(_row("Blocking questions answered", "fail" if open_blocking else "pass",
                     (f"{len(open_blocking)} unanswered: " + " | ".join(q["question"][:160] for q in open_blocking[:3])
                      + ". Answer them on the Pipeline (Questions for you), then re-run Pre-check.") if open_blocking
                     else "None open."))
    return rows


def run(ctx: StageContext, emit: Any, build_needs: list[dict[str, Any]], dry: bool = False, db_connections: list[Any] | None = None) -> AgentResult:
    started = time.monotonic()
    stats: dict[str, Any] = {}
    if local_possible(ctx.source, ctx.export_dir):
        emit("system", "Rebuilding the source extract from the export (read-qlik parsers, no agent).", None)
        try:
            out = build_extract(ctx.work_dir, Path(ctx.export_dir or ""), object_id=(ctx.source_object or {}).get("id"),
                                server=ctx.signin_from or "")
        except read_qlik.ReadError as e:
            return AgentResult(False, f"Couldn’t parse the export: {e}", {"agent": "none"}, str(e))
        st = out["stats"]
        stats.update({"Tables": st["Tables"], "Calculations": st["Calculations"], "Visuals": st["Visuals"]})
        emit("system", "Wrote 01-read/source-extract.json: " + ", ".join(f"{v} {k.lower()}" for k, v in st.items()) + ".", None)
    elif not (ctx.work_dir / EXTRACT).is_file() and dry:
        msg = "Dry run: no source extract to check (a dry run writes nothing)."
        emit("system", msg, None)
        return AgentResult(True, msg, {"agent": "none", "dryRun": True})
    elif not (ctx.work_dir / EXTRACT).is_file():
        msg = "There's no source extract. Re-run the BI summary stage, which reads the source first."
        return AgentResult(False, msg, {"agent": "none"}, msg)
    else:
        emit("system", "Keeping the source extract the read agent wrote (BI Migrator can't read this source itself).", None)

    resolved = None
    if (ctx.work_dir / verify.SUMMARY).is_file():
        # where each data source really is, for the build stages (connections.json): no secrets, no data read
        resolved = connections.resolve(ctx.work_dir, db_connections or [])
        found = [k for k, r in resolved.items() if r.get("complete") and r.get("from") != "summary"]
        if resolved:
            emit("system", f"Recorded where {len(resolved)} data source(s) are in connections.json"
                 + (f" ({len(found)} completed from your connections)" if found else "") + ".", None)
    rows = summary_checks(ctx.work_dir, ctx.write_key, resolved) + [{**r, "name": f"Build: {r['name']}"} for r in build_needs]
    if dry:
        # A dry run wrote no summary: report what's missing, but don't stop on it (like the verify gates).
        rows = [{**r, "state": "warn", "detail": f"Dry run, not needed: {r['detail']}"} if r["state"] == "fail" else r for r in rows]
    failed = [r for r in rows if r["state"] == "fail"]
    warned = [r for r in rows if r["state"] == "warn"]
    text = ("ready to build" if not failed else "missing " + "; ".join(f"{r['name']} ({r['detail'][:200]})" for r in failed))
    emit("gate", f"What the build needs: {text}", {"utility": "precheck", "name": "What the build needs", "when": "During",
                                                   "ok": not failed, "blocking": True, "probes": rows, "skipped": False})
    sources = [r for r in rows if r["name"].startswith("Data source")]
    stats.update({"Data sources": len(sources), "Need a location": sum(1 for r in sources if r["state"] == "warn"),
                  "Blocking questions": 0 if not any(r["name"] == "Blocking questions answered" and r["state"] == "fail" for r in rows)
                  else next(r["detail"].split(" ")[0] for r in rows if r["name"] == "Blocking questions answered")})
    issues = [{"item": r["name"], "problem": r["detail"]} for r in failed + warned]
    summary = ("Ready to build: the summary covers the extract and this computer has what the build needs"
               + (f" ({len(warned)} warning(s))" if warned else "") + "." if not failed else
               f"Not ready to build: {len(failed)} thing(s) to fix first.")
    ctx.run_dir.mkdir(parents=True, exist_ok=True)
    (ctx.run_dir / "stage-result.json").write_text(json.dumps({"summary": summary, "stats": stats, "issues": issues},
                                                              ensure_ascii=False, indent=1), encoding="utf-8")
    res_stats = {**stats, "issues": issues, "agent": "none", "turns": 0, "costUsd": 0, "seconds": round(time.monotonic() - started, 1)}
    if failed:
        return AgentResult(False, summary, {**res_stats, "stopReason": "not-ready"}, f"{summary} {text}")
    return AgentResult(True, summary, res_stats)
