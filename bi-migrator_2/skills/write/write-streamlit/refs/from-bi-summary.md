# BI Summary → Streamlit app

Builder: `scripts/lib/streamlit/appgen.mjs`. It takes a **neutral app spec** (documented at
the top of the file) and writes a multi-page Streamlit app (`generateApp(spec)` → files,
`writeApp(dir, files)`). SQL dialect helpers: `sqlgen.mjs` (`DIALECTS`, `dialectFor`,
`buildSelect`). Parity: `parity.mjs` (runs the app's generated `parity_export.py`).

Streamlit has no semantic layer: **every visual becomes one warehouse SQL query**. The neutral
formula is already SQL, so translation means substituting references and grouping.

## Summary → app spec
| Summary | appgen spec |
|---|---|
| `data_sources[0].type` | `dialect` (snowflake, databricks, bigquery, redshift, postgres, sqlserver, …) |
| `parameters` | `params: { p_id: { label, kind: list|range|any, datatype, default, options|min,max,step } }`; reference in SQL as `{{p:p_id}}` |
| user `filters` | `filters: { f_id: { label, kind: multi|single|range|date, optionsSql, default } }`; each element maps `f_id` → column SQL; `{where}` marks the slot |
| fixed `filters` | literal `WHERE` predicates in every affected element's SQL |
| `pages` | `pages: [{ id, title, filters: [f_id], params: [p_id], rows: [[{ el, width }]] }]` (12-col grid row widths) |
| visual | `elements: { e_id: { kind, title, sql, columns, filters, params, chart, types, formats, text } }` |
| visual `kind` | `bar column line area pie donut scatter heatmap kpi pivot table map text` (map needs lat/lon columns) |

## SQL per element
- `${Table.Col}` → `<alias>.<physical column>`. Joins come from `relationships` (LEFT JOIN many-to-one).
- Metrics: inline the neutral formula. `GROUP BY` = the visual's dimension fields.
- `metric filters` → `SUM(CASE WHEN cond THEN v END)`.
- `grain: fixed [dims]` → a CTE aggregated at `dims`, joined back. `ignore_filters_on` → keep that CTE outside `{where}`.
- `window` → SQL window functions: `SUM(m) OVER (ORDER BY d ROWS UNBOUNDED PRECEDING)`, `RANK() OVER (ORDER BY m DESC)`, `m / SUM(m) OVER ()`, `AVG(m) OVER (ORDER BY d ROWS n PRECEDING)`, `LAG(m) OVER (ORDER BY d)`.
- `time_intelligence: prior_year` → self-join on `DATEADD(year, 1, period)`, or `LAG(m, 12)` over a gap-free monthly series. State which.
- Date functions per dialect via `sqlgen.mjs` (`dateDiff`, `trunc`, …).

## Run and check
- `build/app/` → `pip install streamlit altair pandas <warehouse connector>`; put credentials in `.streamlit/secrets.toml` (never generated); `streamlit run app.py`.
- `security`: Streamlit has no RLS. Apply the rule as a `WHERE` using the signed-in user (`st.user` / an SSO header) and record it as `adapted`.
- Parity: run `parity_export.py` (generated) → CSV per element → compare with `parity_checks[].expected`.
