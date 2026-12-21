# Letting the target see the newly-landed tables

A freshly created warehouse table is invisible to the target tool until its
warehouse role can read it.

## GRANT (in the generated `load.sql`)

The target's connection queries as some Snowflake role (for an OAuth
connection, each user's own role; `PUBLIC` covers everyone). The tool appends:

```sql
GRANT USAGE  ON SCHEMA <db>.<schema>               TO ROLE <grant-role>;   -- default PUBLIC
GRANT SELECT ON ALL TABLES IN SCHEMA <db>.<schema> TO ROLE <grant-role>;
```

Override the role with `--grant-role <ROLE>`; `--grant-role ""` skips grants.

## Refreshing the target's table list

Some targets cache the warehouse catalog. If a new table does not appear,
refresh the connection's schema in the target tool (Tableau: refresh the data
source; QuickSight: refresh the dataset; Omni: refresh the schema) before
the writer builds against it.
