# Column-name alignment

The landed tables use predictable names so the target writer can point the
rebuilt model at them. `manifest.json` records every `pbi_table.col → sf_table.COLUMN`
pair. Two conventions:

- **Columns** → `physical_name`: camelCase / acronym / digit boundaries become
  `_`, then uppercased; a name that is already `[A-Z0-9_]+` passes through verbatim.
  - `LocationID` → `LOCATION_ID`
  - `City Name` → `CITY_NAME`
  - `Sum_GrossMarginAmount` → `SUM_GROSS_MARGIN_AMOUNT`
  - `DM` → `DM` (already canonical)
- **Tables** → plain `.toUpperCase()` (no snake-casing).

If you change this normalization, the target writer must read the new names
from `manifest.json` (it does not guess them).

**Caveat:** a Power BI table name containing spaces would produce an invalid
Snowflake identifier under plain `.toUpperCase()`. Single-token / no-space table
names (the common case) are fine. For spaced table names, rename before landing.
