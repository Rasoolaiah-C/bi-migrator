---
name: domo-import-to-snowflake
description: Land a Domo DataSet with no connector-backed warehouse table (API/webform/Excel-upload/sample data) into Snowflake so a warehouse-native target can query it. Use when discovery/dataset-map.json has one or more entries flagged _source: "domo-landed-data" (a DataSet with no warehouse mapping). This is the DATA track that runs alongside BI Migrator's logic migration. Not for connector-backed DataSets and not a logic/Beast-Mode converter.
user-invocable: true
---

# Domo (landed data) → Snowflake

Warehouse-native targets resolve every table as live SQL against a connected
warehouse. Connector-backed Domo DataSets already have one (Domo's own
Snowflake connector carries `databaseName`/`schemaName`/`tableName` in its
stream config), but a DataSet landed directly into Domo — API, webform,
Excel upload, or Domo's own sample/demo content — has no warehouse table at
all. In `discovery/dataset-map.json` such an entry carries
`_source: "domo-landed-data"` and the sentinel table name
`<TABLE:LANDED_DATA_NO_WAREHOUSE_SOURCE>`. This skill extracts that DataSet's
rows and lands them in Snowflake, then patches the entry in place.

> **Known gap:** `dataset-map.json` was produced by the original ATA
> converter's model build, which is not part of BI Migrator. Nothing in BI
> Migrator generates it today. To use this skill, supply
> `discovery/dataset-map.json` yourself (shape in
> `refs/naming-and-sentinel.md`); the script aborts if it is missing.

**Two tracks, one migration** (this skill is track 1):

```
1. DATA   (this skill)      domo-landed-data DataSets → Snowflake tables + dataset-map.json patched
2. LOGIC  (BI Migrator)     Beast Modes / cards / layout → target report — unchanged
```

> Skip this skill for connector-backed DataSets — they already have a
> warehouse table.

## What it does

`scripts/domo_import_to_snowflake.rb` (generic — no hardcoded dataset ids):

1. **Select** — reads `discovery/dataset-map.json` (or `$DOMO_DISCOVERY_DIR`);
   auto-detects every `_source: "domo-landed-data"` entry, or takes an
   explicit `--dataset-id` subset.
2. **Extract + schema** — `Domo.query_dataset(id, sql)`, paginated
   explicitly, with a measured `COUNT(*)` row-count parity check (never
   assumed). Column types come from the same response's `metadata[].type`
   (paired positionally with `columns`), **not** `Domo.dataset(id)['schema']`
   — live validation found that field empty for 9 of 10 real sample
   DataSets. See `refs/type-mapping.md` for the Domo → Snowflake type table
   and `refs/live-validation.md` for what was confirmed live.
3. **Load** — typed `CREATE TABLE` + `snow sql` `PUT`/`COPY INTO`, then a
   `GRANT SELECT` (default role `PUBLIC`, overridable).
4. **Patch** — rewrites the landed entries' `database`/`schema`/`table` and
   `_source` in `dataset-map.json` (see `refs/naming-and-sentinel.md`).
   `connectionId` is never touched — same rule as every other entry type.

## Run

```bash
# dry run — extract + print DDL + row-count parity check, touch nothing in Snowflake
ruby scripts/domo_import_to_snowflake.rb --target-db <DB> --target-schema <SCHEMA> --dry-run

# full: land every domo-landed-data entry in dataset-map.json
ruby scripts/domo_import_to_snowflake.rb \
  --target-db <DB> --target-schema <SCHEMA> \
  --sf-conn <snow-cli-connection>

# restrict to specific DataSets
ruby scripts/domo_import_to_snowflake.rb --dataset-id <id1>,<id2> --target-db <DB> --target-schema <SCHEMA> --sf-conn <snow-cli-connection>
```

Useful flags: `--grant-role <ROLE>` (default `PUBLIC`), `--limit-rows N`
(cheap smoke test), `--band-size N` (pagination page size, default 20000).

Requires: the Snowflake CLI (`snow`) configured with the connection named by
`--sf-conn`; and `DOMO_ACCESS_TOKEN`/`DOMO_CLIENT_ID`/`DOMO_CLIENT_SECRET`/
`DOMO_INSTANCE` in the environment (same as the `read-domo` scripts).

## Then hand off

Point the target at the landed Snowflake tables (the patched
`dataset-map.json` entries record where each DataSet now lives) and continue
the BI Migrator run.

## Gotchas (read `refs/` before a real run)

- `refs/type-mapping.md` — the Domo → Snowflake type table and its one
  confirmed-live gap (unrecognized types default to `VARCHAR`, never abort).
- `refs/naming-and-sentinel.md` — the `dataset-map.json` shape, why `_source`
  gets rewritten to `domo-landed-snowflake` instead of left as the sentinel,
  and why `connectionId` is never touched.
- `refs/live-validation.md` — what the live run actually confirmed: the real
  `query_dataset` response shape, the fully-qualified PUT stage requirement,
  the `NULL_IF = ('')` COPY INTO requirement, and the scope of what was
  measured (row-count parity only — not column type or cell-value fidelity).
