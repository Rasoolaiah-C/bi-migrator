---
name: write-omni
description: Build Omni content from an approved BI Summary (bi-summary.json). Translates the summary's plain-English + neutral-formula logic into Omni constructs, builds and optionally publishes, then verifies parity against the summary's checks. Works for any source tool, because it only reads the BI Summary.
---

# Write to Omni

**Pipeline position:** any `read-<tool>` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → `bi-summary.json` → `write-omni`

## What gets written
Omni model files (views, topics, relationships, measures, access filters) published to a new branch, plus dashboards.

**Readiness:** Agent-authored. Ships the Omni REST client (`omni-api.mjs`: publish to branch, create dashboard, run query); the agent writes the YAML. Omni measures are SQL, so the neutral formulas map almost directly.

## How to use
1. Input: `<run>/02-summary/bi-summary.json` with approval recorded in `review.md` ([contract](../../contracts/bi-summary.md)).
2. Mapping guide: **[`refs/from-bi-summary.md`](refs/from-bi-summary.md)**, neutral formula + grain / filters / window / time intelligence → Omni.
3. Follow `refs/from-bi-summary.md`.
4. Write `<run>/03-write-omni/build-plan.md` first (every summary id → target construct), then build into `build/`.
5. Verify `parity_checks` and write `write-report.json` / `.md` per [`../../contracts/write-report.md`](../../contracts/write-report.md).
The [`bi-write-handoff`](../../agents/bi-write-handoff.md) agent runs these steps.

## Building blocks
| Script | What it does (from its header) |
|---|---|
| `scripts/lib/omni-api.mjs` | Omni REST (same env as the omni-to-sigma plugin): OMNI_BASE_URL, OMNI_API_TOKEN |

Optional gates shared by the Node builders: [`../../common/`](../../common/README.md).

## Credentials

Environment variables read by these scripts: `OMNI_API_TOKEN`, `OMNI_BASE_URL`.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`. `MANIFEST.json` lists every file and its origin.
