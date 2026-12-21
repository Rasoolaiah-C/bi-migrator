# test-data/: example exports, one copy each

**What's here:** example exports of every BI tool BI Migrator reads, organised by tool and then by the set
they belong to. These used to be spread over three places (each read skill's `samples/`, the converter's
`tests/fixtures*` folders and `server/tests/fixtures/`), with many files stored two or three times.

**Who reads it:** the converter tests (`engine/tests/`, through `engine/tests/test-data.mjs`) and the server
tests (`server/tests/`, through `TEST_DATA` in `conftest.py`). Nothing in the running app reads it.

**What it writes:** nothing. Tests copy what they need into temporary folders.

```
test-data/<tool>/<set>/<case>
```

| Set | What it holds | Used by |
|---|---|---|
| `converter/` | Example exports of each tool, copied with ATA's converters. Tests loop over every case in a tool's `converter/` folder, so only add a case here if every reader and writer should handle it. | every reader and writer test in `engine/tests/`; `server/tests/test_compiled_*.py`, `test_connections.py` |
| `direct/` | Extra cases written for one tool's direct reader (`engine/read/<tool>/direct/`) | `engine/tests/frontend-<tool>-direct.test.mjs` |
| `samples/` | Example exports that used to ship inside the read skills, for dry runs without credentials. Qlik's are the Qlik reader's test inputs. | `engine/tests/compile.test.mjs`, `backend-tableau.test.mjs`; `server/tests/test_read.py`, `test_compiled.py`; people trying a tool offline |
| `backend/` | Inputs for one writer's own tests (Streamlit: a Power BI project over SQLite) | `engine/tests/backend-streamlit.test.mjs` |

A sample that was byte-for-byte the same as a `converter/` or `direct/` case is stored only there (34 cases),
so a tool's `samples/` folder doesn't repeat them.

| Tool | Sets |
|---|---|
| cognos | direct, samples |
| domo, gooddata, hex, looker, metabase, microstrategy, mode, omni, quicksight, sisense, spotfire, thoughtspot, tableau | converter, direct, samples |
| powerbi | converter, samples |
| qlik | samples |
| streamlit | backend, converter, direct, samples |

Try one offline (from the project folder):

```bash
node engine/compile.mjs --from qlik --to powerbi --app test-data/qlik/samples/sales-advanced-unbuild --run %TEMP%/qlik-smoke --llm off
```
