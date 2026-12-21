---
name: read-omni
description: Read-only extraction from Omni for the BI hub. Inventories the Omni estate (assessment), extracts a chosen object's model, calculations, visuals, filters, layout and security, and hands them on as source-extract.json for the BI Summarizer. Never writes to Omni.
---

# Read from Omni

**Pipeline position:** `read-omni` → `source-extract.json` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → any `write-<tool>`

## What can be read
Model YAML (views, topics, relationships, measures), dashboards and query views (Omni API, read-only).

## How to use
1. **Choose what to migrate** (optional):
   `assessment/` is a complete read-only skill. `cd assessment` and follow its `SKILL.md` to inventory the estate and get a value/cost-ranked shortlist. Its complexity scores were calibrated against the original converters' coverage; treat them as relative effort, not a promise.
2. **Extract the object.** Run the entry-point scripts below from this folder (`cd read/read-omni`).
   Save untouched artifacts to `<run>/01-read/raw/` and script outputs to `<run>/01-read/native/`.
3. **Hand off.** Map the native outputs to `<run>/01-read/source-extract.json` per
   [`../../contracts/source-extract.md`](../../contracts/source-extract.md). Copy expressions verbatim and do not interpret them.
   The [`bi-read-handoff`](../../agents/bi-read-handoff.md) agent does this step.
   How Omni constructs read into English is covered in [`../../bi-summarizer/refs/source-constructs.md`](../../bi-summarizer/refs/source-constructs.md).

## Entry points
| Script | What it does (from its header) |
|---|---|
| `scripts/lib/omni-api.mjs` | Omni REST (same env as the other read-omni scripts): OMNI_BASE_URL, OMNI_API_TOKEN. |
| `scripts/lib/omni_export.rb` | Normalize an Omni dashboard blob into tiles + layout + filters. |
| `scripts/lib/omni_model.rb` | Load an Omni shared-model checkout (git projection or yaml-get dump) and |
| `scripts/lib/omni_rest.rb` | Bearer-Auth REST client for the Omni Analytics API (<org>.omniapp.co). |
| `scripts/omni-discover.rb` | Discover an Omni dashboard + semantic model YAML via REST API (or probe |

Example exports for dry runs without credentials are in the project's `test-data/omni/` folder (they no longer ship inside this skill).

## Credentials

Environment variables read by these scripts (set only the ones your access method needs; check each script's header): `OMNI_API_TOKEN`, `OMNI_BASE_URL`, `OMNI_DISCOVERY_DIR`, `PROGRAM_NAME`.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`, bash for `.sh`. Scripts use
paths relative to this folder. `MANIFEST.json` lists every file and its origin.

Maturity of the logic these readers came from: **foundation**.
