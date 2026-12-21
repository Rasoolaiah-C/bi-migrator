# Development

## Set up once

Needs Python 3.11+, Node.js 22+, and for real migrations the Claude Code CLI (`claude`) on PATH. Some read skills
also use Ruby, uv or a vendor CLI; Settings → Check this computer lists what is missing.

```powershell
python -m venv .venv                                  # in the project folder
.\.venv\Scripts\python.exe -m pip install -e .\server[dev]
cd web; npm install; npm run build; cd ..
```

The editable install points the environment at this project's `server/`. If you move or rename the project
folder, run the `pip install -e` line again.

## Run

```powershell
tools\dev.ps1 -Agent claude      # backend on http://127.0.0.1:8765, serving web/dist
tools\dev.ps1 -Agent dry-run     # same, but no agent runs (writes no summary and no report)
tools\dev.ps1 -Web               # also the Angular dev server on http://localhost:4200 (live reload)
```

`.claude/launch.json` has the same three as `web`, `server` and `server-dry-run`. Settings for the backend are
environment variables (`server/README.md` lists them all): `BIM_DATA_DIR`, `BIM_AGENT`, `BIM_SKILLS_DIR`,
`BIM_ENGINE_DIR`, `BIM_COMPILE`, `BIM_STAGE_TIMEOUT`, `BIM_MAX_PARALLEL`, `BIM_SEED`.

## Test

```powershell
node --test "engine/tests/*.test.mjs"                  # converter: 456 tests, ~2 min
cd server; ..\.venv\Scripts\python.exe -m pytest         # backend: 104 tests, ~40 s
python tools\check_shared_libs.py                        # skills' Power BI library copies match the engine's
```

Quote the `node --test` pattern: on Windows a bare folder name is treated as one file and fails. Both suites read
their example exports from `test-data/` (see `test-data/README.md`). The web app has no unit tests yet.

## Generated folders (never commit; rebuilt by a tool)

| Folder | Rebuilt by |
|---|---|
| `.venv/` | `python -m venv .venv` + `pip install -e .\server[dev]` |
| `web/node_modules/` | `npm install` |
| `web/dist/` | `npm run build` (the backend serves the UI from here) |
| `web/.angular/` | the next web build (cache) |
| `server/*.egg-info/`, `__pycache__/` | pip and Python |

`.gitignore` lists them.

## Common tasks

| Task | Where |
|---|---|
| Change how a source tool is read | Code converter: `engine/read/<tool>/direct/`; agent: `skills/read/read-<tool>/`. Add a test case under `test-data/<tool>/direct/` and a test in `engine/tests/frontend-<tool>-direct.test.mjs`. |
| Change how a target is built | Code converter: `engine/write/<target>/build.mjs`; agent: `skills/write/write-<target>/` |
| Change the BI summary format | `skills/contracts/bi-summary.md` and `bi-summary.schema.json` (bim-verify reads the schema at run time), then `engine/summary/validate.mjs` |
| Change the Power BI library | `engine/lib/powerbi/`, then `python tools\check_shared_libs.py --fix` to update the four skills' copies |
| Add a screen | `web/src/app/pages/`, its API in `server/bim/api/` (one module per screen), JSON shapes in `server/bim/api/views.py` |
| Change a stage | `server/bim/pipeline/stages.py` (what each stage asks for), `orchestrator.py` (how stages run), the stage's agent in `skills/agents/` |
| Add a platform or route | `skills/capability-matrix.json`; the backend builds its routes from it (`server/bim/catalog/platforms.py`) |

Every top-level folder has a README that says what's in it, who calls it and what it writes. Keep them current
when you add a folder.

## Where things moved from bi-migrator_1

| bi-migrator_1 | bi-migrator_2 |
|---|---|
| `BIM_Agents/compile/compile.mjs` | `engine/compile.mjs` |
| `BIM_Agents/compile/frontends/<tool>-direct/` | `engine/read/<tool>/direct/` |
| `BIM_Agents/compile/frontends/qlik/`, `powerbi/` | `engine/read/qlik/direct/`, `engine/read/powerbi/direct/` |
| `BIM_Agents/compile/frontends/<tool>/` | `engine/read/<tool>/via-powerbi/` |
| `BIM_Agents/compile/frontends/ata/runner.mjs` | `engine/read/via-powerbi-runner.mjs` |
| `BIM_Agents/compile/core/` | `engine/summary/` |
| `BIM_Agents/compile/backends/<target>/` | `engine/write/<target>/` |
| `BIM_Agents/compile/vendor/ata-powerbi/`, every `vendor/powerbi/` | `engine/lib/powerbi/` (one copy) |
| Converter copies of skill libraries (`twb`, `xml`, `lkml`, `qdisc`, `pmbql-normalize`, `xmlw`, `qskit`) | imported from `skills/…/scripts/lib/` (the copies of `qsdeploy` and `domo-api` were never imported and are gone) |
| `BIM_Agents/compile/tests/` | `engine/tests/` |
| `BIM_Agents/compile/tests/fixtures/<tool>/` | `test-data/<tool>/converter/` |
| `BIM_Agents/compile/tests/fixtures-<tool>-direct/` | `test-data/<tool>/direct/` |
| `BIM_Agents/compile/tests/fixtures-streamlit/` | `test-data/streamlit/backend/` |
| `BIM_Agents/read/read-<tool>/samples/`, `server/tests/fixtures/qlik/` | `test-data/<tool>/samples/` (duplicates stored once) |
| `BIM_Agents/read/`, `write/`, `bi-summarizer/`, `agents/`, `contracts/`, `capability-matrix.json` | `skills/` (same layout inside) |
| `BIM_Agents/README.md`, `BIM_AGENTS.md` | `skills/README.md` |
| `server/bim/config.py`, `db.py`, `models.py`, `settings.py`, `security.py`, `crypto.py`, `ids.py`, `common.py`, `static.py`, `cleanup.py` | `server/bim/core/` |
| `server/bim/platforms.py`, `seed.py` | `server/bim/catalog/` |
| `server/bim/vendor_checks.py`, `signin_env.py`, `mcp_check.py`, `eula.py` | `server/bim/integrations/` |
| `server/bim/summarize.py`, `results.py`, `questions.py` | `server/bim/pipeline/` |
| `server/bim/views.py` | `server/bim/api/views.py` |
| `server/bim/pipeline/test_agent.py`, `server/bim/api/tests.py` | `server/bim/pipeline/migration_tests.py`, `server/bim/api/migration_tests.py` (the Tests screen, not test code) |
| `BIM_AGENTS_DIR` | `BIM_SKILLS_DIR` (the old name still works); new `BIM_ENGINE_DIR` |
| `HANDOVER.md`, `PROJECT_REFERENCE.md`, `.reference/`, `docs/PROJECT_FINDINGS.md`, `docs/reference/`, `docs/mcp-and-tools-plan.md`, `bi-migrator-handoff/` | `docs/archive/` |

Left out of bi-migrator_2 because nothing used them (still in bi-migrator_1): `BIM_Agents/_tools/` (export build
scripts), `BIM_Agents/common/` (optional gate scripts; the backend has its own), the unused orchestrator agent, the
example summary, 63 unused library copies in the converter, `server/bim/catalog/capability-matrix.json` (second
copy), and `web/tsconfig.spec.json` with the `npm test` script (no web tests exist).
