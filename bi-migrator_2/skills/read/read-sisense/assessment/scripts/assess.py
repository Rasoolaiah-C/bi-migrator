#!/usr/bin/env python3
"""
Sisense estate assessment — read-only inventory over a discovery bundle.

Reads the bundle written by ../../scripts/discover.py (run it first with the
same --out) and summarizes it — no network calls, no writes to Sisense.

Emits <out>/assessment.json + <out>/assessment.md:
  - model + dashboard counts, datasets/tables/relations per model
  - widget-type histogram
  - JAQL complexity per dashboard (simple field/aggregation vs formula)
  - a migration shortlist (fewest formula items first)

Usage: python3 assess.py [--out ~/sisense-migration]
"""
import argparse, json, os


def jaql_complexity(w):
    simple = formula = 0
    for p in w.get("metadata", {}).get("panels", []):
        for it in p.get("items", []):
            jq = it.get("jaql", {})
            if not jq:
                continue
            if "formula" in jq:
                formula += 1
            else:
                simple += 1
    return simple, formula


def assess(out_dir):
    disc = os.path.join(out_dir, "discovery")
    cubes = json.load(open(os.path.join(disc, "elasticubes.json")))
    dashboards = json.load(open(os.path.join(disc, "dashboards.json")))

    models = []
    for c in cubes:
        safe = c["title"].replace("/", "_").replace(" ", "_")
        mp = os.path.join(disc, f"model_{safe}.json")
        if os.path.exists(mp):
            m = json.load(open(mp))
            tbls = [t for ds in m["datasets"] for t in ds["schema"]["tables"]]
            models.append({"title": c["title"], "datasets": len(m["datasets"]),
                           "tables": len(tbls), "relations": len(m.get("relations", [])),
                           "custom_sql_tables": sum(1 for t in tbls if t.get("expression"))})

    hist, dash_rows = {}, []
    for d in dashboards:
        cx = {"simple": 0, "formula": 0}
        types = {}
        for w in d.get("widgets", []):
            wt = w.get("type")
            hist[wt] = hist.get(wt, 0) + 1
            types[wt] = types.get(wt, 0) + 1
            s, f = jaql_complexity(w)
            cx["simple"] += s; cx["formula"] += f
        dash_rows.append({"title": d.get("title"), "widgets": len(d.get("widgets", [])),
                          "widget_types": types, "jaql": cx})

    out = {"models": models, "widget_histogram": hist,
           "dashboards": sorted(dash_rows, key=lambda r: (r["jaql"]["formula"], r["widgets"]))}
    json.dump(out, open(os.path.join(out_dir, "assessment.json"), "w"), indent=2)
    _write_md(out, os.path.join(out_dir, "assessment.md"))
    print(f"wrote assessment.json + assessment.md  ({len(models)} models, "
          f"{len(dash_rows)} dashboards, {sum(hist.values())} widgets)")


def _write_md(o, path):
    L = ["# Sisense — Migration Assessment\n", "## Data models\n",
         "| Model | Datasets | Tables | Relations | Custom-SQL tables |", "|---|---|---|---|---|"]
    for m in o["models"]:
        L.append(f'| {m["title"]} | {m["datasets"]} | {m["tables"]} | {m["relations"]} | {m["custom_sql_tables"]} |')
    L += ["\n## Widget-type histogram\n", "| Sisense widget | Count |", "|---|---|"]
    for wt, n in sorted(o["widget_histogram"].items(), key=lambda x: -x[1]):
        L.append(f"| `{wt}` | {n} |")
    L += ["\n## Dashboards — migration shortlist (fewest formulas first)\n",
          "| Dashboard | Widgets | Widget types | Simple JAQL | Formula JAQL |",
          "|---|---|---|---|---|"]
    for r in o["dashboards"]:
        types = ", ".join(f"{k} ×{v}" for k, v in sorted(r["widget_types"].items(), key=lambda x: -x[1]))
        L.append(f'| {r["title"]} | {r["widgets"]} | {types} | '
                 f'{r["jaql"]["simple"]} | {r["jaql"]["formula"]} |')
    L += ["\n_Read-only pre-scoping over the discovery bundle. Formula JAQL items carry "
          "the most conversion effort._\n"]
    open(path, "w", encoding="utf-8").write("\n".join(L))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.expanduser("~/sisense-migration"))
    assess(ap.parse_args().out)
