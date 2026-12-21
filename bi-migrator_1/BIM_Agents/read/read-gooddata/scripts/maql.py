#!/usr/bin/env python3
"""maql.py — MAQL complexity classifier (read-only, no translation).

Sorts a MAQL metric into a coverage category so discovery and the assessment
can report how much of a workspace is plain aggregation and how much uses the
hard MAQL surface. It never rewrites the expression: the raw MAQL is carried
verbatim into source-extract.json and BI Migrator interprets it downstream.
The categories were calibrated against the original ATA converters.

classify(maql, syms) -> {"ok": bool, "category": str, "reason": str|None}
  category: AUTO | TIME_INTEL | CONTEXT | WINDOW | UNHANDLED
  syms = {"fact": {id: "Display Name"}, "attribute": {id:.}, "metric": {id:.}}
"""
import re

# Hard MAQL surface, categorized so flags are actionable (not just "unsupported").
# Cited: GoodData MAQL docs (context keywords + FOR time transforms).
TIME_KW = ["FOR PREVIOUS", "FOR NEXT", "FOR "]      # time transform -> report-level date logic
CONTEXT_KW = ["BY ALL", "WITHIN", " BY "]            # context aggregation -> report-level grouping
# MAQL scalar functions with a plain one-to-one equivalent in common BI tools.
SCALAR_FN = {"IFNULL", "ABS", "ROUND", "FLOOR", "CEILING", "TRUNC", "SQRT", "EXP", "LN",
             "LOG", "POWER", "SIGN", "GREATEST", "LEAST"}
# MAQL running / ranking / statistical functions: they need an ordered, grouped
# visual (window functions), never a context-free model measure.
WINDOW_FN = {"RUNSUM", "RUNAVG", "RUNMIN", "RUNMAX", "RUNCOUNT", "RUNVAR", "RUNSTDEV", "RANK",
             "PERCENTILE", "CORREL", "COVAR", "COVARP", "RSQ", "SLOPE", "INTERCEPT", "FORECAST",
             "TOP", "BOTTOM", "PREVIOUS", "NEXT", "THIS"}
_AGG_NAMES = {"SUM", "AVG", "MIN", "MAX", "MEDIAN", "COUNT"}


def _known(syms, kind, gid):
    return bool(syms.get(kind, {}).get(gid))


def _check_functions(body):
    """Return (category, reason) for a function outside the plain surface, else None."""
    for fn in re.findall(r"\b([A-Za-z_]+)\s*\(", body):
        up = fn.upper()
        if up in _AGG_NAMES or up in SCALAR_FN or up in ("IN", "NOT"):
            continue
        if up in WINDOW_FN:
            return ("WINDOW", f"'{up}' is a running/ranking function → needs a sorted, "
                              "grouped visual (report-level, not a model measure)")
        return ("UNHANDLED", f"MAQL function '{up}' has no plain equivalent")
    if re.search(r"\b(CASE|WHEN|IF)\b", body, re.I):
        return ("UNHANDLED", "MAQL CASE/IF expression")
    return None


def _flag(category, reason):
    return {"ok": False, "category": category, "reason": reason}


def classify(maql, syms):
    src = " ".join(maql.split())
    body = re.sub(r"^\s*SELECT\s+", "", src, flags=re.I).strip()

    up = body.upper()
    for kw in TIME_KW:
        if kw in up:
            return _flag("TIME_INTEL", f"time transform '{kw.strip()}' → date-grouped "
                                       "report-level logic (not a model measure)")
    for kw in CONTEXT_KW:
        if kw in up:
            return _flag("CONTEXT", f"context aggregation '{kw.strip()}' → report-level "
                                    "grouping / level-scoped aggregate (not a model measure)")

    bad = _check_functions(body)
    if bad:
        return _flag(*bad)

    # WHERE filter -> conditional aggregate. Every reference in the predicate
    # must resolve; MEDIAN with WHERE has no common conditional form.
    parts = re.split(r"\sWHERE\s", body, maxsplit=1, flags=re.I)
    if len(parts) == 2:
        body, where = parts[0].strip(), parts[1].strip()
        c = re.sub(r"\{label/([^.}]+)\.[^}]+\}",
                   lambda m: "" if _known(syms, "attribute", m.group(1)) else m.group(0), where)
        c = re.sub(r"\{(label|attribute)/([^}]+)\}",
                   lambda m: "" if _known(syms, "attribute", m.group(2)) else m.group(0), c)
        c = re.sub(r"\{fact/([^}]+)\}",
                   lambda m: "" if _known(syms, "fact", m.group(1)) else m.group(0), c)
        if re.search(r"\{[^}]+\}", c):
            return _flag("UNHANDLED", f"WHERE predicate has an unresolved reference: {where[:60]}")
        if re.search(r"\bMEDIAN\b", body, re.I):
            return _flag("UNHANDLED", "MEDIAN with WHERE has no common conditional-aggregate form")

    # COUNT({attribute/x}) (a distinct count), fact refs and metric refs must all
    # resolve; any other object reference left in the body is unhandled.
    out = re.sub(r"COUNT\(\s*\{attribute/([^}]+)\}\s*\)",
                 lambda m: "COUNT()" if _known(syms, "attribute", m.group(1)) else m.group(0),
                 body, flags=re.I)
    out = re.sub(r"\{(fact|metric)/([^}]+)\}",
                 lambda m: "" if _known(syms, m.group(1), m.group(2)) else m.group(0), out)
    leftover = re.search(r"\{(fact|attribute|metric|label)/([^}]+)\}", out)
    if leftover:
        return _flag("UNHANDLED", f"unresolved MAQL reference {leftover.group(0)}")

    return {"ok": True, "category": "AUTO", "reason": None}


if __name__ == "__main__":
    syms = {"fact": {"net_revenue": "Net Revenue", "net_profit": "Net Profit"},
            "attribute": {"order_id": "Order Id", "region": "Region"},
            "metric": {"m_net_revenue": "Net Revenue", "m_order_count": "Order Count"}}
    for q in ["SELECT SUM({fact/net_revenue})",
              "SELECT COUNT({attribute/order_id})",
              "SELECT {metric/m_net_revenue} / {metric/m_order_count}",
              "SELECT {metric/m_net_revenue} / (SELECT {metric/m_net_revenue} BY ALL {attribute/region})"]:
        print(q, "->", classify(q, syms))
