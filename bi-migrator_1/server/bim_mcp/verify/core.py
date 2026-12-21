"""bim-verify: checks on the hub's hand-off files, with typed results.

The migration's run folder (WORK) follows BIM_Agents' contracts:

    <WORK>/01-read/source-extract.json          Read → Summarizer   (contracts/source-extract.md)
    <WORK>/02-summary/bi-summary.json, .md      Summarizer → Write  (contracts/bi-summary.md)
    <WORK>/02-summary/review.md                 the reviewer's approval of the summary
    <WORK>/03-write-<target>/build-plan.md      written before building
    <WORK>/03-write-<target>/build/             the target's files
    <WORK>/03-write-<target>/write-report.json  items, parity, gaps   (contracts/write-report.md)
    <WORK>/signoff.json                         a person's decision on each gap and each parity check
                                                that didn't pass (kept by BI Migrator, not a contract file)

The schemas are read from BIM_Agents/contracts at check time, so editing a contract there changes
the checks. The backend runs these as pipeline gates; `server.py` offers the read-only ones to the
agent. Signing off is a person's decision, so `sign_off` is only reachable through the backend API.
"""

from __future__ import annotations

import json
import re
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from ..paths import contract

DECISIONS = ("accepted", "fixed-by-hand", "deferred", "recreated")
SIGNOFF_KINDS = ("gaps", "parity")
EXTRACT = "01-read/source-extract.json"
SUMMARY = "02-summary/bi-summary.json"
REVIEW = "02-summary/review.md"
APPROVED = re.compile(r"^\s*(?:[-*]\s*)?(?:\*\*)?(?:status|decision)(?:\*\*)?\s*:\s*(?:\*\*)?\s*approved\b", re.I | re.M)


@dataclass
class GateResult:
    ok: bool
    lines: list[str]
    skipped: bool = False
    data: dict[str, Any] = field(default_factory=dict)

    @property
    def summary(self) -> str:
        return self.lines[0] if self.lines else ("passed" if self.ok else "failed")

    def as_dict(self) -> dict[str, Any]:
        return {**asdict(self), "summary": self.summary}


def skip(why: str) -> GateResult:
    return GateResult(True, [f"[SKIP] {why}"], skipped=True)


def _fail(head: str, *more: str, **data: Any) -> GateResult:
    return GateResult(False, [f"[FAIL] {head}", *more], data=data)


def _pass(head: str, *more: str, **data: Any) -> GateResult:
    return GateResult(True, [f"[PASS] {head}", *more], data=data)


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return None


def write_dir(work: Path, target: str) -> Path:
    """03-write-<target>/ (target is the write skill's tool key: powerbi, tableau, quicksight …)."""
    return work / f"03-write-{target}"


def check_work(work: str | Path, root: str | Path | None) -> Path:
    """Resolve WORK; when a root is set (the backend sets the job's folder), it must be inside it."""
    p = Path(work).expanduser().resolve()
    if root is not None:
        r = Path(root).expanduser().resolve()
        if p != r and r not in p.parents:
            raise ValueError(f"work folder must be inside {r}")
    return p


def has_outputs(work: Path) -> bool:
    return (work / EXTRACT).exists() or (work / SUMMARY).exists() or any(work.glob("03-write-*/write-report.json"))


def schema_errors(doc: Any, schema_name: str, limit: int = 8) -> list[str]:
    """Problems found validating doc against contracts/<schema_name>; [] when valid or no validator."""
    f = contract(schema_name)
    if not f:
        return []
    try:
        import jsonschema  # noqa: PLC0415
    except ImportError:
        return []
    schema = json.loads(f.read_text(encoding="utf-8"))
    cls = jsonschema.validators.validator_for(schema)
    errs = sorted(cls(schema).iter_errors(doc), key=lambda e: list(e.absolute_path))
    return [f"{'/'.join(str(p) for p in e.absolute_path) or '(top)'}: {e.message[:200]}" for e in errs[:limit]]


def _strings(obj: Any) -> set[str]:
    """Every string value anywhere in a JSON document."""
    out: set[str] = set()
    stack = [obj]
    while stack:
        x = stack.pop()
        if isinstance(x, str):
            out.add(x)
        elif isinstance(x, dict):
            stack.extend(x.values())
        elif isinstance(x, list):
            stack.extend(x)
    return out


def _ids(items: Any) -> list[str]:
    return [str(i["id"]) for i in items or [] if isinstance(i, dict) and i.get("id") not in (None, "")]


def extract_ids(ex: dict[str, Any]) -> list[str]:
    """Ids the summary must account for: tables, calculations, parameters, filters, pages, visuals."""
    out = _ids(ex.get("tables")) + _ids(ex.get("calculations")) + _ids(ex.get("parameters")) + _ids(ex.get("filters"))
    for p in ex.get("pages") or []:
        if isinstance(p, dict):
            out += _ids([p]) + _ids(p.get("visuals"))
    return out


def summary_items(s: dict[str, Any]) -> list[dict[str, str]]:
    """Every buildable item in a summary, with its kind (the write report must list each one)."""
    kinds = {"tables": "table", "calculated_fields": "calculated_field", "metrics": "metric", "parameters": "parameter",
             "filters": "filter", "interactions": "interaction", "security": "security"}
    out = [{"id": str(i["id"]), "kind": k, "name": str(i.get("name") or i.get("title") or i["id"])}
           for key, k in kinds.items() for i in s.get(key) or [] if isinstance(i, dict) and i.get("id")]
    for p in s.get("pages") or []:
        for v in (p or {}).get("visuals") or []:
            if isinstance(v, dict) and v.get("id"):
                out.append({"id": str(v["id"]), "kind": "visual", "name": str(v.get("title") or v["id"])})
    return out


# ---------------------------------------------------------------- gates


def assert_extract(work: Path) -> GateResult:
    """After Read: 01-read/source-extract.json exists, follows the contract, and read-notes.md says what happened."""
    f = work / EXTRACT
    if not f.is_file():
        return _fail("source extract — 01-read/source-extract.json wasn’t written.")
    ex = load_json(f)
    if not isinstance(ex, dict):
        return _fail("source extract — source-extract.json isn’t valid JSON.")
    errs = schema_errors(ex, "source-extract.schema.json")
    counts = {"tables": len(ex.get("tables") or []), "calculations": len(ex.get("calculations") or []),
              "pages": len(ex.get("pages") or []),
              "visuals": sum(len((p or {}).get("visuals") or []) for p in ex.get("pages") or []),
              "unsupported": len(ex.get("unsupported") or [])}
    notes = (work / "01-read" / "read-notes.md").is_file()
    detail = (f"{counts['tables']} tables, {counts['calculations']} calculations, {counts['pages']} pages, "
              f"{counts['visuals']} visuals, {counts['unsupported']} not extracted")
    if errs:
        return _fail("source extract — doesn’t follow contracts/source-extract.schema.json:", *errs, **counts)
    if not counts["tables"]:
        return _fail(f"source extract — no tables were read ({detail}).", **counts)
    more = [] if notes else ["[WARN] 01-read/read-notes.md is missing."]
    return _pass(f"source extract — {detail}.", *more, **counts)


def assert_summary(work: Path) -> GateResult:
    """After Summarize: bi-summary.json follows the schema, bi-summary.md and review.md exist,
    nothing from the extract is silently lost, and every unresolved item has a gap."""
    f = work / SUMMARY
    if not f.is_file():
        return _fail("BI summary — 02-summary/bi-summary.json wasn’t written.")
    s = load_json(f)
    if not isinstance(s, dict):
        return _fail("BI summary — bi-summary.json isn’t valid JSON.")
    errs = schema_errors(s, "bi-summary.schema.json")
    lines: list[str] = []
    problems: list[str] = []
    if errs:
        problems += ["doesn’t follow contracts/bi-summary.schema.json:", *errs]
    for name in ("bi-summary.md", "review.md"):
        if not (work / "02-summary" / name).is_file():
            problems.append(f"02-summary/{name} is missing.")
    # No silent loss: every extract id is referenced somewhere in the summary (source_ref, a gap, a note).
    ex = load_json(work / EXTRACT)
    lost: list[str] = []
    if isinstance(ex, dict):
        text = _strings(s)
        refs = " ".join(text)
        lost = [i for i in extract_ids(ex) if i not in text and i not in refs]
        if lost:
            problems.append(f"{len(lost)} item(s) from the extract are neither in the summary nor in its gaps: "
                            + ", ".join(lost[:15]) + (" …" if len(lost) > 15 else ""))
    # Unresolved logic needs a gap.
    gap_items = {str((g or {}).get("item")) for g in s.get("gaps") or []}
    unresolved = [i for k in ("calculated_fields", "metrics") for i in s.get(k) or []
                  if isinstance(i, dict) and i.get("confidence") == "unresolved"]
    no_gap = [str(i.get("id")) for i in unresolved if str(i.get("id")) not in gap_items and str(i.get("name")) not in gap_items]
    if no_gap:
        problems.append(f"unresolved item(s) without a gap: {', '.join(no_gap[:15])}")
    conf = {c: sum(1 for k in ("calculated_fields", "metrics") for i in s.get(k) or [] if isinstance(i, dict) and i.get("confidence") == c)
            for c in ("exact", "interpreted", "unresolved")}
    blockers = sum(1 for g in s.get("gaps") or [] if (g or {}).get("severity") == "blocker")
    questions = sum(1 for q in s.get("open_questions") or [] if isinstance(q, dict) and q.get("blocking") and not q.get("answer"))
    data = {"tables": len(s.get("tables") or []), "metrics": len(s.get("metrics") or []),
            "calculatedFields": len(s.get("calculated_fields") or []), "pages": len(s.get("pages") or []),
            "visuals": sum(len((p or {}).get("visuals") or []) for p in s.get("pages") or []),
            "parityChecks": len(s.get("parity_checks") or []), "gaps": len(s.get("gaps") or []),
            "blockers": blockers, "openQuestions": questions, "lost": lost, **conf}
    head = (f"BI summary — {data['tables']} tables, {data['metrics']} metrics, {data['calculatedFields']} calculated fields, "
            f"{data['pages']} pages, {data['visuals']} visuals; {conf['exact']} exact, {conf['interpreted']} interpreted, "
            f"{conf['unresolved']} unresolved; {data['gaps']} gaps ({blockers} blocker), {questions} blocking question(s).")
    if problems:
        return GateResult(False, [head.replace("BI summary —", "[FAIL] BI summary —"), *problems], data=data)
    if not data["parityChecks"]:
        lines.append("[WARN] no parity checks: the contract asks for at least one per page.")
    return GateResult(True, [f"[PASS] {head}", *lines], data=data)


def summary_approved(work: Path) -> bool:
    """review.md records the reviewer's approval (BI Migrator appends it when the Pre-check gate is approved)."""
    f = work / REVIEW
    return f.is_file() and bool(APPROVED.search(f.read_text(encoding="utf-8", errors="replace")))


def record_approval(work: Path, by: str, note: str | None = None) -> Path | None:
    """Append the reviewer's approval to 02-summary/review.md (what bi-write-handoff checks before building)."""
    f = work / REVIEW
    if not (work / SUMMARY).is_file():
        return None
    f.parent.mkdir(parents=True, exist_ok=True)
    if f.is_file():
        text = f.read_text(encoding="utf-8", errors="replace")
        if "Status: **AWAITING REVIEW**" in text:
            f.write_text(text.replace("Status: **AWAITING REVIEW**", f"Status: **APPROVED** ({_now()}, see Approval below)", 1), encoding="utf-8")
    entry = (f"\n\n## Approval ({_now()})\n\n- **Status:** approved\n- **By:** {by}\n- **Where:** BI Migrator, Pre-check gate\n"
             + (f"- **Note:** {note.strip()}\n" if note and note.strip() else ""))
    with f.open("a", encoding="utf-8") as out:
        out.write(entry)
    return f


def record_feedback(work: Path, by: str, note: str) -> None:
    """Append a reviewer's change request to review.md, so the summarizer's revision is traceable."""
    f = work / REVIEW
    if not f.parent.is_dir() or not note.strip():
        return
    with f.open("a", encoding="utf-8") as out:
        out.write(f"\n\n## Changes requested ({_now()})\n\n- **Status:** changes requested\n- **By:** {by}\n\n{note.strip()}\n")


def assert_plan(work: Path, target: str) -> GateResult:
    """After Visuals and pages: build-plan.md maps every summary item, and build/ has files."""
    d = write_dir(work, target)
    plan = d / "build-plan.md"
    if not plan.is_file():
        return _fail(f"build plan — 03-write-{target}/build-plan.md wasn’t written.")
    s = load_json(work / SUMMARY)
    text = plan.read_text(encoding="utf-8", errors="replace")
    items = summary_items(s) if isinstance(s, dict) else []
    missing = [i["id"] for i in items if i["id"] not in text]
    built = [p for p in (d / "build").rglob("*") if p.is_file()] if (d / "build").is_dir() else []
    data = {"items": len(items), "missing": missing, "files": len(built)}
    lines = []
    if missing:
        lines.append(f"{len(missing)} summary item(s) aren’t in the plan: " + ", ".join(missing[:15]) + (" …" if len(missing) > 15 else ""))
    if not built:
        lines.append(f"03-write-{target}/build/ is empty: nothing was built.")
    head = f"build plan — {len(items) - len(missing)} of {len(items)} summary items planned, {len(built)} file(s) built."
    return _fail(head, *lines, **data) if lines else _pass(head, **data)


def _report(work: Path, target: str) -> dict[str, Any] | None:
    r = load_json(write_dir(work, target) / "write-report.json")
    return r if isinstance(r, dict) else None


def assert_report(work: Path, target: str) -> GateResult:
    """write-report.json exists and lists every summary item (nothing silently dropped)."""
    r = _report(work, target)
    if r is None:
        return _fail(f"write report — 03-write-{target}/write-report.json wasn’t written.")
    s = load_json(work / SUMMARY)
    have = {str((i or {}).get("id")) for i in r.get("items") or []}
    missing = [i["id"] for i in summary_items(s) if i["id"] not in have] if isinstance(s, dict) else []
    by_status: dict[str, int] = {}
    for i in r.get("items") or []:
        st = str((i or {}).get("status") or "?")
        by_status[st] = by_status.get(st, 0) + 1
    head = "write report — " + ", ".join(f"{n} {k}" for k, n in sorted(by_status.items())) if by_status else "write report — no items"
    if missing:
        return _fail(head + ".", f"{len(missing)} summary item(s) aren’t in the report: " + ", ".join(missing[:15]),
                     missing=missing, **by_status)
    return _pass(head + ".", missing=[], **by_status)


# ---------------------------------------------------------------- what needs a person


def signoff_path(work: Path) -> Path:
    return work / "signoff.json"


def _signoffs(work: Path, kind: str) -> dict[str, Any]:
    so = load_json(signoff_path(work))
    m = so.get(kind) if isinstance(so, dict) else None
    return m if isinstance(m, dict) else {}


def _signed(entry: Any) -> dict[str, Any] | None:
    if isinstance(entry, dict) and entry.get("decision") in DECISIONS and str(entry.get("reason") or "").strip() and str(entry.get("by") or "").strip():
        return {k: entry.get(k) for k in ("decision", "reason", "by", "at")}
    return None


def _slug(x: Any) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]+", "-", str(x or "item")).strip("-")[:28] or "item"


def list_gaps(work: Path, target: str | None = None) -> list[dict[str, Any]]:
    """The summary's gaps and the target's write-report gaps, each with a stable id and its sign-off."""
    signed = _signoffs(work, "gaps")
    out: list[dict[str, Any]] = []
    seen: dict[str, int] = {}
    sources: list[tuple[str, Any]] = []
    s = load_json(work / SUMMARY)
    if isinstance(s, dict):
        sources.append(("S", s.get("gaps")))
    r = _report(work, target) if target else None
    if r:
        sources.append(("W", r.get("gaps")))
    for prefix, gaps in sources:
        for g in gaps or []:
            if not isinstance(g, dict):
                continue
            base = f"{prefix}-{_slug(g.get('item'))}"
            seen[base] = seen.get(base, 0) + 1
            gid = base if seen[base] == 1 else f"{base}-{seen[base]}"
            text = " ".join(str(g.get(k) or "") for k in ("item", "english")).lower()
            out.append({
                "id": gid, "kind": g.get("severity") or "gap", "stage": "summary" if prefix == "S" else "write",
                "table": None, "page": None, "field": g.get("item"),
                "detail": str(g.get("english") or ""), "suggestion": g.get("suggestion"),
                "severity": g.get("severity"),
                "security": any(w in text for w in ("security", "row-level", "row level", "rls")),
                "signoff": _signed(signed.get(gid)),
            })
    return out


def list_parity(work: Path, target: str | None) -> list[dict[str, Any]]:
    """Every parity check in the target's write-report.json, with its result and sign-off."""
    r = _report(work, target) if target else None
    if not r:
        return []
    signed = _signoffs(work, "parity")
    s = load_json(work / SUMMARY)
    english = {str(c.get("id")): c.get("english") for c in (s.get("parity_checks") or []) if isinstance(c, dict)} if isinstance(s, dict) else {}
    out = []
    for p in r.get("parity") or []:
        if not isinstance(p, dict):
            continue
        pid = _slug(p.get("id"))
        verdict = {"pass": "PASS", "fail": "FAIL", "not_run": "NOT RUN"}.get(str(p.get("status")), str(p.get("status") or "?").upper())
        detail = p.get("reason") or p.get("note") or (json.dumps(p.get("diff"), ensure_ascii=False)[:300] if p.get("diff") else "")
        out.append({
            "id": pid, "verdict": verdict, "page": None, "title": english.get(str(p.get("id"))) or p.get("id"),
            "detail": str(detail or ""), "mismatchCount": None,
            "signoff": None if verdict == "PASS" else _signed(signed.get(pid)),
        })
    return out


def assert_parity(work: Path, target: str, skip_not_run: bool = False) -> GateResult:
    """Parity gate: every check in write-report.json passes, or a person signed off why not.
    With skip_not_run, a check that couldn't run is listed as skipped instead of holding the gate (a difference
    still needs a sign-off)."""
    if _report(work, target) is None:
        return _fail(f"parity — 03-write-{target}/write-report.json wasn’t written, so there are no results.", notRun=True)
    results = list_parity(work, target)
    if not results:
        return _fail("parity — the write report has no parity results (the summary’s parity_checks weren’t run).", notRun=True)
    passed = sum(1 for x in results if x["verdict"] == "PASS")
    unsigned = [x for x in results if x["verdict"] != "PASS" and not x["signoff"]]
    skipped = [x for x in unsigned if skip_not_run and x["verdict"] == "NOT RUN"]
    open_ = [x for x in unsigned if x not in skipped]
    data = {"total": len(results), "pass": passed, "open": len(open_), "skipped": len(skipped),
            "notRun": any(x["verdict"] == "NOT RUN" for x in open_)}
    head = f"parity — {passed} of {len(results)} check(s) pass"
    skip_lines = [f"  SKIPPED: {x['title']}" + (f" — {x['detail'][:160]}" if x['detail'] else "") for x in skipped[:10]]
    if open_:
        return _fail(f"{head}; {len(open_)} need a person’s sign-off.",
                     *[f"  {x['verdict']}: {x['title']}" + (f" — {x['detail'][:160]}" if x['detail'] else "") for x in open_[:10]], **data)
    if skipped:
        return _pass(f"{head}; {len(skipped)} couldn’t run and were skipped (check them in Power BI Desktop).", *skip_lines, **data)
    return _pass(f"{head}; the rest are signed off." if passed < len(results) else f"{head}.", **data)


def assert_gaps_reviewed(work: Path, target: str | None) -> GateResult:
    gaps = list_gaps(work, target)
    open_ = [g for g in gaps if not g["signoff"]]
    data = {"total": len(gaps), "open": len(open_)}
    if open_:
        return _fail(f"gaps reviewed — {len(open_)} of {len(gaps)} gap(s) still need a person’s decision.",
                     *[f"  {g['id']}: {g['detail'][:160]}" for g in open_[:10]], **data)
    return _pass(f"gaps reviewed — all {len(gaps)} gap(s) have a decision." if gaps else "gaps reviewed — no gaps.", **data)


def sign_off(work: Path, target: str | None, kind: str, item_id: str, decision: str, reason: str, by: str) -> dict[str, Any]:
    """Record a person's decision on one gap or parity result. Not offered to the agent."""
    if kind not in SIGNOFF_KINDS:
        raise ValueError(f"kind must be one of {', '.join(SIGNOFF_KINDS)}")
    if decision not in DECISIONS:
        raise ValueError(f"decision must be one of {', '.join(DECISIONS)}")
    if not reason.strip() or not by.strip():
        raise ValueError("a reason and who agreed are both required")
    items = list_gaps(work, target) if kind == "gaps" else [r for r in list_parity(work, target) if r["verdict"] != "PASS"]
    match = next((i for i in items if i["id"] == item_id), None)
    if not match:
        raise KeyError(item_id)
    path = signoff_path(work)
    so = load_json(path)
    if not isinstance(so, dict):
        so = {}
    so.setdefault("_how", f"One entry per item: decision = {' | '.join(DECISIONS)}; reason and by (who agreed) are required.")
    section = so.setdefault(kind, {})
    what = (f"{match.get('field')}: {match.get('detail', '')[:160]}" if kind == "gaps"
            else f"{match['verdict']}: {match.get('title') or ''}")
    section[item_id] = {"what": what, "decision": decision, "reason": reason.strip(), "by": by.strip(), "at": _now()}
    path.write_text(json.dumps(so, ensure_ascii=False, indent=2), encoding="utf-8")
    return {**match, "signoff": _signed(section[item_id])}


# ---------------------------------------------------------------- files


READABLE = {"read-notes": "01-read/read-notes.md", "summary": "02-summary/bi-summary.md", "review": REVIEW}


def read_report(work: Path, name: str = "summary", target: str | None = None, limit: int = 20_000) -> str:
    """read-notes, summary, review, or (with a target) build-plan / write-report."""
    rel = READABLE.get(name)
    if not rel and target and name in ("build-plan", "write-report"):
        rel = f"03-write-{target}/{name}.md"
    p = work / rel if rel else None
    return p.read_text(encoding="utf-8", errors="replace")[:limit] if p and p.is_file() else ""


def output_files(work: Path, target: str) -> list[Path]:
    """What a person downloads: the target's folder (build, plan, report, parity) and the approved summary."""
    out: list[Path] = []
    for d in (write_dir(work, target), work / "02-summary"):
        if d.is_dir():
            out += [f for f in sorted(d.rglob("*")) if f.is_file()]
    if signoff_path(work).is_file():
        out.append(signoff_path(work))
    return out


def dumps(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, indent=2)
