---
name: write-tableau
description: Build Tableau content from an approved BI Summary (bi-summary.json). Translates the summary's plain-English + neutral-formula logic into Tableau constructs, builds and optionally publishes, then verifies parity against the summary's checks. Works for any source tool, because it only reads the BI Summary.
---

# Write to Tableau

**Pipeline position:** any `read-<tool>` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → `bi-summary.json` → `write-tableau`

## What gets written
A Tableau workbook (.twb): datasources with object-model relationships, calculated fields (incl. LOD and table calcs), parameters, worksheets, dashboards, filter actions. Optional publish via Tableau REST.

**Readiness:** Agent-authored. Ships a Tableau-style XML writer (`xmlw.mjs`) and a REST client (`tableau-rest.mjs`); the agent generates the .twb XML from the summary and validates it by opening or publishing it.

## How to use
1. Input: `<run>/02-summary/bi-summary.json` with approval recorded in `review.md` ([contract](../../contracts/bi-summary.md)).
2. Mapping guide: **[`refs/from-bi-summary.md`](refs/from-bi-summary.md)**, neutral formula + grain / filters / window / time intelligence → Tableau.
3. Follow `refs/from-bi-summary.md`; begin from a Desktop-saved .twb for the same connection type.
4. Write `<run>/03-write-tableau/build-plan.md` first (every summary id → target construct), then build into `build/`.
5. Verify `parity_checks` and write `write-report.json` / `.md` per [`../../contracts/write-report.md`](../../contracts/write-report.md).
The [`bi-write-handoff`](../../agents/bi-write-handoff.md) agent runs these steps.

## Building blocks
| Script | What it does (from its header) |
|---|---|
| `scripts/lib/tableau-rest.mjs` | Tableau REST (PAT sign-in): publish a .twb, list its views, fetch view data (CSV). |
| `scripts/lib/xmlw.mjs` | Tiny XML writer for Tableau workbooks. Tableau writes single-quoted attributes with |

Optional gates shared by the Node builders: [`../../common/`](../../common/README.md).

## Credentials

Environment variables read by these scripts: `TABLEAU_API_VERSION`, `TABLEAU_DB_PASSWORD`, `TABLEAU_DB_USERNAME`, `TABLEAU_PAT_NAME`, `TABLEAU_PAT_SECRET`, `TABLEAU_SERVER_URL`, `TABLEAU_SITE_CONTENT_URL`.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`. `MANIFEST.json` lists every file and its origin.
