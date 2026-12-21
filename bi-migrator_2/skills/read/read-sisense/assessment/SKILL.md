---
name: sisense-assessment
description: >-
  Take inventory of a Sisense estate and produce a migration-readiness readout —
  ElastiCube/Live model counts, dashboard counts, a widget-type histogram, JAQL
  complexity (simple vs formula items) and a per-model dataset/table/relation
  mix. Use when a user wants to scope a Sisense migration with BI Migrator,
  audit BI sprawl, or pick which dashboards to convert first. Read-only, all-free
  pre-scoping over the Sisense REST API.
user-invocable: true
---

# Sisense Assessment

Surveys a Sisense estate over REST and produces a JSON inventory + markdown
readout: models, dashboards, widget types and JAQL complexity.

> **Read-only.** Lists models, dashboards, and widget metadata. It never writes
> to Sisense. See `PRIVACY.md` and surface it to the customer before running.

## Phase 0 — Connect
`eval "$(../scripts/sisense-auth.sh)"` — bearer token or
email+password (see `../refs/sisense-rest-api.md`).

## Phase 1 — Discover
```sh
python3 ../scripts/discover.py --out ~/sisense-migration
```
Writes the discovery bundle to `~/sisense-migration/discovery/`.

## Phase 2 — Inventory
```sh
python3 scripts/assess.py --out ~/sisense-migration
```
Reads the discovery bundle (no network calls), then emits:
- `assessment.json` — counts, widget-type histogram, per-dashboard JAQL
  complexity (simple vs formula items).
- `assessment.md` — migration shortlist (fewest formula items first).
