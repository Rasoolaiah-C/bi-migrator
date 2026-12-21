"""Questions for you: the BI summary's open questions, answered in the app.

The summarizer writes open questions into 02-summary/bi-summary.json (`open_questions`, some marked
blocking). Writers stop on an unanswered blocking question. The person answers them on the
Pipeline tab; the answers are kept in <run>/answers.json (BI Migrator's file, next to signoff.json),
appended to 02-summary/review.md for the record, and given to every later stage's agent in its
prompt, so re-running the stage that stopped is enough.
"""

from __future__ import annotations

import hashlib
import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from bim_mcp.verify import core as verify

PLACEHOLDER_ANSWER = "Not decided yet: build it with a clearly named placeholder for now and carry on; I'll fill it in later."


def _qid(text: str) -> str:
    return "q-" + hashlib.sha1(text.strip().encode("utf-8")).hexdigest()[:10]


def _answers_file(work: Path) -> Path:
    return work / "answers.json"


def load_answers(work: Path) -> dict[str, dict[str, Any]]:
    a = verify.load_json(_answers_file(work))
    return a if isinstance(a, dict) else {}


def list_questions(work: Path) -> list[dict[str, Any]]:
    s = verify.load_json(work / verify.SUMMARY)
    if not isinstance(s, dict):
        return []
    answers = load_answers(work)
    out = []
    for q in s.get("open_questions") or []:
        if not isinstance(q, dict) or not q.get("question"):
            continue
        qid = _qid(q["question"])
        mine = answers.get(qid)
        out.append({
            "id": qid, "question": q["question"], "blocking": bool(q.get("blocking")),
            "kind": q.get("kind") or ("needed" if q.get("blocking") else "assumption"),
            "options": [o for o in q.get("options") or [] if isinstance(o, dict) and o.get("label")],
            "optionId": (mine or {}).get("optionId"),
            "answer": (mine or {}).get("answer") or q.get("answer"), "by": (mine or {}).get("by"),
            "at": (mine or {}).get("at"), "answeredIn": "app" if mine else ("summary" if q.get("answer") else None),
        })
    return out


def _sync_summary(work: Path, qid: str, text: str | None) -> None:
    """Keeps bi-summary.json's open_questions[].answer in step with the answer given in the app."""
    f = work / verify.SUMMARY
    s = verify.load_json(f)
    if not isinstance(s, dict):
        return
    changed = False
    for q in s.get("open_questions") or []:
        if isinstance(q, dict) and q.get("question") and _qid(q["question"]) == qid and q.get("answer") != text:
            q["answer"] = text
            changed = True
    if changed:
        f.write_text(json.dumps(s, ensure_ascii=False, indent=1), encoding="utf-8")


def option(work: Path, qid: str, option_id: str) -> dict[str, Any] | None:
    q = {x["id"]: x for x in list_questions(work)}.get(qid)
    return next((o for o in (q or {}).get("options") or [] if o.get("id") == option_id), None)


def answer(work: Path, qid: str, text: str, by: str, option_id: str | None = None) -> dict[str, Any]:
    qs = {q["id"]: q for q in list_questions(work)}
    if qid not in qs:
        raise KeyError(qid)
    text = text.strip()
    answers = load_answers(work)
    if text:
        answers[qid] = {"question": qs[qid]["question"], "answer": text, "by": by, "optionId": option_id,
                        "at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")}
        review = work / verify.REVIEW
        if review.parent.is_dir():
            with review.open("a", encoding="utf-8") as f:
                f.write(f"\n\n## Answer ({answers[qid]['at']})\n\n- **Question:** {qs[qid]['question']}\n- **Answer:** {text}\n- **By:** {by}\n")
    else:
        answers.pop(qid, None)
    _answers_file(work).write_text(json.dumps(answers, ensure_ascii=False, indent=2), encoding="utf-8")
    _sync_summary(work, qid, text or None)
    return {q["id"]: q for q in list_questions(work)}[qid]


def answers_for_prompt(work: Path) -> list[str]:
    """'Q → A' lines for the agent's prompt (answers given in the app)."""
    return [f"Q: {a['question']}\n   A: {a['answer']}" for a in load_answers(work).values() if a.get("answer")]
