# BI Summary → Omni

Helper: `scripts/lib/omni-api.mjs`. Env `OMNI_BASE_URL`, `OMNI_API_TOKEN` (an Organization
API key; the dashboard import endpoint rejects personal tokens). Functions: `getModel`,
`publishModel` (writes to a **new branch** and validates), `createDashboard`, `runQuery`, `rowsOf`.

Omni's model is YAML whose dimensions and measures are **SQL**, so the neutral formula maps
almost one to one. The write agent writes the YAML files, then publishes them to a branch.

## Model files
| Summary | Omni YAML |
|---|---|
| `tables[]` | `views/<name>.view`: `schema`, `table_name` (or `sql:` for `physical.sql`) |
| columns | `dimensions: <col>: { sql: '"PHYSICAL_COL"', label, format }` |
| `calculated_fields` | dimension with `sql:` using `${view.column}` references |
| `metrics` | `measures: <name>: { sql: <inner expr>, aggregate_type: sum|count|count_distinct|average|min|max|median, format }`. Ratios of aggregates → `sql: ${m1} / NULLIF(${m2}, 0)` with no aggregate_type |
| metric `filters` | measure `filters: { <dimension>: { is: value } }`, or `SUM(CASE WHEN …)` |
| `relationships` | `relationships` file: `join_from_view`, `join_to_view`, `on_sql`, `relationship_type: many_to_one`, `join_type: always_left` |
| topic | one topic per summary (base view = main fact table, joins listed) |
| `parameters` | templated filters / `{{ filters.x.value }}` in SQL, or dashboard controls |
| `security` | `access_filters` on the topic + user attributes (`${user:attribute:x}` → `{{ omni_attributes.x }}`) |

## Neutral formula → Omni SQL
- `${Table.Col}` → `${view.column}` (Omni field reference). `${metric:Name}` → `${view.measure}`.
- SQL functions stay as-is in the warehouse dialect. Check dialect-specific date functions.
- `grain: fixed` → a `query view` / derived view aggregated at the grain, joined back. `window` →
  SQL window functions inside a derived view, or Omni table calculations on the dashboard tile
  (`running_total`, `rank`, `percent_of_total`). Mark as `adapted` when moved to the tile.
- `time_intelligence` → dimension `timeframes` + filtered measures or period-over-period tile settings.

## Dashboards
- `createDashboard` takes one document per page: tiles = queries (`fields`, `sorts`, `filters`, `limit`) + visualization config (`bar`, `line`, `area`, `pie`, `scatter`, `table`, `kpi`/single value, `map`).
- Page filters → dashboard controls bound to tile fields. `position` (12-col) → Omni's 24-column grid (double `col` / `width`).
- Parity: `runQuery` per `parity_checks` (fields = `by` + metric, with filters) → `rowsOf` → compare.
- Merge the branch only after the user reviews it in Omni.
