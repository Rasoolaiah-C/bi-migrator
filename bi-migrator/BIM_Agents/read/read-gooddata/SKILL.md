---
name: read-gooddata
description: Read-only extraction from GoodData for the BI hub. Inventories the GoodData estate (assessment), extracts a chosen object's model, calculations, visuals, filters, layout and security, and hands them on as source-extract.json for the BI Summarizer. Never writes to GoodData.
---

# Read from GoodData

**Pipeline position:** `read-gooddata` → `source-extract.json` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → any `write-<tool>`

## What can be read
Workspace logical data model (LDM), MAQL metrics, insights (visualization objects), dashboards, filter contexts (GoodData Cloud / .CN and Platform APIs).

## How to use
1. **Choose what to migrate** (optional):
   `assessment/` is a complete read-only skill. `cd assessment` and follow its `SKILL.md` to inventory the estate and get a value/cost-ranked shortlist. Its complexity scores were calibrated against the original converters' coverage; treat them as relative effort, not a promise.
2. **Extract the object.** Run the entry-point scripts below from this folder (`cd read/read-gooddata`).
   Save untouched artifacts to `<run>/01-read/raw/` and script outputs to `<run>/01-read/native/`.
3. **Hand off.** Map the native outputs to `<run>/01-read/source-extract.json` per
   [`../../contracts/source-extract.md`](../../contracts/source-extract.md). Copy expressions verbatim and do not interpret them.
   The [`bi-read-handoff`](../../agents/bi-read-handoff.md) agent does this step.
   How GoodData constructs read into English is covered in [`../../bi-summarizer/refs/source-constructs.md`](../../bi-summarizer/refs/source-constructs.md).

## Entry points
| Script | What it does (from its header) |
|---|---|
| `scripts/discover.py` | discover.py — GoodData Cloud / .CN declarative workspace export. |
| `scripts/discover_platform.py` | discover_platform.py — legacy GoodData *Platform* (classic /gdc) extraction. |
| `scripts/lib/coverage_catalog.py` | coverage_catalog.py — load a documentation-grounded mapping catalog and |
| `scripts/maql.py` | maql.py — MAQL → Sigma formula translator. |
| `scripts/platform_auth.py` | platform_auth.py — legacy GoodData *Platform* (classic "bear", /gdc) auth. |

`samples/` holds example source artifacts (exports, fixtures) for dry runs without credentials.

## Credentials

Environment variables read by these scripts (set only the ones your access method needs; check each script's header): `GOODDATA_HOST`, `GOODDATA_INSECURE_TLS`, `GOODDATA_PLATFORM_HOST`, `GOODDATA_PLATFORM_PASSWORD`, `GOODDATA_PLATFORM_SST`, `GOODDATA_PLATFORM_USER`, `GOODDATA_TOKEN`, `GOODDATA_WORKSPACE`, `TABLEAU_PAT_NAME`, `TABLEAU_PAT_SECRET`.

Some helper scripts also accept `SIGMA_*` variables. They are carried over from the original converters and are **not needed for reading**.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`, bash for `.sh`. Scripts use
paths relative to this folder. `MANIFEST.json` lists every file and its origin.

Maturity of the logic these readers came from: **live**.
