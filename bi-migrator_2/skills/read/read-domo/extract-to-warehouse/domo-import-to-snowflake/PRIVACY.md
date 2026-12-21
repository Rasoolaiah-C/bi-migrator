# Privacy & data handling

Unlike the read-only `assessment/` skill in `read-domo`, this skill moves
**row-level data**:

- Extracts every row of a selected Domo DataSet via Domo's public
  `/v1/datasets/query/execute/{id}` endpoint.
- Writes that data to a local temp file (`Dir.mktmpdir`, removed
  automatically when the process exits) as CSV, then `PUT`s it to a
  Snowflake internal stage and `COPY INTO`s the target table.
- The landed data persists in the target Snowflake database/schema you
  specify via `--target-db`/`--target-schema` until you drop it — this skill
  never deletes what it lands.
- No data is sent anywhere except the Domo instance you already have
  credentials for and the Snowflake account your `--sf-conn` CLI connection
  points at.
