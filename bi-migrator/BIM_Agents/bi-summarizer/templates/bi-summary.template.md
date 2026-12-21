# BI Summary: {{object_name}}

> Source: {{tool}} {{object_type}} · Extracted {{extracted_at}} · Summary v1.0
> Status: **DRAFT**, awaiting review (see `review.md`)

## 1. Purpose
{{purpose.english}}
**Audience:** {{purpose.audience}}

## 2. Data sources
| Id | Warehouse | Database.Schema | Notes |
|---|---|---|---|
| {{id}} | {{type}} | {{database}}.{{schema}} | {{english}} |

## 3. Data model
### Tables
| Table | One row per… | Physical source | What it holds |
|---|---|---|---|
| {{name}} | {{grain}} | `{{database.schema.table}}` or custom SQL | {{english}} |

<details><summary>Columns of {{table}}</summary>

| Column | Type | Role | Meaning | Format |
|---|---|---|---|---|
| {{name}} | {{type}} | {{role}} | {{english}} | {{format}} |
</details>

### Relationships
- {{english}} (`{{from}}` → `{{to}}`, {{cardinality}}, {{join}} join{{, inactive}})

## 4. Calculated fields (row level)
| Name | Table | Meaning | Neutral formula | Confidence |
|---|---|---|---|---|
| {{name}} | {{table}} | {{english}} | `{{formula}}` | {{confidence}} |

## 5. Metrics
### {{metric.name}}
- **Meaning:** {{english}}
- **Formula:** `{{formula}}`
- **Computed at:** {{grain in English: "the level shown in each visual" / "per customer, regardless of the view"}}
- **Only counts:** {{filters in English, or "all rows"}}
- **Window / comparison:** {{window or time_intelligence in English, or "none"}}
- **Format:** {{format}} · **Confidence:** {{confidence}}{{ (assumption: notes)}}
- <sub>Source ({{source_language}}): `{{source_expression}}`</sub>

## 6. Parameters
| Name | Meaning | Type | Default | Allowed values | Used by |
|---|---|---|---|---|---|

## 7. Filters
| Filter | Scope | Field | Meaning | Fixed condition | User control (default) |
|---|---|---|---|---|---|

## 8. Pages
### Page: {{page.name}}
{{page.english}}

| # | Visual | Kind | What it shows | Fields | Sort / Top N | Grid (col,row,w,h) |
|---|---|---|---|---|---|---|
| {{id}} | {{title}} | {{kind}} | {{english}} | x: …, values: …, color: … | {{sort}} | {{position}} |

Layout sketch (12 columns):
```
| KPI ··· | KPI ··· | KPI ··· | KPI ··· |
| Line chart ············ | Bar chart ·········· |
| Table ··································· |
```

## 9. Interactions
- {{english}} ({{kind}}: {{from}} → {{to}})

## 10. Security
- {{english}}. Rule: `{{rule}}`

## 11. Look and feel
{{theme}}

## 12. Parity checks (numbers every target must reproduce)
| Check | Metric | By | Filters | Expected (source) |
|---|---|---|---|---|

## 13. Gaps and risks
| Item | What cannot carry over, and why | Severity | Suggestion |
|---|---|---|---|

## 14. Open questions for the reviewer
- [ ] {{question}} {{(BLOCKING)}}
