---
name: read-cognos
description: Read-only extraction from IBM Cognos Analytics for the BI hub. Inventories the IBM Cognos Analytics estate (assessment), extracts a chosen object's model, calculations, visuals, filters, layout and security, and hands them on as source-extract.json for the BI Summarizer. Never writes to IBM Cognos Analytics.
---

# Read from IBM Cognos Analytics

**Pipeline position:** `read-cognos` → `source-extract.json` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → any `write-<tool>`

## What can be read
Data modules, Framework Manager models, report specifications, content-store inventory (Cognos Analytics REST).

## How to use
1. **Choose what to migrate** (optional):
   `assessment/` is a complete read-only skill. `cd assessment` and follow its `SKILL.md` to inventory the estate and get a value/cost-ranked shortlist. Its complexity scores were calibrated against the original converters' coverage; treat them as relative effort, not a promise.
2. **Extract the object.** Run the entry-point scripts below from this folder (`cd read/read-cognos`).
   Save untouched artifacts to `<run>/01-read/raw/` and script outputs to `<run>/01-read/native/`.
3. **Hand off.** Map the native outputs to `<run>/01-read/source-extract.json` per
   [`../../contracts/source-extract.md`](../../contracts/source-extract.md). Copy expressions verbatim and do not interpret them.
   The [`bi-read-handoff`](../../agents/bi-read-handoff.md) agent does this step.
   How IBM Cognos Analytics constructs read into English is covered in [`../../bi-summarizer/refs/source-constructs.md`](../../bi-summarizer/refs/source-constructs.md).

## Entry points
| Script | What it does (from its header) |
|---|---|
| `converter/cognos-fm.ts` | IBM Cognos **Framework Manager** (BMT project XML) → the shared `CognosModule` IR. |
| `converter/cognos-report-sources.ts` | Logical source requirements, not invented warehouse paths or model policy. */ |
| `scripts/cognos-apikey-session.sh` | cognos-apikey-session.sh — establish a Cognos Analytics REST session with a |
| `scripts/cognos-batch-fetch.sh` | cognos-batch-fetch.sh — fetch the WHOLE Cognos estate in one hot-session |
| `scripts/cognos-discover.sh` | Cognos Analytics REST discovery helper. |
| `scripts/get-cognos-session.sh` | get-cognos-session.sh — capture a Cognos Analytics on Cloud (CAoC) REST session |

`samples/` holds example source artifacts (exports, fixtures) for dry runs without credentials.

## Credentials

Environment variables read by these scripts (set only the ones your access method needs; check each script's header): `CMD`, `COGNOS_BASE`, `COGNOS_COOKIE`, `COGNOS_XSRF`, `MAXDEPTH`, `ONE_ID`, `ONE_TYPE`, `OUT`, `PAGE`, `PAR`, `REWALK`, `ROOT`, `TABLEAU_PAT_NAME`, `TABLEAU_PAT_SECRET`.

Some helper scripts also accept `SIGMA_*` variables. They are carried over from the original converters and are **not needed for reading**.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`, bash for `.sh`. Scripts use
paths relative to this folder. `MANIFEST.json` lists every file and its origin.

Maturity of the logic these readers came from: **live**.
