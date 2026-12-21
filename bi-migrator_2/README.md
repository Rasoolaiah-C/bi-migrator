# BI Migrator

BI Migrator moves a BI report from one tool to another (for example Qlik → Power BI). It reads the source
report into **one tool-neutral BI summary** (the middle layer), a person approves that summary, and then it
builds the report in any of 5 target tools from the same summary. 17 tools can be read and 5 written: 80 routes.

It runs on your computer: a web app (`web/`) talks to a local backend (`server/`), which runs each migration
stage either in code (`engine/`) or with an AI agent that follows the skills (`skills/`).

## Follow one migration through the folders

The folders follow the order a migration runs in, and use the same names as the run folder it writes.

| Step | What happens | Code | Writes (run folder) |
|---|---|---|---|
| 1. Upload | The user picks source and target tools and uploads a report | `web/` → `server/bim/api/jobs.py` | the job, the upload |
| 2. Read | The source report is read into a standard extract | `engine/read/<tool>/` or the agent with `skills/read/read-<tool>/` | `01-read/source-extract.json` |
| 3. BI summary | The extract becomes the plain-English, tool-neutral summary | `engine/summary/` or the agent with `skills/bi-summarizer/` | `02-summary/bi-summary.json`, `.md`, `review.md` |
| 4. Pre-check | A person reviews and approves the summary | `server/bim/pipeline/precheck.py` | approval in `02-summary/review.md` |
| 5. Write | The target report is built from the summary | `engine/write/<target>/` or the agent with `skills/write/write-<target>/` | `03-write-<target>/build/`, `build-plan.md` |
| 6. Validation | Parity checks and the write report | the agent with `skills/write/write-<target>/` | `03-write-<target>/parity/`, `write-report.*` |
| 7. Publish | The user downloads the result | `server/bim/api/jobs.py` (`/output`) | a `.zip` of `03-write-<target>/` |

The formats handed from step to step are defined once, in `skills/contracts/` (`bi-summary.md` is the middle
layer). [`docs/migration-flow.md`](docs/migration-flow.md) walks through the same steps in detail.

## Folders

| Folder | What's in it |
|---|---|
| [`web/`](web/README.md) | The Angular web app (`core/`, `pages/`, `ui/`) |
| [`server/`](server/README.md) | The FastAPI backend: API (`bim/api/`), the migration pipeline (`bim/pipeline/`), the MCP servers agents use (`bim_mcp/`) |
| [`engine/`](engine/README.md) | The code converter: `read/` → `summary/` → `write/`, plus `lib/powerbi/` |
| [`skills/`](skills/README.md) | What the AI agent follows: `read/`, `bi-summarizer/`, `write/`, `agents/`, and `contracts/` (the hand-off formats) |
| [`test-data/`](test-data/README.md) | Example exports of every tool, one copy each, used by both test suites |
| [`tools/`](tools/README.md) | Development scripts: start the app, check shared libraries |
| [`docs/`](docs/) | [Architecture](docs/architecture.md), [migration flow](docs/migration-flow.md), [development](docs/development.md); `archive/` holds older notes |

## Run it

Needs Python 3.11+, Node.js 22+, and the Claude Code CLI for real migrations.

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e .\server[dev]
cd web; npm install; npm run build; cd ..

tools\dev.ps1 -Agent claude          # then open http://127.0.0.1:8765
```

`tools\dev.ps1 -Agent dry-run` shows the flow without running any agent; a dry run writes no summary and no
report. More options are in [`docs/development.md`](docs/development.md).

## Test it

```powershell
node --test "engine/tests/*.test.mjs"                  # converter: 456 tests
cd server; ..\.venv\Scripts\python.exe -m pytest         # backend: 104 tests
```
