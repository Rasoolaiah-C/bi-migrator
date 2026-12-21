---
name: read-mode
description: Read-only extraction from Mode for the BI hub. Inventories the Mode estate (assessment), extracts a chosen object's model, calculations, visuals, filters, layout and security, and hands them on as source-extract.json for the BI Summarizer. Never writes to Mode.
---

# Read from Mode

**Pipeline position:** `read-mode` → `source-extract.json` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → any `write-<tool>`

## What can be read
Reports: SQL queries, charts, filters and parameters; live-run column samples (Mode REST API).

## How to use
1. **Choose what to migrate** (optional):
   `assessment/` is a complete read-only skill. `cd assessment` and follow its `SKILL.md` to inventory the estate and get a value/cost-ranked shortlist. Its complexity scores were calibrated against the original converters' coverage; treat them as relative effort, not a promise.
2. **Extract the object.** Run the entry-point scripts below from this folder (`cd read/read-mode`).
   Save untouched artifacts to `<run>/01-read/raw/` and script outputs to `<run>/01-read/native/`.
3. **Hand off.** Map the native outputs to `<run>/01-read/source-extract.json` per
   [`../../contracts/source-extract.md`](../../contracts/source-extract.md). Copy expressions verbatim and do not interpret them.
   The [`bi-read-handoff`](../../agents/bi-read-handoff.md) agent does this step.
   How Mode constructs read into English is covered in [`../../bi-summarizer/refs/source-constructs.md`](../../bi-summarizer/refs/source-constructs.md).

## Entry points
| Script | What it does (from its header) |
|---|---|
| `scripts/lib/mode-api.mjs` | Mode API (https://app.mode.com/api/<account>): live report intake and the latest run's |
| `scripts/lib/mode_rest.rb` | Basic-Auth REST client for the Mode Analytics API (app.mode.com). |
| `scripts/mode-discover.rb` | Discover a Mode Report's Queries + Charts + Filters, sampling each Query's |

Example exports for dry runs without credentials are in the project's `test-data/mode/` folder (they no longer ship inside this skill).

## Credentials

Environment variables read by these scripts (set only the ones your access method needs; check each script's header): `MODE_ACCOUNT`, `MODE_API_SECRET`, `MODE_API_TOKEN`, `MODE_DISCOVERY_DIR`, `PROGRAM_NAME`.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`, bash for `.sh`. Scripts use
paths relative to this folder. `MANIFEST.json` lists every file and its origin.

Maturity of the logic these readers came from: **foundation**.
