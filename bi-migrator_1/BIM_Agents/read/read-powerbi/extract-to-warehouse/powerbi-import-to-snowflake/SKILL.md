---
name: powerbi-import-to-snowflake
description: Land an Import-mode Power BI model's source data into Snowflake so a warehouse-native target (Tableau, QuickSight, Omni, Streamlit) can query it. Use when a .pbix / semantic model is Import mode over Excel / Power Query / flat files (no live warehouse behind it) and a migration needs the data physically in a warehouse first. This is the DATA track; the model logic goes through the BI Summary and the target writer. Not for DirectQuery models (those already point at a warehouse) and not a logic/DAX converter.
user-invocable: true
---

# Power BI (Import mode) → Snowflake

When a `.pbix` **imports** its data from Excel / Power Query / flat files, that
data lives only in Power BI's VertiPaq store; there is no warehouse table for a
warehouse-native target to point at. This skill extracts that data and lands it
in Snowflake. The model logic (measures, relationships, visuals) is handled
separately: `read-powerbi` → BI Summary → `write-<target>`.

**Two tracks, one migration** (this skill is track 1):

```
1. DATA   (this skill)            Import-mode .pbix → Snowflake tables + manifest
2. LOGIC  (BI Summary + writer)   model → neutral summary → target model, pointed at the landed tables
```

> Skip this skill for **DirectQuery** models: they already query a warehouse.
> Only Import-mode (or mixed, for the Import tables) needs data landing.

> **Also the fix for non-warehouse sources.** A table sourced from a **Fabric
> Dataflow / Lakehouse / OneLake / Dataverse / file** can be landed the same
> way: the tool enumerates tables via TMSL and extracts rows via
> `executeQueries`, so it lands the **already-materialized** data regardless of
> the upstream connector.

## What it does

`scripts/pbi_import_to_snowflake.py` (generic, no hardcoded schemas):

1. **Auth**: silent MSAL (Power BI + Fabric scopes), cached, device-code fallback.
2. **Resolve**: workspace + dataset by name/id; or `--pbix` uploads the file first
   via the Power BI REST `/imports` endpoint.
3. **Enumerate**: model tables/columns/`dataType` via TMSL `getDefinition`
   (version-independent; `INFO.TABLES()` fails on old compat levels). Skips
   auto date tables and calculated/binary columns (see `refs/what-gets-landed.md`).
4. **Extract**: rows via `/executeQueries` (DAX `SELECTCOLUMNS`), with automatic
   integer-key **band pagination** (executeQueries silently truncates ~48k rows).
5. **Load**: typed DDL + `PUT`/`COPY` via `snow sql`, with `GRANT`s.
6. **Manifest**: `out/<dataset>/manifest.json`: `pbi_table.col → sf_table.COLUMN`.

## Run

```bash
# dry run: extract + generate load.sql, do not touch Snowflake
python scripts/pbi_import_to_snowflake.py \
  --dataset "<dataset name or id>" \
  --target-db <DB> --target-schema <SCHEMA> --dry-run

# full: extract → land → grant
python scripts/pbi_import_to_snowflake.py \
  --dataset "<dataset name or id>" \
  --target-db <DB> --target-schema <SCHEMA> \
  --sf-conn <snow-cli-connection>
```

Useful flags: `--pbix <file>` (upload first), `--only "A,B"` (subset),
`--limit-rows N` (cheap smoke test), `--grant-role <ROLE>` (default `PUBLIC`),
`PBI_BAND_MAX=<n>` (force/soften pagination, for testing).

Requires: `msal`, `requests`, `truststore` (corp TLS); the Snowflake CLI
(`snow`) configured.

## Then hand off

1. Record the landed tables (`manifest.json`) in the run so the target writer
   points the rebuilt model at them.
2. Verify parity: query the landed tables and compare to the Power BI
   `executeQueries` totals (the Data check step does this in BI Migrator).

## Gotchas (read `refs/` before a real run)

- `refs/naming-alignment.md`: how landed table and column names are formed.
- `refs/what-gets-landed.md`: skip rules (auto date tables, calc + binary columns).
- `refs/sync-and-grant.md`: the target's warehouse role needs GRANTs on new tables.
- `refs/pagination.md`: the ~48k executeQueries truncation and band strategy.
