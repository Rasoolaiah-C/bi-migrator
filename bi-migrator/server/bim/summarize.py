"""The BI summary in under a minute: BI Migrator builds everything mechanical, Claude writes only the judgement.

The bi-summarizer agent took 5–7 minutes per report, mostly re-reading the skill and writing the same
build, check and render scripts every run. Here:

1. skeleton(): from 01-read/source-extract.json, with no model: tables and columns (readable names,
   types, roles), relationships, pages and visuals (neutral kind, fields, sort, position on the
   12-column grid), filters, parameters, data sources, parity checks, source references, and the
   gaps and blocking questions that follow from the extract (unreachable data, unsupported items).
2. judge(): one-shot Claude calls with no tools (claude -p --tools "" --json-schema), in parallel:
   one for the report as a whole (purpose, table meanings and grains, relationship cardinality,
   page and visual descriptions, gaps, questions) and one per batch of calculations (name, plain
   English, neutral formula, confidence, grain/window/time intelligence, notes). The rules come from
   BIM_Agents at run time (contracts/neutral-formula.md, bi-summarizer/SKILL.md, the source's
   constructs), so editing them there changes the summary.
3. assemble(): merges both into bi-summary.json, renders bi-summary.md and review.md, and checks it
   with bim-verify (schema + nothing lost). If anything fails, the stage falls back to the agent.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from bim_mcp.verify import core as verify

BATCH = 8           # calculations per Claude call
VIS_BATCH = 30      # visuals per Claude call
PARALLEL = 6        # Claude calls at once
CALL_TIMEOUT = 240  # seconds per call

KIND = {
    "barchart": "column", "linechart": "line", "combochart": "combo", "piechart": "pie", "kpi": "kpi", "table": "table",
    "sn-table": "table", "pivot-table": "pivot", "sn-pivot-table": "pivot", "scatterplot": "scatter", "gauge": "gauge",
    "treemap": "treemap", "map": "map_filled", "text-image": "text", "sn-text": "text", "filterpane": "filter_control",
    "listbox": "filter_control", "action-button": "button", "histogram": "histogram", "boxplot": "box",
    "waterfallchart": "waterfall", "funnel": "funnel", "qlik-funnel-chart-ext": "funnel", "distributionplot": "scatter",
    "mekko": "stacked_column", "bulletchart": "gauge", "qlik-word-cloud": "bar", "qlik-variable-input": "filter_control",
    "sn-shape": "image", "sn-layout-container": "text", "container": "text", "sn-tabbed-container": "text",
    "auto-chart": "table", "sn-video-player": "image", "qlik-multi-kpi": "kpi", "sn-grid-chart": "heatmap",
}
NO_EQUIVALENT = {"sn-layout-container", "container", "sn-tabbed-container", "qlik-variable-input", "sn-shape", "qlik-word-cloud",
                 "mekko", "bulletchart", "distributionplot", "sn-video-player", "auto-chart"}
UNREACHABLE = ("qlik-cloud", "qvd", "qvx", "inline")


# ---------------------------------------------------------------------------------------- names

def pretty(name: str) -> str:
    """sales_transactions → Sales Transactions; SalesAmount → Sales Amount; StoreID → Store ID."""
    n = re.sub(r"^.*\.", "", name or "").strip() or (name or "")
    n = n.replace("_", " ").replace("-", " ")
    n = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", n)
    n = re.sub(r"(?<=[A-Z])(?=[A-Z][a-z])", " ", n)
    n = re.sub(r"\bId\b", "ID", re.sub(r"\s+", " ", n).strip())
    return " ".join(w[:1].upper() + w[1:] if w and not w.isupper() else w for w in n.split(" ")) or name


def slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", (text or "").lower()).strip("_")[:48] or "item"


def _type(col: dict[str, Any]) -> str:
    t = (col.get("type") or "").lower()
    n = (col.get("source_name") or col.get("name") or "").lower()
    if t in ("integer",):
        return "integer"
    if t in ("number", "double", "decimal", "money"):
        return "number"
    if t == "date":
        return "date"
    if t in ("datetime", "timestamp"):
        return "timestamp"
    if t in ("string", "text"):
        return "text"
    if re.search(r"(^|[^a-z])(id|key|code)$", n) or n.endswith("id"):
        return "text"
    if re.search(r"date|day$", n):
        return "date"
    if re.search(r"time(stamp)?$", n):
        return "timestamp"
    if re.search(r"count|qty|quantity|number|^num|rank$", n):
        return "integer"
    if re.search(r"amount|price|cost|profit|sales|revenue|margin|pct|percent|rate|ratio|value|total|sum|avg|latitude|longitude|usd|eur|gbp", n):
        return "number"
    return "text"


# ---------------------------------------------------------------------------------------- 1. skeleton

def skeleton(ex: dict[str, Any], extract_path: str) -> dict[str, Any]:
    """Everything that needs no judgement, plus the work items for Claude ("calcs") and the field map."""
    tables, field_ref, keys = [], {}, set()
    for r in ex.get("relationships") or []:
        for side in ("from", "to"):
            v = r.get(side)
            for x in v if isinstance(v, list) else [v]:
                keys.add(str(x).split(".", 1)[-1] if x else "")
    for t in ex.get("tables") or []:
        tname = pretty(t["name"])
        cols, seen = [], set()
        for c in t.get("columns") or []:
            cname = pretty(c.get("source_name") or c["name"])
            base, k = cname, 2
            while cname in seen:
                cname, k = f"{base} {k}", k + 1
            seen.add(cname)
            typ = _type(c)
            role = "key" if c["name"] in keys else "date" if typ in ("date", "timestamp") else "measure_base" if typ in ("number", "integer") else "dimension"
            cols.append({"name": cname, "physical_name": c.get("source_name") or c["name"], "type": typ, "role": role,
                         **({"hidden": True} if c.get("hidden") else {})})
            field_ref.setdefault(c["name"], f"{tname}.{cname}")
            field_ref.setdefault(f"{t['name']}.{c.get('source_name') or c['name']}", f"{tname}.{cname}")
        phys = t.get("physical") or {"table": t["name"]}
        tables.append({"id": t["id"], "name": tname, "english": "", "grain": "", "data_source": t.get("connection") or "",
                       "physical": phys, "columns": cols, "source_ref": t["id"],
                       **({"file_format": t["format"]} if t.get("format") else {})})
        if not tables[-1]["data_source"]:
            del tables[-1]["data_source"]

    def ref(field: str | None) -> str | None:
        if not field:
            return None
        f = str(field).strip().strip("[]")
        return field_ref.get(f) or field_ref.get(f.split(".", 1)[-1])

    rels = []
    for i, r in enumerate(ex.get("relationships") or []):
        a, b = ref(r.get("from")), ref(r.get("to"))
        if a and b:
            rels.append({"from": a, "to": b, "cardinality": "many_to_one", "join": "left", "active": True, "english": "", "_i": i,
                         "_native": r.get("native")})

    # Calculations → metrics / calculated fields, deduplicated by expression.
    masters = {c["id"]: c for c in ex.get("calculations") or [] if c.get("folder") == "Master measures"}
    master_by_title = {c["name"]: c["id"] for c in masters.values()}
    calcs: dict[str, dict[str, Any]] = {}
    by_expr: dict[str, str] = {}
    for c in ex.get("calculations") or []:
        if c.get("folder") == "Master dimensions" and c.get("kind") == "alias":
            continue
        norm = re.sub(r"\s+", " ", c.get("expression") or "").strip()
        is_metric = c.get("kind") == "measure"
        key = c["id"] if c["id"] in masters else by_expr.get(("m" if is_metric else "f") + norm)
        if key and key in calcs:
            calcs[key]["refs"].append(c["id"])
            if c.get("name") and c["name"] not in calcs[key]["labels"]:
                calcs[key]["labels"].append(c["name"])
            continue
        key = key or f"c{len(calcs) + 1}"
        by_expr.setdefault(("m" if is_metric else "f") + norm, key)
        calcs[key] = {"key": key, "metric": is_metric, "expression": c.get("expression") or "", "language": c.get("language") or "",
                      "labels": [c.get("name") or ""], "refs": [c["id"]], "format": c.get("format"), "master": c["id"] in masters,
                      "drill": (c.get("native") or {}).get("drill"), "kind": c.get("kind")}
    measure_key: dict[str, str] = {}
    for k, c in calcs.items():
        if c["metric"]:
            measure_key[re.sub(r"\s+", " ", c["expression"]).strip()] = k
    for title, mid in master_by_title.items():
        measure_key[title] = mid

    # Master dimensions that are just a column: a calculated field that points at it.
    alias_fields = []
    for c in ex.get("calculations") or []:
        if c.get("folder") == "Master dimensions" and c.get("kind") == "alias":
            r = ref(c.get("expression"))
            alias_fields.append({"id": slug("f_" + c["name"]), "name": c["name"], "table": r.split(".")[0] if r else "",
                                 "type": "text", "english": f"The same as {r or c.get('expression')}: a named dimension in the source.",
                                 "formula": f"${{{r}}}" if r else None, "confidence": "exact" if r else "unresolved",
                                 "source_ref": c["id"], "source_expression": c.get("expression"), "source_language": c.get("language")})

    pages, used_visual_measures = [], {}
    for p in ex.get("pages") or []:
        vis = []
        cols = 24
        m = re.search(r"\((\d+)×", ((p.get("visuals") or [{}])[0].get("position") or {}).get("units", "")) if p.get("visuals") else None
        if m:
            cols = int(m.group(1))
        extent = max([(v.get("position") or {}).get("x", 0) + (v.get("position") or {}).get("w", 0) for v in p.get("visuals") or []] or [0])
        if extent > cols:
            cols = 100 if extent <= 100 else extent  # percentages, or a wider grid than the units say
        for v in p.get("visuals") or []:
            nt = v.get("rendered_as") or v.get("native_type") or ""
            kind = KIND.get(nt, KIND.get(v.get("native_type") or "", "table"))
            fmt = v.get("format") or {}
            if kind == "column" and str(fmt.get("orientation")) == "horizontal":
                kind = "bar"
            if kind in ("column", "bar") and str(fmt.get("grouping") or fmt.get("barGrouping") or "") == "stacked":
                kind = "stacked_" + kind
            b = v.get("bindings") or {}
            if kind == "combo" and len(b.get("measures") or []) <= 1:
                kind = "line"
            dims = [d for d in (ref(x) for x in b.get("dimensions") or []) if d]
            mkeys = [measure_key.get(re.sub(r"\s+", " ", str(x)).strip()) for x in b.get("measures") or []]
            mkeys = [k for k in mkeys if k]
            for k in mkeys:
                used_visual_measures.setdefault(k, []).append(v.get("title") or v["id"])
            fields: dict[str, list[str]] = {}
            if kind == "filter_control":
                r = ref(b.get("field"))
                if r:
                    fields["values"] = [r]
            elif kind in ("kpi", "gauge"):
                fields["values"] = ["{" + k + "}" for k in mkeys]
            elif kind in ("scatter", "bubble"):
                fields["detail"] = dims
                for slot, k in zip(("x", "y", "size"), mkeys, strict=False):
                    fields[slot] = ["{" + k + "}"]
            elif kind in ("pie", "donut", "treemap", "funnel", "map_filled", "map_point", "heatmap"):
                fields["detail" if kind in ("treemap", "map_filled", "map_point", "funnel") else "color"] = dims
                fields["values"] = ["{" + k + "}" for k in mkeys]
            elif kind == "table":
                fields["rows"] = dims
                fields["values"] = ["{" + k + "}" for k in mkeys]
            elif kind == "pivot":
                fields["rows"], fields["columns"] = dims[:1], dims[1:]
                fields["values"] = ["{" + k + "}" for k in mkeys]
            elif kind in ("text", "image", "button"):
                pass
            else:
                fields["x"], fields["values"] = dims[:1], ["{" + k + "}" for k in mkeys]
                if dims[1:]:
                    fields["color"] = dims[1:2]
            fields = {k: x for k, x in fields.items() if x}
            pos = v.get("position")
            visual: dict[str, Any] = {"id": v["id"], "title": v.get("title") or "", "kind": kind, "english": "", "fields": fields,
                                      "source_ref": v["id"], "_native_type": v.get("native_type"), "_rendered_as": v.get("rendered_as"),
                                      "_analysis": v.get("analysis"), "_measures": b.get("measures") or [], "_dims": b.get("dimensions") or []}
            if pos:
                f = 12 / max(cols, 1)
                col = min(11, max(0, int(round(pos["x"] * f))))
                rf = 1.5 if cols <= 48 else 0.3  # grid rows vs percentages
                visual["position"] = {"col": col, "row": max(0, int(round(pos["y"] * rf))), "width": min(12 - col, max(1, int(round(pos["w"] * f)))),
                                      "height": max(1, int(round(pos["h"] * rf)))}
            if v.get("text"):
                visual["text"] = str(v["text"])[:2000]
            fmt_keep = {k: fmt[k] for k in ("orientation", "grouping", "stacked", "showLabels") if k in fmt}
            if fmt_keep:
                visual["format"] = fmt_keep
            sort = [{"by": d, "direction": "asc" if str(s).lower().startswith("asc") else "desc"}
                    for d, s in zip(dims, v.get("sort") or [], strict=False) if s]
            if sort:
                visual["sort"] = sort
            vis.append(visual)
        pages.append({"id": p["id"], "name": p.get("name") or p["id"], "english": "", "visuals": vis})

    filters, unresolved_filters = [], []
    for f in ex.get("filters") or []:
        r = ref(f.get("field"))
        if not r:
            unresolved_filters.append(f)
            continue
        filters.append({"id": f["id"], "scope": f.get("scope") if f.get("scope") in ("global", "page", "visual") else "page",
                        "applies_to": [f["target"]] if f.get("target") else [], "field": r,
                        "english": f"Lets the reader pick {r.split('.', 1)[-1]} values" + (f" (fixed to {f['native'].get('values')})" if f.get("scope") == "visual" and f.get("native") else ""),
                        "condition": None, "control": {"kind": "multi_select" if f.get("scope") != "visual" else "none"}, "source_ref": f["id"]})

    params, notes = [], []
    for prm in ex.get("parameters") or []:
        if prm.get("type") == "format setting":
            notes.append(f"{prm['id']}={prm.get('default')}")
            continue
        used = [k for k, c in calcs.items() if re.search(r"\$\(\s*" + re.escape(prm["name"]) + r"\b|\b" + re.escape(prm["name"]) + r"\b", c["expression"])]
        params.append({"id": prm["id"], "name": prm["name"], "type": "text" if not str(prm.get("default") or "").replace(".", "").isdigit() else "number",
                       "english": f"Set in the source as {prm['name']} = {prm.get('default')}" + ("" if used else " (not used by the report's calculations)"),
                       "default": prm.get("default"), "allowed": {"kind": "any"}, "used_by": used, "_native": prm.get("native")})

    data_sources, gaps, questions = [], [], []
    for c in ex.get("connections") or []:
        d = {"id": c["id"], "type": c.get("type") or "unknown", "english": ""}
        for k in ("host", "port", "database", "schema", "warehouse", "path", "auth", "files", "note"):
            if c.get(k):
                d[k] = c[k]
        where = d.get("host") or d.get("path") or d.get("database") or ", ".join(d.get("files") or [])
        d["english"] = f"{d['type']} source" + (f": {where}" if where else "")
        data_sources.append(d)
        if any(u in d["type"] for u in UNREACHABLE):
            tabs = [t["name"] for t in tables if t.get("data_source") == c["id"]]
            gaps.append({"item": c["id"], "severity": "blocker",
                         "english": f"{', '.join(tabs) or 'Some tables'} load from {d['type']} storage inside the source tool, which other tools can't connect to.",
                         "suggestion": "Put the same files or tables somewhere the target can reach (a database, a lakehouse, a SharePoint or file-share folder) and give that location in answer to the blocking question."})
            files = [f for f in d.get("files") or [] if re.search(r"\.(csv|txt|tsv)$", f, re.I)]
            opts = []
            if "qlik-cloud" in d["type"] and files and len(files) == len(d.get("files") or []):
                opts.append({"id": "download", "label": "Download the files to a local folder", "recommended": True,
                             "action": "download_datafiles", "source": c["id"]})
            opts += [{"id": "sharepoint", "label": "A SharePoint or OneDrive folder", "needsText": "Folder URL"},
                     {"id": "database", "label": "A database with the same tables", "needsText": "Server and database"},
                     {"id": "placeholder", "label": "Placeholder for now", "action": "placeholder", "recommended": not opts}]
            questions.append({"question": f"The data for {', '.join(tabs) or 'these tables'} lives only inside the source tool ({c['id']}). "
                              "Where should the target read it from?",
                              "blocking": True, "answer": None, "kind": "needed", "options": opts})
    for f in unresolved_filters:
        gaps.append({"item": f["id"], "severity": "degraded", "english": f"A filter on {f.get('field')}, a field the summary's tables don't have "
                     "(a calculated or system field).", "suggestion": "Rebuild the filter by hand if it is needed."})
    for u in ex.get("unsupported") or []:
        gaps.append({"item": u["item"], "severity": "degraded", "english": u["reason"], "suggestion": "Check it by hand after the build."})
    for p in pages:
        for v in p["visuals"]:
            nt = v["_rendered_as"] or v["_native_type"]
            if nt in NO_EQUIVALENT or v["_native_type"] in NO_EQUIVALENT:
                gaps.append({"item": v["id"], "severity": "cosmetic" if v["kind"] in ("text", "image") else "degraded",
                             "english": f"The source object type '{nt}' has no direct equivalent; it is carried as a {v['kind']}.",
                             "suggestion": "Check the look after the build."})
    security = [{"kind": "row_level", "english": s.get("note") or "Row-level security in the source.", "rule": None} for s in ex.get("security") or []]
    if security:
        gaps.append({"item": "security", "severity": "degraded", "english": "The source's row-level security rules are in its load script and weren't translated.",
                     "suggestion": "Rebuild the rules as roles in the target and test them with a few users."})
    interactions = [{"kind": "navigate", "from": i["from"], "english": "A button in the source (its action is in the source definition)."}
                    for i in ex.get("interactions") or [] if i.get("from")]
    src = ex.get("source") or {}
    return {
        "summary_version": "1.0",
        "source": {"tool": src.get("tool") or "unknown", "object_type": src.get("object_type") or "report",
                   "object_name": src.get("object_name") or "", "extract": extract_path},
        "purpose": {"english": "", "audience": ""},
        "data_sources": data_sources, "tables": tables, "relationships": rels, "calculated_fields": alias_fields, "metrics": [],
        "parameters": params, "filters": filters, "pages": pages, "interactions": interactions, "security": security,
        "theme": {"notes": ("Number and date formats in the source: " + "; ".join(notes)) if notes else "Defaults."},
        "parity_checks": [], "gaps": gaps, "open_questions": questions,
        "_calcs": calcs, "_field_ref": field_ref, "_used": used_visual_measures,
    }


# ---------------------------------------------------------------------------------------- 2. judgement

def _rules(agents: Path | None, source_tool: str) -> str:
    """The summarizer's rules, read from BIM_Agents each run."""
    parts = []
    for rel in ("contracts/neutral-formula.md", "bi-summarizer/SKILL.md"):
        f = agents / rel if agents else None
        if f and f.is_file():
            parts.append(f"<{rel}>\n{f.read_text(encoding='utf-8', errors='replace')[:12000]}\n</{rel}>")
    f = agents / "bi-summarizer" / "refs" / "source-constructs.md" if agents else None
    if f and f.is_file():
        text = f.read_text(encoding="utf-8", errors="replace")
        sections = [m.group(0) for m in re.finditer(r"(?ms)^## [^\n]*\n.*?(?=^## |\Z)", text)
                    if m.group(0).lower().startswith("## cross-tool") or source_tool.lower() in m.group(0).splitlines()[0].lower()]
        parts.append(f"<bi-summarizer/refs/source-constructs.md (cross-tool + {source_tool})>\n{(''.join(sections) or text)[:12000]}\n</…>")
    return "\n\n".join(parts)


SYSTEM = ("You are the BI summarizer inside BI Migrator. You write the judgement parts of a tool-neutral BI summary: "
          "plain English a business reviewer approves, and neutral formulas writers translate deterministically. "
          "Follow the rules given. Read structure only; there is no data. Answer with the JSON object only.")

REF_SCHEMA = {"type": "string"}
CALC_SCHEMA = {
    "type": "object", "required": ["items"],
    "properties": {"items": {"type": "array", "items": {
        "type": "object", "required": ["key", "name", "english", "formula", "confidence"],
        "properties": {
            "key": {"type": "string"}, "name": {"type": "string"}, "english": {"type": "string"},
            "formula": {"type": ["string", "null"]}, "confidence": {"enum": ["exact", "interpreted", "unresolved"]},
            "notes": {"type": "string"}, "home_table": {"type": "string"}, "format": {"type": "string"},
            "field_type": {"type": "string"},
            "grain": {"type": "object"}, "filters": {"type": "array", "items": {"type": "string"}},
            "window": {"type": "object"}, "time_intelligence": {"type": "object"},
            "gap": {"type": "object", "properties": {"english": {"type": "string"}, "severity": {"enum": ["blocker", "degraded", "cosmetic"]},
                                                     "suggestion": {"type": "string"}}},
        }}}},
}
REPORT_SCHEMA = {
    "type": "object", "required": ["purpose", "tables", "relationships", "pages"],
    "properties": {
        "purpose": {"type": "object", "required": ["english"], "properties": {"english": {"type": "string"}, "audience": {"type": "string"}}},
        "tables": {"type": "array", "items": {"type": "object", "required": ["id", "english", "grain"],
                                              "properties": {"id": {"type": "string"}, "english": {"type": "string"}, "grain": {"type": "string"}}}},
        "relationships": {"type": "array", "items": {"type": "object", "required": ["i", "cardinality", "english"], "properties": {
            "i": {"type": "integer"}, "cardinality": {"enum": ["many_to_one", "one_to_one", "many_to_many"]}, "swap": {"type": "boolean"},
            "active": {"type": "boolean"}, "english": {"type": "string"}}}},
        "pages": {"type": "array", "items": {"type": "object", "required": ["id", "english"],
                                             "properties": {"id": {"type": "string"}, "english": {"type": "string"}}}},
        "gaps": {"type": "array", "items": {"type": "object", "required": ["item", "english", "severity"], "properties": {
            "item": {"type": "string"}, "english": {"type": "string"}, "severity": {"enum": ["blocker", "degraded", "cosmetic"]},
            "suggestion": {"type": "string"}}}},
        "open_questions": {"type": "array", "items": {"type": "object", "required": ["question", "options", "recommended"], "properties": {
            "question": {"type": "string"}, "blocking": {"type": "boolean"},
            "options": {"type": "array", "items": {"type": "string"}}, "recommended": {"type": "integer"}}}},
    },
}


VISUAL_SCHEMA = {
    "type": "object", "required": ["visuals"],
    "properties": {
        "visuals": {"type": "array", "items": {"type": "object", "required": ["id", "english"],
                                               "properties": {"id": {"type": "string"}, "title": {"type": "string"}, "english": {"type": "string"}}}},
        "gaps": {"type": "array", "items": {"type": "object", "required": ["item", "english", "severity"], "properties": {
            "item": {"type": "string"}, "english": {"type": "string"}, "severity": {"enum": ["blocker", "degraded", "cosmetic"]},
            "suggestion": {"type": "string"}}}},
    },
}


def _call(claude: str, model: str, prompt: str, schema: dict[str, Any], effort: str = "low") -> tuple[dict[str, Any], float]:
    """One Claude call: no tools, no MCP, structured output. Returns (object, cost in USD)."""
    argv = [claude, "-p", "--output-format", "json", "--model", model, "--tools", "", "--strict-mcp-config",
            "--mcp-config", '{"mcpServers":{}}', "--system-prompt", SYSTEM, "--effort", effort,
            "--json-schema", json.dumps(schema)]
    out = subprocess.run(argv, input=prompt, capture_output=True, text=True, encoding="utf-8", errors="replace",
                         timeout=CALL_TIMEOUT)
    try:
        res = json.loads(out.stdout or "{}")
    except ValueError:
        raise RuntimeError((out.stderr or out.stdout or "no output")[:400]) from None
    if res.get("is_error") or res.get("subtype") not in (None, "success"):
        raise RuntimeError(str(res.get("result") or res.get("subtype"))[:400])
    obj = res.get("structured_output")
    if not isinstance(obj, dict):
        text = str(res.get("result") or "")
        m = re.search(r"\{.*\}", text, re.S)
        obj = json.loads(m.group(0)) if m else {}
    return obj, float(res.get("total_cost_usd") or 0)


def _report_prompt(sk: dict[str, Any], rules: str, answers: list[str], feedback: str | None) -> str:
    brief = {
        "report": sk["source"]["object_name"], "source_tool": sk["source"]["tool"],
        "data_sources": [{"id": d["id"], "type": d["type"], "where": d["english"]} for d in sk["data_sources"]],
        "tables": [{"id": t["id"], "name": t["name"], "columns": [f"{c['name']} ({c['type']}{', key' if c['role'] == 'key' else ''})" for c in t["columns"]]}
                   for t in sk["tables"]],
        "relationships": [{"i": i, "from": r["from"], "to": r["to"], "source": r.get("_native")} for i, r in enumerate(sk["relationships"])],
        "pages": [{"id": p["id"], "name": p["name"], "visuals": [
            f"{v['kind']}: {v['title'] or v['id']}" for v in p["visuals"] if v["kind"] not in ("text", "image", "filter_control")][:25]}
            for p in sk["pages"]],
        "known_gaps": [g["item"] for g in sk["gaps"]],
    }
    return "\n".join([
        "Rules (from BIM_Agents):", rules, "",
        "Write the report-level judgement for this BI summary. Use tool-neutral words (page, visual, metric, filter control).",
        "- purpose: what the report is for and the questions it answers (2-4 sentences), and its likely audience.",
        "- tables: for every table id, english (what one row is about, one sentence) and grain ('one row per …'; say 'assumed' when "
        "you infer it from names).",
        "- relationships: for every i, the cardinality from→to (many_to_one when 'to' is the lookup side); set swap=true if the "
        "lookup side is 'from'; active=false only to break an ambiguous path; english like 'each sale belongs to one store'.",
        "- pages: for every page id, english (what it shows and why, one sentence).",
        "- gaps: only model-level behaviour that can't be carried (not visuals: they are described separately); not the known_gaps "
        "listed. item = the table or data source id.",
        "- open_questions: up to 5 non-blocking questions for the reviewer where you had to assume something. Each with 2-4 short "
        "answer options (a few words each, the first one being your current assumption) and recommended = the index of the option "
        "you'd pick. The reviewer answers by clicking an option, so make them complete answers.",
        *(["", "The reviewer answered:", *answers] if answers else []),
        *(["", "The reviewer asked for this on the previous attempt:", feedback] if feedback else []),
        "", "The report:", json.dumps(brief, ensure_ascii=False),
    ])


def _visual_prompt(sk: dict[str, Any], vids: list[str], answers: list[str], feedback: str | None) -> str:
    by_id = {v["id"]: (p, v) for p in sk["pages"] for v in p["visuals"]}
    items = [{"id": v["id"], "page": p["name"], "source_title": v["title"], "kind": v["kind"], "source_type": v["_rendered_as"] or v["_native_type"],
              **({"insight": v["_analysis"]} if v["_analysis"] else {}), "dimensions": v["_dims"], "measures": v["_measures"],
              **({"text": v["text"][:200]} if v.get("text") else {})}
             for p, v in (by_id[i] for i in vids)]
    return "\n".join([
        f"These are visuals of the report “{sk['source']['object_name']}” ({sk['source']['tool']}). Use tool-neutral words "
        "(page, visual, metric, filter control). For every visual id return:",
        "- title: a readable title (readable column names; keep the source title if it is already readable; for text, shapes and "
        "containers a short label of what they hold),",
        "- english: what it shows, under 25 words.",
        "Then gaps: only behaviour of these visuals that can't be carried (insight charts such as spike, change point, cluster, "
        "rank: describe the plain chart and put the insight in a gap; extensions; containers). item = the visual id.",
        *(["", "The reviewer answered:", *answers] if answers else []),
        *(["", "The reviewer asked for this on the previous attempt:", feedback] if feedback else []),
        "", "Field map (source field → summary Table.Column):", json.dumps(sk["_field_ref"], ensure_ascii=False),
        "Visuals:", json.dumps(items, ensure_ascii=False),
    ])


def _calc_prompt(sk: dict[str, Any], keys: list[str], rules: str, answers: list[str], feedback: str | None) -> str:
    calcs = sk["_calcs"]
    items = [{"key": k, "kind": "metric" if calcs[k]["metric"] else "calculated field", "source_expression": calcs[k]["expression"],
              "source_labels": [x for x in calcs[k]["labels"] if x][:4], "source_format": calcs[k]["format"],
              "master": calcs[k]["master"], "drill": calcs[k]["drill"], "used_in": sk["_used"].get(k, [])[:4]} for k in keys]
    fields = {k: v for k, v in sk["_field_ref"].items() if "." not in k or True}
    params = [{"name": p["name"], "default": p.get("default")} for p in sk["parameters"]]
    return "\n".join([
        "Rules (from BIM_Agents):", rules, "",
        "Translate each source calculation below into the BI summary's terms. For each key return:",
        "- name: a readable business name, unique, like 'Total Sales Amount' (use the source label if it is already readable).",
        "- english: what it means for a business reader, one or two sentences, including how blanks and filters behave.",
        "- formula: the neutral formula (ANSI-style SQL with ${Table.Column}, ${metric:Name}, ${param:Name} references, per "
        "neutral-formula.md). Map every source field through the field map. Grain, metric filters (set analysis), windows and "
        "period comparisons go in grain / filters / window / time_intelligence, never in the formula. null if it can't be expressed.",
        "- confidence: exact (equivalent), interpreted (equivalent under an assumption you state in notes), unresolved (formula "
        "null, and give a gap). Prefer interpreted over unresolved whenever a standard target pattern exists, for example: a "
        "variable switch like $(vCurrency) → CASE on ${param:…} over the matching columns; a ValueList/synthetic dimension → a "
        "calculated field over a small list of labels, with the metric as CASE on it; a cyclic or drill group → a calculated field "
        "of type 'hierarchy' listing its fields in order (formula: the first field); a dynamic set like {<F={$(=Max(…))}>} → a "
        "metric filter comparing to the MAX/MIN (say so in notes); title or label text → a text formula with CONCAT. Use "
        "unresolved only when no formula can express it.",
        "- home_table (metrics): the summary table it mostly reads; field_type (calculated fields): text/number/integer/date.",
        "- format: a number format if the source has one; notes: assumptions, and dollar-sign expansions ($(v)) resolved via "
        "the parameters.",
        *(["", "The reviewer answered:", *answers] if answers else []),
        *(["", "The reviewer asked for this on the previous attempt:", feedback] if feedback else []),
        "", "Field map (source field → summary Table.Column):", json.dumps(fields, ensure_ascii=False),
        "Parameters:", json.dumps(params, ensure_ascii=False),
        "Calculations:", json.dumps(items, ensure_ascii=False),
    ])


def judge(sk: dict[str, Any], *, claude: str, model: str, agents: Path | None, answers: list[str], feedback: str | None,
          emit: Any) -> tuple[dict[str, Any], list[dict[str, Any]], float, int]:
    rules = _rules(agents, sk["source"]["tool"])
    keys = [k for k, c in sk["_calcs"].items()]
    batches = [keys[i:i + BATCH] for i in range(0, len(keys), BATCH)]
    vids = [v["id"] for p in sk["pages"] for v in p["visuals"]]
    vbatches = [vids[i:i + VIS_BATCH] for i in range(0, len(vids), VIS_BATCH)]
    jobs = [("report", _report_prompt(sk, rules, answers, feedback), REPORT_SCHEMA)]
    jobs += [(f"calculations {i + 1}/{len(batches)}", _calc_prompt(sk, b, rules, answers, feedback), CALC_SCHEMA) for i, b in enumerate(batches)]
    jobs += [(f"visuals {i + 1}/{len(vbatches)}", _visual_prompt(sk, b, answers, feedback), VISUAL_SCHEMA) for i, b in enumerate(vbatches)]
    emit("system", f"Asking Claude for the judgement in {len(jobs)} quick call(s) at once (no tools): the report, {len(keys)} "
         f"calculation(s) in batches of {BATCH}, {len(vids)} visual(s) in batches of {VIS_BATCH}.", None)

    def one(j: tuple[str, str, dict[str, Any]]) -> tuple[str, dict[str, Any], float]:
        t0 = time.monotonic()
        try:
            obj, cost = _call(claude, model, j[1], j[2], "medium" if j[0].startswith("calc") else "low")
        except subprocess.TimeoutExpired:
            obj, cost = _call(claude, model, j[1], j[2], "low")  # one retry, quicker
        emit("system", f"Got the {j[0]} in {time.monotonic() - t0:.0f} s.", None)
        return j[0], obj, cost

    with ThreadPoolExecutor(max_workers=max(PARALLEL, len(jobs))) as ex:
        results = list(ex.map(one, jobs))
    report = dict(results[0][1])
    calc_items = [it for name, obj, _ in results[1:] if name.startswith("calc") for it in (obj.get("items") or [])]
    report["visuals"] = [v for name, obj, _ in results if name.startswith("visuals") for v in (obj.get("visuals") or [])]
    report["gaps"] = list(report.get("gaps") or []) + [g for name, obj, _ in results if name.startswith("visuals") for g in (obj.get("gaps") or [])]
    return report, calc_items, sum(c for _, _, c in results), len(jobs)


# ---------------------------------------------------------------------------------------- 3. assemble

def assemble(sk: dict[str, Any], report: dict[str, Any], calc_items: list[dict[str, Any]]) -> dict[str, Any]:
    s = {k: v for k, v in sk.items() if not k.startswith("_")}
    s["purpose"] = {"english": (report.get("purpose") or {}).get("english") or f"The {s['source']['object_name']} report.",
                    "audience": (report.get("purpose") or {}).get("audience") or ""}
    tmeta = {t.get("id"): t for t in report.get("tables") or []}
    for t in s["tables"]:
        m = tmeta.get(t["id"]) or {}
        t["english"] = m.get("english") or f"The {t['name']} table."
        t["grain"] = m.get("grain") or "unknown"
    rmeta = {r.get("i"): r for r in report.get("relationships") or []}
    rels = []
    for i, r in enumerate(s["relationships"]):
        m = rmeta.get(i) or {}
        if m.get("swap"):
            r["from"], r["to"] = r["to"], r["from"]
        r["cardinality"] = m.get("cardinality") or r["cardinality"]
        r["active"] = m.get("active", True) is not False
        r["english"] = m.get("english") or f"{r['from']} links to {r['to']}."
        rels.append({k: v for k, v in r.items() if not k.startswith("_")})
    s["relationships"] = rels

    # Calculations: names unique; metrics vs calculated fields.
    calcs, by_key = sk["_calcs"], {it.get("key"): it for it in calc_items}
    names: set[str] = {f["name"] for f in s["calculated_fields"]}
    name_of: dict[str, str] = {}
    for k, c in calcs.items():
        it = by_key.get(k) or {}
        name = (it.get("name") or (c["labels"][0] if c["labels"] else "") or k).strip()
        base, n = name, 2
        while name in names:
            name, n = f"{base} ({n})", n + 1
        names.add(name)
        name_of[k] = name
        conf = it.get("confidence") if it.get("confidence") in ("exact", "interpreted", "unresolved") else "unresolved"
        formula = it.get("formula") if conf != "unresolved" else None
        if conf != "unresolved" and not formula:
            conf = "unresolved"
        trace = {"source_ref": c["refs"][0], "source_expression": c["expression"], "source_language": c["language"] or None,
                 "notes": (it.get("notes") or "") + (f" Used {len(c['refs'])} times in the source: {', '.join(c['refs'])}." if len(c["refs"]) > 1 else "")}
        trace["notes"] = trace["notes"].strip()
        if len(c["refs"]) > 1:
            trace["source_refs"] = c["refs"]
        fmt = it.get("format") or c.get("format")
        if c["metric"]:
            m = {"id": "m_" + slug(name), "name": name, "english": it.get("english") or f"The source calculation {c['expression']}.",
                 "formula": formula, "confidence": conf, **trace}
            for f in ("home_table", "grain", "filters", "window", "time_intelligence"):
                if it.get(f):
                    m[f] = it[f]
            if fmt:
                m["format"] = str(fmt)
            if isinstance(m.get("grain"), dict) and m["grain"].get("type") not in ("view", "fixed", "include", "exclude"):
                del m["grain"]
            s["metrics"].append(m)
        else:
            s["calculated_fields"].append({"id": "f_" + slug(name), "name": name, "table": it.get("home_table") or "",
                                           "type": it.get("field_type") or "text", "english": it.get("english") or c["expression"],
                                           "formula": formula, "confidence": conf, **trace, **({"format": str(fmt)} if fmt else {})})
        if conf == "unresolved" or it.get("gap"):
            g = it.get("gap") or {}
            s["gaps"].append({"item": "m_" + slug(name) if c["metric"] else "f_" + slug(name),
                              "english": g.get("english") or f"“{name}” couldn't be expressed as a neutral formula: {c['expression']}",
                              "severity": g.get("severity") or "degraded", "suggestion": g.get("suggestion") or "Rebuild it by hand in the target."})

    vmeta = {v.get("id"): v for v in report.get("visuals") or []}
    pmeta = {p.get("id"): p for p in report.get("pages") or []}
    parity = []
    for p in s["pages"]:
        p["english"] = (pmeta.get(p["id"]) or {}).get("english") or f"Page {p['name']}."
        for v in p["visuals"]:
            m = vmeta.get(v["id"]) or {}
            if m.get("title"):
                if m["title"] != v["title"] and v["title"]:
                    v["source_title"] = v["title"]
                v["title"] = m["title"]
            v["english"] = m.get("english") or v["title"] or v["kind"]
            v["fields"] = {slot: [("metric:" + name_of[x[1:-1]]) if x.startswith("{") and x[1:-1] in name_of else x for x in refs]
                           for slot, refs in v["fields"].items()}
            for k in [k for k in v if k.startswith("_")]:
                del v[k]
        first = next(((v, f) for v in p["visuals"] for f in (v["fields"].get("values") or v["fields"].get("x") or v["fields"].get("y") or [])
                      if f.startswith("metric:") and v["kind"] in ("kpi", "gauge", "table", "column", "bar", "line", "combo", "pie",
                                                                    "treemap", "map_filled", "funnel", "scatter")), None)
        if first:
            v, f = first
            by = [x for x in (v["fields"].get("x") or v["fields"].get("detail") or v["fields"].get("rows") or [])[:1] if not x.startswith("metric:")]
            parity.append({"id": "pc_" + slug(p["id"]), "metric": f[7:], "by": by, "filters": [], "source_ref": v["id"],
                           "english": f"{f[7:]}" + (f" by {by[0]}" if by else " in total") + f", no selections (page {p['name']})."})
    s["parity_checks"] = parity
    known = {g["item"] for g in s["gaps"]}
    for g in report.get("gaps") or []:
        if g.get("item") and g["item"] not in known and g.get("english"):
            s["gaps"].append({"item": g["item"], "english": g["english"], "severity": g.get("severity") or "degraded",
                              "suggestion": g.get("suggestion") or ""})
    for q in (report.get("open_questions") or [])[:6]:
        if q.get("question"):
            opts = [str(o).strip() for o in q.get("options") or [] if str(o).strip()][:4]
            rec = q.get("recommended") if isinstance(q.get("recommended"), int) and 0 <= q.get("recommended") < len(opts) else 0
            s["open_questions"].append({"question": q["question"], "blocking": False, "answer": None, "kind": "assumption",
                                        "options": [{"id": f"o{i + 1}", "label": o, "recommended": i == rec} for i, o in enumerate(opts)]})
    for prm in s["parameters"]:
        prm["used_by"] = [name_of.get(k, k) for k in prm.get("used_by") or []]
        prm.pop("_native", None)
    return s


def fix_schema(s: dict[str, Any]) -> list[str]:
    """Removes optional structured fields (grain, window, time_intelligence, filters, format …) that don't follow the
    schema, noting it on the item. Returns what was removed."""
    f = verify.contract("bi-summary.schema.json")
    try:
        import jsonschema  # noqa: PLC0415
    except ImportError:
        return []
    if not f:
        return []
    schema = json.loads(f.read_text(encoding="utf-8"))
    cls = jsonschema.validators.validator_for(schema)
    removed: list[str] = []
    for _ in range(5):
        errs = list(cls(schema).iter_errors(s))
        if not errs:
            break
        changed = False
        for e in errs:
            path = list(e.absolute_path)
            if len(path) >= 3 and path[0] in ("metrics", "calculated_fields", "parameters", "filters") and isinstance(path[1], int):
                item = s[path[0]][path[1]]
                key = path[2]
                if key in ("grain", "window", "time_intelligence", "filters", "format", "allowed", "control", "home_table", "type") and key in item:
                    if key == "type":
                        item[key] = "text"
                    elif key == "control":
                        item[key] = {"kind": "none"}
                    else:
                        item.pop(key, None)
                        item["notes"] = (item.get("notes", "") + f" ({key} left out: it didn't fit the summary format.)").strip()
                    removed.append(f"{path[0]}/{path[1]}/{key}")
                    changed = True
        if not changed:
            break
    return removed


def render_md(s: dict[str, Any]) -> str:
    L = [f"# BI Summary: {s['source']['object_name']}", "",
         f"Source: {s['source']['tool']} {s['source'].get('object_type', '')} “{s['source']['object_name']}”. Written by BI Migrator "
         f"(structure mechanically, meaning by Claude); the JSON beside this file is what the build follows.", "",
         "## 1. Purpose", "", s["purpose"]["english"], *([f"", f"Audience: {s['purpose']['audience']}"] if s["purpose"].get("audience") else []), "",
         "## 2. Data sources", ""]
    L += [f"- **{d['id']}** ({d['type']}): {d['english']}" for d in s["data_sources"]] or ["- None recorded."]
    L += ["", "## 3. Tables", ""]
    for t in s["tables"]:
        L += [f"### {t['name']}", "", f"{t['english']} Grain: {t['grain']}. Source: `{json.dumps(t['physical'], ensure_ascii=False)}`.", "",
              "| Column | Type | Role |", "|---|---|---|"] + [f"| {c['name']} | {c['type']} | {c.get('role', '')} |" for c in t["columns"]] + [""]
    L += ["## 4. Relationships", ""] + [f"- {r['from']} → {r['to']} ({r['cardinality'].replace('_', ' ')}{'' if r.get('active', True) else ', inactive'}): {r['english']}"
                                        for r in s["relationships"]] + [""]
    L += ["## 5. Metrics", "", "| Metric | Meaning | Formula | Confidence |", "|---|---|---|---|"]
    L += [f"| {m['name']} | {m['english']} | `{m['formula'] or '—'}` | {m['confidence']} |" for m in s["metrics"]]
    L += ["", "## 6. Calculated fields", ""] + ([f"- **{f['name']}** ({f['confidence']}): {f['english']} `{f['formula'] or '—'}`" for f in s["calculated_fields"]] or ["- None."])
    L += ["", "## 7. Parameters", ""] + ([f"- **{p['name']}**: {p['english']}" for p in s["parameters"]] or ["- None."])
    L += ["", "## 8. Filters", ""] + ([f"- {f['field']} ({f['scope']}, {f['control']['kind']}): {f['english']}" for f in s["filters"]] or ["- None."])
    L += ["", "## 9. Pages and visuals", ""]
    for p in s["pages"]:
        L += [f"### {p['name']}", "", p["english"], ""]
        L += [f"- **{v.get('title') or v['id']}** ({v['kind']}): {v['english']}" + (f" Fields: {', '.join(x for xs in v['fields'].values() for x in xs)}." if v["fields"] else "")
              for v in p["visuals"]] + [""]
    L += ["## 10. Parity checks", ""] + ([f"- {c['english']}" for c in s["parity_checks"]] or ["- None."])
    L += ["", "## 11. Gaps", "", "| Item | Severity | What can't be carried | Suggestion |", "|---|---|---|---|"]
    L += [f"| {g['item']} | {g['severity']} | {g['english']} | {g.get('suggestion', '')} |" for g in s["gaps"]]
    L += ["", "## 12. Open questions", ""] + ([f"{i + 1}. {'**(BLOCKING)** ' if q.get('blocking') else ''}{q['question']}" for i, q in enumerate(s["open_questions"])] or ["None."])
    return "\n".join(L) + "\n"


def render_review(s: dict[str, Any]) -> str:
    conf = {c: sum(1 for k in ("metrics", "calculated_fields") for i in s[k] if i["confidence"] == c) for c in ("exact", "interpreted", "unresolved")}
    sev = {x: sum(1 for g in s["gaps"] if g["severity"] == x) for x in ("blocker", "degraded", "cosmetic")}
    return "\n".join([
        f"# Review: BI Summary for \"{s['source']['object_name']}\"", "",
        "Status: **AWAITING REVIEW**. The reviewer approves or rejects this summary at the Pre-check gate in BI Migrator.",
        "Writers do not start until approval is recorded there and every blocking question is answered.", "",
        "## What was summarised",
        f"- {len(s['tables'])} tables, {len(s['relationships'])} relationships, {len(s['metrics'])} metrics, {len(s['calculated_fields'])} calculated fields, "
        f"{len(s['pages'])} pages, {sum(len(p['visuals']) for p in s['pages'])} visuals.",
        f"- Confidence: {conf['exact']} exact, {conf['interpreted']} interpreted, {conf['unresolved']} unresolved.",
        f"- Gaps: {sev['blocker']} blocker, {sev['degraded']} degraded, {sev['cosmetic']} cosmetic.",
        "- No source data was read: types and grains are inferred from names and definitions.", "",
        "## Open questions", *([f"{i + 1}. {'**(BLOCKING)** ' if q.get('blocking') else ''}{q['question']}" for i, q in enumerate(s["open_questions"])] or ["None."]), "",
        "## Decisions log", "| Date | Who | Decision |", "|---|---|---|",
        f"| {datetime.now(UTC).date().isoformat()} | BI Migrator | Draft produced (structure by BI Migrator, meaning by Claude). |", "",
        "## Reviewer sign-off", "Recorded by the reviewer in BI Migrator.", "",
    ])


def run(work: Path, *, claude: str, model: str, agents: Path | None, answers: list[str], feedback: str | None, emit: Any,
        result_file: Path) -> dict[str, Any]:
    """Writes 02-summary/ and the stage result. Returns {ok, summary, stats, error}."""
    started = time.monotonic()
    ex = verify.load_json(work / verify.EXTRACT)
    if not isinstance(ex, dict):
        return {"ok": False, "error": "There's no source extract to summarise."}
    exe = shutil.which(claude)
    if not exe:
        return {"ok": False, "error": "Claude Code isn't installed."}
    sk = skeleton(ex, str(verify.EXTRACT).replace("\\", "/"))
    emit("system", f"Built the summary's structure from the extract: {len(sk['tables'])} tables, {len(sk['relationships'])} relationships, "
         f"{sum(len(p['visuals']) for p in sk['pages'])} visuals, {len(sk['_calcs'])} calculations to explain.", None)
    report, items, cost, calls = judge(sk, claude=exe, model=model, agents=agents, answers=answers, feedback=feedback, emit=emit)
    s = assemble(sk, report, items)
    fixed = fix_schema(s)
    if fixed:
        emit("system", f"Left out {len(fixed)} structured field(s) that didn't fit the summary format: {', '.join(fixed[:6])}.", None)
    out = work / "02-summary"
    out.mkdir(parents=True, exist_ok=True)
    (out / "bi-summary.json").write_text(json.dumps(s, ensure_ascii=False, indent=1), encoding="utf-8")
    (out / "bi-summary.md").write_text(render_md(s), encoding="utf-8")
    review = out / "review.md"
    if not review.is_file():
        review.write_text(render_review(s), encoding="utf-8")
    g = verify.assert_summary(work)
    secs = round(time.monotonic() - started, 1)
    d = g.data or {}
    stats = {"Tables": d.get("tables"), "Metrics": d.get("metrics"), "Pages": d.get("pages"), "Visuals": d.get("visuals"),
             "Exact": d.get("exact"), "Open questions": d.get("openQuestions")}
    issues = [{"item": x["item"], "problem": x["english"]} for x in s["gaps"] if x["severity"] == "blocker"]
    summary = (f"Summarised in {secs:.0f} s: {d.get('tables')} tables, {d.get('metrics')} metrics ({d.get('exact')} exact, "
               f"{d.get('interpreted')} interpreted, {d.get('unresolved')} unresolved), {d.get('pages')} pages, {d.get('visuals')} visuals; "
               f"{d.get('gaps')} gaps ({d.get('blockers')} blocker), {d.get('openQuestions')} blocking question(s).")
    result_file.parent.mkdir(parents=True, exist_ok=True)
    result_file.write_text(json.dumps({"summary": summary, "stats": stats, "issues": issues}, ensure_ascii=False, indent=1), encoding="utf-8")
    if not g.ok:
        return {"ok": False, "error": " ".join(g.lines)[:800], "costUsd": cost, "calls": calls, "seconds": secs}
    return {"ok": True, "summary": summary, "stats": {**stats, "issues": issues}, "costUsd": round(cost, 4), "calls": calls, "seconds": secs}
