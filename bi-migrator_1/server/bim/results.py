"""What a stage produced, in the person's terms: what was converted, what wasn't, and what to do.

Pre-check is about checks (see /checks). The other stages are about results:

  BI summary         the BI summary: each table, calculation, page and visual carried over exactly,
                     carried over with an assumption to confirm, or not carried over (with the gap's
                     suggestion), plus open questions and what you left out of scope
  Semantic model     the build plan's model items (tables, measures, relationships …): built, adapted,
                     placeholder, skipped, or missing from the plan
  Visuals and pages  the same for the report's pages, visuals and filters
  Validation         the write report: built, adapted (with the difference), placeholder (rebuild by
                     hand), skipped; number checks; new gaps; next steps
  Publish            what's ready to download and what's still open

Everything comes from the stage's hand-off files in the run folder (BIM_Agents' contracts).
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from bim_mcp.verify import core as verify

Item = dict[str, Any]

KIND_LABEL = {"table": "Table", "calculated_field": "Calculated field", "metric": "Measure", "parameter": "Parameter",
              "filter": "Filter", "visual": "Visual", "interaction": "Interaction", "security": "Security rule", "page": "Page"}


def _group(key: str, title: str, tone: str, items: list[Item], hint: str = "") -> dict[str, Any]:
    return {"key": key, "title": title, "tone": tone, "hint": hint, "count": len(items), "items": items}


def _semantic(work: Path, excluded: list[str]) -> dict[str, Any]:
    s = verify.load_json(work / verify.SUMMARY)
    if not isinstance(s, dict):
        return {"available": False, "note": "The BI summary hasn’t been written yet. It appears here when the BI summary stage finishes."}
    gaps = [g for g in s.get("gaps") or [] if isinstance(g, dict)]
    gap_by_item: dict[str, dict[str, Any]] = {}
    for g in gaps:
        gap_by_item.setdefault(str(g.get("item")), g)

    exact: list[Item] = []
    assumed: list[Item] = []
    missing: list[Item] = []
    for t in s.get("tables") or []:
        if isinstance(t, dict):
            exact.append({"name": t.get("name") or t.get("id"), "kind": "Table", "detail": t.get("english") or t.get("grain") or ""})
    for key, kind in (("calculated_fields", "Calculated field"), ("metrics", "Measure")):
        for c in s.get(key) or []:
            if not isinstance(c, dict):
                continue
            name, conf = c.get("name") or c.get("id"), c.get("confidence")
            row = {"name": name, "kind": kind, "detail": c.get("english") or "", "formula": c.get("formula"),
                   "source": c.get("source_expression")}
            if conf == "unresolved":
                g = gap_by_item.get(str(c.get("id"))) or gap_by_item.get(str(name)) or {}
                missing.append({**row, "detail": g.get("english") or row["detail"], "todo": g.get("suggestion") or "Rebuild it by hand in the target, or answer the open question and re-run.",
                                "severity": g.get("severity"), "gapItem": g.get("item")})
            elif conf == "interpreted":
                assumed.append({**row, "todo": f"Confirm: {c.get('notes')}" if c.get("notes") else "Confirm the assumption in the summary."})
            else:
                exact.append(row)
    visuals = 0
    for p in s.get("pages") or []:
        for v in (p or {}).get("visuals") or []:
            if not isinstance(v, dict):
                continue
            visuals += 1
            g = gap_by_item.get(str(v.get("id")))
            row = {"name": v.get("title") or v.get("id"), "kind": f"Visual · {v.get('kind')}", "detail": v.get("english") or "", "page": (p or {}).get("name")}
            if g:
                missing.append({**row, "detail": g.get("english") or row["detail"], "todo": g.get("suggestion") or "", "severity": g.get("severity"),
                                "gapItem": g.get("item")})
            else:
                exact.append(row)
    for key, kind in (("parameters", "Parameter"), ("filters", "Filter"), ("security", "Security rule"), ("interactions", "Interaction")):
        for x in s.get(key) or []:
            if isinstance(x, dict):
                exact.append({"name": x.get("name") or x.get("id") or x.get("kind"), "kind": kind, "detail": x.get("english") or ""})
    # Gaps that aren't about an item listed above (data sources, the load script, whole features).
    used = {str(m.get("gapItem")) for m in missing if m.get("gapItem")}
    other = [{"name": g.get("item"), "kind": "Gap", "detail": g.get("english") or "", "todo": g.get("suggestion") or "", "severity": g.get("severity")}
             for g in gaps if str(g.get("item")) not in used]
    for m in missing:
        m.pop("gapItem", None)
    questions = [{"name": q.get("question"), "kind": "Blocking question" if q.get("blocking") else "Question",
                  "detail": f"Answered: {q.get('answer')}" if q.get("answer") else "", "todo": "" if q.get("answer") else "Answer it in Questions for you on the Pipeline, then re-run Pre-check.",
                  "severity": "blocker" if q.get("blocking") and not q.get("answer") else None}
                 for q in s.get("open_questions") or [] if isinstance(q, dict)]
    blockers = sum(1 for g in gaps if g.get("severity") == "blocker") + sum(1 for q in questions if q.get("severity") == "blocker")
    open_q = sum(1 for q in questions if not q["detail"])
    approved = verify.summary_approved(work)

    actions: list[str] = []
    if blockers:
        actions.append(f"{blockers} item(s) block the build. Answer the blocking questions (Questions for you), then re-run Pre-check.")
    if assumed:
        actions.append(f"Confirm the {len(assumed)} assumption(s) below; ask for a change in the chat if one is wrong.")
    if missing or other:
        actions.append(f"{len(missing) + len(other)} item(s) won't be carried over as they are: each says what to do. Sign them off in Changes required.")
    actions.append("The summary is approved, so the build can start." if approved else "When it looks right, approve the gate: that approves the summary and the build starts.")
    return {
        "available": True,
        "headline": [
            {"label": "Converted exactly", "value": len(exact), "tone": "ok"},
            {"label": "Converted with an assumption", "value": len(assumed), "tone": "warn" if assumed else "idle"},
            {"label": "Not converted", "value": len(missing) + len(other), "tone": "bad" if missing or other else "idle"},
            {"label": "Questions for you", "value": open_q, "tone": "warn" if open_q else "idle"},
            {"label": "Left out by you", "value": len(excluded), "tone": "idle"},
        ],
        "groups": [
            _group("missing", "Not converted", "bad", missing + other, "Each one says why and what to do."),
            _group("questions", "Questions for you", "warn", questions, "The agent stops at blocking questions until they're answered."),
            _group("assumed", "Converted with an assumption", "warn", assumed, "Carried over, but check the assumption."),
            _group("exact", "Converted exactly", "ok", exact, f"{visuals} visual(s) among them."),
            _group("excluded", "Left out by you (Scope)", "idle", [{"name": e, "kind": "Out of scope", "detail": "Recorded as not migrated."} for e in excluded]),
        ],
        "actions": actions,
    }


STATUS_WORDS = ("built", "adapted", "placeholder", "skipped")


REPORT_KINDS = {"visual", "page", "filter", "interaction"}


def _visuals(work: Path, target: str, part: str = "all") -> dict[str, Any]:
    d = verify.write_dir(work, target)
    plan = d / "build-plan.md"
    s = verify.load_json(work / verify.SUMMARY)
    if not plan.is_file():
        return {"available": False, "note": f"The build plan hasn’t been written yet (03-write-{target}/build-plan.md)."}
    items = verify.summary_items(s) if isinstance(s, dict) else []
    text = plan.read_text(encoding="utf-8", errors="replace")
    rows = [ln for ln in text.splitlines() if ln.strip().startswith("|")]
    by_status: dict[str, list[Item]] = {k: [] for k in STATUS_WORDS}
    missing: list[Item] = []
    if part == "model":
        items = [i for i in items if i["kind"] not in REPORT_KINDS]
    elif part == "report":
        items = [i for i in items if i["kind"] in REPORT_KINDS]
    for it in items:
        line = next((ln for ln in rows if re.search(rf"(^|[|\s`]){re.escape(it['id'])}([|\s`]|$)", ln)), None)
        if not line:
            missing.append({"name": it["name"], "kind": KIND_LABEL.get(it["kind"], it["kind"]), "detail": "Not in the build plan.",
                            "todo": "Re-run Semantic model; the plan must cover every summary item."})
            continue
        cells = [c.strip().strip("`") for c in line.strip().strip("|").split("|")]
        status = next((w for w in STATUS_WORDS if any(c.lower() == w or c.lower().startswith(w + " ") for c in cells)), "built")
        how = " · ".join(c for c in cells if c and c not in (it["id"], it["name"]) and c.lower() not in STATUS_WORDS)[:300]
        todo = {"adapted": "Check the difference is acceptable.", "placeholder": "Rebuild it by hand in the target.",
                "skipped": "Decide whether it's needed; sign it off in Changes required."}.get(status, "")
        by_status[status].append({"name": it["name"], "kind": KIND_LABEL.get(it["kind"], it["kind"]), "detail": how, "todo": todo})
    build = d / "build"
    files = [f for f in build.rglob("*") if f.is_file()] if build.is_dir() else []
    built = bool(files)
    verb = "Built" if built else "Planned"
    actions = []
    if not built:
        actions.append("Only the plan was written: nothing was built yet (the build folder is empty). The agent stops before "
                       "building while a blocker in the summary is unanswered; answer it in Ask for changes, then re-run this stage.")
    if missing:
        actions.append(f"{len(missing)} summary item(s) aren't in the plan. Re-run Semantic model.")
    if by_status["placeholder"] or by_status["skipped"]:
        actions.append(f"{len(by_status['placeholder'])} placeholder(s) to rebuild by hand and {len(by_status['skipped'])} skipped item(s) to decide on.")
    if built and part == "model" and target == "powerbi":
        actions.append("Connect the project in Power BI Desktop (the card above) so the model can be finished there; then press Save in Desktop.")
    elif built and part == "report":
        actions.append("Close and reopen the project in Power BI Desktop to see the pages. Approve to run the number checks (Validation).")
    elif built:
        actions.append("Approve to carry on.")
    return {
        "available": True,
        "headline": [
            {"label": f"{verb} as in the summary", "value": len(by_status["built"]), "tone": "ok"},
            {"label": f"{verb} with a difference", "value": len(by_status["adapted"]), "tone": "warn" if by_status["adapted"] else "idle"},
            {"label": "Placeholders", "value": len(by_status["placeholder"]), "tone": "warn" if by_status["placeholder"] else "idle"},
            {"label": "Skipped or missing", "value": len(by_status["skipped"]) + len(missing), "tone": "bad" if by_status["skipped"] or missing else "idle"},
            {"label": "Files built", "value": len(files), "tone": "ok" if built else "bad"},
        ],
        "groups": [
            _group("missing", "Not in the plan", "bad", missing),
            _group("skipped", "Skipped" if built else "Planned to skip", "bad", by_status["skipped"]),
            _group("placeholder", "Placeholders: rebuild by hand", "warn", by_status["placeholder"]),
            _group("adapted", f"{verb} with a difference", "warn", by_status["adapted"]),
            _group("built", f"{verb} as in the summary", "ok", by_status["built"]),
        ],
        "actions": actions,
    }


def _validation(work: Path, target: str, signed_gaps: int) -> dict[str, Any]:
    r = verify.load_json(verify.write_dir(work, target) / "write-report.json")
    if not isinstance(r, dict):
        return {"available": False, "note": f"The write report hasn’t been written yet (03-write-{target}/write-report.json)."}
    s = verify.load_json(work / verify.SUMMARY)
    names = {i["id"]: i for i in (verify.summary_items(s) if isinstance(s, dict) else [])}
    groups: dict[str, list[Item]] = {k: [] for k in STATUS_WORDS}
    for i in r.get("items") or []:
        if not isinstance(i, dict):
            continue
        st = str(i.get("status") or "built")
        meta = names.get(str(i.get("id")), {})
        groups.setdefault(st, []).append({
            "name": meta.get("name") or i.get("target_name") or i.get("id"), "kind": KIND_LABEL.get(str(i.get("kind") or meta.get("kind")), i.get("kind")),
            "detail": " · ".join(x for x in (f"→ {i.get('target_name')}" if i.get("target_name") else "", i.get("note") or "") if x),
            "todo": {"adapted": "Check the difference is acceptable.", "placeholder": "Rebuild it by hand in the target.",
                     "skipped": "Decide whether it's needed; sign it off in Changes required."}.get(st, ""),
        })
    parity = verify.list_parity(work, target)
    p_items = [{"name": p["title"], "kind": "Number check", "detail": p["detail"], "verdict": p["verdict"],
                "todo": "" if p["verdict"] == "PASS" or p["signoff"] else "Explain or accept it in Changes required.",
                "tone": "ok" if p["verdict"] == "PASS" else "warn" if p["signoff"] else "bad"} for p in parity]
    new_gaps = [{"name": g.get("item"), "kind": "New gap", "detail": g.get("english") or "", "todo": g.get("suggestion") or ""}
                for g in r.get("gaps") or [] if isinstance(g, dict)]
    steps = [{"name": x, "kind": "To do", "detail": ""} for x in r.get("next_steps") or [] if isinstance(x, str)]
    passed = sum(1 for p in parity if p["verdict"] == "PASS")
    open_p = sum(1 for p in parity if p["verdict"] != "PASS" and not p["signoff"])
    actions = []
    if open_p:
        actions.append(f"{open_p} number check(s) didn't pass or didn't run: explain or accept each in Changes required, then re-run Validation.")
    if groups["placeholder"]:
        actions.append(f"Rebuild {len(groups['placeholder'])} placeholder(s) by hand in the target.")
    if steps:
        actions.append("Work through the to-do list below (left for a person by the writer).")
    actions.append("Approve to move to Publish: you then download the build.")
    return {
        "available": True,
        "headline": [
            {"label": "Built", "value": len(groups["built"]), "tone": "ok"},
            {"label": "Built with a difference", "value": len(groups["adapted"]), "tone": "warn" if groups["adapted"] else "idle"},
            {"label": "Placeholders", "value": len(groups["placeholder"]), "tone": "warn" if groups["placeholder"] else "idle"},
            {"label": "Skipped", "value": len(groups["skipped"]), "tone": "bad" if groups["skipped"] else "idle"},
            {"label": "Numbers match", "value": f"{passed}/{len(parity)}" if parity else "—", "tone": "ok" if parity and passed == len(parity) else "warn"},
        ],
        "groups": [
            _group("parity", "Number checks", "warn" if open_p else "ok", p_items, "The summary's checks, run against the built target."),
            _group("skipped", "Skipped", "bad", groups["skipped"]),
            _group("placeholder", "Placeholders: rebuild by hand", "warn", groups["placeholder"]),
            _group("adapted", "Built with a difference", "warn", groups["adapted"]),
            _group("gaps", "New gaps found while building", "warn", new_gaps),
            _group("todo", "Left for a person", "idle", steps),
            _group("built", "Built exactly", "ok", groups["built"]),
        ],
        "actions": actions,
    }


def _publish(work: Path, target: str) -> dict[str, Any]:
    files = verify.output_files(work, target)
    gaps = verify.list_gaps(work, target)
    open_g = [g for g in gaps if not g["signoff"]]
    r = verify.load_json(verify.write_dir(work, target) / "write-report.json")
    steps = [x for x in (r.get("next_steps") if isinstance(r, dict) else None) or [] if isinstance(x, str)]
    return {
        "available": True,
        "headline": [{"label": "Files ready", "value": len(files), "tone": "ok" if files else "idle"},
                     {"label": "Gaps without a decision", "value": len(open_g), "tone": "bad" if open_g else "ok"},
                     {"label": "Left for a person", "value": len(steps), "tone": "warn" if steps else "idle"}],
        "groups": [_group("gaps", "Gaps without a decision", "bad", [{"name": g["field"], "kind": "Gap", "detail": g["detail"],
                                                                       "todo": "Decide in Changes required."} for g in open_g]),
                   _group("todo", "Left for a person", "idle", [{"name": x, "kind": "To do", "detail": ""} for x in steps])],
        "actions": (["Decide on every gap in Changes required; publishing waits for it."] if open_g else [])
                   + ["Download the build from the header and publish it in the target (BI Migrator doesn't publish yet)."],
    }


def stage_results(stage: str, work: Path, target: str, excluded: list[str]) -> dict[str, Any]:
    if stage == "BI summary":
        out = _semantic(work, excluded)
    elif stage == "Semantic model":
        out = _visuals(work, target, "model")
    elif stage == "Visuals and pages":
        out = _visuals(work, target, "report")
    elif stage == "Validation":
        out = _validation(work, target, 0)
    elif stage == "Publish":
        out = _publish(work, target)
    else:
        out = {"available": False, "note": "Pre-check shows its checks instead."}
    return {"stage": stage, **out}
