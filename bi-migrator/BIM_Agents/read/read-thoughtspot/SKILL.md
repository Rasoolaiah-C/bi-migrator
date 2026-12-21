---
name: read-thoughtspot
description: Read-only extraction from ThoughtSpot for the BI hub. Inventories the ThoughtSpot estate (assessment), extracts a chosen object's model, calculations, visuals, filters, layout and security, and hands them on as source-extract.json for the BI Summarizer. Never writes to ThoughtSpot.
---

# Read from ThoughtSpot

**Pipeline position:** `read-thoughtspot` → `source-extract.json` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → any `write-<tool>`

## What can be read
TML for models/worksheets, formulas, Liveboards and Answers; instance inventory through the REST API; rendered source screenshots.

## How to use
1. **Choose what to migrate** (optional):
   `assessment/` is a complete read-only skill. `cd assessment` and follow its `SKILL.md` to inventory the estate and get a value/cost-ranked shortlist. Its complexity scores were calibrated against the original converters' coverage; treat them as relative effort, not a promise.
2. **Extract the object.** Run the entry-point scripts below from this folder (`cd read/read-thoughtspot`).
   Save untouched artifacts to `<run>/01-read/raw/` and script outputs to `<run>/01-read/native/`.
3. **Hand off.** Map the native outputs to `<run>/01-read/source-extract.json` per
   [`../../contracts/source-extract.md`](../../contracts/source-extract.md). Copy expressions verbatim and do not interpret them.
   The [`bi-read-handoff`](../../agents/bi-read-handoff.md) agent does this step.
   How ThoughtSpot constructs read into English is covered in [`../../bi-summarizer/refs/source-constructs.md`](../../bi-summarizer/refs/source-constructs.md).

## Entry points
| Script | What it does (from its header) |
|---|---|
| `scripts/lib/ts-api.mjs` | ThoughtSpot REST API v2: TML export (live intake) and searchdata (ThoughtSpot-side parity). |
| `scripts/thoughtspot-render-source.py` | thoughtspot-render-source.py — render a WHOLE ThoughtSpot Liveboard to a single |
| `scripts/ts_discover.py` | Discover a ThoughtSpot object's structure for migration planning. |
| `scripts/ts_lib.py` | ThoughtSpot REST v2 helpers for the thoughtspot-to-sigma skill. |
| `scripts/ts_screenshot.py` | Per-visualization PNG export from ThoughtSpot — for visual parity against the |

`samples/` holds example source artifacts (exports, fixtures) for dry runs without credentials.

## Credentials

Environment variables read by these scripts (set only the ones your access method needs; check each script's header): `AUTHORIZE_URL`, `AUTH_SERVER`, `CLIENT_ID`, `CLI_TOKEN`, `REGISTER_URL`, `TABLEAU_PAT_NAME`, `TABLEAU_PAT_SECRET`, `THOUGHTSPOT_INSECURE_TLS`, `TOKEN_URL`, `TS_HOST`, `TS_PASSWORD`, `TS_SECRET_KEY`, `TS_TML_CACHE`, `TS_TOKEN`, `TS_USERNAME`, `TS_WORKDIR`, `TU_HOST`.

Some helper scripts also accept `SIGMA_*` variables. They are carried over from the original converters and are **not needed for reading**.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`, bash for `.sh`. Scripts use
paths relative to this folder. `MANIFEST.json` lists every file and its origin.

Maturity of the logic these readers came from: **live**.
