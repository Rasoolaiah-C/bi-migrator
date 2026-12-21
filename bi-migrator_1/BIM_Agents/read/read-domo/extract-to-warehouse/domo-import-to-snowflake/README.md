# domo-import-to-snowflake

The **data track** for migrating Domo DataSets that have no connector-backed
warehouse table — API/webform/Excel-upload/sample data — into Snowflake.

Warehouse-native targets query live warehouse tables. When a Domo DataSet
was landed directly into Domo with no connector behind it, there is no
warehouse table for the target to point at. This skill extracts the
DataSet's rows and lands them in Snowflake, then patches the matching
`discovery/dataset-map.json` sentinel entry (`_source: "domo-landed-data"`)
in place.

- **In scope:** any Domo DataSet flagged `domo-landed-data` in `dataset-map.json`.
- **Out of scope:** connector-backed DataSets (they already have a warehouse
  table); Beast Mode / dashboard logic conversion (that's BI Migrator).
- **Known gap:** `dataset-map.json` came from the original ATA converter's
  model build, which BI Migrator does not include; nothing generates it today,
  so you must supply it yourself (see `refs/naming-and-sentinel.md`).

See `SKILL.md` for the workflow and `refs/` for the gotchas. `PRIVACY.md`
covers data handling — note this skill moves **row-level data**, unlike the
read-only `assessment/` skill in `read-domo`.
