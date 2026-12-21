# The `dataset-map.json` sentinel contract

> **Known gap:** `discovery/dataset-map.json` was produced by the original ATA
> converter's model build, which is not part of BI Migrator. Nothing in BI
> Migrator generates it today, so to use this skill you must supply the file
> yourself in the shape below.

A DataSet with no connector stream config is flagged in `dataset-map.json` as:

```json
{"connectionId": "", "database": null, "schema": null, "table": null,
 "_source": "domo-landed-data",
 "_note": "no connector stream config found ... this DataSet has no warehouse location; land it or repoint by hand"}
```

Once this skill lands a DataSet, it patches that same entry:

- `database`/`schema`/`table` — the real Snowflake location.
- `_source` — rewritten to `"domo-landed-snowflake"`, a new tag. **Not**
  `"domo-stream-config"` (there's no real Domo connector stream behind it),
  and **not** left as `"domo-landed-data"` — that value marks an entry with no
  real warehouse table yet, so leaving it would make downstream column checks
  silently skip these tables. After landing there IS a real table.
- `_note` — removed (it described the now-resolved gap).
- `connectionId` — **never** touched, landed or not. It's a target-side id
  with no Domo analog; every entry type in `dataset-map.json` requires a
  human to supply it, and this skill follows that same rule.
- `name` — preserved if a human (or an earlier auto-fill pass) already set
  one.

Column names inside the landed table are the **raw Domo column names**,
unchanged — this skill does not rename them. Any display-name transform is a
downstream concern, exactly as for connector-backed tables.
