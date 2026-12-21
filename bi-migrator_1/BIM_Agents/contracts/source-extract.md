# Contract 1: `source-extract.json` (Read → Summarizer)

Every `read-<tool>` skill ends by writing **`01-read/source-extract.json`**. The read
handoff agent (`agents/bi-read-handoff.md`) produces it from the reader scripts' native
output. Schema: [`source-extract.schema.json`](source-extract.schema.json).

The extract is **faithful, not interpreted**: values stay in the source tool's own terms
(DAX stays DAX, LookML stays LookML). Translating into plain English and neutral formulas
is the summarizer's job, not the reader's.

## Run folder

```
<run>/
  01-read/
    raw/                     untouched source artifacts (.twb, model.bim, TML, JSON exports …)
    native/                  reader script outputs as-is (discovery JSON, parsed IR, CSVs)
    data/                    optional: per-visual result CSVs exported from the source (parity)
    screenshots/             optional: rendered source pages/visuals
    source-extract.json      this contract
    read-notes.md            what was read, how, and anything that failed
  02-summary/                (BI Summarizer)
  03-write-<target>/         (one per target)
```

## Top-level keys

| Key | Required | Content |
|---|---|---|
| `extract_version` | yes | `"1.0"` |
| `source` | yes | `tool` (read skill tool id), `object_type` (workbook, report, app, dashboard, liveboard, project …), `object_id`, `object_name`, `server`, `extracted_at` (ISO-8601), `reader` (skill + scripts used) |
| `connections` | yes | warehouses / databases the content queries: `id`, `type` (snowflake, databricks, bigquery, redshift, postgres, sqlserver, …), `database`, `schema`, `note` |
| `tables` | yes | each logical table: `id`, `name`, `connection`, `physical` (`{database, schema, table}` or `{sql}`), `columns[]` (`name`, `source_name`, `type`, `hidden`, `format`, `description`) |
| `relationships` | yes (may be empty) | `from`/`to` (`table.column`, multi-key allowed as lists), `cardinality`, `join_type`, `active`, `native` (source form, e.g. LookML `sql_on`) |
| `calculations` | yes (may be empty) | every calculated field / measure / metric: `id`, `name`, `table`, `kind` (`measure`, `row`, `table`, `group`, `bin`, `set`, `alias`), `expression` (verbatim), `language` (dax, tableau-calc, qlik-expr, lookml, maql, sql, mbql, jaql, mstr-metric, spotfire-expr, python, …), `format`, `folder`, `description`, `depends_on` |
| `parameters` | if present | `id`, `name`, `type`, `default`, `allowed` (list/range/any), `native` |
| `filters` | if present | `id`, `scope` (`datasource`, `global`, `page`, `visual`), `target` (page/visual id), `field`, `native` (verbatim filter definition), `control` (how users change it) |
| `pages` | yes for reports | `id`, `name`, `size`, `visuals[]`: `id`, `title`, `native_type`, `bindings` (role → fields/calcs, source terms), `filters`, `sort`, `format`, `position` (`x, y, w, h` in source units + `units`), `native` (verbatim spec when small) |
| `interactions` | if present | actions, drill-through, cross-filtering, navigation buttons: `native` + `from`/`to` |
| `security` | if present | row-level security roles/rules verbatim + principals |
| `theme` | optional | palette, fonts, background |
| `data_samples` | optional | `{visual_id: "data/<file>.csv"}` source-rendered numbers for parity |
| `unsupported` | yes (may be empty) | items the reader saw but could not extract, with reason |
| `notes` | optional | free text |

Rules:
- Use **stable ids** (source GUIDs or names); later stages reference them.
- Keep verbatim source expressions; do not "fix" them.
- If the reader found it, it is in the extract; omissions go to `unsupported`, never silently dropped.
- Credentials, tokens and personal data never go in the extract.
