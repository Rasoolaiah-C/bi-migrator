---
name: read-sisense
description: Read-only extraction from Sisense for the BI hub. Inventories the Sisense estate (assessment), extracts a chosen object's model, calculations, visuals, filters, layout and security, and hands them on as source-extract.json for the BI Summarizer. Never writes to Sisense.
---

# Read from Sisense

**Pipeline position:** `read-sisense` → `source-extract.json` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → any `write-<tool>`

## What can be read
ElastiCube / Live data models, dashboards and widgets, JAQL formulas (Sisense REST).

## How to use
1. **Choose what to migrate** (optional):
   `assessment/` is a complete read-only skill. `cd assessment` and follow its `SKILL.md` to inventory the estate (models, widget types, JAQL complexity) and get a shortlist with the fewest formula items first.
2. **Extract the object.** Run the entry-point scripts below from this folder (`cd read/read-sisense`).
   Save untouched artifacts to `<run>/01-read/raw/` and script outputs to `<run>/01-read/native/`.
3. **Hand off.** Map the native outputs to `<run>/01-read/source-extract.json` per
   [`../../contracts/source-extract.md`](../../contracts/source-extract.md). Copy expressions verbatim and do not interpret them.
   The [`bi-read-handoff`](../../agents/bi-read-handoff.md) agent does this step.
   How Sisense constructs read into English is covered in [`../../bi-summarizer/refs/source-constructs.md`](../../bi-summarizer/refs/source-constructs.md).

## Entry points
| Script | What it does (from its header) |
|---|---|
| `scripts/discover.py` | Sisense discovery — pull the source content a migration needs, over REST. |
| `scripts/lib/sisense-api.mjs` | Sisense REST (same env as scripts/discover.py): SISENSE_BASE_URL, SISENSE_API_TOKEN. |
| `scripts/sisense-auth.sh` | Exchange Sisense email+password for a bearer token. |

Example exports for dry runs without credentials are in the project's `test-data/sisense/` folder (they no longer ship inside this skill).

## Credentials

Environment variables read by these scripts (set only the ones your access method needs; check each script's header): `SISENSE_API_TOKEN`, `SISENSE_BASE_URL`, `SISENSE_INSECURE_TLS`, `SISENSE_PASSWORD`, `TABLEAU_PAT_NAME`, `TABLEAU_PAT_SECRET`.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`, bash for `.sh`. Scripts use
paths relative to this folder. `MANIFEST.json` lists every file and its origin.

Maturity of the logic these readers came from: **live**.
