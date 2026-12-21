---
name: read-spotfire
description: Read-only extraction from Spotfire for the BI hub. Inventories the Spotfire estate (assessment), extracts a chosen object's model, calculations, visuals, filters, layout and security, and hands them on as source-extract.json for the BI Summarizer. Never writes to Spotfire.
---

# Read from Spotfire

**Pipeline position:** `read-spotfire` → `source-extract.json` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → any `write-<tool>`

## What can be read
Analysis files (.dxp) and the exported manifest + source map: data tables, relations, expressions, visualizations, filtering schemes, document properties.

## How to use
1. **Choose what to migrate** (optional):
   `assessment/` is a complete read-only skill. `cd assessment` and follow its `SKILL.md` to inventory the estate and get a value/cost-ranked shortlist. Its complexity scores were calibrated against the original converters' coverage; treat them as relative effort, not a promise.
2. **Extract the object.** Run the entry-point scripts below from this folder (`cd read/read-spotfire`).
   Save untouched artifacts to `<run>/01-read/raw/` and script outputs to `<run>/01-read/native/`.
3. **Hand off.** Map the native outputs to `<run>/01-read/source-extract.json` per
   [`../../contracts/source-extract.md`](../../contracts/source-extract.md). Copy expressions verbatim and do not interpret them.
   The [`bi-read-handoff`](../../agents/bi-read-handoff.md) agent does this step.
   How Spotfire constructs read into English is covered in [`../../bi-summarizer/refs/source-constructs.md`](../../bi-summarizer/refs/source-constructs.md).

## Entry points
| Script | What it does (from its header) |
|---|---|
| `scripts/export_spotfire_manifest.py` | Read-only Spotfire Application API -> neutral migration manifest exporter. |
| `scripts/inspect_dxp.py` | Produce a safe, non-authoritative inventory of a Spotfire DXP ZIP. |

Example exports for dry runs without credentials are in the project's `test-data/spotfire/` folder (they no longer ship inside this skill).

## Credentials

Environment variables read by these scripts (set only the ones your access method needs; check each script's header): `SPOTFIRE_ACCESS_TOKEN`, `SPOTFIRE_ALLOW_INSECURE_HTTP`, `SPOTFIRE_BASE_URL`, `SPOTFIRE_CLIENT_ID`, `SPOTFIRE_CLIENT_SECRET`, `SPOTFIRE_MANIFEST_PATH`, `SPOTFIRE_SERVER_VERSION`, `SPOTFIRE_TOKEN_AUTH_METHOD`, `SPOTFIRE_TOKEN_URL`.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`, bash for `.sh`. Scripts use
paths relative to this folder. `MANIFEST.json` lists every file and its origin.

Maturity of the logic these readers came from: **foundation**.
