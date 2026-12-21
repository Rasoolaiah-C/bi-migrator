# Samples — offline Qlik inputs

Sanitized Qlik apps for dry runs and tests. No Qlik tenant, credentials or
network are needed. The converter tests (`engine/tests/`) and the server tests read these
folders directly.

| Folder | What it is | Shape |
|---|---|---|
| `retail-orders/` | Retail Orders demo app (DEMO_DB.DEMO star schema), captured live 2026-06-10 with `skills/read/read-qlik/scripts/qlik-discover.py`; `charts.json`/`layout.json` also carry synthetic filter objects (filter pane, listboxes, alternate state, a date field) | discovery output |
| `corectl-country-unbuild/` | Synthetic `corectl unbuild` folder: empty `measures.json`/`dimensions.json`, both visuals nested under the sheet's `qChildren`, and a calculated LOAD field (`If(Match(COUNTRY, …)) AS REGION_GROUP`) | unbuild folder |
| `calendar-sheet-unbuild/` | Orders from a CSV file plus an `autoCalendar` (date-tagged fields) | unbuild folder |
| `crosstab-files-unbuild/` | Unbuild folder whose load script uses CROSSTAB over files | unbuild folder |
| `sales-advanced-unbuild/` | Synthetic sales app: variables, a mapping load, calculated LOAD fields and set-analysis measures | unbuild folder |
| `qlikview-retail-prj/` | QlikView `-prj` export (XML sheets/charts + load script) | QlikView project |
| `map-layers/` | Map object properties and layout | single objects |

## Files in a discovery folder (`retail-orders/`)

| File | Producer |
|---|---|
| `script.qvs` | `qlik app script get` |
| `measures.json` / `dimensions.json` | Engine MeasureList / DimensionList |
| `charts.json` | object properties (dims, measures, labels, formats, sort) |
| `layout.json` | per-sheet cell grids (col/row/colspan/rowspan) |
| `app-meta.json` | REST item record (lastReloadTime, Section Access, DirectQuery) |
| `snapshot.json` | `qlik app eval` of every sheet KPI + Max(date) |
| `converter-input.json`, `converter-out.json`, `denorm.json` | intermediate files kept from the original discovery run |

## Try one offline

```bash
node engine/compile.mjs --from qlik --to powerbi \
  --app test-data/qlik/samples/corectl-country-unbuild --run /tmp/qlik-smoke --llm off
```

Expected: the BI Summary in `02-summary/` and a Power BI project in `03-write-powerbi/`
(`--llm off` skips the Claude fallback lane, so no sign-in is needed).
