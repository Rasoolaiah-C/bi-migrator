---
name: read-metabase
description: Read-only extraction from Metabase for the BI hub. Inventories the Metabase estate (assessment), extracts a chosen object's model, calculations, visuals, filters, layout and security, and hands them on as source-extract.json for the BI Summarizer. Never writes to Metabase.
---

# Read from Metabase

**Pipeline position:** `read-metabase` → `source-extract.json` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → any `write-<tool>`

## What can be read
Questions (MBQL and native SQL), models, dashboards and dashcards, collections (Metabase REST API).

## How to use
1. **Choose what to migrate** (optional):
   `assessment/` is a complete read-only skill. `cd assessment` and follow its `SKILL.md` to inventory the estate and get a value/cost-ranked shortlist. Its complexity scores were calibrated against the original converters' coverage; treat them as relative effort, not a promise.
2. **Extract the object.** Run the entry-point scripts below from this folder (`cd read/read-metabase`).
   Save untouched artifacts to `<run>/01-read/raw/` and script outputs to `<run>/01-read/native/`.
3. **Hand off.** Map the native outputs to `<run>/01-read/source-extract.json` per
   [`../../contracts/source-extract.md`](../../contracts/source-extract.md). Copy expressions verbatim and do not interpret them.
   The [`bi-read-handoff`](../../agents/bi-read-handoff.md) agent does this step.
   How Metabase constructs read into English is covered in [`../../bi-summarizer/refs/source-constructs.md`](../../bi-summarizer/refs/source-constructs.md).

## Entry points
| Script | What it does (from its header) |
|---|---|
| `converter/pmbql-normalize.mjs` | pMBQL ("lib/" MBQL, Metabase Lib) → legacy MBQL normalizer. |
| `scripts/get-metabase-session.sh` | get-metabase-session.sh — set up Metabase REST auth for discovery/extraction. |
| `scripts/lib/metabase-api.mjs` | Read-only Metabase API client: MB_BASE + MB_KEY (API key) or MB_SESSION / MB_USER + MB_PASS. |
| `scripts/lib/pmbql-normalize.mjs` | pMBQL ("lib/" MBQL, Metabase Lib) → legacy MBQL normalizer. |
| `scripts/metabase-discover.sh` | Metabase REST discovery helper (converter-side; the assessment skill has the |

Example exports for dry runs without credentials are in the project's `test-data/metabase/` folder (they no longer ship inside this skill).

## Credentials

Environment variables read by these scripts (set only the ones your access method needs; check each script's header): `AUTH_NAME`, `MB_BASE`, `MB_KEY`, `MB_PASS`, `MB_SESSION`, `MB_USER`.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`, bash for `.sh`. Scripts use
paths relative to this folder. `MANIFEST.json` lists every file and its origin.

Maturity of the logic these readers came from: **live**.
