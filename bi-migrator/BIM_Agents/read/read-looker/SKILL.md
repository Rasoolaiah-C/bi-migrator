---
name: read-looker
description: Read-only extraction from Looker for the BI hub. Inventories the Looker estate (assessment), extracts a chosen object's model, calculations, visuals, filters, layout and security, and hands them on as source-extract.json for the BI Summarizer. Never writes to Looker.
---

# Read from Looker

**Pipeline position:** `read-looker` → `source-extract.json` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → any `write-<tool>`

## What can be read
LookML projects (models, views, explores, joins, dimension groups, measures), LookML / user-defined dashboards and Looks (Looker API), rendered tiles.

## How to use
1. **Choose what to migrate** (optional):
   `assessment/` is a complete read-only skill. `cd assessment` and follow its `SKILL.md` to inventory the estate and get a value/cost-ranked shortlist. Its complexity scores were calibrated against the original converters' coverage; treat them as relative effort, not a promise.
2. **Extract the object.** Run the entry-point scripts below from this folder (`cd read/read-looker`).
   Save untouched artifacts to `<run>/01-read/raw/` and script outputs to `<run>/01-read/native/`.
3. **Hand off.** Map the native outputs to `<run>/01-read/source-extract.json` per
   [`../../contracts/source-extract.md`](../../contracts/source-extract.md). Copy expressions verbatim and do not interpret them.
   The [`bi-read-handoff`](../../agents/bi-read-handoff.md) agent does this step.
   How Looker constructs read into English is covered in [`../../bi-summarizer/refs/source-constructs.md`](../../bi-summarizer/refs/source-constructs.md).

## Entry points
| Script | What it does (from its header) |
|---|---|
| `converter/lookml.mjs` | ../converter-source/build/sigma-ids.js |
| `scripts/audit-lookml-readiness.mjs` | Credentials-free LookML readiness audit.  This intentionally calls the |
| `scripts/fetch_looker_dashboard.py` | Live discovery: Looker `GET /dashboards/{id}` -> the normalized dashboard |
| `scripts/fetch_looker_look.py` | Live discovery: Looker `GET /looks/{id}` (a saved single-query "Look") -> the |
| `scripts/lib/lkml.mjs` | LookML reader: .model.lkml / .view.lkml / .explore.lkml text -> plain objects. |
| `scripts/lib/looker-api.mjs` | Looker API 4.0 client (API3 client credentials): live dashboard / look intake and |
| `scripts/looker-render-dashboard.py` | looker-render-dashboard.py — render a LIVE Looker dashboard to PNG via the |
| `scripts/looker-render-look.py` | looker-render-look.py — render a LIVE Looker Look to PNG for Phase 4 SOURCE-vs- |
| `scripts/looker_api.py` | Minimal Looker API 4.0 client driven by ~/.looker/looker.ini (no SDK dep). |
| `scripts/parse_lookml_dashboard.py` | Offline path: parse a Looker `.dashboard.lookml` file into the normalized |

`samples/` holds example source artifacts (exports, fixtures) for dry runs without credentials.

## Credentials

Environment variables read by these scripts (set only the ones your access method needs; check each script's header): `LOOKERSDK_BASE_URL`, `LOOKERSDK_CLIENT_ID`, `LOOKERSDK_CLIENT_SECRET`, `LOOKER_BASE_URL`, `TABLEAU_PAT_NAME`, `TABLEAU_PAT_SECRET`.

Some helper scripts also accept `SIGMA_*` variables. They are carried over from the original converters and are **not needed for reading**.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`, bash for `.sh`. Scripts use
paths relative to this folder. `MANIFEST.json` lists every file and its origin.

Maturity of the logic these readers came from: **live**.
