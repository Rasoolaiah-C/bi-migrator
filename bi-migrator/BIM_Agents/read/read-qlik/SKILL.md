---
name: read-qlik
description: Read-only extraction from Qlik Sense / Qlik Cloud for the BI hub. Inventories the Qlik Sense / Qlik Cloud estate (assessment), extracts a chosen object's model, calculations, visuals, filters, layout and security, and hands them on as source-extract.json for the BI Summarizer. Never writes to Qlik Sense / Qlik Cloud.
---

# Read from Qlik Sense / Qlik Cloud

**Pipeline position:** `read-qlik` → `source-extract.json` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → any `write-<tool>`

## What can be read
Qlik Sense / Qlik Cloud apps: load script, variables, set-analysis expressions, master items, sheets and objects, data connections (on-prem and cloud).

## How to use
1. **Choose what to migrate** (optional):
   `assessment/` is a complete read-only skill. `cd assessment` and follow its `SKILL.md` to inventory the estate and get a value/cost-ranked shortlist. Its complexity scores were calibrated against the original converters' coverage; treat them as relative effort, not a promise.
2. **Extract the object.** Run the entry-point scripts below from this folder (`cd read/read-qlik`).
   Save untouched artifacts to `<run>/01-read/raw/` and script outputs to `<run>/01-read/native/`.
3. **Hand off.** Map the native outputs to `<run>/01-read/source-extract.json` per
   [`../../contracts/source-extract.md`](../../contracts/source-extract.md). Copy expressions verbatim and do not interpret them.
   The [`bi-read-handoff`](../../agents/bi-read-handoff.md) agent does this step.
   How Qlik Sense / Qlik Cloud constructs read into English is covered in [`../../bi-summarizer/refs/source-constructs.md`](../../bi-summarizer/refs/source-constructs.md).

## Entry points
| Script | What it does (from its header) |
|---|---|
| `scripts/lib/powerbi/args.mjs` | Tiny --flag value parser shared by the CLIs. |
| `scripts/lib/qconn.mjs` | Qlik data connections -> the converter's sources.json entries, so Power BI connects to the |
| `scripts/lib/qdisc.mjs` | Read a Qlik app export into a neutral IR. Two input shapes: |
| `scripts/lib/qvs.mjs` | Qlik load script (.qvs) -> final tables, mapping tables, variables. |
| `scripts/qlik-connections.mjs` | Read the app's data connections from Qlik Cloud and write them to sources.json, so the |
| `scripts/qlik-discover.py` | qlik-discover — Phase 1 of qlik-to-sigma. |
| `scripts/qlik-onprem-shim.py` | qlik-onprem-shim.py — qlik-cli-compatible shim for CLIENT-MANAGED Qlik Sense |
| `scripts/qlik-prj-discover.py` | r"""qlik-prj-discover.py — QlikView (.qvw) "-prj" project folder -> Qlik-Sense-shaped |
| `scripts/qlik-screenshot.py` | qlik-screenshot — export PNGs of Qlik viz objects via the Qlik Cloud reporting API. |
| `scripts/qlik-unbuild-discover.py` | Normalize a corectl ``unbuild`` folder into qlik-to-sigma discovery files. |
| `scripts/qlik_design_manifest.py` | Seed, validate, and apply screenshot-reviewed Qlik design manifests. |
| `scripts/qlik_load_expr.py` | Conservative Qlik LOAD-expression to warehouse-SQL translation. |
| `scripts/qlik_load_script.py` | Parse Qlik LOAD/SQL table blocks into final warehouse-backed tables. |
| `scripts/qlik_object_props.py` | Resolve effective properties for Qlik wrapper visualizations. |

`samples/` holds example source artifacts (exports, fixtures) for dry runs without credentials.

## Credentials

Environment variables read by these scripts (set only the ones your access method needs; check each script's header): `QLIK_API_KEY`, `QLIK_BIN`, `QLIK_TENANT`, `QLIK_TENANT_URL`, `TABLEAU_PAT_NAME`, `TABLEAU_PAT_SECRET`.

Some helper scripts also accept `SIGMA_*` variables. They are carried over from the original converters and are **not needed for reading**.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`, bash for `.sh`. Scripts use
paths relative to this folder. `MANIFEST.json` lists every file and its origin.

Maturity of the logic these readers came from: **live**.
