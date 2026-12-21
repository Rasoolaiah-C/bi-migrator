---
name: write-streamlit
description: Build Streamlit content from an approved BI Summary (bi-summary.json). Translates the summary's plain-English + neutral-formula logic into Streamlit constructs, builds and optionally publishes, then verifies parity against the summary's checks. Works for any source tool, because it only reads the BI Summary.
---

# Write to Streamlit

**Pipeline position:** any `read-<tool>` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → `bi-summary.json` → `write-streamlit`

## What gets written
A multi-page Streamlit app: one warehouse SQL query per visual, Altair charts, sidebar filters and parameters, page layout, plus a parity exporter.

**Readiness:** Deterministic builder. `appgen.mjs` turns a neutral app spec into the app files; the neutral formulas are already SQL.

## How to use
1. Input: `<run>/02-summary/bi-summary.json` with approval recorded in `review.md` ([contract](../../contracts/bi-summary.md)).
2. Mapping guide: **[`refs/from-bi-summary.md`](refs/from-bi-summary.md)**, neutral formula + grain / filters / window / time intelligence → Streamlit.
3. Convert `bi-summary.json` into the appgen spec (see `refs/from-bi-summary.md`), then call `generateApp` + `writeApp`.
4. Write `<run>/03-write-streamlit/build-plan.md` first (every summary id → target construct), then build into `build/`.
5. Verify `parity_checks` and write `write-report.json` / `.md` per [`../../contracts/write-report.md`](../../contracts/write-report.md).
The [`bi-write-handoff`](../../agents/bi-write-handoff.md) agent runs these steps.

## Building blocks
| Script | What it does (from its header) |
|---|---|
| `scripts/lib/streamlit/appgen.mjs` | Neutral app spec -> Streamlit multi-page app files. |
| `scripts/lib/streamlit/parity.mjs` | Streamlit side of the parity gate: the CSVs the generated app's parity_export.py writes |
| `scripts/lib/streamlit/runtime-py.mjs` | Python runtime written into every generated Streamlit app as common.py / parity_export.py. |
| `scripts/lib/streamlit/sqlgen.mjs` | Warehouse SQL dialects for the *-to-streamlit converters. |

Optional gates shared by the Node builders: [`../../common/`](../../common/README.md).

## Credentials

None for file output; publishing uses the target's own sign-in (see the scripts).

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`. `MANIFEST.json` lists every file and its origin.
