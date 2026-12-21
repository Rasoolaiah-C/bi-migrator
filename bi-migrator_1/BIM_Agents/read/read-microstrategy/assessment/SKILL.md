---
name: microstrategy-assessment
description: >-
  Take inventory of a MicroStrategy (Strategy One) environment and produce a
  migration-readiness readout — project/report/dossier counts, a
  visualization-type histogram (walking panel stacks recursively), datasource
  types, per-dossier complexity flags, and migrate-first / moderate /
  needs-review tags (calibrated against the original ATA converters). Use when
  a user wants to scope a MicroStrategy migration with BI Migrator, audit
  dossier sprawl, or pick which dossiers to convert first.
  Read-only, all-free pre-scoping.
user-invocable: true
---

# MicroStrategy Assessment

Surveys a MicroStrategy (Strategy One) environment via its REST API and
produces a JSON inventory + markdown readout. Every dossier's visualizations
are scored against a viz-type lookup calibrated against the original ATA
converters; treat the tags as relative effort, not a promise.

> **Read-only.** Only `GET`s against the MicroStrategy API (login `POST` aside,
> which creates a session, nothing else). It never modifies, executes, or
> deletes anything in MicroStrategy and never runs a warehouse query. See
> `PRIVACY.md` for the full disclosure — surface it to the customer before
> running.

---

## Phase 0 — Connect

```bash
export MSTR_BASE_URL="https://<host>/MicroStrategyLibrary"   # Library root
export MSTR_USERNAME="..." MSTR_PASSWORD="..."
# optional: export MSTR_PROJECT_ID="..."   (default: first project)
python3 ../scripts/mstr.py                                   # login probe
```

Credentials can also live in `~/.any-to-any-migration/env` (agent-neutral pattern).
Auth is session-based — no API key exists. REST gotchas (TLS strictness on
trial certs, headers) are documented in
`../refs/mstr-rest-api.md`; `mstr.py` handles them.

## Phase 1 — Inventory + readout

```bash
python3 scripts/assess.py --out /tmp/mstr-assessment-<env> [--project <id>] [--max-dossiers 100]
```

What it does:

- **Counts** reports (quick-search type 3) and documents (type 55) in the
  project; lists instance datasources with database types.
- **Classifies documents vs dossiers** by probing
  `GET /api/v2/dossiers/{id}/definition` (non-dossier documents error — that
  *is* the probe).
- **Walks every dossier correctly**: each page's `visualizations` AND
  `panelStacks[].panels[]` **recursively** (panels nest further panel stacks)
  plus free-form `fields` (images/text) and `selectors` — the places naive
  walks silently miss content.
- **Histograms `visualizationType`** and classifies each against the
  `VIZ_MAPPED` lookup (mapped vs flagged-table fallback).
- **Tags each dossier**: `needs-review` (panel stacks or unmapped viz types),
  `plugin-tier` (viz types that need a bespoke custom visual),
  `moderate` (selectors / free-form fields / chart mix), `migrate-first`
  (grid/kpi-only, no panel stacks).

Outputs `<out>/inventory.json` (machine-readable) and `<out>/readout.md`
(counts, viz histogram with mapped/flagged status, per-dossier table with
flags + tags).

## Phase 2 — Hand off (optional)

Surface the migrate-first shortlist and let the user choose which dossiers to
extract with the reader (`../SKILL.md`). Do not auto-convert.

## Limitations (honest)

- **Usage telemetry**: not collected — Strategy One exposes usage through
  Platform Analytics (a separate warehouse-backed project), not the plain
  REST surface this skill uses. Value ranking therefore isn't usage-weighted;
  ask the admin for Platform Analytics access if usage matters.
- **Security filters**: the classic REST extract doesn't surface them;
  ask the customer explicitly.
- Documents that aren't dossiers are counted but not analyzed (their format is
  the legacy Report Services document, out of scope).
