# BI Migrator project reference

# PART A — Architecture and navigation reference (2026-12-14)

> Working reference assembled 2026-12-14 for `bi-migrator_1`. This is a navigation and
> architecture aid, not a claim that every line in every dependency, fixture, generated file, or
> vendored source has been individually reviewed. Re-check the live source before changing it.

## 1. Scope and confidence

The project root is `bi-migrator_1`. Inventory at reference creation:

| Inventory | Count |
|---|---:|
| All files, including dependencies, cache, distribution output and generated files | 26,087 |
| All bytes in those files | 265,299,631 |
| Candidate files after excluding `web/node_modules`, `web/.angular/cache`, `web/dist`, and the two server package `__pycache__` folders | 1,858 |
| Text lines in those candidates (line-counted for common source, markup, config, and docs extensions) | approximately 325,000 |

`web/node_modules` alone accounts for most of the excess files. It is installed third-party
code, not BI Migrator application code. `web/.angular/cache`, `web/dist`, `*.pyc`, databases,
compiled native modules and binaries are generated/runtime material. `BIM_Agents/**/vendor`
contains vendored upstream parsers/build libraries and must not be assumed dead: active compiler
frontends and backends import some of it.

This reference concentrates on the project-owned architecture and execution paths evidenced by
the current handoff docs, package configuration, backend/compiler modules, and the tagged Cognos
expression parser. It does not claim per-line review of all 1,858 candidate files. Importance
ratings below are relative runtime impact estimates, not measured execution frequency. No file
is called dead solely because it was not found in a limited search; dead-code status requires
complete call/build/test coverage.

## 2. System architecture

### High-level

```text
Browser
  └─ Angular 21 SPA (web/)
       ├─ sample/local stores and UI
       └─ /api proxy in development
             ↓
       FastAPI app (server/)
         ├─ REST API (projects, connections, migrations/jobs, tests, extensions, settings)
         ├─ SQLAlchemy + SQLite (local workspace data)
         ├─ Fernet-backed write-only secret storage
         ├─ threaded run queue + pipeline orchestrator
         ├─ BIM_Agents skills and contracts
         ├─ bim_mcp read / verify servers
         ├─ compile/ compiler subprocess (Node.js; optional Claude fallback)
         └─ Claude Code CLI agent subprocess when the compiler is not used or cannot proceed
```

The app is intended to run locally. The backend binds to loopback (`127.0.0.1:8765`); the web
dev server normally runs at `localhost:4200`. An Electron shell is a future direction, not the
current runtime. Publishing to BI services is not generally wired as a complete product flow.
The source report is read-only; user-approved build and migration output is written to a run
folder.

### Application components

* **`web/`** — Angular standalone/zoneless application. Screens and components live under
  `src/app`; shared services, route capabilities, sample data, signals/stores and API access
  live under `src/app/core`; reusable visual pieces live under `src/app/ui`. Backend-connected
  pages use API services/stores; sample-mode state resets on reload.
* **`server/bim/`** — FastAPI app, configuration, SQLAlchemy data model, API routers, catalog,
  crypto, environment checks, agent process management, and orchestration. The backend owns
  stage state, gate transitions, secrets, run files and sign-off.
* **`server/bim_mcp/`** — MCP/tool adapters for source reading (currently Qlik-specific read
  integration) and verification. These reuse code/contracts from `BIM_Agents`; they are not a
  separate migration-conversion engine.
* **`BIM_Agents/`** — embedded skills export, source readers, target writers, agents, contracts,
  and the compile prototype. The project is intended to use this embedded copy, not an arbitrary
  external skills checkout. `BIM_AGENTS_DIR` can override its location.
* **`bi-migrator-handoff/`** — historical product/design handoff: artboards, design systems and
  visual/reference HTML. Artboards (`*.dc.html`) are design inputs, not executable Angular pages.
* **`docs/`** — supporting engineering/design plan documentation. Some material is historical;
  prefer current runtime code and root `HANDOVER.md` when they disagree.

### Integration boundaries

```text
Angular UI ── HTTP /api/* ──> FastAPI ──> SQLite
                                  │
                                  ├──> per-stage run directory under BIM_DATA_DIR
                                  ├──> BIM_Agents/compile/compile.mjs (Node subprocess)
                                  ├──> bim_mcp read/verify (local Python/MCP tools)
                                  └──> Claude Code CLI + stage-scoped skills/MCP config
```

External BI connections are used only for capabilities actually implemented by a connector or
skill. Connection secrets are encrypted at rest, write-only in the API, injected into the
relevant process environment, masked in transcripts, and should not be put into prompts or run
artifacts. An agent/hosted MCP may send content to its provider; this matters for the older UI
copy claiming nothing leaves the computer before publish.

## 3. Folder map

```text
bi-migrator_1/
├── HANDOVER.md                   Current product/engineering handoff; canonical recent status
├── PROJECT_REFERENCE.md          This persistent navigation/architecture reference
├── BIM_Agents/
│   ├── agents/                   Read, summarize, write and orchestration agent briefs
│   ├── bi-summarizer/             Summary skill, examples, templates and reference material
│   ├── common/                    Shared gate scripts and manifests
│   ├── compile/                   Compiler CLI, neutral model, readers, writers, fixtures/tests
│   │   ├── core/                  Neutral AST/formula, validation, fallback, rendering, model readers
│   │   ├── frontends/             Source-specific and direct source parsers/readers
│   │   ├── backends/              Target-specific project builders
│   │   ├── tests/                 Node test suites and fixture corpora
│   │   └── vendor/                Reused upstream parser/build code
│   ├── contracts/                 Source extract, BI summary and writer contract/schema files
│   ├── read/read-<tool>/           Source read/assessment skills and platform data/scripts
│   ├── write/write-<tool>/         Target writer skills/builders
│   ├── _tools/                    Skills-export provenance/tooling; not runtime by handoff
│   ├── BIM_AGENTS.md              BI Migrator integration notes for the skills hub
│   ├── README.md                  Skills-export overview (some route-count figures are stale)
│   └── capability-matrix.json     Platform capability metadata
├── server/
│   ├── bim/
│   │   ├── api/                   FastAPI route modules
│   │   ├── catalog/               Capability matrix and seed catalog data
│   │   ├── pipeline/              Orchestration, agents, compiled route, precheck, gates, needs
│   │   ├── models.py, db.py       SQLAlchemy records/session setup
│   │   ├── main.py, static.py     App lifecycle and optional SPA serving
│   │   └── crypto.py, config.py   Secret box and local path/settings configuration
│   ├── bim_mcp/
│   │   ├── read/                  Source-specific read MCP tools and adapters
│   │   └── verify/                Contract, parity and gap checks/sign-off support
│   ├── tests/                     Backend API/pipeline/compiler tests and Qlik fixtures
│   ├── README.md, pyproject.toml  Setup, architecture, environment and Python dependencies
│   └── __pycache__/, *.egg-info/  Generated; not source of truth
├── web/
│   ├── src/app/core/              API, stores, capabilities, sample data, shared services
│   ├── src/app/ui/                Shared app-specific visual components
│   ├── src/app/pages/             Overview, migration screens/tabs, projects, settings, etc.
│   ├── src/styles/                Design tokens and global styles
│   ├── public/                    Static assets
│   ├── package.json               Angular/PrimeNG scripts and dependencies
│   ├── proxy.conf.json            Dev `/api` proxy to port 8765
│   ├── node_modules/              Installed third-party dependencies; exclude from app analysis
│   ├── .angular/cache/, dist/     Generated build/cache; exclude from source analysis
│   └── README.md                  UI mode and feature status
├── bi-migrator-handoff/
│   ├── design/design-systems/     PalTech token systems and design notes
│   ├── design/screens/            Canvas artboards/content references
│   ├── reference/                 Older q2p/Portage templates
│   └── CLAUDE.md                  Design/product decisions, including historical status
└── docs/
    └── mcp-and-tools-plan.md      Historical MCP plan; status notes identify later changes
```

### Relationships between folders

`web` consumes `server` HTTP APIs. `server` dynamically reads the platform matrix/catalog and
delegates source/target work to the embedded `BIM_Agents` tree. `BIM_Agents/contracts` is the
boundary between source parsing, neutral summary and target writing; `server/bim_mcp/verify`
loads schemas from that tree at check time. `compile/` is a deterministic/mostly deterministic
parallel route that emits the same summary/build artifacts and must still satisfy those
contracts. `bi-migrator-handoff` and `docs` inform design but are not runtime imports.

## 4. Runtime lifecycle and flow diagrams

### Migration lifecycle

```text
Create migration
  → persist job/config + source/target/project/connection selection
  → source read / source upload (if applicable)
  → BI summary generation (compiler where available; agent or fallback as configured)
  → Pre-check and summary review gate
  → Semantic model build from approved summary
  → Visuals and pages
  → Validation (parity/report checks)
  → human review of unresolved gaps/parity failures
  → Publish stage / downloadable build
```

The visible migration pipeline has five principal stages: **Pre-check → Semantic model →
Visuals and pages → Validation → Publish**. The backend/compiler can create a BI summary before
Pre-check as a separate preparatory operation. Do not equate that preparatory summary job with a
sixth visible stage. Power BI may require a Desktop-connected/model refresh handoff for paths
that use the agent workflow; compiled write paths can build model and report in code.

### Control flow / gate behavior

```text
draft → queued → running
                     ├─ stage succeeds, automatic mode ─→ next stage
                     ├─ stage succeeds, review gate ────→ waiting
                     │                                      ├─ approve → queued → next stage
                     │                                      ├─ reject → rejected
                     │                                      └─ re-run + feedback → queued
                     └─ failure/cancel/interruption ────→ failed/cancelled/interrupted
                                                              └─ re-run → queued
last approved Publish gate → published
```

The orchestrator uses a bounded worker-thread queue (`BIM_MAX_PARALLEL`), records each attempt,
applies before/after gates, and uses short database sessions so API requests can continue while
workers run. On process restart it marks interrupted stage runs and recovers queued work. Stage
chat/rejection notes are feedback for the next run, not direct edits to source artifacts.

### Data flow

```text
Source export / API
   → 01-read/raw + native parse output + source-extract.json
   → 02-summary/bi-summary.json + .md + review.md
       (stable ids, formulas, semantics, unresolved gaps, source references)
   → human approval recorded in review.md
   → 03-write-<target>/build-plan.md + build/ + parity/ + write-report.*
   → bim-verify contract/parity/gaps review
   → signoff.json and downloadable output
```

`source-extract.json` is the reader-to-summary handoff. `bi-summary.json` and the neutral
formula contract separate source semantics from a target. Readers must preserve traceability;
summary items must either be represented downstream or accounted for as gaps. Target builders
write all items or declare gaps in the report. Raw source and generated outputs live in the
per-migration run tree, not the code directory.

### Compiler control/data flow

```text
server pipeline → compiled.py → node compile.mjs --from <frontend> --to <backend>
                                 ├─ frontend reads source (direct reader preferred)
                                 ├─ lower formulas to neutral AST + semantic structures
                                 ├─ unsupported residue → cache → optional Claude fallback
                                 ├─ validate refs/contracts → emit summary / source extract
                                 └─ after human approval: backend builds target project
```

The compiler can serve 17 source ids and five target builders (Power BI, Tableau, QuickSight,
Streamlit, Omni): 85 possible source/target combinations at the compiler level. Product routing
rules remove self-target routes; current product handoff says 80 routes. Each direct frontend
reads source files to a shared neutral summary. An ATA-to-Power-BI route remains a fallback for
some sources if direct reading fails; Cognos has no ATA fallback. Compiled mode is disabled by
`BIM_COMPILE=0` (also false/off/no); dry-run agent mode does not compile.

### API and background work

```text
Angular action → API service/store → /api/<resource>
  → FastAPI router validates request / client origin
  → DB transaction persists state
  → job action enqueues work
  → orchestrator worker executes stage/subprocess and records messages/artifacts
  → UI polls job/stage status and reloads associated details
```

Read API modules in `server/bim/api/` for exact current endpoint contracts. The server README
documents major resources: system, projects, data sources, jobs, tests and extensions.
Migration stage runs, agent messages and job events are persisted; browser sample state is not.

### Error and review handling

```text
Input/parse problem → explicit error or residue → unresolved item + gap (where recoverable)
Missing stage need → stage stops before agent/compiler
Compiler nonzero / failed summary gate → emit failure detail → caller falls back to agent where allowed
Agent failure/timeout → failed stage attempt → user can inspect/re-run with feedback
Parity failure/not_run or unresolved gap → person decision + reason → signoff.json
Contract violation → bim-verify gate prevents progression
```

Do not treat an unresolved translation as a successful equivalent: preserve its source expression,
surface a gap, and require review/sign-off. Sign-off/summary approval are human decisions, not
tools agents may self-approve.

## 5. High-value file map and responsibility ratings

Importance is estimated for the described product path: 100% = central runtime entry/contract;
lower values indicate narrower or supporting scope. Frequency is expected architectural use, not
instrumented telemetry.

| File/folder | Responsibility and dependencies | Expected use | Importance | Dead-code assessment |
|---|---|---:|---:|---|
| `HANDOVER.md` | Current product state, source/target scope and implementation history | Human reference | 95% | Not runtime |
| `BIM_Agents/BIM_AGENTS.md` | Integration contract between server and skills/agents | Human reference | 90% | Not runtime |
| `BIM_Agents/capability-matrix.json` | Platform capabilities consumed by frontend/server/catalog | Every route/capability load | 95% | Active data |
| `BIM_Agents/contracts/` | JSON/Markdown contracts for extract, summary, formulas, writer reports | Every compile/verify route | 100% | Active contracts |
| `BIM_Agents/compile/compile.mjs` | CLI/library entry coordinating stages, frontend/backend, review, outputs | Compiled routes | 100% | Active |
| `BIM_Agents/compile/core/` | Neutral AST, validation, residue/fallback, render, model/extract handling | Every compiled route | 100% | Active |
| `BIM_Agents/compile/frontends/` | Source-specific parsing and lowering; direct readers preferred | One frontend per source | 95% | Active plus vendor code |
| `BIM_Agents/compile/backends/` | Build project/report files from approved neutral summary | One backend per compiler target | 95% | Active |
| `BIM_Agents/compile/tests/` | Unit/integration tests and fixture assets | Test runs | 80% | Active test corpus |
| `server/bim/main.py` | Backend app factory/lifecycle and server entry | Every server startup | 100% | Active |
| `server/bim/pipeline/orchestrator.py` | Queue, stage sequencing, transitions, gates and recovery | Every live migration | 100% | Active |
| `server/bim/pipeline/compiled.py` | Routes eligible stages into compiler; validates outputs/fallback | Compiled routes | 90% | Active |
| `server/bim/pipeline/agent.py` | Runs Claude Code stage process, skills/MCP and transcript handling | Agent routes | 90% | Active |
| `server/bim/models.py`, `db.py` | Persistent entities and database sessions | Every backend request/job | 100% | Active |
| `server/bim/crypto.py`, `signin_env.py` | Encrypted secrets and scoped child-process credentials | Connection/agent operations | 90% | Active/security-sensitive |
| `server/bim_mcp/verify/` | Contract, parity and gap checks; reads BIM_Agents schemas | Stage gates/signoff | 95% | Active |
| `server/bim_mcp/read/` | Source read adapter (Qlik path documented as built) | Supported read path | 75% | Active, source coverage limited |
| `server/bim/api/` | HTTP endpoints; delegates to stores/orchestrator/services | UI/API usage | 95% | Active |
| `server/tests/` | Backend test suite, stage/API and fixtures | CI/local test run | 80% | Active test corpus |
| `web/src/app/core/` | API clients, route metadata, stores/signals, sample mode | UI runtime | 95% | Active |
| `web/src/app/pages/` | Feature screens and migration tabs | UI navigation | 90% | Active; some sample-only |
| `web/src/app/ui/` | Shared components (rail, icons, tool tiles, checklist) | Many screens | 80% | Active |
| `web/src/styles/` | Brand tokens/global style layer | Every rendered page | 75% | Active |
| `bi-migrator-handoff/design/` | Design spec/artboards | Design review/reference | 30% runtime | Not runtime by design |
| `docs/mcp-and-tools-plan.md` | Historical research plan; explicitly marked as outdated in scope sections | Human reference | 25% runtime | Not runtime; history, not dead code |
| `web/node_modules/`, `web/.angular/`, `web/dist/` | Installed/generated artifacts | Build/runtime outputs | 0% authored-code importance | Exclude from app file analysis |
| `BIM_Agents/_tools/` | Provenance/export tooling; BIM_AGENTS says not used by app | Re-export workflow only | 10% runtime | Not used by BI Migrator runtime per docs |

### File-by-file rule for the rest

The repository contains many hundreds of test inputs, sample exports, screenshots, manifests,
schemas, and vendored third-party files. Their individual purpose is encoded primarily by their
path and owning module. Use the nearest `README.md`, `SKILL.md`, `MANIFEST.json`, contract schema,
or test name as the file-specific source of truth. This reference deliberately does not invent
individual function/use/import/importance/dead-code claims for files that were not inspected.
When modifying any such file, inspect it and its direct call sites/tests first.

## 6. Tagged Cognos expression parser: line-level functional reference

Target: `BIM_Agents/compile/frontends/cognos-direct/expr.mjs` (250 lines). Its exported API is
`ParseError`, `tokenize(src)`, `parseCognos(src)`, and `walkC(n, fn)`. It has no project-local
imports; it is consumed by sibling Cognos reader modules (`core.mjs`, `lower.mjs`, `report.mjs`,
`model.mjs`) and covered by `compile/tests/frontend-cognos-direct.test.mjs`.

### Purpose, contract and AST

It tokenizes a Cognos expression string and parses it into a small syntax tree. It does not read
reports, resolve model names, translate functions, emit target code, execute expressions, or
expand runtime macros. Resolution and lowering are handled by Cognos `core.mjs`/`lower.mjs`;
`index.mjs` assembles the source frontend output. The parser is therefore a pure frontend
primitive: input is text; output is token objects or AST objects; malformed/unsupported syntax
throws `ParseError`.

Node families include literals (`num`, `str`, `null`, `bool`, `date`), parameters/macros,
references (`item`, `path`, `ident`), unary/binary operators, conditionals (`case`, `if`),
comparisons (`in`, `between`, `like`, string tests, null tests), casts/extracts, and function
calls with distinct/order/scope/prefilter metadata. A `walkC` visitor visits each AST node and
recursively traverses nested object/array values.

### Tokenizer behavior

* Coerces input using `String(src ?? '')`; skips whitespace, `/*...*/` and `//...newline`
  comments. An unclosed block comment is consumed through end-of-input rather than rejected.
* `#...#` remains an opaque macro token; `?...?` becomes a prompt parameter token with trimmed
  inner name. Missing closing delimiters throw `ParseError`.
* `[name]` is a bracket reference; doubled `]]` represents a literal `]`. Single quotes produce
  strings; doubled `''` represents a literal quote. Double quotes produce quoted identifiers
  (the implementation ends at the next quote and does not implement doubled-quote escaping).
* Numbers support decimal/scientific forms. Identifiers allow letters/underscore/dollar initially
  and alphanumeric/underscore/dollar thereafter. Supported hyphenated aggregate/window names
  are recognized only when followed by `(` and only if present in `HYPHENATED`.
* Multi-character operators are `<>`, `!=`, `<=`, `>=`, `||`; one-character punctuation/operators
  are explicitly whitelisted. Any other character throws. An `eof` token is always appended.

### Grammar, precedence and output semantics

Precedence, tightest to loosest: primary → unary sign → right-associative `^` → `* / %` →
`+ -` → `||` → comparison/special tests → recursive `not` → `and` → `or`. Binary arithmetic,
concatenation, `and`, and `or` form left-associated trees. `!=` normalizes to `<>`.

`cmp()` parses a single comparison/test after its left operand: ordinary comparisons; optional
`not` before `in`, `between`, `like`, `contains`, `starts with`, or `ends with`; list/parameter/
macro `in`; inclusive `between` bounds; optional `like ... escape ...` (the escape expression is
consumed but not retained in the AST); `is [not] null|missing`. A second chained comparison is
left as unexpected trailing input and fails in `parseCognos`.

Primary parsing recognizes function-like `case`, `if`, `cast` (comma or `as` type separator),
`extract` (comma or `from`), date/timestamp/datetime literals, booleans/null, bracket refs,
parentheses, function calls, and dotted bare identifiers. `{...}` database-specific syntax is
explicitly rejected. `case` supports searched or subject form and requires at least one `when`.
An `if` branch may be parenthesized or bare; omitted `else` becomes `b: null`.

Function call args can start with `distinct` or `all`; `*` is represented as `star` for the
single-argument star form. Call-tail parsing accepts `asc`/`desc`, `auto`, `prefilter`, `at`,
and `for report|all|any|<list>` clauses. These are stored on call nodes as `dir`, `scope`,
`prefilter`, and `at`; repeated clause keywords overwrite the corresponding node property.
`typeName()` consumes one or more identifiers plus optional parenthesized size tokens.

### Caller integration and limits

`core.mjs` translates `ParseError` into a `Residue` message so unsupported source calculations
can become unresolved summary entries/gaps rather than being silently emitted. `lower.mjs`
consumes the AST and maps a restricted set of neutral functions/operators/aggregates; unsupported
functions, unsupported scoped/window forms, macros, and unsupported date operations raise
`Residue`. `model.mjs`/`report.mjs` resolve Cognos identifiers against parsed model/report context.
The tests cover summary scope, running-total scope, distinct count, starts-with, negative `in`,
multi-part bracket paths, prompts, macros, and cast types. The direct reader also has broader tests
for source artifacts; see sibling test modules before changing grammar.

Potential parser edge cases to test before extending: quoted-identifier escaping, escaped macro
delimiter handling, empty parameter names, unclosed line comments, malformed `case` expression
boundaries, multiple chained comparison operators, empty/complex type-size forms, duplicate
function clauses, and `escape` semantics (currently discarded). These are observations from
implementation, not a claim that each is a user-visible defect.

## 7. Dependency and call relationships

### Main runtime graph

```text
web pages ──> web core API/stores ──HTTP──> server/bim/api/*
server/bim/api/* ──> models/db/settings/services
server/bim/main.py ──lifespan──> DB + config + secret box + orchestrator
orchestrator.py ──> pipeline stages / needs / precheck / agent / compiled / verify
compiled.py ──subprocess──> BIM_Agents/compile/compile.mjs
compile.mjs ──> compile/core + frontends/<source> + backends/<target>
frontends + core ──> neutral summary contract
backends ──> build-plan/build/write-report contract
orchestrator ──> bim_mcp.verify + BIM_Agents/contracts schemas ──> gate outcome
agent.py ──subprocess──> Claude Code CLI + stage-scoped skills/MCP tools
```

### Cognos local graph

```text
frontends/cognos-direct/index.mjs
  ├─ model.mjs ──> core.mjs ──> expr.mjs + lower.mjs + core/neutral.mjs
  ├─ report.mjs ─> core.mjs ──> expr.mjs + lower.mjs
  └─ summary assembly ──> neutral contract
tests/frontend-cognos-direct.test.mjs ──> index/core/lower/expr behavior
```

No circular dependency is apparent in the documented top-level runtime graph; this is not a
whole-repository static cycle analysis. Cognos `expr.mjs` itself has no imports and thus no direct
module dependency cycle. Exact file-to-file references outside these inspected paths should be
confirmed with import/call-site searches before edits.

## 8. Configuration and important terms

### Backend environment variables confirmed in project docs/code

| Variable | Meaning/default |
|---|---|
| `BIM_DATA_DIR` | Persistent local data root; default `~/.bi-migrator` (DB, key, run files) |
| `BIM_AGENT` | `auto` default; `claude`, `dry-run`, or `auto` selects agent behavior |
| `BIM_AGENTS_DIR` | Skills hub root; default sibling `../BIM_Agents` |
| `BIM_STAGE_TIMEOUT` | Per-stage agent timeout in seconds; default `1800` |
| `BIM_MAX_PARALLEL` | Worker migration concurrency; default `2` |
| `BIM_SEED` | `1` seeds demo data only when DB is empty; built-ins are always added |
| `BIM_COMPILE` | Enables compiler path; default enabled; `0`, `false`, `off`, `no` disable |
| `BIM_WORK_ROOT` | Run-work boundary supplied to verifier MCP process |
| `BIM_INPUT_ROOT` | Source-input boundary supplied to reader MCP process |
| `BIM_SOURCE`, `BIM_TARGET` | Source/target identifiers passed to MCP/agent context |
| `SKILLS_HOME` | Agent skill root for the selected embedded hub |
| `X-BIM-Client` | Required request header for state-changing API calls; not an environment variable |
| `QLIK_*` and platform-specific skill variables | Per-tool sign-in values injected into relevant child processes only; exact names are defined in each skill |

The frontend package is Angular 21 + PrimeNG 21, RxJS 7 and TypeScript 5.9; `npm start`,
`npm run build`, `npm test`. Backend is Python >=3.11, FastAPI, SQLAlchemy, Pydantic,
cryptography, MCP and jsonschema; run with `python -m bim.main`; tests use pytest. Compiler
tests run using Node's built-in test runner: `node --test BIM_Agents/compile/tests/`.

### Glossary

* **BIM** — BI Migrator.
* **BIM_Agents / Skills Export** — embedded Read → BI Summary → Write skills, agents and scripts.
* **Source extract** — source-faithful normalized handoff from reader to summarizer.
* **BI summary** — target-neutral representation of the source report and its meaning.
* **Neutral formula / AST** — source-neutral formula syntax used in contracts and target writers.
* **Frontend** — compiler reader/parser for a source BI tool.
* **Backend** — compiler builder for a target BI tool.
* **Residue** — unsupported/untranslated expression kept visible as unresolved output/gap.
* **Gap** — explicit missing/uncertain semantic or build item; never silently discarded.
* **Parity** — comparison of source vs target values/outputs.
* **Gate** — prerequisite/contract/review check that controls stage progression.
* **Sign-off** — human decision and rationale for an unresolved gap or parity result.
* **Run folder** — per-migration artifacts under the configured data directory, conventionally
  `runs/<job>/work/{01-read,02-summary,03-write-<target>}`.
* **MCP** — Model Context Protocol tool server; configured/scoped per user and stage.
* **PBIP/PBIR/TMDL** — Power BI project/report/model file formats used by build outputs.
* **Direct reader** — source frontend reading that tool's own export without translating through
  an intermediate Power BI model.

## 9. Known warnings and assumptions

1. `BIM_Agents/README.md` describes 17 readers, 6 writers and 97 routes; this is stale. Current
   scope is 17 readers, 5 targets and 80 offered routes (Sigma removed; 5 targets × 17 sources
   minus self-target exclusions). `HANDOVER.md`, `BIM_AGENTS.md`, `server/bim/pipeline/compiled.py`
   and compiler/backend files are more current for runtime scope.
2. `docs/mcp-and-tools-plan.md` is explicitly historical. Its Sigma, old pair-converter and MCP
   descriptions are not current implementation truth.
3. `bi-migrator-handoff/CLAUDE.md` contains design-era decisions and a historical architecture.
   The latest root handoff and source code supersede older statements there.
4. The intended security/privacy boundary is local-first, but Claude Code and hosted/vendor MCP
   integrations can transmit data to their providers. Resolve the product copy/consent model
   before release.
5. Compiler claims of source coverage do not mean every construct is translated. Consult each
   frontend's tests, `Residue` paths and generated gap report for real coverage.
6. Route counts differ across documents because product routes, raw Cartesian routes, excluded
   self-target routes and compiler backend coverage are distinct counts. Explain which count is
   being used.
7. Importance and frequency values are qualitative estimates; no runtime usage telemetry was
   inspected. No exhaustive circular dependency/dead-code analysis has been run.
8. Generated build/cache files and installed dependencies should not be used as source-of-truth
   when editing. For vendored code, retain provenance/license notices and check its callers.
9. For future questions, start with this guide and the relevant code/docs, but verify details
   against current files; this file is a map, not a substitute for inspecting a change's direct
   dependencies.

## 10. Useful verification commands

```powershell
# Web
Set-Location .\web
npm run build
npm test

# Backend (from server/)
Set-Location ..\server
python -m pytest

# Compiler (from project root)
node --test .\BIM_Agents\compile\tests\

# Focused Cognos expression/frontend coverage
node --test .\BIM_Agents\compile\tests\frontend-cognos-direct.test.mjs
```

Documentation-only creation does not require running these. Use the narrowest applicable
command after code edits.


---

# PART B — Findings added 2026-12-15 (ingestion run, stopped partway)

## B.1 Status of this reference

- Part A (above) is the navigation/architecture reference from 2026-12-14.
- Part B adds the inventory measurements from 2026-12-15 (below), five partial deep-read
  sections (Part C), and the full folder tree (Part D).
- A 21-slice deep read was started and then stopped on request; one slice also hit the org's
  monthly spend limit (HTTP 429). Only the slices in Part C wrote output, and most are incomplete.
  These slices have **no output**: 01 docs/contracts/common/write, 02 design handoff,
  04 server pipeline, 05 bim_mcp + server tests, 06 web core/ui/config, 07–08 web pages,
  09 compiler core, 10 Tableau/Power BI backends, 12–13 ATA frontends, 17 compiler tests,
  18–21 read-* skills.
- Part C content was written by helper agents and was not checked line by line. Verify it
  against the live source before relying on it.
- Stray folder: `docs/reference/` (an `inventory.txt` with 279 of ~1,790 files, plus an empty
  `parts/` folder) was created at 16:00 on 2026-12-15 by an unknown process — possibly a helper
  agent or another session. It is not part of this reference.

## B.2 Inventory measurements (2026-12-15)

Excluding `web/node_modules`, `web/.angular`, `web/dist`, `__pycache__`, `.git`:

| Measure | Value |
|---|---:|
| Files | 1,794 |
| Bytes | 20,596,720 |
| Files with unique content (md5) | 1,218 of 1,734 hashed |
| Unique bytes | ~12.5 MB |
| Unique code bytes (.mjs/.js/.py/.rb/.ts/.sh, excl. fixtures/samples) | ~7.5 MB |

Note: some fixture filenames contain spaces, e.g.
`compile/tests/fixtures/powerbi/complex-pbip/Retail.SemanticModel/definition/roles/Online …`,
`… /tables/Big …`. Quote these paths in scripts.

### Files per top-level area

| Area | Files |
|---|---:|
| BIM_Agents/read | 774 |
| BIM_Agents/compile | 661 |
| web/src | 86 |
| web/dist (generated) | 57 |
| server/bim | 46 |
| BIM_Agents/write | 38 |
| server/tests | 36 |
| server/bim_mcp | 21 |
| BIM_Agents/common | 14 |
| bi-migrator-handoff/design | 11 |
| server/bim_server.egg-info (generated) | 6 |
| BIM_Agents/contracts | 6 |
| BIM_Agents/agents, bi-summarizer | 4 each |
| BIM_Agents/_tools | 3 |

### By extension (count / bytes)

mjs 409 / 6.27 MB · json 479 / 3.56 MB · py 197 / 2.07 MB · db 1 / 1.84 MB
(`web/.angular/cache/21.2.31/web/angular-compiler.db`, generated) · js 52 / 1.44 MB ·
html 28 / 1.18 MB · rb 74 / 1.03 MB · md 150 / 0.81 MB · xml 25 · ts 54 · twb 14 · css 18 ·
yaml 21 · tml 19 · bim 15 · lkml 67 · sh 15 · view 31 · lookml 9 · tmdl 30 · qvs 8 · sql 5 ·
pbir 5 · pbip 2 · pbism 5 · smodel 1 · dash 1 · topic 13 · csv 3.

### Unique code bytes per area

| Area | Bytes | Files |
|---|---:|---:|
| compile/frontends | 2,417,920 | 115 |
| read/read-tableau | 770,400 | 49 |
| compile/backends | 571,042 | 20 |
| web/src/app | 385,488 | 51 |
| compile/tests (code) | 379,976 | 37 |
| read/read-powerbi | 294,556 | 20 |
| read/read-qlik | 234,005 | 13 |
| read/read-domo | 172,000 | 16 |
| server/bim/pipeline | 168,832 | 13 |
| read/read-cognos | 135,160 | 10 |
| read/read-quicksight | 133,623 | 8 |
| compile/core | 129,157 | 8 |
| read/read-looker | 107,547 | 8 |
| server/bim/api | 98,947 | 8 |
| read/read-thoughtspot | 97,370 | 8 |
| server/bim_mcp/read | 97,185 | 10 |
| read/read-streamlit | 86,650 | 3 |
| read/read-metabase | 76,061 | 7 |
| common/scripts | 62,389 | 12 |
| server/bim_mcp/verify | 56,583 | 4 |
| server/bim/summarize.py | 51,781 | 1 |
| write/write-powerbi | 42,961 | 4 |
| _tools | 39,207 | 3 |
| read/read-gooddata | 38,670 | 6 |
| write/write-streamlit | 36,619 | 3 |
| read/read-microstrategy | 35,653 | 6 |
| read/read-omni | 30,699 | 6 |
| server/bim/assistant.py | 27,660 | 1 |
| compile/vendor (ata-powerbi) | 25,665 | 2 |
| server/bim/results.py | 18,108 | 1 |
| server/bim/vendor_checks.py | 16,750 | 1 |
| server/bim/models.py | 14,013 | 1 |
| read-sisense / read-mode / read-hex | 12,737 / 10,701 / 9,566 | 4 / 2 / 1 |

Other server/bim modules (bytes): seed 8,694 · views 4,982 · platforms 4,652 · cleanup 4,551 ·
signin_env 4,207 · questions 4,230 · mcp_check 3,913 · main 3,426 · config 3,146 ·
settings 3,134 · common 2,442 · db 2,102 · crypto 1,884 · security 1,739 · eula 1,527 ·
static 1,364 · ids 1,059. Catalog: `server/bim/catalog/seed.json` 55,048 B.
bim_mcp: `app` 10,883 · `paths.py` 2,664 · `__main__.py` 832.
Server tests: test_api, test_compiled, test_compiled_sources, test_compiled_targets,
test_connections, test_datacheck, test_pipeline, test_read, test_skills, test_vendor_checks,
test_verify, plus conftest.py, verify_fixtures.py and fixtures/.

### Largest single files

q2p-ui-template.html 630 KB · web/package-lock.json 272 KB · portage-template.html 259 KB ·
read-tableau/scripts/parse-twb-layout.rb 138 KB (and its .py port, 98 KB) ·
frontends/streamlit-direct/index.mjs 135 KB · microstrategy sample bundles 131–134 KB ·
looker-direct/index.mjs 90 KB · backends/quicksight/build.mjs 87 KB · metabase-direct 77 KB ·
thoughtspot-direct 75 KB · omni-direct 74 KB · gooddata-direct 73 KB ·
read-tableau render-readout-html.rb 71 KB · pt-palette/palette-tokens.css 70 KB ·
quicksight-direct 67 KB · looker/vendor/looker.mjs 65 KB · server/bim/api/jobs.py 65 KB
(largest server file) · read-streamlit converter/analyzer.py 63 KB · domo-discover.rb 63 KB ·
qlik-discover.py 63 KB · microstrategy-direct 61 KB · backends/streamlit/build.mjs 61 KB ·
spotfire export_spotfire_manifest.py 54 KB · sisense-direct 54 KB · domo-direct 53 KB ·
quicksight/vendor/quicksight/qskit.mjs 52 KB · server/bim/summarize.py 52 KB.

### Unique bytes per compiler frontend dir

| Dir | Bytes | Files | | Dir | Bytes | Files |
|---|---:|---:|---|---|---:|---:|
| ata | 2,944 | 1 | | omni | 38,096 | 3 |
| cognos-direct | 129,064 | 8 | | omni-direct | 86,470 | 3 |
| domo | 195,648 | 13 | | powerbi | 2,277 | 1 |
| domo-direct | 76,715 | 2 | | qlik | 176,409 | 8 |
| gooddata | 30,515 | 2 | | quicksight | 44,391 | 3 |
| gooddata-direct | 99,944 | 3 | | quicksight-direct | 121,299 | 3 |
| hex | 23,404 | 2 | | sisense | 27,370 | 3 |
| hex-direct | 26,360 | 1 | | sisense-direct | 89,433 | 3 |
| looker | 74,866 | 4 | | spotfire | 26,210 | 2 |
| looker-direct | 102,635 | 2 | | spotfire-direct | 84,556 | 3 |
| metabase | 46,802 | 4 | | streamlit | 43,595 | 2 |
| metabase-direct | 104,151 | 3 | | streamlit-direct | 180,672 | 3 |
| microstrategy | 23,559 | 3 | | tableau | 122,611 | 9 |
| microstrategy-direct | 102,816 | 4 | | tableau-direct | 115,456 | 4 |
| mode | 18,703 | 3 | | thoughtspot | 51,640 | 4 |
| mode-direct | 49,720 | 3 | | | | |

Qlik has no `-direct` sibling. Its frontend has its own `index.mjs`, `lower.mjs` and
`structure.mjs` plus `vendor/q*.mjs`.

## B.3 Duplicated shared Power BI kit in compiler frontends (important)

The non-direct ("ATA" / via-Power-BI) frontends each carry a copy of a Power BI kit under
`compile/frontends/<tool>/vendor/powerbi/`. md5 shows these copies are byte-identical:

| Kit file (canonical: `frontends/looker/vendor/powerbi/`) | Bytes | Identical copies |
|---|---:|---:|
| mquery.mjs | 9,373 | 15 (all frontends incl. qlik, tableau) |
| daxfmt.mjs | 664 | 15 |
| pbip.mjs | 11,449 | 14 (not qlik) |
| parity.mjs | 6,554 | 14 (not qlik) |
| fabric.mjs | 11,311 | 14 (not qlik) |
| args.mjs | 485 | 14 (not qlik) |
| yaml.mjs | 9,223 | 13 (not qlik, tableau) |
| sqlexpr.mjs | 36,662 | 13 (not qlik, tableau) |
| kit.mjs | 30,515 | 13 (not qlik, tableau) |
| daxparse.mjs | 7,078 | 13 (not qlik, tableau) |
| daxeval.mjs | 38,593 | 13 (not qlik, tableau) |
| sqlreport.mjs | — | 10 (domo, gooddata, hex, metabase, microstrategy, mode, quicksight, sisense, spotfire, streamlit) |
| zip.mjs | 2,248 | tableau only |

Implication: **a fix to any kit file must be applied to every copy** (or the copies should be
consolidated). Check with `md5sum BIM_Agents/compile/frontends/*/vendor/powerbi/<file>.mjs`.

Per-frontend file layouts seen:
- `looker/`: index.mjs (1 KB) + vendor/{lkml.mjs, looker-api.mjs, looker.mjs (65 KB)} + kit.
- `tableau/`: index.mjs + vendor/{convert, dax (34 KB), model (33 KB), report (20 KB),
  tableau-rest, twb (17 KB), xml}.mjs + partial kit (args, daxfmt, fabric, mquery, parity, pbip, zip).
- `qlik/`: index.mjs (29 KB), lower.mjs (29 KB), structure.mjs + vendor/{qconn, qdisc,
  qexpr (31 KB), qmodel (46 KB), qvs (19 KB)}.mjs + kit (daxfmt, mquery only).

## B.4 Other observations

- Many read-* skills ship paired `.py` and `.rb` ports of the same script, e.g.
  `read-tableau/scripts/parse-twb-layout.{rb,py}` and `common/scripts/assert-*.{py,rb}`,
  `doctor.{py,rb}`, `lib/node_gates.{py,rb}`. A behaviour change must be made in both.
- `web/src/app/pages/` holds 53 files: `migration/` (16 components: analysis, changes, connect,
  desktop-card, gap-review, migration-shell, pipeline, questions-card, report, scope,
  source-upload, stage-checks, stage-results, tests-live, tests, thread-questions) plus
  activity, assistant, connections, customize, new-migration, overview, projects, settings,
  test-library. `core/` 15 files (149 KB), `ui/` 11 files (36 KB).
- `web/src/styles.css` (15 KB) + `web/src/styles/paltech-tokens.css` (7 KB) are the global styles.
- Compiler test fixtures live in `compile/tests/fixtures/` (137 files) plus one
  `fixtures-<tool>-direct/` folder per direct frontend and `fixtures-streamlit/`.

# PART C — Partial deep-read sections (written by helper agents, incomplete, not checked line by line)



---
<!-- source: .reference/sections/03-server-core-api.md -->

## 03 Server core + HTTP API (`server/bim` top level, `bim/api`, `bim/catalog`, packaging)

### Scope

All paths relative to R = `bi-migrator_1/`. Line/byte counts from `wc -lc`.

| Path | Bytes | Lines | Kind | Status |
| --- | ---: | ---: | --- | --- |
| server/README.md | 23291 | 313 | doc | read fully |
| server/pyproject.toml | 776 | 34 | config | read fully |
| server/bim_server.egg-info/PKG-INFO | 496 | 15 | generated | read fully |
| server/bim_server.egg-info/SOURCES.txt | 1914 | 85 | generated | read fully |
| server/bim_server.egg-info/dependency_links.txt | 1 | 1 | generated | read fully (one blank line) |
| server/bim_server.egg-info/entry_points.txt | 44 | 2 | generated | read fully |
| server/bim_server.egg-info/requires.txt | 144 | 11 | generated | read fully |
| server/bim_server.egg-info/top_level.txt | 12 | 2 | generated | read fully |
| server/bim/__init__.py | 58 | 3 | code | read fully |
| server/bim/main.py | 3426 | 86 | code | read fully |
| server/bim/config.py | 3146 | 80 | code | read fully |
| server/bim/db.py | 2102 | 66 | code | read fully |
| server/bim/models.py | 14013 | 269 | code | read fully |
| server/bim/crypto.py | 1884 | 51 | code | read fully |
| server/bim/security.py | 1739 | 35 | code | read fully |
| server/bim/static.py | 1364 | 33 | code | read fully |
| server/bim/ids.py | 1059 | 35 | code | read fully |
| server/bim/common.py | 2442 | 83 | code | read fully |
| server/bim/eula.py | 1527 | 40 | code | read fully |
| server/bim/cleanup.py | 4551 | 115 | code | read fully |
| server/bim/mcp_check.py | 3913 | 79 | code | read fully |
| server/bim/platforms.py | 4652 | 116 | code | read fully |
| server/bim/questions.py | 4230 | 100 | code | read fully |
| server/bim/settings.py | 3134 | 72 | code | read fully |
| server/bim/signin_env.py | 4207 | 112 | code | read fully |
| server/bim/views.py | 4982 | 128 | code | read fully |
| server/bim/seed.py | 8694 | 169 | code | read fully |
| server/bim/assistant.py | 27660 | 489 | code | read fully |
| server/bim/results.py | 18108 | 285 | code | read fully |
| server/bim/summarize.py | 51781 | 775 | code | read fully |
| server/bim/vendor_checks.py | 16750 | 360 | code | read fully |
| server/bim/api/__init__.py | 259 | 7 | code | read fully |
| server/bim/api/system.py | 3201 | 93 | code | read fully |
| server/bim/api/projects.py | 3766 | 100 | code | read fully |
| server/bim/api/data_sources.py | 7389 | 168 | code | read fully |
| server/bim/api/extensions.py | 9079 | 208 | code | read fully |
| server/bim/api/tests.py | 5261 | 134 | code | read fully |
| server/bim/api/assistant.py | 5384 | 162 | code | read fully |
| server/bim/api/jobs.py | 64608 | 1248 | code | read fully |
| server/bim/catalog/capability-matrix.json | 8486 | 174 | data | read fully (byte-identical to `BIM_Agents/capability-matrix.json`, md5 a22ed0e7c2f60f455c3123b0ecc72699) |
| server/bim/catalog/seed.json | 55048 | 2144 | data | read fully |

Excluded (other slices): `server/bim/pipeline/**`, `server/bim_mcp/**`, `server/tests/**`. `__pycache__` folders ignored.

### Overview

(see the "Overview" block inserted below after the full read; kept here as the anchor)



---
<!-- source: .reference/sections/11-compile-backends-qs-streamlit-omni.md -->

## 11 Compile backends: QuickSight, Streamlit, Omni

### Scope

All paths relative to R = `bi-migrator_1/`. Bytes/lines from `wc -c -l`.

| Path | Bytes | Lines | Kind | Status |
|---|---|---|---|---|
| `BIM_Agents/compile/backends/quicksight/build.mjs` | 87094 | 1122 | code | read fully |
| `BIM_Agents/compile/backends/quicksight/vendor/quicksight/qskit.mjs` | 51986 | 791 | code (vendored) | read fully |
| `BIM_Agents/compile/backends/quicksight/vendor/quicksight/qsdeploy.mjs` | 10567 | 158 | code (vendored) | read fully |
| `BIM_Agents/compile/backends/quicksight/vendor/powerbi/daxfmt.mjs` | 664 | 11 | code (vendored) | read fully |
| `BIM_Agents/compile/backends/streamlit/build.mjs` | 60986 | 947 | code | read fully |
| `BIM_Agents/compile/backends/streamlit/sql.mjs` | 16356 | 225 | code | read fully |
| `BIM_Agents/compile/backends/streamlit/vendor/ata-convert.mjs` | 508 | 13 | code (vendored shim) | read fully |
| `BIM_Agents/compile/backends/omni/build.mjs` | 49025 | 713 | code | read fully |
| `BIM_Agents/compile/backends/omni/sql.mjs` | 26064 | 427 | code | read fully |
| `BIM_Agents/compile/backends/omni/vendor/omni-model.mjs` | 44233 | 742 | code (vendored) | read fully |
| `BIM_Agents/compile/backends/omni/vendor/powerbi/calctable.mjs` | 5138 | 78 | code (vendored) | read fully |
| `BIM_Agents/compile/backends/omni/vendor/powerbi/daxfmt.mjs` | 664 | 11 | code (vendored) | byte-identical to the QS copy (documented once) |
| `BIM_Agents/compile/backends/omni/vendor/powerbi/daxparse.mjs` | 7078 | 146 | code (vendored) | read fully |
| `BIM_Agents/compile/backends/omni/vendor/powerbi/mparse.mjs` | 5554 | 110 | code (vendored) | read fully |

14 files.

#### Byte-identical copies (md5sum)

| File (md5) | Identical copies elsewhere in R |
|---|---|
| `daxfmt.mjs` (`4b359c57…`) | `backends/{quicksight,omni,tableau}/vendor/powerbi/daxfmt.mjs`, `compile/vendor/ata-powerbi/daxfmt.mjs`, `compile/frontends/{domo,gooddata,hex,looker,metabase,microstrategy,mode,omni,qlik,quicksight,sisense,spotfire,streamlit,tableau,thoughtspot}/vendor/powerbi/daxfmt.mjs`, `read/read-powerbi/scripts/lib/powerbi/`, `read/read-tableau/scripts/lib/powerbi/`, `write/write-powerbi/scripts/lib/powerbi/`, `write/write-quicksight/scripts/lib/powerbi/` |
| `qskit.mjs` (`4a2be1fa…`) | `write/write-quicksight/scripts/lib/quicksight/qskit.mjs` |
| `qsdeploy.mjs` (`dae29b2c…`) | `write/write-quicksight/scripts/lib/quicksight/qsdeploy.mjs` |
| `calctable.mjs` (`03ccb65a…`) | `backends/tableau/vendor/powerbi/`, `compile/vendor/ata-powerbi/`, `read/read-powerbi/scripts/lib/powerbi/` |
| `daxparse.mjs` (`c949b921…`) | `backends/tableau/vendor/powerbi/`, `compile/vendor/ata-powerbi/`, `read/read-powerbi/scripts/lib/powerbi/`, and every `compile/frontends/*/vendor/powerbi/daxparse.mjs` except qlik/tableau |
| `mparse.mjs` (`35dd1c36…`) | `backends/tableau/vendor/powerbi/`, `compile/vendor/ata-powerbi/`, `read/read-powerbi/scripts/lib/powerbi/` |
| `omni-model.mjs` (`fc27c511…`) | none (unique) |
| `ata-convert.mjs` (`4a172a1d…`) | none (unique) |

Note: the build.mjs header comment says the write-quicksight copy of qskit "imports a ../powerbi/daxfmt.mjs that isn't there" — in this tree `write/write-quicksight/scripts/lib/powerbi/daxfmt.mjs` now exists (md5 matches), so that comment is stale.

### Overview

The three files `backends/{quicksight,streamlit,omni}/build.mjs` are **compiler backends**: pure, synchronous functions
that turn a neutral `bi-summary.json` (the compiler's tool-agnostic summary; formulas are in a SQL-like neutral
dialect with `${table.column}`, `${metric:Name}`, `${field:Name}`, `${param:Name}`, `${user:…}` references) into a
target project, plus a per-summary-item accounting list.

#### Contract with `compile.mjs`

`BIM_Agents/compile/compile.mjs` lines 105-118:

```js
const be = (tool, fn) => () => import(`./backends/${tool}/build.mjs`).then((m) => m[fn]);
const BACKENDS = { powerbi: be('powerbi','summaryToPowerBi'), tableau: be('tableau','summaryToTableau'),
  quicksight: be('quicksight','summaryToQuickSight'), streamlit: be('streamlit','summaryToStreamlit'), omni: be('omni','summaryToOmni') };
```

Call site (`compile()` stage `write`/`all`, line 177): `const { res, items } = await timed('backend', () => backend(summary, { name, connections }));`
- `name = safeName(a.name || summary.source.object_name)`
- `connections = JSON.parse(a.connections).dataSources` (BI Migrator's `connections.json`, resolved at Pre-check) when `--connections` points to an existing file, else `undefined`. Shape used by these backends: `{ <summary data_source id>: { type, host, port, database, schema, warehouse, httpPath, path, complete } }`.
- Return contract (comment at compile.mjs 106-110):
  - `res = { name, files: { 'rel/path': content }, gaps: [{ kind, detail, table?, page?, title?, field? }], warnings: [], parityPlan: [], summary: { tables, measures, relationships, pages, visuals }, entry, label, nextSteps: [..], reportMd? }`
  - `items = [{ id, kind, status: built|adapted|placeholder|skipped, target_name, target_expression?, note? }]` — one per summary id.
- compile.mjs then writes, under `<run>/03-write-<to>/`: `build-plan.md` (buildPlanMd(summary, items, target)), deletes and recreates `build/` and writes every `res.files` entry into `build/<rel>`, `gaps.json` = `{gaps: res.gaps, warnings: res.warnings}`, `parity-plan.json` = `{model: res.name, visuals: res.parityPlan||[]}`, `migration-report.md` = `res.reportMd` or (non-powerbi) the stub `# Migration report: <label>\n\nSee write-report.md.\n`, `write-report.json` (from `writeReport(summary, items, res, summaryPath, target)`) and `write-report.md`; `report.write.entry = build/<res.entry>`.
- None of the three backends set `res.reportMd`, so **for QS/Streamlit/Omni migration-report.md is always the stub**; the human-facing write report comes from compile.mjs's generic `writeReport` (out of this slice) over `items`.
- `target = { key: a.to, label: res.label || a.to, nextSteps: res.nextSteps }`.

All three exported entry points are wrapped with `withSqlParams` (`compile/core/sqlparams.mjs`): before the backend runs,
`${param:X}` inside table SQL (`physical.sql`, `physical.load[].relation.sql`) is replaced by the parameter's default
literal (NULL + gap if none); one `{kind:'parameter', table, detail}` gap per bound table is appended to `res.gaps`.

| Backend | Export | Unbound fn | `res.label` | `res.entry` |
|---|---|---|---|---|
| QuickSight | `summaryToQuickSight` | `summaryToQuickSightUnbound(summary, { name, connections })` | `'Amazon QuickSight'` | `quicksight/analysis.json` |
| Streamlit | `summaryToStreamlit` | see Streamlit section | `'Streamlit'` | `app.py` (see below) |
| Omni | `summaryToOmni` | see Omni section | `'Omni'` | see below |

#### Shared building blocks (outside this slice)

- `write/write-powerbi/scripts/lib/powerbi/sqlexpr.mjs` — `parseSql(text, { refs:[REF] })` → neutral AST; `refsOf(ast)` → ref nodes; `TranslationGap` (its own class, re-exported from its own daxfmt copy). AST node shapes used by every backend: `num{v}`, `str{v}`, `null`, `bool{v}`, `paren{a}`, `ref{name}`, `id{name}`, `un{op:'NOT'|'-',a}`, `bin{op,a,b}`, `isnull{a,not}`, `in{a,list,not}`, `between{a,lo,hi,not}`, `like{a,pat,not,ci}`, `case{subject?,whens:[[c,v]],else}`, `cast{a,type}`, `call{fn,args,star?,distinct?}`.
- `compile/core/validate.mjs` — `REF = /^\$\{([^}]+)\}/`.
- `compile/core/sqlparams.mjs` — `withSqlParams`.
- `compile/vendor/ata-powerbi/mparse.mjs` — `parseM` (QS backend imports this copy, not its own vendor).



---
<!-- source: .reference/sections/14-compile-frontends-direct-a.md -->

## 14 Compile frontends — direct readers A (cognos-direct, domo-direct, gooddata-direct, hex-direct, looker-direct)

### Scope

All paths relative to R = `BIM_Agents/compile/frontends/`. All files are hand-written ES modules (`.mjs`), all read fully, line by line.

| path | bytes | lines | kind | status |
|---|---|---|---|---|
| `cognos-direct/index.mjs` | 10905 | 158 | code | read fully |
| `cognos-direct/core.mjs` | 18420 | 276 | code | read fully |
| `cognos-direct/expr.mjs` | 13055 | 249 | code | read fully |
| `cognos-direct/lower.mjs` | 16139 | 265 | code | read fully |
| `cognos-direct/model.mjs` | 32089 | 449 | code | read fully |
| `cognos-direct/report.mjs` | 33054 | 455 | code | read fully |
| `cognos-direct/xml.mjs` | 3805 | 74 | code | read fully |
| `cognos-direct/zip.mjs` | 1597 | 32 | code | read fully |
| `domo-direct/index.mjs` | 53060 | 733 | code | read fully |
| `domo-direct/beast.mjs` | 23655 | 392 | code | read fully |
| `gooddata-direct/index.mjs` | 72977 | 943 | code | read fully |
| `gooddata-direct/lower.mjs` | 14892 | 207 | code | read fully |
| `gooddata-direct/maql.mjs` | 12075 | 236 | code | read fully |
| `hex-direct/index.mjs` | 26360 | 328 | code | read fully |
| `looker-direct/index.mjs` | 89615 | 1268 | code | read fully |
| `looker-direct/sql.mjs` | 13020 | 187 | code | read fully |

16 files, ~6,200 lines. No byte-identical duplicates (md5sum checked; `cognos-direct/zip.mjs` md5 `8fe2413f…` differs from `vendor/ata-powerbi/zip.mjs` / `tableau/vendor/powerbi/zip.mjs` `413a3076…`; `cognos-direct/xml.mjs` `e3375166…` differs from `tableau/vendor/xml.mjs` `72608f3c…` — they are independent small XML/zip readers, not copies).

### Overview

Every "direct" frontend turns one BI tool's own export files into the neutral `bi-summary.json` contract (summary_version 1.0) **without** going through the ATA converter / Power BI model route. Each exposes one async entry point `xxxDirectToSummary(input, opts) -> { summary, residue }`, registered in `BIM_Agents/compile/compile.mjs` `DIRECT` map:

```
compile.mjs DIRECT = {
  looker:   { dir: 'looker-direct',   fn: 'lookerDirectToSummary' },
  hex:      { dir: 'hex-direct',      fn: 'hexDirectToSummary' },
  domo:     { dir: 'domo-direct',     fn: 'domoDirectToSummary' },
  gooddata: { dir: 'gooddata-direct', fn: 'gooddataDirectToSummary' },
  cognos:   { dir: 'cognos-direct',   fn: 'cognosDirectToSummary' },   // only route for Cognos (no ATA)
  ... (tableau, thoughtspot, quicksight, omni, mode, metabase, streamlit, sisense, microstrategy, spotfire: other slices)
}
```

How compile.mjs calls them (`readSource(a, opts, report)`, compile.mjs:79-104):

```
compile({from, to, app, run, sources?, extract?, name?, data-folder?, reader?})
  └ stage summary|all:
      sources  = JSON.parse(--sources file)            (else undefined)
      extract  = <run>/01-read/source-extract.json     (if it exists, or --extract)
      feOpts   = { sources, dataFolder: a['data-folder'], name: a.name, extract }
      readSource:
        mode = --reader (auto|direct|ata), default auto
        if mode=='ata' or !hasDirect(from) -> ATA route (FRONTENDS[from]); Cognos has none -> error
        else  res = await import(`./frontends/${dir}/index.mjs`)[fn](path.resolve(app), feOpts)
              validateSummary(res.summary) must be ok, else throw
              report.reader = { used: 'direct' }
        on throw: mode=='direct' -> rethrow; auto -> console.error('fallback: the direct X reader failed (...)') and ATA route
      summary.generated_by = { tool:'bim-compile', route, at }
      resolveResidue(summary, res.residue, {mode: --llm off|claude, ...})   (core/fallback.mjs)
      validateSummary -> write 02-summary/bi-summary.json, bi-summary.md, review.md
```

Note: compile.mjs never passes `dialect` (Cognos), `dataFolder` is passed but only some readers use it.

Common contract shared by all five readers (all import from `../../core/neutral.mjs`):
- `N` node builders, `render`, `tidy`, `walkN`, `refsIn`, `pretty`, `english`, `structureEnglish`, `Residue` (Error subclass: "can't lower faithfully -> fallback lane").
- Neutral formula text = ANSI SQL-like with `${Table.Column}`, `${metric:Name}`, `${param:Name}`, `${field:...}` references.
- An item that can't be lowered is emitted as a metric/calculated field with `formula: null`, `confidence: 'unresolved'`, a gap (`severity: 'degraded'`) and a `residue[]` entry `{ id, kind, name, source_expression, reason }` that `core/fallback.mjs` (`resolveResidue`) later tries to fill (LLM or placeholder).
- `confidence`: `exact` | `interpreted` (with `notes`) | `unresolved`.
- Optional `extract` (BI Migrator Read agent output `01-read/source-extract.json`) is reconciled so every extract id is either mentioned in the summary, tagged via `source_refs`, or listed as a gap "Source X has no counterpart in this summary."

Per-reader pipelines (detail in File-by-file):

```
cognos-direct:  file|folder|.zip ─cognosFiles─> [{name,text}]
                 classify: JSON {querySubject|useSpec}=data module | JSON {pages[].blocks..}=print blueprint
                           XML <project>=Framework Manager | XML <report>=report spec
                 Reader(core.mjs) ← model.mjs readDataModule / readFrameworkManager
                                 ← lowerCalc for every model calc   (expr.mjs parse → lower.mjs)
                                 ← report.mjs readReport (queries, prompts, layout → pages/visuals/filters)
                                 ← index.mjs readBlueprint
                 → summary + residue
domo-direct:    folder/file ─> cards (JSON), pages, datasets (schema JSON / CSV), Beast Modes
                 beast.mjs parseBeast (MySQL-ish) → isAggregate → lowerRow / lowerMetric
gooddata-direct: declarative layout (ldm, analytics: metrics/insights/dashboards) JSON/YAML
                 maql.mjs parseMaql → lower.mjs lowerMetric (BY ALL → grain, WHERE → filters, FOR PREVIOUS → time intelligence)
hex-direct:     project YAML → cells (SQL / input / chart / table / python) ; SQL via mode-direct/common.mjs + looker-direct/sql.mjs lowerSql
looker-direct:  LookML (.lkml/.lookml + dashboards) → own LookML parser → views/explores/dashboards
                 sql.mjs lowerSql (SQL expr with ${TABLE}/${field} refs → neutral)
```


---
<!-- source: .reference/sections/15-compile-frontends-direct-b.md -->

## 15 Compile frontends: direct readers B (Metabase, MicroStrategy, Mode, Omni, QuickSight)

### Scope

All paths relative to R = `bi-migrator_1/`. Every file was read fully, line by line (all are code).

| path | bytes | lines | kind | status |
|---|---|---|---|---|
| `BIM_Agents/compile/frontends/metabase-direct/index.mjs` | 77232 | 1060 | code | read fully |
| `BIM_Agents/compile/frontends/metabase-direct/mbql.mjs` | 21493 | 346 | code | read fully |
| `BIM_Agents/compile/frontends/metabase-direct/native.mjs` | 5426 | 94 | code | read fully |
| `BIM_Agents/compile/frontends/microstrategy-direct/index.mjs` | 61389 | 897 | code | read fully |
| `BIM_Agents/compile/frontends/microstrategy-direct/expr.mjs` | 12752 | 254 | code | read fully |
| `BIM_Agents/compile/frontends/microstrategy-direct/lower.mjs` | 20869 | 328 | code | read fully |
| `BIM_Agents/compile/frontends/microstrategy-direct/qualify.mjs` | 7806 | 130 | code | read fully |
| `BIM_Agents/compile/frontends/mode-direct/index.mjs` | 19404 | 248 | code | read fully |
| `BIM_Agents/compile/frontends/mode-direct/common.mjs` | 26181 | 374 | code | read fully |
| `BIM_Agents/compile/frontends/mode-direct/template.mjs` | 4135 | 59 | code | read fully |
| `BIM_Agents/compile/frontends/omni-direct/index.mjs` | 73695 | 1028 | code | read fully |
| `BIM_Agents/compile/frontends/omni-direct/load.mjs` | 3659 | 66 | code | read fully |
| `BIM_Agents/compile/frontends/omni-direct/sql.mjs` | 9116 | 146 | code | read fully |
| `BIM_Agents/compile/frontends/quicksight-direct/index.mjs` | 67105 | 878 | code | read fully |
| `BIM_Agents/compile/frontends/quicksight-direct/lower.mjs` | 29906 | 440 | code | read fully |
| `BIM_Agents/compile/frontends/quicksight-direct/model.mjs` | 24288 | 369 | code | read fully |

16 files, ~6,700 lines, ~490 KB. No byte-identical duplicates inside the slice (each file is unique; checked with md5sum, see Warnings).

### Overview

Each directory is a **direct reader** ("frontend") of the BIM compiler: it reads a source BI tool's own export files,
lowers every formula/query to the **neutral formula AST** of `BIM_Agents/compile/core/neutral.mjs` (`N.*` node
builders, `render()` to `${Table.Column}` / `${metric:Name}` / `${param:Name}` SQL-ish text, `english()` templates,
`Residue` exception for "no exact neutral form"), and returns `{ summary, residue }` where `summary` is a
`bi-summary.json` object (`summary_version: '1.0'`) and `residue[]` is the list of unresolved items handed to the
fallback lane (`core/fallback.mjs` `resolveResidue`). No Power BI model / DAX is produced in between (unlike the
older "ATA route" frontends `frontends/<tool>/` which run ATA's `<tool>-to-powerbi` converter and read DAX back).

How they are invoked (outside the slice): `BIM_Agents/compile/compile.mjs`

```
DIRECT = { quicksight: {dir:'quicksight-direct', fn:'quicksightDirectToSummary'},
           omni:       {dir:'omni-direct',       fn:'omniDirectToSummary'},
           mode:       {dir:'mode-direct',       fn:'modeDirectToSummary'},
           metabase:   {dir:'metabase-direct',   fn:'metabaseDirectToSummary'},
           microstrategy:{dir:'microstrategy-direct', fn:'microstrategyDirectToSummary'}, ... }
readSource(a, opts, report):
   --reader auto (default) | direct | ata
   hasDirect(tool) = DIRECT[tool] && exists(frontends/<dir>/index.mjs)
   res = await import(`./frontends/${dir}/index.mjs`)[fn](path.resolve(--app), opts)
   opts = { sources: JSON(--sources) | undefined, dataFolder: --data-folder, name: --name,
            extract: JSON(<run>/01-read/source-extract.json) if it exists }
   validateSummary(res.summary) -> if !ok throw "summary checks failed: ..."
   on any throw (mode auto): console.error("fallback: the direct X reader failed (...)") and run
        FRONTENDS[tool] (ATA route: frontends/<tool>/index.mjs <tool>ToSummary); report.reader = {used:'ata', direct_failed}
   compile() then sets summary.generated_by, runs resolveResidue(summary, res.residue, {mode: --llm ...}),
        validates again, writes 02-summary/bi-summary.json/.md, review.md.
```

`compile()` is in turn spawned by the server: `server/bim/pipeline/compiled.py` runs `node BIM_Agents/compile/compile.mjs`
(`--stage summary` / `--stage write`; `BIM_COMPILE=0` disables the compiled route). So each of these frontends runs
**once per "BI summary" stage of a pipeline run whose source tool is metabase / microstrategy / mode / omni /
quicksight** (default reader `auto` → direct first).

Shared contract of all five:

```
export async function <tool>DirectToSummary(input: string /*file or dir*/, opts = {
   sources?: { [connName|dbId|'*']: { class, server, dbname, warehouse, httpPath, port, schema? } },
   name?: string, dialect?: string, extract?: source-extract.json object, dataFolder? (ignored by these five) })
 -> Promise<{ summary: BiSummary, residue: [{ id, kind:'calculated_field'|'metric'|'table'?, name, table?, source_expression, reason }] }>
```

Summary top-level keys produced by all five: `summary_version, source{tool, object_type, object_name, extract},
purpose{english, audience}, data_sources[], tables[], relationships[], calculated_fields[], metrics[], parameters[],
filters[], pages[], interactions[], security[], parity_checks[], gaps[], open_questions[], review_notes[]`.

Common internal patterns (each file re-implements them; no shared helper module except mode-direct/common.mjs,
which hex-direct also imports):

- `slug(s)` (lowercase, non-alnum → `-`, ≤40 chars, fallback `'x'`), `hash(...parts)` = first 8 hex of sha1(parts.join('|')).
- ids: tables `t-<slug>-<hash>`, calc fields `cf-<table>-<name>-<hash>`, metrics `m-<slug>-<hash>`, params
  `param-…`, filters `f-…`, pages `p-…`, visuals `v-…`, parity checks `pc-…`.
- `gap(item, english, severity='degraded'|'cosmetic'|..., suggestion?)` deduplicated by (item, english).
- An item that can't be lowered becomes `formula: null, confidence: 'unresolved'` + a `residue[]` entry + a gap.
  Assumptions → `confidence: 'interpreted'` + `notes`. Otherwise `confidence: 'exact'`.
- `reconcile(summary, extract)` (all five carry a near-identical copy; comment says "as core/pbimodel.mjs does"):
  every item of `01-read/source-extract.json` (`tables, calculations, parameters, filters, pages[].visuals`) whose
  id is not textually present in the summary JSON is tied by name (`source_refs.push(id)`) or produces a gap
  "Source X has no counterpart in this summary: the compiler doesn't migrate it yet.".

```
 export files ──load──► tool-specific object graph ──Reader/class──► lower formulas (tool AST → N.*)
                                                     │                     │ Residue → unresolved item + residue[] + gap
                                                     ▼                     ▼
                                     tables / relationships / calc fields / metrics / params
                                     pages / visuals / filters / interactions / parity_checks
                                                     ▼
                                    { summary (bi-summary.json), residue }  ──► compile.mjs
```

### File-by-file

---------------------------------------------------------------------------------------------------------------------
### A. Metabase direct reader (`frontends/metabase-direct/`)

#### `BIM_Agents/compile/frontends/metabase-direct/index.mjs`
- **Purpose:** Metabase API JSON export (database metadata, cards = questions/models/metrics, dashboards; legacy
  MBQL and pMBQL; native SQL questions; optionally segments / legacy metrics / snippets) → neutral bi-summary.
- **Accepted input:** a `.json` file or a directory scanned recursively (`jsonFiles(p, depth=5)`, skips
  `node_modules|.git|__pycache__`). Each JSON may be an object, an array, or (for extras only) `{data:[...]}`.
  Object classification (by vendored `loadMetabase` from `frontends/metabase/vendor/metabase.mjs`, ATA's, unchanged):
  `x.tables && x.engine!==undefined` → database metadata (`/api/database/:id/metadata`); `x.dashcards||x.ordered_cards`
  → dashboard; `x.dataset_query` → card (normalised by `normalizeCard`, pMBQL → legacy); embedded `dc.card`s of
  dashcards are also registered as cards. `loadExtras(files)` (this file) reads what loadMetabase skips:
  objects with `definition` (object) and `table_id` → segment (no `aggregation`) or legacy metric (has
  `aggregation`; pMBQL `lib/type` definitions normalised by `normalizeDatasetQuery(...).query`);
  objects with string `content` and `name` → SQL snippet (`snippets: Map(name → content)`).
  Note: loadMetabase does NOT unwrap `{data:[...]}`, only loadExtras does.
- **How it works (order):**
  1. `metabaseDirectToSummary(input, opts)` → `jsonFiles` → `loadMetabase` → `new Reader(data, loadExtras(files), opts)`
     → `r.build()` → `r.summary(opts.name || first dashboard name || 'Metabase Migration', path.resolve(input), opts.extract)`.
  2. `Reader` constructor indexes every field of every database table into `this.fields: Map(fieldId → {field, table, db})`.
  3. `build()`:
     - each dashboard → `dashboard(d, onDash)`;
     - "loose" cards (not on a dashboard, `type` not `model`/`metric`) → one page "Questions" (id
       `p-questions-<hash>`), 2 visuals per row, 6×6 each;
     - every `type==='model'` structured card → `model(c)` (custom columns, joins, ungrouped aggregations migrate even if unused);
     - every `type==='metric'` card and every legacy metric → `metricDef(id)`;
     - unused segments → review note; no cards at all → every table of every database migrated (`table(t.id)`);
     - no dashboards → cosmetic gap `report`; finally `finishRelationships()`.
  4. **Warehouse / data sources** `dataSource(db)`: per Metabase database id, cached in `dsByDb`. Connection pick:
     `sources[db.id] || sources[String(id)] || sources[db.name] || sources['*']`; class = `pick.class || ENGINE[db.engine]`.
     `ENGINE` map: snowflake, postgres, redshift, bigquery & bigquery-cloud-sdk→bigquery, mysql, sqlserver, databricks,
     oracle, sparksql→databricks, athena, presto & presto-jdbc→presto, starburst→trino, vertica, clickhouse.
     No class → gap `connection:<id>` (degraded) and no data source (tables then have no `data_source`/`load`).
     database = `pick.dbname || details.db || details.dbname || details['project-id'] || details.project_id`;
     host = `pick.server || details.host || details.account`. No `pick` → degraded gap "carries no connection details".
     No host → open question (non-blocking) "Which server should …". Data source `{id:'ds-N', type, host?, database?,
     warehouse?, english, connection:{class, server?, warehouse?, dbname?, httpPath?, port?}}`.
  5. **Tables** `table(tid)`: unique display name (`uniqueTable`, case-insensitive, `Name (2)`); fields skipped when
     `visibility_type ∈ {sensitive, retired}` or nested (`nfc_path.length>1`); column `{name (display_name|pretty(name),
     deduped), physical_name, type: typeOf(f), role: roleOf, hidden? (visibility 'hidden'), english? (description), pk, fid}`
     (`pk`, `fid` stripped in `summary()`). `typeOf(c)`: `effective_type||base_type` without `type/`: Integer|BigInteger→integer,
     Float|Decimal|Number|Currency→number, Date→date, DateTime*/Instant*→timestamp, Boolean→boolean, else text.
     `roleOf`: semantic_type PK/FK → key; date/timestamp → date; number/integer → measure_base; else dimension.
     Table item: `{id, name, english, data_source?, physical:{database?, schema?, table, load:[{kind:'warehouse',
     data_source, relation:{kind:'table', database?, schema?, table}}]}, columns, source_ref:'table:<tid>'}`. No readable
     fields → a hidden `Row` column (`physical_name:'1'`) + cosmetic gap. Unknown tid → `throw new Residue(...)`.
  6. **Native SQL tables** `sqlTable(card)`: needs `result_metadata` (else Residue "a native question without
     result_metadata (run it once in Metabase, then export it)"); `expandNative(card, {cards, snippets, param})` (native.mjs);
     `unreadable` → Residue. Columns from result_metadata (`name`/`display_name`). Table `physical: {sql, sql_template?,
     sql_parameters?, load:[{kind:'warehouse', data_source, relation:{kind:'sql', sql}}]}`, `source_ref:'card:<id>'`.
     Templated with params → degraded gap (target shows defaults only). Failures cached (`sqlRecs.set(id,{error})`).
  7. **Template parameters** `templateParam(tag, card)`: name = `display-name` or title-cased tag name; type number/date/
     else text (so `boolean` tags become `text`); dedup key `[name,type,default]`; param `{id:'param-…', name, english,
     type, default? (single-element array unwrapped), allowed:{kind:'any'}, used_by:[table names], source_ref:
     'card:<id>:{{tag}}'}`; `paramByTag` maps `cardId|tag` → param (used to wire dashboard filters).
  8. **Scopes** `scopeFor(card, q, depth)` (max depth 6) — what a question reads: `{card, q, home, joins: Map(alias →
     {rec, alias}), inherited: [{clause, scope}], filterTables, byName, parent, exprCache, exprBusy, helperK}`.
     `source-query` (stage) → inherit; numeric `source-table` → `table()`; `card__N` → native base → `inheritSql`,
     structured base → `inherit(scopeFor(base))`. `inherit` refuses aggregated bases (internal Residue) and bases with
     `limit`; copies joins, filterTables, base filters (as inherited), and name lookups (`physical_name`, display name,
     `alias__col`, `alias → Col`, expression names).
  9. **Joins** `join(scope, j)`: target table or `card__N` (native → sqlTable; structured only if it is a plain table
     question — else Residue); same table twice → Residue; `right-join`/`full-join` → Residue; condition must be AND of
     `field = field` (no temporal-unit/binning). Key direction: if only "mine" side is PK, flip. Neither side PK → note.
     `inner-join` → `scope.filterTables.push(rec.name)` (metrics get `filter_tables`) and `join:'inner'`. Pushes to
     `joinRels` `{from, to (arrays if multi-column), cardinality:'many_to_one', join, active:true, english, source_ref:
     'card:<id>:join:<alias>'}`.
  10. **Fields** `fieldOf(clause, scope, notes, mode)`: `["field", id|name, opts]`. join-alias → that join's table;
      numeric id → metadata table (+ `source-field` implicit FK check `fkPath`: the FK must be the table's **first** key
      to that target, otherwise Residue "a second key to that table"); string name → scope lookup (inherited / SQL
      columns / stage-1 outputs). A stage-1 metric in `measure` mode → `${metric:…}`. Any field in `measure` mode →
      Residue ("reads X outside an aggregate"). `binning`: only `bin-width` strategy → derived calc field
      `FLOOR(x / w) * w` (`interpreted`, note about Metabase's rounded minimum); `temporal-unit` (≠ default, ≠ day on a
      date) → derived calc field via `bucket()` named `<Col>: <Unit label>`. Derived fields are cached by
      `table|ref|key` (`derived()`), created via `addCalc`.
  11. `addCalc(table, {...})` → calculated field `{id:'cf-…', name (deduped vs. other calcs & table columns), table,
      type, english, formula: tidy(render(ast)), confidence, notes?, source_expression (JSON clause), source_language:
      'mbql', source_ref, hidden?}`; with `reason` → unresolved + residue `{id, kind:'calculated_field', name, table,
      source_expression, reason}` + degraded gap.
  12. `exprEntry(scope, name)` — custom column (`expressions[name]`) of the nearest scope that has it → `Lower(cx,'row')`
      → calc field on that scope's home table (name gets ` (<card name>)` if another calc already has the name). Cycle
      guard `exprBusy` (Residue "refers to itself"); Residue → unresolved calc.
  13. `cx(scope, notes)` — the lowering context passed to mbql.mjs: `field, expression, segment (extras.segments →
      filter lowered row-level; segment absent → Residue "add /api/segment"), metric (metricDef → ${metric:…}), value
      (rowValue), helper (registers a hidden metric "<label> (part k)"), cumulative (running_total window ordered by
      the first breakout, partitioned by the rest; note when >1 breakout)`.
  14. `rowValue(scope, ast, label)`: an aggregate operand reading a column of a table other than the home table
      becomes a **hidden calc field on the home table** (name `<Col> (<Table>)`) so the aggregate counts once per home row.
  15. **Metrics** `registerMetric({name, ast, filters, window, grain, home, filterTables, notes, source, sourceRef, hidden,
      suffix, fixedName})`: dedup by `[formula, filters, window, grain, home, filterTables]` (unless fixedName); a non-hidden
      re-registration un-hides. Name unique (case-insensitive, suffix ` (<home>)` then `(k)`). Item `{id:'m-…', name,
      home_table, english (english(ast) + structureEnglish), formula, filters?, filter_tables?, grain?, window?,
      confidence, notes?, source_expression, source_language:'mbql', source_ref, hidden?}`. `unresolvedMetric` →
      `formula:null` + residue `{kind:'metric'}` + degraded gap.
  16. `aggMetric(card, scope, ag, i, {extraFilters, fixedName})`: name = fixedName | aggregation-options display-name/name |
      `result_metadata` row whose `field_ref` = `["aggregation", i]` | `defaultName()` (from `AGG_EN`, e.g. "Sum of Total",
      "Count", "Cumulative sum of X", FK labels `Product → Category`). `lowerAggregation` (mbql.mjs). A bare `["metric", id]`
      with nothing added returns that metric's name directly.
  17. `metricDef(id)`: legacy metric (extras) or v50 `type:'metric'` card → scope + `aggMetric(..., fixedName: name,
      extraFilters: inherited + its filter)`; a default breakout → note. Returns name only if the metric has a formula.
  18. `model(card)` — models' expressions + (if no breakout) aggregations; Residue → degraded gap `model:<id>`.
  19. **Questions → visual specs** `structured(card)` → `{dims, meas, filters, sort, sortProblem, limit, raw, scope}`;
      `innerStage(q)` detects a summarised inner stage (`source-query` aggregated, or `card__N` aggregated base; native
      stage → Residue; 3+ stages → Residue) → `twoStage()`. `dimRef` (breakouts → ref names), `rawColumns` (no
      breakout/aggregation → `fields` list, or all visible home + join columns + expressions), `filterSpec(clause,scope)`
      → `{ast, field (first non-param/metric ref), notes, source, values?/exclude?}` (values only for `=`/`!=` on a plain
      field with non-date literals) or `{error}`; order-by → `sort[]` (`metric:<name>` for `["aggregation", i]`).
  20. `twoStage(card, inner, q2)`: stage-1 output column names from the base card's result_metadata or Metabase's default
      naming (`RAW_NAME` map: count, sum, avg, … ; duplicates `_2`). Without stage-2 aggregation: stage-1 metrics, stage-2
      custom columns → metrics over stage-1 metrics (`Lower(...,'measure')`), stage-2 filters → row filter or (if it
      reads a stage-1 metric) a metric filter `{ast, field: 'metric:…'}`; stage-2 breakout without aggregation → Residue.
      With re-aggregation: stage-2 breakouts must be stage-1 breakouts; each stage-2 aggregate must be
      `GRAIN_AGG` = sum|avg|min|max|median over a stage-1 aggregate → metric with `grain:{type:'include', dimensions:
      <stage-1 dims not in stage 2>, aggregate}`; running totals → Residue.
  21. `native(card)`: table/object display → raw table of all columns; else dims = `graph.dimensions` | `pie.dimension` |
      non-numeric columns; metric columns = `graph.metrics` | `pie.metric` | `scalar.field` | numeric columns → each a
      metric `Sum of <col>` = `SUM(${Q.col})`, `interpreted` (note: SQL already aggregates), `source_language:'sql'`.
  22. **Visuals** `cardVisual(card, page, position, dc)`: title = dashcard `card.title` override | card name; id
      `v-<page>-<title>-<hash>`; spec failure → degraded gap and no visual. `DISPLAY` map (below); unknown display →
      table + cosmetic gap. `stackable.stack_type` → stacked_column / stacked_bar / `format.stacked` (area); `normalized`
      → `format.percent`. `map.type:'pin'` → map_point; `scatter.bubble` → bubble. Field wells per kind (below). Sort,
      `top_n:{n, by, field}` when limit + sort by metric + dims (else cosmetic gap "row limit isn't applied"). The question's
      filters → `filters[]` items `{id:'f-<vid>-<hash>', scope:'visual', applies_to:[vid], field, english, condition,
      control:{kind:'none'}, values?, exclude?, source_ref:'card:<id>:filter'}`; filter errors → degraded gap. Parity
      check per visual with measures. `click_behavior`: crossfilter → `cross_filter`; link/url → `url`; other link → `navigate`.
  23. **Dashboards** `dashboard(d, onDash)`: `dashcards` (24-col grid) or `ordered_cards` (pre-v47, 18-col grid); one page
      per tab (`tabs`), page name `<dash> - <tab>` when >1 tab; position rescaled to 12 columns
      (`col = min(11, floor(col*12/cols))`, `width = clamp(round(size_x*12/cols))`, height = size_y). Virtual text/heading
      cards → `kind:'text'` visuals; other virtual cards (not placeholder) → cosmetic gap. Missing card → degraded gap.
      `dc.series` (multi-series) → cosmetic gap.
  24. `dashParams(d, pages, byDc)`: for each dashboard parameter, its `parameter_mappings` (normalised by
      `normalizeClause`): `["variable", ["template-tag", x]]` / `["dimension", ["template-tag", x]]` → if the tag is a
      field filter (`type:'dimension'`) → degraded gap (SQL loads `1 = 1`, filter can't reach it); else the native
      template parameter is wired (note). `["dimension", field|expression]` → the field ref in the card's scope. Not
      wired → cosmetic gap; `temporal-unit` parameter → cosmetic gap. Control kind: `date/relative`→relative_date,
      other `date/*`→date_range, `number/between|>=|<=`→range, `*/contains|starts-with|ends-with|does-not-contain`→search,
      `isMultiSelect===false`→single_select, else multi_select; default copied (non-date, non-range) else cosmetic gap.
      Page filter `{scope:'page', applies_to: vids (or [page.id] when all visuals), field, condition:null, control,
      source_ref:'dashboard:<id>:parameter:<slug>'}`. A band of `filter_control` visuals (≤4 per row, height 2) is
      inserted at the top, other visuals shifted down.
  25. `finishRelationships()`: FK metadata (`fk_target_field_id`) between migrated tables first (left, many_to_one,
      `source_ref:'fk:<fieldId>'`), then question joins; duplicate pairs dropped (inner join on an existing left rel →
      note); second path between the same two tables → `active:false`.
  26. `summary(name, input, extract)`: `source.tool:'metabase', object_type:'dashboard'`; purpose english; open questions
      deduped; `reconcile()` when an extract is given.
- **Mapping tables:**

  | Metabase `display` | neutral `kind` |
  |---|---|
  | line, area, combo, pie, pivot, scatter, funnel, waterfall, table | same |
  | bar | column (stacked_column if stacked) |
  | row | bar (stacked_bar if stacked) |
  | scalar, smartscalar | kpi (smartscalar comparison → cosmetic gap) |
  | progress, gauge | gauge |
  | object | table |
  | map | map_filled (map_point if `map.type`='pin') |
  | boxplot | box |
  | anything else | table + cosmetic gap |

  | kind | field wells |
  |---|---|
  | kpi/gauge | `values`: first metric (more → note); no metric → table |
  | table | `values`: dims + metrics |
  | pivot | `rows`/`columns` from `pivot_table.column_split` (matched to breakouts via normalizeClause/sameClause) else rows=dims[0], columns=rest; `values`: metrics |
  | scatter/bubble | ≥2 metrics: x=m0, y=m1, detail=dims, size=m2; else x=dims[0], y=metrics, detail=rest; bubble without size → scatter |
  | pie/funnel/waterfall/box/map_* | x=dims, y=metrics (pie: first only) |
  | default (line/area/column/bar/combo/stacked) | x=dims[0], color=dims[1], y=metrics (>2 dims → note) |

- **Key symbols:** `export async function metabaseDirectToSummary(input, opts)`, `export function typeOf(c)`,
  `export function jsonFiles(p, depth=5, out=[])`; internal `class Reader`, `loadExtras`, `visualEnglish`, `reconcile`;
  constants `ENGINE, DISPLAY, KIND_EN, AGG_EN, RAW_NAME, GRAIN_AGG`.
- **Inputs → Outputs:** reads JSON files under `input`; returns `{summary, residue}`; no writes, no env vars.
- **Depends on:** internal `../metabase/vendor/metabase.mjs` (`loadMetabase`), `../metabase/vendor/pmbql-normalize.mjs`
  (`normalizeClause`, `normalizeDatasetQuery`), `../../core/neutral.mjs` (`N, Residue, render, tidy, english, pretty,
  refsIn, structureEnglish`), `./mbql.mjs`, `./native.mjs`; external `node:fs`, `node:path`, `node:crypto`.
- **Used by:** `BIM_Agents/compile/compile.mjs` (`DIRECT.metabase`, dynamic import); `BIM_Agents/compile/tests/
  frontend-metabase-direct.test.mjs` (fixtures `tests/fixtures-metabase-direct/{ata-estate, retail-hand, …}`).
  `typeOf` and `jsonFiles` exports: grep `jsonFiles|typeOf` over `BIM_Agents/compile` found no external importer.
  **Usage frequency:** every compiled "BI summary" stage of a Metabase-source run (default `--reader auto`).
- **Importance:** 90% (the only Metabase path that avoids DAX; ATA route is fallback only).
- **Dead/unused:** partially — exported `typeOf`, `jsonFiles` only used internally.
- **Warnings / bugs / edge cases:**
  - `metricDef()` when the metric has no formula returns `null` but the name is still in `metricDefs`; `structured()`
    for a metric card uses `this.metricDef(id) || this.metricDefs.get(id)` so an unresolved metric card still shows its
    placeholder metric.
  - `twoStage` re-aggregation line `if (!rest.length && a2[0] !== 'sum' && !['min','max','avg','median'].includes(a2[0]))
    throw new Residue('unexpected')` is unreachable (GRAIN_AGG already restricts ops) — dead guard.
  - Join dedup check `[...scope.joins.values()].some((x) => x.rec === rec && x.alias !== alias)` — a self-join or the
    same table under two aliases is Residue (one copy per table in the summary).
  - Card loading through loadMetabase ignores `{data:[...]}` wrappers (only extras unwrap it).
  - `filterSpec` treats strings matching `^\d{4}-\d{2}-\d{2}` as dates, so a text code starting with a date never
    gets `values` (only cosmetic: condition still exact).
  - `dashboard()` assumes `dc.row` in grid units same as Metabase (no rescale of rows).
  - `templateParam` maps `boolean` template tags to `text` params.

#### `BIM_Agents/compile/frontends/metabase-direct/mbql.mjs`
- **Purpose:** MBQL clause (legacy, or pMBQL after normalisation) → neutral AST. Exact Metabase semantics or Residue.
- **How it works:**
  - `isClause(x)` = array with string head. `class Lower(cx, mode='row'|'measure')`, `.e(x) → {a: ast, ty: type, f?}`.
    Literals: null→`N.null()` (ty text), number (integer/number), string, boolean. Aggregation ops (`AGG_OPS`) only in
    `measure` mode (else Residue "an aggregation (...) inside a row-level expression") → `aggInner`.
  - `aggInner(x, cx)`: plain aggregate inline; one with filters/window → `cx.helper(spec)` (hidden helper metric).
  - `aggSpec(x, cx, top)` / `lowerAggregation(x, cx) → {ast, filters?, window?, notes?, named}`.
  - `bucket(unit, x, notes)` / `trunc(unit, x, notes)` / `litRange(v, unit)` (half-open `[lo, hi)` of the unit
    containing a literal: date-only literal → day, with time → minute).
  - `cmp(op, a)`: date-literal vs temporal field → range semantics (with the field's unit; `-of-` units excluded);
    `= null` → IS NULL; `!=` on a field/expression adds `OR x IS NULL` (Metabase keeps empties); multi-value → IN / NOT IN.
  - `strMatch`: options object `{case-sensitive:false}` → LOWER both sides (string literal lowercased in JS);
    `does-not-contain` → `AND` of NOTs `OR x IS NULL`; several values → OR.
  - `timeInterval(a)`: `["time-interval", field, n|'current'|'last'|'next', unit, offN?, offUnit?, {include-current}?]` →
    `x >= lo AND x < hi` over `trunc(unit, CURRENT_TIMESTAMP)`.
- **MBQL → neutral mapping (row level):**

  | MBQL | neutral | type / note |
  |---|---|---|
  | `value` | operand | |
  | `field` | `cx.field` → `${Table.Col}` / derived bucket calc | |
  | `expression` | `cx.expression` → calc field ref | |
  | `segment` | `cx.segment` → segment's filter | boolean |
  | `absolute-datetime` | `CAST('…' AS DATE|TIMESTAMP)` (truncated to 10 chars when unit set and not minute) | timestamp |
  | `relative-datetime` current/0 | `CURRENT_TIMESTAMP()` | else `trunc(unit, DATEADD(unit, n, now))` |
  | `now` / `today` | `CURRENT_TIMESTAMP()` / `CURRENT_DATE()` | |
  | `+`/`-` with `["interval", n, unit]` | `DATEADD('unit', ±n, x)` | units minute…year only |
  | `+ - * /` | binary, unary minus → `N.neg` | `/` → number |
  | `= != < <= > >=`, `in`, `not-in` | see cmp (date ranges, null, IN) | boolean |
  | `between` | date literals on a temporal field → `x >= lo AND x < hi`; else `x >= a AND x <= b` | |
  | `and` / `or` / `not` | AND / OR / NOT | |
  | `is-null` / `not-null` | IS [NOT] NULL | |
  | `is-empty` / `not-empty` | text: `IS NULL OR = ''` / `IS NOT NULL AND <> ''`; else IS [NOT] NULL | |
  | `contains` / `starts-with` / `ends-with` / `does-not-contain` | `CONTAINS` / `STARTSWITH` / `ENDSWITH` | case-insens. via LOWER |
  | `time-interval` | range over truncated now | include-current, offsets |
  | `during` | `[lo, hi)` of the literal at unit | field + date literal only |
  | `inside` | lat/lon bounding box ANDs | |
  | `case` / `if` | `CASE WHEN … THEN … ELSE … END` | type = first non-null branch |
  | `concat` | `CONCAT(...)` | |
  | `substring` | `SUBSTR(s, start[, len])` | |
  | `length` | `LENGTH` | integer |
  | `round` | `ROUND(x)` | integer |
  | `text` / `float` / `date` / `datetime` | `CAST(x AS TEXT/NUMBER/DATE/TIMESTAMP)` | datetime with mode → Residue |
  | `datetime-add` / `datetime-subtract` | `DATEADD('unit', ±n, x)` | |
  | `datetime-diff` | `DATEDIFF('unit', a, b)` | note unless both dates & unit not minute/hour |
  | `get-day-of-week` | `DAYOFWEEK(d)+1` (Sunday=1, note) ; `'iso'` → `MOD(DAYOFWEEK(d)+6, 7)+1` | |
  | `temporal-extract` year/quarter/month/day/hour/minute | `YEAR`…`MINUTE` | else Residue |
  | `get-year/quarter/month/day/hour/minute` | `YEAR/QUARTER/MONTH/DAY/HOUR/MINUTE` | integer |
  | `month-name` | `CASE x WHEN 1 THEN 'January' …` | |
  | `day-name` | `CASE x WHEN 1 THEN 'Sunday' …` (note) | |
  | `quarter-name` | `'Q' || CAST(x AS TEXT)` | |
  | abs ceil floor sqrt exp power upper lower trim replace split-part coalesce | ABS CEIL FLOOR SQRT EXP POWER UPPER LOWER TRIM REPLACE SPLIT_PART COALESCE | |
  | `log` | `LOG10` | base 10 |
  | anything else | Residue `MBQL <op> (no neutral form)` | |

- **Temporal units (`bucket`)**: minute/hour → `DATE_TRUNC` (timestamp); day/month/quarter/year → `DATE_TRUNC` (date);
  week → `DATEADD('day', -DAYOFWEEK(x), DATE_TRUNC('day', x))` + `WEEK_NOTE` (Sunday start); minute-of-hour MINUTE,
  hour-of-day HOUR, day-of-month DAY, month-of-year MONTH, quarter-of-year QUARTER, day-of-week `DAYOFWEEK+1` (+note),
  day-of-year `DATEDIFF('day', DATE_TRUNC('year', x), x) + 1`; else Residue. `UNIT_LABEL` gives display names.
- **Aggregations (`aggSpec`)**:

  | MBQL | neutral |
  |---|---|
  | `count` / `count x` | `COUNT(1)` / `COUNT(val)` |
  | sum avg min max median | SUM AVG MIN MAX MEDIAN |
  | stddev / var | `STDDEV_POP` / `VAR_POP` (population) |
  | distinct | `COUNT_DISTINCT` |
  | percentile x p | `PERCENTILE(val, p)` (p must be a literal) |
  | cum-sum / cum-count | SUM / COUNT + `window:{type:'running_total', order_by:[dim0], partition_by:[rest]}` (only top level) |
  | count-where c | `COUNT(1)` + `filters:[c]` + `EMPTY_NOTE` |
  | sum-where x c | `SUM(x)` + `filters:[c]` |
  | distinct-where x c | `COUNT_DISTINCT(x)` + `filters:[c]` |
  | share c | `${metric:<hidden helper COUNT(1) where c>} / COUNT(1)` |
  | metric id | `${metric:<name>}` |
  | offset | Residue |
  | other (arithmetic over aggregates) | `Lower(cx,'measure')` |

  Operands go through `cx.value(...)` (rowValue). Constants: `WEEK_NOTE`, `DOW_NOTE`, `EMPTY_NOTE`, `UNITS`,
  `DATE_LIT` regex `^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$`, `AGG_FN`, `SAME`, `GET`.
- **Key symbols:** `export class Lower`, `export function lowerAggregation`, `export function bucket`, `export function
  trunc`, `export const isClause, UNIT_LABEL, WEEK_NOTE, EMPTY_NOTE`.
- **Depends on:** `../../core/neutral.mjs` (`N`, `Residue`).
- **Used by:** `metabase-direct/index.mjs`; `tests/frontend-metabase-direct.test.mjs` (`Lower, lowerAggregation, bucket`).
  `trunc`, `WEEK_NOTE`, `EMPTY_NOTE` exports: not imported anywhere else (grep). **Usage:** every Metabase direct run.
- **Importance:** 85% (all Metabase formula semantics live here).
- **Dead/unused:** `trunc/WEEK_NOTE/EMPTY_NOTE` exported but only used internally.
- **Warnings:** `round` is typed `integer` and drops Metabase's optional digits argument (only `a[0]` is used);
  `relative-datetime` check `a[0] === 'current' || a[0] === 0 && !a[1]` relies on operator precedence (intended);
  `inside` assumes argument order `[lat, lon, north, west, south, east]`; `get-day-of-week` iso formula assumes
  neutral DAYOFWEEK is 0=Sunday (comment in `trunc`).

#### `BIM_Agents/compile/frontends/metabase-direct/native.mjs`
- **Purpose:** expand a native SQL question's template tags the way Metabase does.
- **How it works:** `expandNative(card, env, depth=0) → {sql, template, unreadable, params, fieldFilters, notes}`;
  `env = {cards, snippets, param(tag, card) → {name}}`. Regexes: `TAG = /\{\{\s*([^}]+?)\s*\}\}/g`,
  `OPT = /\[\[([\s\S]*?)\]\]/g`. Text split into non-optional and `[[…]]` optional chunks; `fill(chunk, optional)`
  substitutes each tag via `sub(name)` returning `[sqlText|null, templateText]`:
  - `snippet: x` / `type:'snippet'` → snippet content (missing → unreadable);
  - `#12-…` / `type:'card'` → referenced **native** question expanded recursively as `( … )` (trailing `;` stripped);
    structured question → unreadable; depth > 5 → unreadable;
  - `type:'dimension'` (field filter) → `1 = 1` (+ note when it has a default), recorded in `fieldFilters`;
  - text/number/date/boolean/untyped variable → `env.param()`; SQL gets `literal(tag, default)` (numbers unquoted when
    finite, else `'…'` with `''` escaping; arrays joined `, `), template gets `${param:<Name>}`; no default → `null`;
  - other tag types → unreadable.
  A missing value in an optional chunk drops the chunk from `sql` (template keeps `[[…]]`); in a required chunk →
  unreadable "a required variable … has no default value". Output trimmed and trailing `;` removed.
- **Key symbols:** `export function expandNative`.
- **Used by:** `metabase-direct/index.mjs` (`sqlTable`), `tests/frontend-metabase-direct.test.mjs`.
- **Importance:** 60%. **Dead:** no.
- **Warnings:** a date variable default is emitted as a text literal (note). `fieldFilters` is returned but not used by
  index.mjs (index re-reads the tag via card template-tags in `dashParams`).



---
<!-- source: .reference/sections/16-compile-frontends-direct-c.md -->

## 16 Compiler direct frontends (C): sisense-direct, spotfire-direct, streamlit-direct, tableau-direct, thoughtspot-direct

### Scope

All paths relative to R = `bi-migrator_1/`. Every file below was read fully, line by line.

| path | bytes | lines | kind | status |
|---|---|---|---|---|
| `BIM_Agents/compile/frontends/sisense-direct/index.mjs` | 54397 | 730 | code | read fully |
| `BIM_Agents/compile/frontends/sisense-direct/jaql.mjs` | 27621 | 498 | code | read fully |
| `BIM_Agents/compile/frontends/sisense-direct/model.mjs` | 7415 | 102 | code | read fully |
| `BIM_Agents/compile/frontends/spotfire-direct/expr.mjs` | 10075 | 186 | code | read fully |
| `BIM_Agents/compile/frontends/spotfire-direct/index.mjs` | 42889 | 520 | code | read fully |
| `BIM_Agents/compile/frontends/spotfire-direct/lower.mjs` | 31592 | 464 | code | read fully |
| `BIM_Agents/compile/frontends/streamlit-direct/index.mjs` | 134566 | 1968 | code | read fully (in chunks) |
| `BIM_Agents/compile/frontends/streamlit-direct/lower.mjs` | 19907 | 289 | code | read fully |
| `BIM_Agents/compile/frontends/streamlit-direct/py.mjs` | 26199 | 480 | code | read fully |
| `BIM_Agents/compile/frontends/tableau-direct/calc.mjs` | 11711 | 254 | code | read fully |
| `BIM_Agents/compile/frontends/tableau-direct/index.mjs` | 38010 | 530 | code | read fully |
| `BIM_Agents/compile/frontends/tableau-direct/lower.mjs` | 47304 | 754 | code | read fully |
| `BIM_Agents/compile/frontends/tableau-direct/model.mjs` | 18431 | 294 | code | read fully |
| `BIM_Agents/compile/frontends/thoughtspot-direct/formula.mjs` | 19118 | 343 | code | read fully |
| `BIM_Agents/compile/frontends/thoughtspot-direct/index.mjs` | 74748 | 1088 | code | read fully |
| `BIM_Agents/compile/frontends/thoughtspot-direct/search.mjs` | 5723 | 109 | code | read fully |

16 files, ~570 KB. No two files are byte-identical (md5sum over all `frontends/*/*.mjs` found no duplicate hashes).
Small helpers are re-implemented (not shared) in several files: `slug(s)` and `hash(...p)` (sha1 → first 8 hex) exist in
sisense-direct/index.mjs, spotfire-direct/lower.mjs, tableau-direct/model.mjs, thoughtspot-direct/index.mjs,
streamlit-direct/index.mjs; each frontend also has its own copy of `reconcile(summary, extract)`.

### Overview

A "direct" frontend reads one BI tool's own export files and emits a neutral **bi-summary** (`summary_version: '1.0'`)
plus a `residue[]` list, without going through ATA's `<tool>-to-powerbi` converter. Each frontend exports one async
entry point with the common contract

```
<tool>DirectToSummary(input: string /*file or dir*/, opts) -> Promise<{ summary, residue }>
   opts (from compile.mjs feOpts): { sources, dataFolder, name, extract }   (+ dialect/entry/workbook where noted)
```

Invocation (outside slice) — `BIM_Agents/compile/compile.mjs`:

```
DIRECT = { tableau:{dir:'tableau-direct',fn:'tableauDirectToSummary'}, thoughtspot:{…'thoughtspotDirectToSummary'},
           streamlit:{…'streamlitDirectToSummary'}, sisense:{…'sisenseDirectToSummary'}, spotfire:{…'spotfireDirectToSummary'}, … }
hasDirect(tool) = DIRECT[tool] && exists(frontends/<dir>/index.mjs)
readSource(a, feOpts, report):
   --reader ata | no direct      -> FRONTENDS[tool] (ATA converter route)
   else import(`./frontends/${dir}/index.mjs`)[fn](path.resolve(a.app), feOpts)
        validateSummary(res.summary) (core/validate.mjs); !ok -> throw "summary checks failed: …"
        report.reader = { used:'direct' }
   catch: --reader direct -> rethrow; auto -> console.error('fallback: the direct X reader failed (…)') and ATA route,
          report.reader = { used:'ata', direct_failed: why }
feOpts = { sources: JSON(--sources), dataFolder: --data-folder, name: --name, extract: 01-read/source-extract.json }
then: summary.generated_by = {...}; resolveResidue(summary, fe.residue, {mode: --llm, …}) (core/fallback.mjs)
```

The Python side (`server/bim/pipeline/compiled.py`) spawns `node compile.mjs --from <tool> --to <target> --run <dir> …`
with no `--reader` flag, i.e. `auto`; `FRONTEND_SOURCES` includes `tb, ts, st, ss, sf` (tableau, thoughtspot, streamlit,
sisense, spotfire). Env `BIM_COMPILE` (default on) gates the whole compiled path.

Common architecture of every frontend in this slice:

```
 export files ──(ATA vendor parser, parsing only)──> tool objects ──(Reader / Lowering class in this slice)──> neutral summary
                                                                       │  expressions: tool parser -> tool AST -> N.* (core/neutral.mjs)
                                                                       │  anything with no exact neutral form -> throw Residue
                                                                       ▼
                                   summary.{tables, relationships, calculated_fields, metrics, parameters, filters, pages,
                                            interactions, parity_checks, gaps, open_questions, review_notes, data_sources}
                                   residue[] = [{ id, kind:'metric'|'calculated_field'|…, name, source_expression, reason }]
                                   reconcile(summary, extract): every 01-read extract item -> source_refs[] or a 'degraded' gap
```

Neutral AST nodes come from `core/neutral.mjs` `N` (`num,str,null,bool,ref,bin,not,neg,call,case,in,like,isnull,cast`);
`render()` turns an AST into the neutral formula string, `tidy()` strips one balanced outer paren, `english()` describes it,
`structureEnglish()` describes filters/grain/window, `refsIn()` lists refs, `pretty()` humanizes a field name.
Refs are `Table.Column` for fields and `metric:Name` for metrics, `param:Name` for parameters.

"Never approximated" is the shared rule: a construct with no exact neutral meaning throws `Residue(reason)`; the caller turns
it into an `unresolved` item (`formula: null`, `confidence: 'unresolved'`), a `gaps[]` entry (severity `degraded`), and a
`residue[]` record that `core/fallback.mjs` `resolveResidue` can hand to an LLM lane (`--llm claude`).
Confidence values used: `exact`, `interpreted` (semantics differ in a noted way; `notes` filled), `unresolved`.

### File-by-file

---------------------------------------------------------------------------------------------------------------------
#### SISENSE-DIRECT
---------------------------------------------------------------------------------------------------------------------

#### `BIM_Agents/compile/frontends/sisense-direct/index.mjs`

- **Purpose:** Sisense data-model exports (ElastiCube / live model, `.smodel` / `/api/v2/datamodel-exports/schema`) +
  dashboard exports (`.dash` / JSON with widget JAQL) → neutral bi-summary. Entry point and `Reader` class.
- **Accepted input:** `input` = file or directory. `EXPORT = /\.(json|dash|smodel)$/i`. `exportInputs(input)`: a file →
  `[input]`; a dir holding at least one matching file → `[input]`; else walks recursively and returns every dir containing a
  matching file; none → throws `sisense: no export files (/\.(json|dash|smodel)$/i) under <input>`. Then
  `loadSisense(paths)` (outside slice, `frontends/sisense/vendor/sisense.mjs`) JSON-parses each file (arrays flattened,
  unparsable files skipped); an object with `datasets` and `relations !== undefined` is a **model**, one with `widgets` or
  `layout.columns` is a **dashboard** → `{ models: [], dashboards: [] }`.
- **Entry:** `export async function sisenseDirectToSummary(input, { sources = {}, dialect, name: forcedName, extract } = {})`
  → `new Reader(data, {sources, dialect}).build()`; name = `forcedName || dashboards[0].title || models[0].title ||
  'Sisense Migration'`; returns `r.summary(name, absInput, extract)` = `{ summary, residue }`. `dialect` is stored on the
  Reader but **never used** (grep: only the constructor assignment).
- **Constants:**
  - `CHART` widget type/subtype → kind: `indicator/numeric|indicator/ticker→kpi`, `indicator/gauge→gauge`,
    `chart/column→column`, `chart/bar→bar`, `chart/line→line`, `chart/area→area`, `chart/pie→pie`, `chart/funnel→funnel`,
    `chart/scatter→scatter`, `chart/waterfall→waterfall`, `chart/boxplot→box`, `pivot|pivot2→pivot`,
    `tablewidget|tablewidgetagg→table`, `treemap|sunburst→treemap`, `map/area→map_filled`, `map/scatter→map_point`,
    `chart/polar→column`, `histogramwidget→histogram`, `richtexteditor→text`. For `w.type==='indicator'` the lookup key is the
    subtype.
  - `KIND_EN` kind → English label (used by `visualEnglish`).
  - Panels: `DIM_PANELS=['categories','x-axis','rows','geo','branches','items','group by','Category','point']`,
    `SERIES_PANELS=['break by','color','break by / color','columns']`,
    `VALUE_PANELS=['values','value','y-axis','size','secondary','min','max','measures']` (+ `'filters'` known).
  - `LEVEL` JAQL date level → `[label, type, astFn]`: `years→['Years','integer',YEAR(x)]`,
    `quarters→DATE_TRUNC('quarter',x)`, `months→DATE_TRUNC('month',x)`, `weeks→DATE_TRUNC('week',x)`,
    `days→DATE_TRUNC('day',x)` (type `date`), `hours→DATE_TRUNC('hour',x)` (type `timestamp`).
  - `AGG_LABEL` neutral agg → Sisense agg word (`COUNT_DISTINCT:'count'`, `COUNT:'dupcount'`, …). Re-exported with `AGG`
    (`export { AGG, AGG_LABEL }`); grep found **no consumer** of either re-export outside this file.
- **`class Reader`** (exported). State: `gaps, notes, residue, openQuestions, tables, calcFields, metrics, relationships,
  filters, pages, parity, dataSources, dsKey(Map), recs (table records), byOid (col oid → {rec,col}), metricNames,
  metricKey (dedupe key → name), buckets (date-bucket key → ref), tableNames, guessed (WeakSet of inferred-type cols)`.
  - `gap(item, text, severity='degraded', suggestion)` dedupes on (item, text). `note(t)` dedupes review notes.
  - `build()`: `model(m)` per model → gap `model` if none ("No ElastiCube / live data model…") → `relations(m)` per model →
    `customColumns(rec)` per table → `dashboard(d)` per dashboard (gap `report` cosmetic if none) → `finalizeTable(rec)`.
  - `uniqueTable(label)` appends ` (2)`, ` (3)` … case-insensitively.
  - `model(m)`: for each `m.datasets[].schema.tables[]`: record `{ sname, name, model: m.title||m.oid||'model',
    modelType: lower(ds.type||m.type), provider: lower(conn.provider), conn, table, columns, cols(Map lc name→col), custom[],
    schema (t.schemaName|ds.schemaName|params.Schema|schema, 'null' strings ignored), database (params.Database|database|ds.database),
    physTable: (t.id||sname) minus .csv/.xls/.xlsx, file: (FILE_PROVIDERS ⇒ params.files[0]|params.Server|`${sname}.csv`),
    sqlTable: t.type==='custom' || !!t.expression }`. Columns with `isCustom` or `expression` go to `rec.custom`; others →
    `addColumn` with `TYPE[c.type]` (model.mjs codes) else `timestamp` if the name matches `/date|time/i` else `text`; records
    `byOid`. Then `place(rec)`.
  - `addColumn(rec, {name, physical, type, hidden, english})`: role = `key` if name matches `/(^|\s|_)id$|key$/i`, else
    `date` for date/timestamp, `measure_base` for number, else `dimension` (note: `integer` → `dimension`).
  - `place(rec)` — where a table is read from. `pick = sources[sname] || sources[provider] || sources['*']`.
    1. Custom SQL table: live model with SQL → `physical={sql}` + note "Custom table … of a live model: its SQL is read as
       the warehouse's own SQL"; ElastiCube custom table → `physical={table: physTable}` + degraded gap "custom ElastiCube
       table … Rebuild it as a warehouse view named …".
    2. File provider (csv/excel/json): `pick.folder` → data source `{class:'textscan', filename: folder}` and
       `physical.load=[{kind:'file', data_source, relation:{kind:'table', table: basename(file)}}]`; `pick` with a
       non-textscan class → warehouse table `[dbname.schema.]physTable` + gap "Land the file there first"; no pick → gap
       "no warehouse or folder is given … pass sources { "*": { "folder": "<dir>" } }".
    3. Database: `cls = pick.class || PROVIDER[provider sans non-letters] || PROVIDER[provider]`; none → gap
       `connection:<provider>` "has no known warehouse type: pass sources for it". Else data source
       `{...pick, class, server: pick.server|params.Server|server|host, warehouse, dbname}` keyed `*`/sname or
       `${provider}:${server}:${dbname}`; missing server → `open_questions` "Which server should the Sisense connection for … use?".
  - `dataSource(conn, key, label)` → id `ds-<n>`; entry `{id, type: class, host, database, schema, warehouse, english,
    connection: {class, server, warehouse, dbname, filename, httpPath, port}}` (secrets never copied).
  - `relations(m)`: each relation = group of equal columns (`r.columns[].column` = oid). <2 resolvable cols or one table →
    gap `relation:<oid|hash>`. Else `one = oneSide(cols)` (model.mjs); every other column → relationship
    `{from:'Many.col', to:'One.col', cardinality:'many_to_one', join:'left', active, english, source_ref}`; `active=false`
    when a relationship between the same table pair already exists; both columns get role `key`. Adds a review note that
    direction is inferred.
  - `pickHome(tables)`: the table that reaches every other via active many→one relationships (DFS `reaches`), else null.
  - `customColumns(rec)`: each custom column → `lowerCustomColumn(src, {ref: name→this.modelRef(rec,name)})` →
    `calcField` (language `'elasticube sql'`, confidence `interpreted` if notes) ; `Residue` → `unresolvedField`.
  - `modelRef(rec, name)`: own column or own formula calc field; `Table.Column` of the same table ok; another table's →
    Residue "it reads X from another table (ElastiCube custom columns can look up other tables; the summary's row-level fields
    can't)"; else Residue "[x] isn't a column of …".
  - `dim(j, dsTitle)`: parses `j.dim` `/^\[([^.\]]+)\.([^\]]+)\]$/` (or `j.table`/`j.column`), strips ` (Calendar)` /
    ` (Fiscal)` suffix. Finds record (same model title preferred). **Unknown table** → creates an `inferred` record (data source
    from `sources[t]||sources['*']` if it has a class and no folder) + degraded gap "used by the dashboards but isn't in an
    exported data model". Unknown column: calc field of that name; for inferred tables `addColumn` with
    `JAQL_TYPE[j.datatype]` (guessed → WeakSet); otherwise Residue "column … isn't in the data model". A guessed column used with
    `sum/avg/average/median/stdev/stdevp/var/varp` becomes `number`/`measure_base`. Returns
    `{ref, type, raw, rawType, table, name}`; with a `level` on a date column → `ref = bucketField(...)`, `type = LEVEL[level][1]`,
    `level`; unknown level → Residue.
  - `bucketField(table, col, level)`: memoised calc field `"<col> (<Label>)"`, language `jaql`, formats
    `months:'mmm yyyy'`, `quarters:'yyyy "Q"q'`, `days:'yyyy-mm-dd'`; weeks get confidence `interpreted` + note
    "weeks start on Monday in the summary; Sisense starts them on the server's week start (Sunday by default)".
  - `calcField(table, {...})` → id `cf-<slug(table)>-<slug(name)>-<hash(table,name)>`, `formula = tidy(render(ast))` or given,
    `english` default `"<Pretty>: <english(ast)>, per <table> row."`. `uniqueField` dedupes against columns and calc fields.
  - `unresolvedField(...)`: calc field with `formula:null`, `confidence:'unresolved'`, `residue.push({id, kind:'calculated_field',
    name, table, source_expression, reason})`, degraded gap "Fill the formula by hand or let the fallback lane propose one."
  - `metric(title, spec, {source, sourceRef, hidden, format})`: dedupe key = `lower(title)|JSON([formula, filters, grain,
    window, time_intelligence])` (same title+logic → same metric). Name via `uniqueMetric` (` (2)` …), default title =
    capitalised `english(ast)`. Item `{id:'m-<slug>-<hash(name,logic)>', name, english (+ window/structure/TI phrases),
    formula, home_table: metricHome(spec), format?, filters?, grain?, window?, time_intelligence?, confidence (interpreted when
    notes), source_expression, source_language:'jaql', source_ref, hidden?, notes?}`.
  - `metricHome(spec)`: tables of refs (non `metric:`), grain dims, window order_by; if none, home tables of referenced
    metrics; `pickHome(tables) || tables[0] || recs[0].name`.
  - `unresolvedMetric(title, source, reason, sourceRef)` → `formula:null`, `confidence:'unresolved'`, residue `kind:'metric'`,
    degraded gap "…the target gets a named placeholder until then."
  - `measure(j, {dsTitle, axis, where, sourceRef})` → `'metric:Name'`. ctx for jaql.mjs: `dim`, `axis`, `helper(spec, text)` =
    hidden helper metric `"<title> (part k)"`. Source text = `j.formula` or `AGG(dim)`. On Residue, helper metrics created
    for this formula are **rolled back** (splice from mark, delete names and keys) and an unresolved metric is created.
    Format from `fmt(j.format.mask)`.
  - `layout(d)`: Sisense `layout.columns[].cells[].subcells[].elements[]` (widths in %) → 12-column grid:
    `col = min(11, round(x*12/100))`, `width = clamp(round(sw*12/100))`, `row = round(y/40)`, `height = max(2,
    round((el.height||300)/40))`.
  - `dashboard(d)`: page `{id:'p-<slug>-<hash(oid|_id|title)>', name, english, visuals, source_ref}`; widgets without a layout
    position stack below at full width (height 8). Filter controls (`dashboardFilters` with `control:true`) → visuals of kind
    `filter_control` placed in a band on top (≤4 per row, height 2; other visuals pushed down by the band height).
    Dashboard filters apply to all non-text, non-control visuals; if some visual set `ignoresDashboardFilters`, the filter's
    `applies_to` becomes the list of **visual ids** (instead of `[page.id]`); its condition is appended to parity checks of
    applicable visuals. Page english: `desc` + count + first 6 titles. Pushed to `pages`.
  - `dashboardFilters(d, page, dsTitle)`: each `d.filters[]` (`f.jaql` or cascading `f.levels[]`); `disabled` → note, skipped.
    Per level: id `f-<page>-<slug(label)>-<hash>`; `dim()` Residue → gap; `j.agg||j.formula` → gap "filters an aggregated value".
    `lowerFilter` → `control.kind`: `relative_date` (relative) / `date_range` (date or level) / `range` (number/integer) /
    `multi_select`. Results: residue → control without selection (gap); `rank` → gap "a ranking filter over the whole page
    has no neutral form"; `all` → "nothing selected"; cond → `condition`, `values`, `exclude` (for NOT IN / `<>` string),
    `control.default` = values / range / relative. Entry `{id, scope:'page', applies_to:[page.id], field, english,
    condition, control, source_ref}`.
  - `widget(w, page, {...})`: visual id `v-<slug(page.id)>-<slug(oid|title)>-<hash>`. `richtexteditor` → `kind:'text'`,
    HTML stripped to text. Unknown type → kind `table` + gap ("BloX" called "a custom HTML card"); sunburst/polar →
    cosmetic gaps. Subtype tweaks: `stacked` → `stacked_column`/`stacked_bar`, area stacked → `format.stacked`,
    `donut|ring` → `donut`, `/100/` → `format.percent`. Panels map (disabled items or items without jaql dropped); unknown
    panel names with items → cosmetic gap. Dimension items bound via `bindDim` (also: item filters via `widgetFilter`, item
    `sort` asc/desc → `sort`). `axis = {dims, date:{raw, level||'days'}}` passed to measures for windows/periods.
    Field mapping per kind:
      - `kpi/gauge`: `values=[first value]`, others + `secondary` → `tooltip` (note); `min`/`max` panels with a constant
        formula (`/^-?\d+(\.\d+)?$/` and no context) → `format.axis = {min,max}`, else → tooltip metric.
      - `table`: `columns,rows,values` (fallback: every panel but `filters`).
      - `pivot`: `rows`, `columns`, `values`.
      - `scatter`: `x`=x-axis[0], `y`=y-axis[0], `size` (→ kind `bubble`), `detail`=point/categories, `color`=break by.
      - `map_filled`: `x`=geo/categories, `y`=value/values/color[0]; `map_point`: `x`, `size`.
      - default: `x` = dimension refs of categories/x-axis/rows/branches/items/group by/Category; `y` = metric refs among
        those + values/value/y-axis/size; `color` = break by/color.
    Widget `filters` panel: aggregated → degraded gap "isn't applied"; else `widgetFilter`. Empty fields → gap, visual
    dropped. Top-N → `v.top_n = {n, by:'metric:…', field}` and a sort on it (bottom → asc + note). `sort` omitted on kpi/gauge.
    `w.options.dashboardFiltersMode === 'none'` with conditional page filters → `ignoresDashboardFilters` + cosmetic gap;
    `metadata.ignore.dimensions` (not `all`) → degraded gap. Parity check per visual: first metric with a formula,
    `by` = non-tooltip dims, `filters` = own filter conditions.
  - `widgetFilter(j, b, {...})`: `lowerFilter`; Residue → gap; `all` → nothing; `rank` → `measure(r.by)` as ranking metric
    (unresolved → gap, not applied) then `setTop`; else visual filter `{scope:'visual', applies_to:[vid], control:{kind:
    relative?'relative_date':'none'}, values?, exclude?}`.
  - `finalizeTable(rec)`: table `{id:'t-<slug>-<hash(model,name)>', name, english, columns, physical, source_ref:'model.sname'}`;
    with a data source adds `data_source` and `physical.load=[{kind:'warehouse', data_source, relation: sql? {kind:'sql',sql}
    : {kind:'table', database?, schema?, table}}]`. No columns → hidden placeholder column `Row` (physical_name `'1'`) + cosmetic gap.
  - `summary(name, input, extract)`: `{summary_version:'1.0', source:{tool:'sisense', object_type:'dashboard', object_name,
    extract: input}, purpose:{english, audience:''}, data_sources, tables, relationships, calculated_fields, metrics,
    parameters:[], filters, pages, interactions: pages? [{kind:'cross_filter', from:'*', english}] : [], security:[],
    parity_checks, gaps, open_questions (deduped), review_notes}`; `reconcile(s, extract)` if given.
- **Helpers:** `fmt(mask)` (percent → `0.00%`; currency `pre|post` symbol + `#,##0.00`; decimals → `#,##0.0…`; `auto` → none),
  `visualEnglish(kind, fields)`, `reconcile(s, ex)` (see Flows; same algorithm in every direct frontend).
- **Inputs → Outputs:** files on disk (read-only) → `{summary, residue}`. No env vars, no stdout.
- **Depends on:** `node:fs`, `node:path`, `node:crypto`; `../sisense/vendor/sisense.mjs` (`loadSisense`);
  `../../core/neutral.mjs`; `./jaql.mjs`; `./model.mjs`.
- **Used by:** `compile.mjs` `DIRECT.sisense` (dynamic import); `tests/frontend-sisense-direct.test.mjs`. Usage: every
  compile run with `--from sisense` (server tool id `ss`) unless `--reader ata`.
- **Importance:** 85% (the only Sisense → summary path used by default; ATA route is fallback).
- **Dead/unused:** partially — `export { AGG, AGG_LABEL }` and `exportInputs`/`Reader` exports have no outside importer
  (grep `AGG_LABEL`, `exportInputs` over `BIM_Agents`); `dialect` option unused.
- **Warnings / bugs / edge cases:**
  - `addColumn` role: `integer` columns become `dimension`, only `number` becomes `measure_base`.
  - `relations()` marks the second relationship between the same pair inactive but `pickHome` follows only active ones.
  - Dashboard filter `applies_to` switches from `[page.id]` to visual ids only when some visual ignores dashboard filters.
  - Ranking metric for a top-N filter is created even if the visual is later dropped for empty fields.
  - `layout()`: elements in a subcell share x; `h` uses max height per subcell, not per cell sum (inferred: assumes one row of subcells).

#### `BIM_Agents/compile/frontends/sisense-direct/jaql.mjs`

- **Purpose:** JAQL widget items, formulas and filters → neutral AST + structured metric fields.
- **API:** `lowerMeasure(j, ctx) -> { ast, filters?, grain?, window?, time_intelligence?, notes[] }`;
  `lowerFilter(b, f, level, notes=[]) -> {cond, values?, range?, relative?} | {all:true} | {rank:{n,by,end}}` (throws Residue);
  `parseFormula(text) -> {ast, tuples}`; `fnText(n)` (AST → approx Sisense text); consts `AGG`, `LEVEL_UNIT`.
  ctx = `{ dim(jaql) -> binding, helper(spec, text) -> metricName, axis: {dims[], date:{raw, level}|null} }`.
- **Parsing:** `parseFormula` first rewrites **measured-value tuples** `([Total], [Filter dim], ALL([X]))` into synthetic
  refs `[__mv1]`, … (`findTuple`: a `(` not preceded by an identifier char, whose first top-level part is a single `[ref]` and
  that has >1 parts; `matchParen` / `splitTop` respect quotes and `[..]`). Then `parseSql(src, {refs:[/^\[([^\]]+)\]/]})`
  from `../sisense/vendor/powerbi/sqlexpr.mjs` (ATA's parser, parsing only). Parse failure → Residue "the formula doesn't parse (…)".
- **Item aggregation map `AGG`** (widget `agg` → neutral):

  | Sisense agg | neutral |
  |---|---|
  | sum | SUM |
  | avg, average | AVG |
  | min / max | MIN / MAX |
  | **count, countdistinct** | **COUNT_DISTINCT** (Sisense COUNT is distinct) |
  | countduplicates, dupcount | COUNT (row count) |
  | median | MEDIAN |
  | stdev / stdevp | STDDEV / STDDEV_POP |
  | var / varp | VARIANCE / VAR_POP |

  Formula aggregates `FAGG`: `SUM, AVG, MIN, MAX, MEDIAN, COUNT→COUNT_DISTINCT, DUPCOUNT→COUNT, STDEV→STDDEV,
  STDEVP→STDDEV_POP, VAR→VARIANCE, VARP→VAR_POP`.
  Scalar `SCALAR`: `ABS, ROUND (1-arg → ROUND(x,0)), CEILING→CEIL, FLOOR, SQRT, EXP, LN, LOG10, POWER, MOD, SIGN`;
  `IF(c,a,b)` → `CASE WHEN` (≠3 args Residue); `ISNULL(x)` → `isnull`; `LOG(x)` → `LN`; `PERCENTILE(expr, num)` →
  `PERCENTILE(row, num)`. Operators `+ - * / = <> < <= > >= AND OR` pass through; `%` → `MOD`; others Residue.
- **`plainItem(j)`**: `AGG[agg]` (none → Residue "aggregation X has no neutral form" / "has no aggregation"); non-COUNT/
  COUNT_DISTINCT/MIN/MAX of a non-numeric column → Residue; item filter → metric `filters:[cond]`; rank filter → Residue.
- **`class Lower`** (formula):
  - `top(n)`: structured call → `structured`; 2-arg SUM/AVG/MIN/MAX → `multiPass`; a tuple ref → `tuple`; a context item
    that is a plain agg / formula → its spec; else `{ast: agg(n)}`.
  - `isStructured(fn)`: `STRUCT = RSUM RAVG RANK CONTRIBUTION PREV NEXT PASTPERIOD DIFFPASTPERIOD GROWTH GROWTHPASTPERIOD
    GROWTHRATE`, `PAST{YEAR,QUARTER,MONTH,WEEK,DAY}`, `(DIFF|GROWTH)PAST<unit>`, `[YQMW]TD(SUM|AVG)`.
  - `asNode(spec, text)`: plain spec → inlined AST; structured → `N.ref('metric:'+ctx.helper(spec,text))` (hidden helper metric).
  - `agg(n)` (aggregate level) vs `row(n)` (inside an aggregate): refs at agg level must be context items with agg/formula
    (bare column → Residue "is a column used outside an aggregation"); at row level must be plain dimension (aggregated →
    Residue "aggregated inside another aggregation"; filtered → Residue). `FAGG`/structured inside an aggregation → Residue.
  - `multiPass(n)`: `SUM([Dim], expr)` → inner spec + `grain:{type:'include', dimensions:[Dim ref], aggregate:'sum'|'avg'|…}`;
    inner with own grain/window/TI → Residue.
  - `tuple(t)`: measured value `([M], [F1], ALL([F2]))` → base metric spec + `filters` (each Fk's own JAQL filter via
    `lowerFilter`; no filter → Residue; ranking → Residue) + `ALL([F])` → `grain:{type:'view', ignore_filters_on:[raw]}`.
  - `structured(n)` — Sisense function → neutral structure:

  | Sisense | neutral |
  |---|---|
  | `RSUM(x)` | `window:{type:'running_total', order_by: axis dims, partition_by:[]}` (reset arg → Residue) |
  | `CONTRIBUTION(x)` | `window:{type:'percent_of_total', partition_by:[]}` |
  | `RANK(x[, 'ASC'|'DESC'[, '1224'|'1223'[, groups…]]])` | `window:{type:'rank'|'dense_rank', order_by: axis dims minus groups, partition_by: groups, direction}`; default DESC + note; other rank types (`1234`, `1334`) → Residue |
  | `PREV(x[,k])`, `PASTPERIOD(x)` | `time_intelligence` at the axis date level: year & k=1 → `{type:'prior_year', date}`; else `{type:'prior_period', unit, n:k, date}` |
  | `PASTYEAR/QUARTER/MONTH/WEEK/DAY(x)` | `prior_year` / `prior_period{unit, n:1}` |
  | `DIFFPAST<unit>(x)`, `DIFFPASTPERIOD(x)` | `x - [metric:helper prior]` |
  | `GROWTHPAST<unit>(x)`, `GROWTHPASTPERIOD(x)`, `GROWTH(x)` | `(x - prior) / prior` |
  | `YTDSUM / QTDSUM / MTDSUM(x)` | `time_intelligence:{type:'ytd'|'qtd'|'mtd', date: axis raw date}`; only when inner is SUM or COUNT, else Residue |
  | `WTDSUM`, `*TDAVG`, `NEXT`, `RAVG`, `GROWTHRATE` | Residue |

    Window/period functions need the widget axis: `axisDims` (Residue "needs the widget to be split by a dimension") and
    `axisDate` (Residue "needs a date on the widget's axis"); `priorSpec` needs `LEVEL_UNIT[level]` (`years|quarters|months|
    weeks|days`).
- **`lowerFilter(b, f, level, notes)`** — JAQL filter object → condition (x = `N.ref(b.ref)`):
  - falsy / `all` / `turnedOff` / only ignorable keys (`IGNORE_KEYS = explicit multiSelection userMultiSelection custom
    isAdvanced rankingMessage datatype isCascading disabled locked`) → `{all:true}`.
  - `top`/`bottom` (`{top:{count,by}}` or flat `{top:N, by}`) → `{rank:{n,by,end}}`; bad → Residue.
  - `and` / `or` arrays → folded `AND`/`OR`; `exclude` → negation (`IN` → `NOT IN`, `=` → `<>`, else `NOT`).
  - `members` → `x = v` / `x IN (…)` with typed literals (`values` kept); empty → all.
  - `last` / `next` `{count, offset}` with `level` (default days) → `x >= DATEADD(unit, first, DATE_TRUNC(unit,
    CURRENT_DATE())) AND x < DATEADD(unit, last+1, …)` on the **raw** date column; `relative:{unit, first, last}`; notes
    (always "confirm with parity"; weeks Monday-start note).
  - comparisons `from >=`, `to <=`, `fromNotEqual >`, `toNotEqual <`, `equals =`, `doesntEqual <>` (ANDed; `range:{min:from,
    max:to}`); text `contains/doesntContain` → `CONTAINS(LOWER(x), 'lc')`, `startsWith…` → `STARTSWITH`, `endsWith…` →
    `ENDSWITH` (negated with `NOT`), only on text columns, note "ignore case"; unknown keys → Residue.
  - `literal(b, v)`: year level integer → year number; date/timestamp → `CAST('yyyy-mm-dd' AS DATE)` or `CAST('… hh:mm:ss' AS
    TIMESTAMP)` (time on a date column → Residue); numbers; booleans `true|false`; else string.
- **Used by:** `sisense-direct/index.mjs`; `tests/frontend-sisense-direct.test.mjs` (`lowerMeasure, lowerFilter, parseFormula`).
- **Importance:** 80% (all Sisense metric/filter semantics).
- **Dead/unused:** `fnText` and `LEVEL_UNIT` exported but used only inside this file (grep).
- **Warnings / bugs:**
  - **BUG (line 436):** the "members aren't numbers" check uses `/^-?d+(.d+)?$/` — the backslashes are missing, so `d`
    matches the letter d. Any string member such as `"5"` on a numeric column is treated as not-a-number: the filter becomes
    `CAST(x AS TEXT) IN ('5', …)` with a review note claiming "no row matches them". Numeric members given as JSON numbers are
    unaffected. Intended regex: `/^-?\d+(\.\d+)?$/` (as used in `literal()`).
  - `GROWTH(x)` is treated as growth over the prior period at the axis date level (same as GROWTHPASTPERIOD).
  - RANK `order_by` is the widget's axis dims, not the ranked value — consumers must interpret `window.type rank` as "rank of
    ast across order_by" (inferred from neutral window semantics).
  - `YTDSUM` is allowed for COUNT (row count) as additive; COUNT_DISTINCT is refused (correct).

#### `BIM_Agents/compile/frontends/sisense-direct/model.mjs`

- **Purpose:** model-level constants, the "one side" heuristic for relations, and ElastiCube SQL custom columns → neutral.
- **Exports:** `TYPE` (Sisense column type codes: `18 text, 8/11 integer, 5/6/7 number, 4 timestamp, 31 date, 3 boolean`),
  `JAQL_TYPE` (`numeric→number, datetime→timestamp, text→text`), `PROVIDER` (`snowflake, postgresql|postgres→postgres,
  redshift, sqlserver|mssql→sqlserver, mysql, bigquery|googlebigquery→bigquery, databricks, oracle`), `FILE_PROVIDERS =
  {csv, excel, json}`, `lowerCustomColumn(text, ctx)`, `oneSide(cols)`.
- **`lowerCustomColumn`**: rewrites `[T].[C]` → `[T.C]`, parses with `parseSql`, lowers with `Lower.e`:
  literals, `ref` (via `ctx.ref`), bare identifier → Residue, unary NOT/neg, binary `+ - * / = <> < <= > >= AND OR ||`,
  `%` → `MOD`, `isnull`, `in`, `between` → `>= AND <=` (NOT if negated), `LIKE` (ILIKE → Residue), `CASE`, `CAST` to
  `VARCHAR/TEXT/STRING→TEXT, INT/INTEGER/BIGINT→INTEGER, FLOAT/DOUBLE/DECIMAL/NUMERIC→NUMBER, DATE, DATETIME/TIMESTAMP→TIMESTAMP,
  BOOLEAN`. Function table:

  | ElastiCube | neutral |
  |---|---|
  | SUM AVG MIN MAX COUNT | Residue (aggregate in a custom column) |
  | ABS ROUND(1-arg→ROUND(x,0)) CEILING/CEIL→CEIL FLOOR SQRT POWER MOD EXP LN LOG10 SIGN | same |
  | LOWER/LCASE→LOWER, UPPER/UCASE→UPPER, TRIM, LEFT, RIGHT, LENGTH/LEN→LENGTH, REPLACE | same |
  | GETYEAR/YEAR→YEAR, GETMONTH/MONTH→MONTH, GETDAY/DAY→DAY, GETHOUR→HOUR, GETMINUTE→MINUTE | same |
  | COALESCE, NULLIF | same |
  | TOSTRING/TOTEXT→CAST TEXT, TOINT/TOINTEGER→INTEGER, TODOUBLE/TONUMBER→NUMBER | `cast` |
  | CONCAT(a,b,…) | `a || b || …` (1 arg Residue) |
  | SUBSTRING/SUBSTR/MID (3 args) | SUBSTR |
  | IF / IIF (3 args) | CASE WHEN |
  | IFNULL(a,b), ISNULL(a,b) | COALESCE |
  | ISNULL(a) | `isnull` |
  | ADDYEARS/ADDMONTHS/ADDDAYS/ADDHOURS/ADDMINUTES/ADDSECONDS(d, n) | `DATEADD('unit', n, d)` |
  | YEARDIFF/QUARTERDIFF/MONTHDIFF/DAYDIFF/HOURDIFF/MINUTEDIFF/SECONDDIFF(a, b) | `DATEDIFF('unit', b, a)` + note (boundaries vs whole units → confidence interpreted) |
  | NOW/GETDATE (0 args), CURRENT_TIMESTAMP | CURRENT_TIMESTAMP |
  | TODAY, CURRENT_DATE | CURRENT_DATE |
  | anything else | Residue "X() has no neutral form" |
- **`oneSide(cols)`**: sort by (a) key-ish name `/(^|\s|_)id$|key$/i` AND table column count ≤ max(3, smallest table's
  column count) first; (b) non-fact table name (`/(fact|sales|orders?|commerce|transactions?|events?|lines?)/i` last);
  (c) fewer columns. First = "one" side.
- **Used by:** `sisense-direct/index.mjs` only (grep). **Importance:** 45%. **Dead/unused:** no.
- **Warnings:** heuristic direction; `ADDxxx` arg order assumes `(date, n)`; `IFNULL || ISNULL&&2` precedence is as intended.



---

# PART D — Full folder tree (generated 2026-12-15; fixtures/samples lists truncated)

```text
bi-migrator_1/
├── .reference/   [generated/vendor — excluded]
├── BIM_Agents/
│   ├── _tools/
│   │   ├── build_export.py
│   │   ├── gen_docs.py
│   │   └── smoke-test.mjs
│   ├── agents/
│   │   ├── bi-migration-orchestrator.md
│   │   ├── bi-read-handoff.md
│   │   ├── bi-summarizer-agent.md
│   │   └── bi-write-handoff.md
│   ├── bi-summarizer/
│   │   ├── examples/
│   │   │   └── sales-overview.bi-summary.json
│   │   ├── refs/
│   │   │   └── source-constructs.md
│   │   ├── templates/
│   │   │   └── bi-summary.template.md
│   │   └── SKILL.md
│   ├── common/
│   │   ├── scripts/
│   │   │   ├── lib/
│   │   │   │   ├── node_gates.py
│   │   │   │   └── node_gates.rb
│   │   │   ├── assert-doctor-ran.py
│   │   │   ├── assert-doctor-ran.rb
│   │   │   ├── assert-gaps-reviewed.py
│   │   │   ├── assert-gaps-reviewed.rb
│   │   │   ├── assert-outputs.py
│   │   │   ├── assert-outputs.rb
│   │   │   ├── assert-parity.py
│   │   │   ├── assert-parity.rb
│   │   │   ├── doctor.py
│   │   │   └── doctor.rb
│   │   ├── MANIFEST.json
│   │   └── README.md
│   ├── compile/
│   │   ├── backends/
│   │   │   ├── omni/
│   │   │   │   ├── vendor/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   ├── calctable.mjs
│   │   │   │   │   │   ├── daxfmt.mjs
│   │   │   │   │   │   ├── daxparse.mjs
│   │   │   │   │   │   └── mparse.mjs
│   │   │   │   │   └── omni-model.mjs
│   │   │   │   ├── build.mjs
│   │   │   │   └── sql.mjs
│   │   │   ├── powerbi/
│   │   │   │   └── build.mjs
│   │   │   ├── quicksight/
│   │   │   │   ├── vendor/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   └── daxfmt.mjs
│   │   │   │   │   └── quicksight/
│   │   │   │   │       ├── qsdeploy.mjs
│   │   │   │   │       └── qskit.mjs
│   │   │   │   └── build.mjs
│   │   │   ├── streamlit/
│   │   │   │   ├── vendor/
│   │   │   │   │   └── ata-convert.mjs
│   │   │   │   ├── build.mjs
│   │   │   │   └── sql.mjs
│   │   │   └── tableau/
│   │   │       ├── vendor/
│   │   │       │   ├── powerbi/
│   │   │       │   │   ├── calctable.mjs
│   │   │       │   │   ├── daxfmt.mjs
│   │   │       │   │   ├── daxparse.mjs
│   │   │       │   │   └── mparse.mjs
│   │   │       │   ├── calc.mjs
│   │   │       │   ├── sheets.mjs
│   │   │       │   ├── tds.mjs
│   │   │       │   └── xmlw.mjs
│   │   │       ├── build.mjs
│   │   │       └── formula.mjs
│   │   ├── core/
│   │   │   ├── daxlower.mjs
│   │   │   ├── extract.mjs
│   │   │   ├── fallback.mjs
│   │   │   ├── neutral.mjs
│   │   │   ├── pbimodel.mjs
│   │   │   ├── render.mjs
│   │   │   ├── sqlparams.mjs
│   │   │   └── validate.mjs
│   │   ├── frontends/
│   │   │   ├── ata/
│   │   │   │   └── runner.mjs
│   │   │   ├── cognos-direct/
│   │   │   │   ├── core.mjs
│   │   │   │   ├── expr.mjs
│   │   │   │   ├── index.mjs
│   │   │   │   ├── lower.mjs
│   │   │   │   ├── model.mjs
│   │   │   │   ├── report.mjs
│   │   │   │   ├── xml.mjs
│   │   │   │   └── zip.mjs
│   │   │   ├── domo/
│   │   │   │   ├── vendor/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   ├── args.mjs
│   │   │   │   │   │   ├── daxeval.mjs
│   │   │   │   │   │   ├── daxfmt.mjs
│   │   │   │   │   │   ├── daxparse.mjs
│   │   │   │   │   │   ├── fabric.mjs
│   │   │   │   │   │   ├── kit.mjs
│   │   │   │   │   │   ├── mquery.mjs
│   │   │   │   │   │   ├── parity.mjs
│   │   │   │   │   │   ├── pbip.mjs
│   │   │   │   │   │   ├── sqlexpr.mjs
│   │   │   │   │   │   ├── sqlreport.mjs
│   │   │   │   │   │   └── yaml.mjs
│   │   │   │   │   ├── domo-api.mjs
│   │   │   │   │   └── domo.mjs
│   │   │   │   └── index.mjs
│   │   │   ├── domo-direct/
│   │   │   │   ├── beast.mjs
│   │   │   │   └── index.mjs
│   │   │   ├── gooddata/
│   │   │   │   ├── vendor/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   ├── args.mjs
│   │   │   │   │   │   ├── daxeval.mjs
│   │   │   │   │   │   ├── daxfmt.mjs
│   │   │   │   │   │   ├── daxparse.mjs
│   │   │   │   │   │   ├── fabric.mjs
│   │   │   │   │   │   ├── kit.mjs
│   │   │   │   │   │   ├── mquery.mjs
│   │   │   │   │   │   ├── parity.mjs
│   │   │   │   │   │   ├── pbip.mjs
│   │   │   │   │   │   ├── sqlexpr.mjs
│   │   │   │   │   │   ├── sqlreport.mjs
│   │   │   │   │   │   └── yaml.mjs
│   │   │   │   │   └── gooddata.mjs
│   │   │   │   └── index.mjs
│   │   │   ├── gooddata-direct/
│   │   │   │   ├── index.mjs
│   │   │   │   ├── lower.mjs
│   │   │   │   └── maql.mjs
│   │   │   ├── hex/
│   │   │   │   ├── vendor/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   ├── args.mjs
│   │   │   │   │   │   ├── daxeval.mjs
│   │   │   │   │   │   ├── daxfmt.mjs
│   │   │   │   │   │   ├── daxparse.mjs
│   │   │   │   │   │   ├── fabric.mjs
│   │   │   │   │   │   ├── kit.mjs
│   │   │   │   │   │   ├── mquery.mjs
│   │   │   │   │   │   ├── parity.mjs
│   │   │   │   │   │   ├── pbip.mjs
│   │   │   │   │   │   ├── sqlexpr.mjs
│   │   │   │   │   │   ├── sqlreport.mjs
│   │   │   │   │   │   └── yaml.mjs
│   │   │   │   │   └── hex.mjs
│   │   │   │   └── index.mjs
│   │   │   ├── hex-direct/
│   │   │   │   └── index.mjs
│   │   │   ├── looker/
│   │   │   │   ├── vendor/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   ├── args.mjs
│   │   │   │   │   │   ├── daxeval.mjs
│   │   │   │   │   │   ├── daxfmt.mjs
│   │   │   │   │   │   ├── daxparse.mjs
│   │   │   │   │   │   ├── fabric.mjs
│   │   │   │   │   │   ├── kit.mjs
│   │   │   │   │   │   ├── mquery.mjs
│   │   │   │   │   │   ├── parity.mjs
│   │   │   │   │   │   ├── pbip.mjs
│   │   │   │   │   │   ├── sqlexpr.mjs
│   │   │   │   │   │   └── yaml.mjs
│   │   │   │   │   ├── lkml.mjs
│   │   │   │   │   ├── looker-api.mjs
│   │   │   │   │   └── looker.mjs
│   │   │   │   └── index.mjs
│   │   │   ├── looker-direct/
│   │   │   │   ├── index.mjs
│   │   │   │   └── sql.mjs
│   │   │   ├── metabase/
│   │   │   │   ├── vendor/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   ├── args.mjs
│   │   │   │   │   │   ├── daxeval.mjs
│   │   │   │   │   │   ├── daxfmt.mjs
│   │   │   │   │   │   ├── daxparse.mjs
│   │   │   │   │   │   ├── fabric.mjs
│   │   │   │   │   │   ├── kit.mjs
│   │   │   │   │   │   ├── mquery.mjs
│   │   │   │   │   │   ├── parity.mjs
│   │   │   │   │   │   ├── pbip.mjs
│   │   │   │   │   │   ├── sqlexpr.mjs
│   │   │   │   │   │   ├── sqlreport.mjs
│   │   │   │   │   │   └── yaml.mjs
│   │   │   │   │   ├── metabase-api.mjs
│   │   │   │   │   ├── metabase.mjs
│   │   │   │   │   └── pmbql-normalize.mjs
│   │   │   │   └── index.mjs
│   │   │   ├── metabase-direct/
│   │   │   │   ├── index.mjs
│   │   │   │   ├── mbql.mjs
│   │   │   │   └── native.mjs
│   │   │   ├── microstrategy/
│   │   │   │   ├── vendor/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   ├── args.mjs
│   │   │   │   │   │   ├── daxeval.mjs
│   │   │   │   │   │   ├── daxfmt.mjs
│   │   │   │   │   │   ├── daxparse.mjs
│   │   │   │   │   │   ├── fabric.mjs
│   │   │   │   │   │   ├── kit.mjs
│   │   │   │   │   │   ├── mquery.mjs
│   │   │   │   │   │   ├── parity.mjs
│   │   │   │   │   │   ├── pbip.mjs
│   │   │   │   │   │   ├── sqlexpr.mjs
│   │   │   │   │   │   ├── sqlreport.mjs
│   │   │   │   │   │   └── yaml.mjs
│   │   │   │   │   ├── mstr-api.mjs
│   │   │   │   │   └── mstr.mjs
│   │   │   │   └── index.mjs
│   │   │   ├── microstrategy-direct/
│   │   │   │   ├── expr.mjs
│   │   │   │   ├── index.mjs
│   │   │   │   ├── lower.mjs
│   │   │   │   └── qualify.mjs
│   │   │   ├── mode/
│   │   │   │   ├── vendor/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   ├── args.mjs
│   │   │   │   │   │   ├── daxeval.mjs
│   │   │   │   │   │   ├── daxfmt.mjs
│   │   │   │   │   │   ├── daxparse.mjs
│   │   │   │   │   │   ├── fabric.mjs
│   │   │   │   │   │   ├── kit.mjs
│   │   │   │   │   │   ├── mquery.mjs
│   │   │   │   │   │   ├── parity.mjs
│   │   │   │   │   │   ├── pbip.mjs
│   │   │   │   │   │   ├── sqlexpr.mjs
│   │   │   │   │   │   ├── sqlreport.mjs
│   │   │   │   │   │   └── yaml.mjs
│   │   │   │   │   ├── mode-api.mjs
│   │   │   │   │   └── mode.mjs
│   │   │   │   └── index.mjs
│   │   │   ├── mode-direct/
│   │   │   │   ├── common.mjs
│   │   │   │   ├── index.mjs
│   │   │   │   └── template.mjs
│   │   │   ├── omni/
│   │   │   │   ├── vendor/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   ├── args.mjs
│   │   │   │   │   │   ├── daxeval.mjs
│   │   │   │   │   │   ├── daxfmt.mjs
│   │   │   │   │   │   ├── daxparse.mjs
│   │   │   │   │   │   ├── fabric.mjs
│   │   │   │   │   │   ├── kit.mjs
│   │   │   │   │   │   ├── mquery.mjs
│   │   │   │   │   │   ├── parity.mjs
│   │   │   │   │   │   ├── pbip.mjs
│   │   │   │   │   │   ├── sqlexpr.mjs
│   │   │   │   │   │   └── yaml.mjs
│   │   │   │   │   ├── omni-api.mjs
│   │   │   │   │   └── omni.mjs
│   │   │   │   └── index.mjs
│   │   │   ├── omni-direct/
│   │   │   │   ├── index.mjs
│   │   │   │   ├── load.mjs
│   │   │   │   └── sql.mjs
│   │   │   ├── powerbi/
│   │   │   │   └── index.mjs
│   │   │   ├── qlik/
│   │   │   │   ├── vendor/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   ├── daxfmt.mjs
│   │   │   │   │   │   └── mquery.mjs
│   │   │   │   │   ├── qconn.mjs
│   │   │   │   │   ├── qdisc.mjs
│   │   │   │   │   ├── qexpr.mjs
│   │   │   │   │   ├── qmodel.mjs
│   │   │   │   │   └── qvs.mjs
│   │   │   │   ├── index.mjs
│   │   │   │   ├── lower.mjs
│   │   │   │   └── structure.mjs
│   │   │   ├── quicksight/
│   │   │   │   ├── vendor/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   ├── args.mjs
│   │   │   │   │   │   ├── daxeval.mjs
│   │   │   │   │   │   ├── daxfmt.mjs
│   │   │   │   │   │   ├── daxparse.mjs
│   │   │   │   │   │   ├── fabric.mjs
│   │   │   │   │   │   ├── kit.mjs
│   │   │   │   │   │   ├── mquery.mjs
│   │   │   │   │   │   ├── parity.mjs
│   │   │   │   │   │   ├── pbip.mjs
│   │   │   │   │   │   ├── sqlexpr.mjs
│   │   │   │   │   │   ├── sqlreport.mjs
│   │   │   │   │   │   └── yaml.mjs
│   │   │   │   │   ├── qsexpr.mjs
│   │   │   │   │   └── quicksight.mjs
│   │   │   │   └── index.mjs
│   │   │   ├── quicksight-direct/
│   │   │   │   ├── index.mjs
│   │   │   │   ├── lower.mjs
│   │   │   │   └── model.mjs
│   │   │   ├── sisense/
│   │   │   │   ├── vendor/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   ├── args.mjs
│   │   │   │   │   │   ├── daxeval.mjs
│   │   │   │   │   │   ├── daxfmt.mjs
│   │   │   │   │   │   ├── daxparse.mjs
│   │   │   │   │   │   ├── fabric.mjs
│   │   │   │   │   │   ├── kit.mjs
│   │   │   │   │   │   ├── mquery.mjs
│   │   │   │   │   │   ├── parity.mjs
│   │   │   │   │   │   ├── pbip.mjs
│   │   │   │   │   │   ├── sqlexpr.mjs
│   │   │   │   │   │   ├── sqlreport.mjs
│   │   │   │   │   │   └── yaml.mjs
│   │   │   │   │   ├── sisense-api.mjs
│   │   │   │   │   └── sisense.mjs
│   │   │   │   └── index.mjs
│   │   │   ├── sisense-direct/
│   │   │   │   ├── index.mjs
│   │   │   │   ├── jaql.mjs
│   │   │   │   └── model.mjs
│   │   │   ├── spotfire/
│   │   │   │   ├── vendor/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   ├── args.mjs
│   │   │   │   │   │   ├── daxeval.mjs
│   │   │   │   │   │   ├── daxfmt.mjs
│   │   │   │   │   │   ├── daxparse.mjs
│   │   │   │   │   │   ├── fabric.mjs
│   │   │   │   │   │   ├── kit.mjs
│   │   │   │   │   │   ├── mquery.mjs
│   │   │   │   │   │   ├── parity.mjs
│   │   │   │   │   │   ├── pbip.mjs
│   │   │   │   │   │   ├── sqlexpr.mjs
│   │   │   │   │   │   ├── sqlreport.mjs
│   │   │   │   │   │   └── yaml.mjs
│   │   │   │   │   └── spotfire.mjs
│   │   │   │   └── index.mjs
│   │   │   ├── spotfire-direct/
│   │   │   │   ├── expr.mjs
│   │   │   │   ├── index.mjs
│   │   │   │   └── lower.mjs
│   │   │   ├── streamlit/
│   │   │   │   ├── vendor/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   ├── args.mjs
│   │   │   │   │   │   ├── daxeval.mjs
│   │   │   │   │   │   ├── daxfmt.mjs
│   │   │   │   │   │   ├── daxparse.mjs
│   │   │   │   │   │   ├── fabric.mjs
│   │   │   │   │   │   ├── kit.mjs
│   │   │   │   │   │   ├── mquery.mjs
│   │   │   │   │   │   ├── parity.mjs
│   │   │   │   │   │   ├── pbip.mjs
│   │   │   │   │   │   ├── sqlexpr.mjs
│   │   │   │   │   │   ├── sqlreport.mjs
│   │   │   │   │   │   └── yaml.mjs
│   │   │   │   │   └── streamlit.mjs
│   │   │   │   └── index.mjs
│   │   │   ├── streamlit-direct/
│   │   │   │   ├── index.mjs
│   │   │   │   ├── lower.mjs
│   │   │   │   └── py.mjs
│   │   │   ├── tableau/
│   │   │   │   ├── vendor/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   ├── args.mjs
│   │   │   │   │   │   ├── daxfmt.mjs
│   │   │   │   │   │   ├── fabric.mjs
│   │   │   │   │   │   ├── mquery.mjs
│   │   │   │   │   │   ├── parity.mjs
│   │   │   │   │   │   ├── pbip.mjs
│   │   │   │   │   │   └── zip.mjs
│   │   │   │   │   ├── convert.mjs
│   │   │   │   │   ├── dax.mjs
│   │   │   │   │   ├── model.mjs
│   │   │   │   │   ├── report.mjs
│   │   │   │   │   ├── tableau-rest.mjs
│   │   │   │   │   ├── twb.mjs
│   │   │   │   │   └── xml.mjs
│   │   │   │   └── index.mjs
│   │   │   ├── tableau-direct/
│   │   │   │   ├── calc.mjs
│   │   │   │   ├── index.mjs
│   │   │   │   ├── lower.mjs
│   │   │   │   └── model.mjs
│   │   │   ├── thoughtspot/
│   │   │   │   ├── vendor/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   ├── args.mjs
│   │   │   │   │   │   ├── daxeval.mjs
│   │   │   │   │   │   ├── daxfmt.mjs
│   │   │   │   │   │   ├── daxparse.mjs
│   │   │   │   │   │   ├── fabric.mjs
│   │   │   │   │   │   ├── kit.mjs
│   │   │   │   │   │   ├── mquery.mjs
│   │   │   │   │   │   ├── parity.mjs
│   │   │   │   │   │   ├── pbip.mjs
│   │   │   │   │   │   ├── sqlexpr.mjs
│   │   │   │   │   │   └── yaml.mjs
│   │   │   │   │   ├── thoughtspot.mjs
│   │   │   │   │   ├── ts-api.mjs
│   │   │   │   │   └── tsformula.mjs
│   │   │   │   └── index.mjs
│   │   │   └── thoughtspot-direct/
│   │   │       ├── formula.mjs
│   │   │       ├── index.mjs
│   │   │       └── search.mjs
│   │   ├── tests/
│   │   │   ├── fixtures/
│   │   │   │   ├── domo/
│   │   │   │   │   ├── beast-mode-matrix/
│   │   │   │   │   │   ├── beast-modes.json
│   │   │   │   │   │   ├── blocked-beast-modes.json
│   │   │   │   │   │   ├── cards.json
│   │   │   │   │   │   ├── dataset-map.json
│   │   │   │   │   │   └── datasets.json
│   │   │   │   │   └── e2e-sales/
│   │   │   │   │       ├── beast-modes.json
│   │   │   │   │       ├── cards.json
│   │   │   │   │       ├── datasets.json
│   │   │   │   │       ├── pages.json
│   │   │   │   │       └── sources.json
│   │   │   │   ├── gooddata/
│   │   │   │   │   ├── complex-retail/
│   │   │   │   │   │   └── workspace.json
│   │   │   │   │   ├── e2e-sales/
│   │   │   │   │   │   ├── sources.json
│   │   │   │   │   │   └── workspace.json
│   │   │   │   │   └── test_workspace_orders.json
│   │   │   │   ├── hex/
│   │   │   │   │   ├── complex-retail/
│   │   │   │   │   │   └── project.hex.yaml
│   │   │   │   │   ├── e2e-sales/
│   │   │   │   │   │   ├── project.hex.yaml
│   │   │   │   │   │   └── sources.json
│   │   │   │   │   └── commerce-dashboard.hex.yaml
│   │   │   │   ├── looker/
│   │   │   │   │   ├── complex-retail/
│   │   │   │   │   │   ├── views/
│   │   │   │   │   │   │   ├── customer_dim.view.lkml
│   │   │   │   │   │   │   ├── customer_lifetime.view.lkml
│   │   │   │   │   │   │   ├── date_dim.view.lkml
│   │   │   │   │   │   │   ├── order_fact.view.lkml
│   │   │   │   │   │   │   ├── product_dim.view.lkml
│   │   │   │   │   │   │   └── returns.view.lkml
│   │   │   │   │   │   ├── complex_retail.dashboard.lookml
│   │   │   │   │   │   └── complex_retail.model.lkml
│   │   │   │   │   └── sources.json
│   │   │   │   ├── metabase/
│   │   │   │   │   ├── e2e-sales/
│   │   │   │   │   │   ├── export.json
│   │   │   │   │   │   └── sources.json
│   │   │   │   │   └── estate/
│   │   │   │   │       ├── exec-overview.dashboard.json
│   │   │   │   │       ├── metadata.json
│   │   │   │   │       ├── pmbql-expressions.card.json
│   │   │   │   │       ├── pmbql-params.dashboard.json
│   │   │   │   │       └── pmbql-structured.card.json
│   │   │   │   ├── microstrategy/
│   │   │   │   │   ├── e2e-sales/
│   │   │   │   │   │   ├── bundle.json
│   │   │   │   │   │   └── sources.json
│   │   │   │   │   └── bundle.json
│   │   │   │   ├── mode/
│   │   │   │   │   ├── e2e-sales/
│   │   │   │   │   │   ├── report.json
│   │   │   │   │   │   └── sources.json
│   │   │   │   │   ├── report-fixture.json
│   │   │   │   │   └── report-r1.json
│   │   │   │   ├── omni/
│   │   │   │   │   ├── complex-retail/
│   │   │   │   │   │   ├── public/
│   │   │   │   │   │   │   ├── orders.view
│   │   │   │   │   │   │   ├── products.view
│   │   │   │   │   │   │   ├── returns.view
│   │   │   │   │   │   │   └── users.view
│   │   │   │   │   │   ├── dashboard-export.json
│   │   │   │   │   │   ├── model.yaml
│   │   │   │   │   │   ├── orders.topic
│   │   │   │   │   │   └── relationships.yaml
│   │   │   │   │   └── e2e-sales/
│   │   │   │   │       ├── main/
│   │   │   │   │       │   ├── orders.view
│   │   │   │   │       │   └── users.view
│   │   │   │   │       ├── dashboard-export.json
│   │   │   │   │       ├── orders.topic
│   │   │   │   │       ├── relationships.yaml
│   │   │   │   │       └── sources.json
│   │   │   │   ├── powerbi/
│   │   │   │   │   ├── complex-pbip/
│   │   │   │   │   │   ├── Retail.Report/
│   │   │   │   │   │   │   ├── StaticResources/
│   │   │   │   │   │   │   │   └── SharedResources/
│   │   │   │   │   │   │   │       └── BaseThemes/
│   │   │   │   │   │   │   │           └── CY24SU10.json
│   │   │   │   │   │   │   ├── definition/
│   │   │   │   │   │   │   │   ├── bookmarks/
│   │   │   │   │   │   │   │   │   ├── bm1.bookmark.json
│   │   │   │   │   │   │   │   │   └── bookmarks.json
│   │   │   │   │   │   │   │   ├── pages/
│   │   │   │   │   │   │   │   │   ├── detail/
│   │   │   │   │   │   │   │   │   │   ├── visuals/
│   │   │   │   │   │   │   │   │   │   │   ├── fn1/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── m1/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── mp1/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── sc1/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   └── t1/
│   │   │   │   │   │   │   │   │   │   │       └── visual.json
│   │   │   │   │   │   │   │   │   │   └── page.json
│   │   │   │   │   │   │   │   │   ├── drill/
│   │   │   │   │   │   │   │   │   │   ├── visuals/
│   │   │   │   │   │   │   │   │   │   │   ├── d1/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── d2/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── d3/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   └── d4/
│   │   │   │   │   │   │   │   │   │   │       └── visual.json
│   │   │   │   │   │   │   │   │   │   └── page.json
│   │   │   │   │   │   │   │   │   ├── overview/
│   │   │   │   │   │   │   │   │   │   ├── visuals/
│   │   │   │   │   │   │   │   │   │   │   ├── btn1/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── c1/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── c2/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── c3/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── c4/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── img1/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── sl1/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── sl2/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── sl3/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── txt1/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── v1/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── v2/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── v3/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── v4/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── v5/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── v6/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   ├── v7/
│   │   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   │   └── v8/
│   │   │   │   │   │   │   │   │   │   │       └── visual.json
│   │   │   │   │   │   │   │   │   │   └── page.json
│   │   │   │   │   │   │   │   │   └── pages.json
│   │   │   │   │   │   │   │   ├── report.json
│   │   │   │   │   │   │   │   └── version.json
│   │   │   │   │   │   │   └── definition.pbir
│   │   │   │   │   │   ├── Retail.SemanticModel/
│   │   │   │   │   │   │   ├── definition/
│   │   │   │   │   │   │   │   ├── roles/
│   │   │   │   │   │   │   │   │   ├── Online Only.tmdl
│   │   │   │   │   │   │   │   │   └── West Managers.tmdl
│   │   │   │   │   │   │   │   ├── tables/
│   │   │   │   │   │   │   │   │   ├── Big Order Threshold.tmdl
│   │   │   │   │   │   │   │   │   ├── Calendar.tmdl
│   │   │   │   │   │   │   │   │   ├── Customer.tmdl
│   │   │   │   │   │   │   │   │   ├── Product.tmdl
│   │   │   │   │   │   │   │   │   ├── Sales.tmdl
│   │   │   │   │   │   │   │   │   └── Targets.tmdl
│   │   │   │   │   │   │   │   ├── expressions.tmdl
│   │   │   │   │   │   │   │   ├── model.tmdl
│   │   │   │   │   │   │   │   └── relationships.tmdl
│   │   │   │   │   │   │   └── definition.pbism
│   │   │   │   │   │   └── Retail.pbip
│   │   │   │   │   ├── fixture_02_time_intelligence.bim
│   │   │   │   │   └── fixture_03_filter_context.bim
│   │   │   │   ├── quicksight/
│   │   │   │   │   ├── complex-retail/
│   │   │   │   │   │   ├── analysis.json
│   │   │   │   │   │   ├── dataset-orders-enriched.json
│   │   │   │   │   │   └── dataset-regional-targets.json
│   │   │   │   │   └── e2e-sales/
│   │   │   │   │       ├── analysis.json
│   │   │   │   │       ├── dataset.json
│   │   │   │   │       └── sources.json
│   │   │   │   ├── sisense/
│   │   │   │   │   ├── complex-retail/
│   │   │   │   │   │   ├── dashboards.json
│   │   │   │   │   │   └── model_ecommerce.json
│   │   │   │   │   └── e2e-sales/
│   │   │   │   │       ├── dashboards.json
│   │   │   │   │       ├── model.json
│   │   │   │   │       └── sources.json
│   │   │   │   ├── spotfire/
│   │   │   │   │   ├── complex-retail/
│   │   │   │   │   │   ├── source-map.json
│   │   │   │   │   │   └── spotfire-manifest.json
│   │   │   │   │   └── e2e-sales/
│   │   │   │   │       ├── source-map.json
│   │   │   │   │       ├── sources.json
│   │   │   │   │       └── spotfire-manifest.json
│   │   │   │   ├── streamlit/
│   │   │   │   │   ├── complex-retail/
│   │   │   │   │   │   ├── pages/
│   │   │   │   │   │   │   └── 2_Returns.py
│   │   │   │   │   │   ├── sql/
│   │   │   │   │   │   │   └── orders.sql
│   │   │   │   │   │   └── streamlit_app.py
│   │   │   │   │   └── e2e-app/
│   │   │   │   │       ├── sources.json
│   │   │   │   │       └── streamlit_app.py
│   │   │   │   ├── tableau/
│   │   │   │   │   ├── group-fields.twb
│   │   │   │   │   ├── retail-joins.twb
│   │   │   │   │   └── weekly-behavior-monitor.twb
│   │   │   │   └── thoughtspot/
│   │   │   │       ├── complex-retail/
│   │   │   │       │   ├── complex_retail_liveboard.tml
│   │   │   │       │   └── complex_retail_model.tml
│   │   │   │       └── e2e-sales/
│   │   │   │           ├── liveboard.tml
│   │   │   │           ├── model.tml
│   │   │   │           ├── sources.json
│   │   │   │           └── tables.tml
│   │   │   ├── fixtures-cognos-direct/
│   │   │   │   ├── features/
│   │   │   │   │   ├── features.report.xml
│   │   │   │   │   └── sample-data-module.module.json
│   │   │   │   ├── go-sales/
│   │   │   │   │   ├── go-sales-performance.report.xml
│   │   │   │   │   └── sample-data-module.module.json
│   │   │   │   ├── great-outdoors/
│   │   │   │   │   ├── great-outdoors.module.json
│   │   │   │   │   └── sales-overview-charts.report.xml
│   │   │   │   ├── acme-warehouse.fm.xml
│   │   │   │   ├── banking-risk-crosstab.report.xml
│   │   │   │   ├── go-sales-performance.report.xml
│   │   │   │   ├── great-outdoors.module.json
│   │   │   │   └── ... (+5 more files)
│   │   │   ├── fixtures-domo-direct/
│   │   │   │   └── ops-review/
│   │   │   │       ├── beast-modes.json
│   │   │   │       ├── card-201.json
│   │   │   │       ├── card-202.json
│   │   │   │       ├── cards.json
│   │   │   │       ├── page-900.json
│   │   │   │       └── sources.json
│   │   │   ├── fixtures-gooddata-direct/
│   │   │   │   └── feature-mix/
│   │   │   │       ├── sources.json
│   │   │   │       └── workspace.json
│   │   │   ├── fixtures-hex-direct/
│   │   │   │   └── inputs-and-frames/
│   │   │   │       ├── accounts.csv
│   │   │   │       ├── project.hex.yaml
│   │   │   │       └── sources.json
│   │   │   ├── fixtures-looker-direct/
│   │   │   │   ├── e2e-sales/
│   │   │   │   │   ├── customers.view.lkml
│   │   │   │   │   ├── data.json
│   │   │   │   │   ├── e2e.dashboard.lookml
│   │   │   │   │   ├── e2e.model.lkml
│   │   │   │   │   └── ... (+3 more files)
│   │   │   │   ├── readiness-chain-extends/
│   │   │   │   │   ├── readiness.model.lkml
│   │   │   │   │   └── readiness.view.lkml
│   │   │   │   ├── skilltest-course-performance/
│   │   │   │   │   ├── views/
│   │   │   │   │   │   ├── enrollment_metrics.view.lkml
│   │   │   │   │   │   └── period_bridge.view.lkml
│   │   │   │   │   ├── course_performance.dashboard.lookml
│   │   │   │   │   ├── course_performance.model.lkml
│   │   │   │   │   ├── oracle_expected.json
│   │   │   │   │   └── warehouse_rows.json
│   │   │   │   ├── skilltest-derived/
│   │   │   │   │   ├── views/
│   │   │   │   │   │   ├── perf_base.view.lkml
│   │   │   │   │   │   ├── perf_incremental.view.lkml
│   │   │   │   │   │   ├── perf_nested.view.lkml
│   │   │   │   │   │   ├── perf_pdt.view.lkml
│   │   │   │   │   │   └── perf_plain.view.lkml
│   │   │   │   │   └── demo.model.lkml
│   │   │   │   ├── skilltest-looks/
│   │   │   │   │   ├── views/
│   │   │   │   │   │   ├── customer_dim.view.lkml
│   │   │   │   │   │   ├── date_dim.view.lkml
│   │   │   │   │   │   ├── order_fact.view.lkml
│   │   │   │   │   │   ├── product_dim.view.lkml
│   │   │   │   │   │   ├── promo_dim.view.lkml
│   │   │   │   │   │   └── store_dim.view.lkml
│   │   │   │   │   ├── demo_thelook.model.lkml
│   │   │   │   │   ├── look_bar.contract.json
│   │   │   │   │   ├── look_custom_measure.contract.json
│   │   │   │   │   ├── look_dims_only.contract.json
│   │   │   │   │   └── ... (+3 more files)
│   │   │   │   ├── skilltest-orders/
│   │   │   │   │   ├── views/
│   │   │   │   │   │   ├── customer_dim.view.lkml
│   │   │   │   │   │   └── order_fact.view.lkml
│   │   │   │   │   ├── skilltest_orders.dashboard.lookml
│   │   │   │   │   └── skilltest_orders.model.lkml
│   │   │   │   └── sources.json
│   │   │   ├── fixtures-metabase-direct/
│   │   │   │   ├── ata-estate/
│   │   │   │   │   ├── exec-overview.dashboard.json
│   │   │   │   │   ├── legacy-grid.dashboard.json
│   │   │   │   │   ├── metadata.json
│   │   │   │   │   ├── orders-model.card.json
│   │   │   │   │   └── ... (+9 more files)
│   │   │   │   └── retail-hand/
│   │   │   │       ├── cards.json
│   │   │   │       ├── dashboard.json
│   │   │   │       ├── metadata.json
│   │   │   │       └── sources.json
│   │   │   ├── fixtures-microstrategy-direct/
│   │   │   │   ├── levels-filters/
│   │   │   │   │   ├── bundle.json
│   │   │   │   │   └── sources.json
│   │   │   │   └── reports-only/
│   │   │   │       ├── bundle.json
│   │   │   │       ├── filters.json
│   │   │   │       └── sources.json
│   │   │   ├── fixtures-mode-direct/
│   │   │   │   ├── api-select-star/
│   │   │   │   │   ├── qa.csv
│   │   │   │   │   ├── report.json
│   │   │   │   │   └── sources.json
│   │   │   │   └── pipeline-liquid/
│   │   │   │       ├── q2.csv
│   │   │   │       ├── report.json
│   │   │   │       └── sources.json
│   │   │   ├── fixtures-omni-direct/
│   │   │   │   ├── joins-filters/
│   │   │   │   │   ├── sales/
│   │   │   │   │   │   ├── calendar.view
│   │   │   │   │   │   ├── order_lines.view
│   │   │   │   │   │   ├── regions.view
│   │   │   │   │   │   ├── shipments.view
│   │   │   │   │   │   └── targets.view
│   │   │   │   │   ├── model.yaml
│   │   │   │   │   ├── order_lines.topic
│   │   │   │   │   ├── relationships.yaml
│   │   │   │   │   └── sales-review.import.json
│   │   │   │   ├── orders-overview/
│   │   │   │   │   ├── public/
│   │   │   │   │   │   ├── orders.view
│   │   │   │   │   │   ├── scratch.query.view
│   │   │   │   │   │   └── users.view
│   │   │   │   │   ├── dashboard-export.json
│   │   │   │   │   ├── model.yaml
│   │   │   │   │   ├── orders.topic
│   │   │   │   │   └── relationships.yaml
│   │   │   │   └── roundtrip-looker-retail/
│   │   │   │       ├── dashboards/
│   │   │   │       │   ├── complex_retail_overview.import.json
│   │   │   │       │   └── complex_retail_overview.v2.json
│   │   │   │       └── model/
│   │   │   │           ├── customer_dim.topic
│   │   │   │           ├── customer_dim.view
│   │   │   │           ├── customer_lifetime.topic
│   │   │   │           ├── customer_lifetime.view
│   │   │   │           └── ... (+11 more files)
│   │   │   ├── fixtures-quicksight-direct/
│   │   │   │   ├── joins-params/
│   │   │   │   │   ├── analysis.json
│   │   │   │   │   ├── data-source.json
│   │   │   │   │   ├── dataset-quotas.json
│   │   │   │   │   └── dataset-store-sales.json
│   │   │   │   └── orders-overview/
│   │   │   │       ├── analysis.json
│   │   │   │       └── dataset-orders-enriched.json
│   │   │   ├── fixtures-sisense-direct/
│   │   │   │   └── live-model/
│   │   │   │       ├── dashboard.dash
│   │   │   │       ├── model.smodel
│   │   │   │       └── sources.json
│   │   │   ├── fixtures-spotfire-direct/
│   │   │   │   └── over-features/
│   │   │   │       ├── source-map.json
│   │   │   │       ├── sources.json
│   │   │   │       └── spotfire-manifest.json
│   │   │   ├── fixtures-streamlit/
│   │   │   │   └── sqlite-pbip/
│   │   │   │       ├── Shop.Report/
│   │   │   │       │   ├── definition/
│   │   │   │       │   │   └── pages/
│   │   │   │       │   │       ├── p1/
│   │   │   │       │   │       │   ├── visuals/
│   │   │   │       │   │       │   │   ├── kpi/
│   │   │   │       │   │       │   │   │   └── visual.json
│   │   │   │       │   │       │   │   ├── rank/
│   │   │   │       │   │       │   │   │   └── visual.json
│   │   │   │       │   │       │   │   ├── reg/
│   │   │   │       │   │       │   │   │   └── visual.json
│   │   │   │       │   │       │   │   ├── size/
│   │   │   │       │   │       │   │   │   └── visual.json
│   │   │   │       │   │       │   │   ├── sl1/
│   │   │   │       │   │       │   │   │   └── visual.json
│   │   │   │       │   │       │   │   ├── sl2/
│   │   │   │       │   │       │   │   │   └── visual.json
│   │   │   │       │   │       │   │   ├── tab/
│   │   │   │       │   │       │   │   │   └── visual.json
│   │   │   │       │   │       │   │   └── trend/
│   │   │   │       │   │       │   │       └── visual.json
│   │   │   │       │   │       │   └── page.json
│   │   │   │       │   │       └── pages.json
│   │   │   │       │   └── definition.pbir
│   │   │   │       └── Shop.SemanticModel/
│   │   │   │           ├── definition.pbism
│   │   │   │           └── model.bim
│   │   │   ├── fixtures-streamlit-direct/
│   │   │   │   ├── patterns/
│   │   │   │   │   ├── pages/
│   │   │   │   │   │   └── 1_Details.py
│   │   │   │   │   └── app.py
│   │   │   │   ├── retail-fulfillment-control-tower/
│   │   │   │   │   ├── .streamlit/
│   │   │   │   │   │   └── config.toml
│   │   │   │   │   ├── app_pages/
│   │   │   │   │   │   ├── exceptions.py
│   │   │   │   │   │   ├── executive.py
│   │   │   │   │   │   ├── fulfillment.py
│   │   │   │   │   │   └── returns.py
│   │   │   │   │   ├── lib/
│   │   │   │   │   │   ├── data.py
│   │   │   │   │   │   ├── filters.py
│   │   │   │   │   │   └── metrics.py
│   │   │   │   │   ├── sql/
│   │   │   │   │   │   └── orders.sql
│   │   │   │   │   ├── pyproject.toml
│   │   │   │   │   ├── snowflake.yml
│   │   │   │   │   └── streamlit_app.py
│   │   │   │   └── simple-retail/
│   │   │   │       ├── .streamlit/
│   │   │   │       │   └── config.toml
│   │   │   │       ├── pyproject.toml
│   │   │   │       ├── snowflake.yml
│   │   │   │       └── streamlit_app.py
│   │   │   ├── fixtures-tableau-direct/
│   │   │   │   ├── complex-retail.twb
│   │   │   │   ├── direct-features.twb
│   │   │   │   ├── join-object-graph.twb
│   │   │   │   └── role-playing-objectgraph.twb
│   │   │   ├── fixtures-thoughtspot-direct/
│   │   │   │   ├── retail-analytics/
│   │   │   │   │   ├── retail-analytics-liveboard.tml
│   │   │   │   │   └── retail-analytics-model.tml
│   │   │   │   └── worksheet-answer/
│   │   │   │       ├── answer.tml
│   │   │   │       ├── sources.json
│   │   │   │       ├── tables.tml
│   │   │   │       └── worksheet.tml
│   │   │   ├── _fixture_summaries.mjs
│   │   │   ├── backend-omni.test.mjs
│   │   │   ├── backend-quicksight.test.mjs
│   │   │   ├── backend-streamlit.test.mjs
│   │   │   ├── backend-tableau.test.mjs
│   │   │   ├── compile.test.mjs
│   │   │   ├── core-sqlparams.test.mjs
│   │   │   ├── frontend-cognos-direct.test.mjs
│   │   │   ├── frontend-domo-direct.test.mjs
│   │   │   ├── frontend-domo.test.mjs
│   │   │   ├── frontend-gooddata-direct.test.mjs
│   │   │   ├── frontend-gooddata.test.mjs
│   │   │   ├── frontend-hex-direct.test.mjs
│   │   │   ├── frontend-hex.test.mjs
│   │   │   ├── frontend-looker-direct.test.mjs
│   │   │   ├── frontend-metabase-direct.test.mjs
│   │   │   ├── frontend-metabase.test.mjs
│   │   │   ├── frontend-microstrategy-direct.test.mjs
│   │   │   ├── frontend-microstrategy.test.mjs
│   │   │   ├── frontend-mode-direct.test.mjs
│   │   │   ├── frontend-mode.test.mjs
│   │   │   ├── frontend-omni-direct.test.mjs
│   │   │   ├── frontend-omni.test.mjs
│   │   │   ├── frontend-quicksight-direct.test.mjs
│   │   │   ├── frontend-quicksight.test.mjs
│   │   │   ├── frontend-sisense-direct.test.mjs
│   │   │   ├── frontend-sisense.test.mjs
│   │   │   ├── frontend-spotfire-direct.test.mjs
│   │   │   ├── frontend-spotfire.test.mjs
│   │   │   ├── frontend-streamlit-direct.test.mjs
│   │   │   ├── frontend-streamlit.test.mjs
│   │   │   ├── frontend-tableau-direct.test.mjs
│   │   │   ├── frontend-tableau.test.mjs
│   │   │   ├── frontend-thoughtspot-direct.test.mjs
│   │   │   ├── frontend-thoughtspot.test.mjs
│   │   │   ├── frontends.test.mjs
│   │   │   └── helpers.mjs
│   │   ├── vendor/
│   │   │   └── ata-powerbi/
│   │   │       ├── calctable.mjs
│   │   │       ├── daxfmt.mjs
│   │   │       ├── daxparse.mjs
│   │   │       ├── mparse.mjs
│   │   │       ├── pbi-read.mjs
│   │   │       ├── tmdl.mjs
│   │   │       └── zip.mjs
│   │   ├── README.md
│   │   └── compile.mjs
│   ├── contracts/
│   │   ├── bi-summary.md
│   │   ├── bi-summary.schema.json
│   │   ├── neutral-formula.md
│   │   ├── source-extract.md
│   │   ├── source-extract.schema.json
│   │   └── write-report.md
│   ├── read/
│   │   ├── read-cognos/
│   │   │   ├── assessment/
│   │   │   │   ├── fixtures/
│   │   │   │   │   ├── global-sales.report.xml
│   │   │   │   │   ├── go-sales-performance.report.xml
│   │   │   │   │   ├── great-outdoors.module.json
│   │   │   │   │   ├── hospital-admissions.report.xml
│   │   │   │   │   └── ... (+5 more files)
│   │   │   │   ├── refs/
│   │   │   │   │   ├── ca-rest.md
│   │   │   │   │   ├── scoring-rubric.md
│   │   │   │   │   └── usage-telemetry.md
│   │   │   │   ├── scripts/
│   │   │   │   │   ├── discover-cognos.sh
│   │   │   │   │   ├── dup-dashboards.py
│   │   │   │   │   ├── render-report.mjs
│   │   │   │   │   └── score-coverage.mjs
│   │   │   │   ├── PRIVACY.md
│   │   │   │   ├── README.md
│   │   │   │   └── SKILL.md
│   │   │   ├── converter/
│   │   │   │   ├── cognos-fm.ts
│   │   │   │   └── cognos-report-sources.ts
│   │   │   ├── samples/
│   │   │   │   ├── acme-warehouse.fm.xml
│   │   │   │   ├── banking-risk-crosstab.report.xml
│   │   │   │   ├── go-sales-performance.report.xml
│   │   │   │   ├── great-outdoors.module.json
│   │   │   │   └── ... (+5 more files)
│   │   │   ├── scripts/
│   │   │   │   ├── cognos-apikey-session.sh
│   │   │   │   ├── cognos-batch-fetch.sh
│   │   │   │   ├── cognos-discover.sh
│   │   │   │   └── get-cognos-session.sh
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   ├── read-domo/
│   │   │   ├── assessment/
│   │   │   │   ├── fixtures/
│   │   │   │   │   ├── tier-a/
│   │   │   │   │   │   ├── activity-log.json
│   │   │   │   │   │   ├── beast-modes.json
│   │   │   │   │   │   ├── card-defs.json
│   │   │   │   │   │   ├── cards.json
│   │   │   │   │   │   └── ... (+5 more files)
│   │   │   │   │   └── tier-b/
│   │   │   │   │       ├── activity-log.json
│   │   │   │   │       ├── cards.json
│   │   │   │   │       ├── dataflows.json
│   │   │   │   │       ├── datasets.json
│   │   │   │   │       └── ... (+3 more files)
│   │   │   │   ├── refs/
│   │   │   │   │   ├── complexity-scoring.md
│   │   │   │   │   ├── governance-datasets.md
│   │   │   │   │   ├── output-shapes.md
│   │   │   │   │   └── readout-template.md
│   │   │   │   ├── scripts/
│   │   │   │   │   ├── discover-domo.rb
│   │   │   │   │   ├── dup-dashboards.py
│   │   │   │   │   ├── probe-governance.rb
│   │   │   │   │   ├── render-readout.rb
│   │   │   │   │   └── score-coverage.rb
│   │   │   │   ├── PRIVACY.md
│   │   │   │   ├── README.md
│   │   │   │   ├── SKILL.md
│   │   │   │   └── run-offline.sh
│   │   │   ├── extract-to-warehouse/
│   │   │   │   └── domo-import-to-snowflake/
│   │   │   │       ├── refs/
│   │   │   │       │   ├── live-validation.md
│   │   │   │       │   ├── naming-and-sentinel.md
│   │   │   │       │   └── type-mapping.md
│   │   │   │       ├── scripts/
│   │   │   │       │   ├── lib/
│   │   │   │       │   │   ├── domo_extract.rb
│   │   │   │       │   │   ├── landing_manifest.rb
│   │   │   │       │   │   ├── snowflake_ddl.rb
│   │   │   │       │   │   └── snowflake_load.rb
│   │   │   │       │   └── domo_import_to_snowflake.rb
│   │   │   │       ├── PRIVACY.md
│   │   │   │       ├── README.md
│   │   │   │       └── SKILL.md
│   │   │   ├── samples/
│   │   │   │   ├── beast-mode-matrix/
│   │   │   │   │   ├── beast-modes.json
│   │   │   │   │   ├── blocked-beast-modes.json
│   │   │   │   │   ├── cards.json
│   │   │   │   │   ├── dataset-map.json
│   │   │   │   │   └── datasets.json
│   │   │   │   ├── domo-estate/
│   │   │   │   │   ├── beast-modes.json
│   │   │   │   │   ├── cards.json
│   │   │   │   │   ├── dm-ids.json
│   │   │   │   │   ├── dm-spec.json
│   │   │   │   │   └── pages.json
│   │   │   │   ├── domo-live-raw/
│   │   │   │   │   ├── card-definition-v3-beastmode-kpi.json
│   │   │   │   │   ├── card-definition-v3.json
│   │   │   │   │   ├── cards-adminsummary.json
│   │   │   │   │   ├── cards-public.json
│   │   │   │   │   ├── stacks-page-v4.json
│   │   │   │   │   └── stacks-page.json
│   │   │   │   ├── domo-nogeom/
│   │   │   │   │   ├── cards.json
│   │   │   │   │   ├── chart-specs.json
│   │   │   │   │   └── pages.json
│   │   │   │   └── e2e-sales/
│   │   │   │       ├── beast-modes.json
│   │   │   │       ├── cards.json
│   │   │   │       ├── data.json
│   │   │   │       ├── datasets.json
│   │   │   │       ├── pages.json
│   │   │   │       └── sources.json
│   │   │   ├── scripts/
│   │   │   │   ├── lib/
│   │   │   │   │   ├── domo-api.mjs
│   │   │   │   │   ├── domo_rest.rb
│   │   │   │   │   ├── domo_util.rb
│   │   │   │   │   └── ruby_compat.rb
│   │   │   │   ├── domo-capture-visuals.rb
│   │   │   │   ├── domo-discover.rb
│   │   │   │   └── get-domo-token.sh
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   ├── read-gooddata/
│   │   │   ├── assessment/
│   │   │   │   ├── scripts/
│   │   │   │   │   ├── assess.py
│   │   │   │   │   ├── assess_platform.py
│   │   │   │   │   └── dup-dashboards.py
│   │   │   │   ├── PRIVACY.md
│   │   │   │   └── SKILL.md
│   │   │   ├── refs/
│   │   │   │   ├── gooddata-api.md
│   │   │   │   └── gooddata-platform-api.md
│   │   │   ├── samples/
│   │   │   │   ├── complex-retail/
│   │   │   │   │   └── workspace.json
│   │   │   │   ├── e2e-sales/
│   │   │   │   │   ├── data.json
│   │   │   │   │   ├── sources.json
│   │   │   │   │   └── workspace.json
│   │   │   │   ├── expected_flags.json
│   │   │   │   └── test_workspace_orders.json
│   │   │   ├── scripts/
│   │   │   │   ├── discover.py
│   │   │   │   ├── discover_platform.py
│   │   │   │   ├── maql.py
│   │   │   │   └── platform_auth.py
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   ├── read-hex/
│   │   │   ├── assessment/
│   │   │   │   ├── scripts/
│   │   │   │   │   └── dup-dashboards.py
│   │   │   │   └── SKILL.md
│   │   │   ├── converter/
│   │   │   │   └── hex_yaml.py
│   │   │   ├── samples/
│   │   │   │   ├── complex-retail/
│   │   │   │   │   └── project.hex.yaml
│   │   │   │   ├── e2e-sales/
│   │   │   │   │   ├── data.json
│   │   │   │   │   ├── project.hex.yaml
│   │   │   │   │   └── sources.json
│   │   │   │   ├── commerce-dashboard.hex.yaml
│   │   │   │   └── complex-retail.hex.yaml
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   ├── read-looker/
│   │   │   ├── assessment/
│   │   │   │   ├── refs/
│   │   │   │   │   ├── complexity-scoring.md
│   │   │   │   │   ├── output-shapes.md
│   │   │   │   │   └── token-model.json
│   │   │   │   ├── scripts/
│   │   │   │   │   ├── dup-dashboards.py
│   │   │   │   │   ├── looker-inventory.py
│   │   │   │   │   ├── looker_api.py
│   │   │   │   │   └── render-readout-html.rb
│   │   │   │   ├── PRIVACY.md
│   │   │   │   ├── README.md
│   │   │   │   └── SKILL.md
│   │   │   ├── samples/
│   │   │   │   ├── complex-retail/
│   │   │   │   │   ├── views/
│   │   │   │   │   │   ├── customer_dim.view.lkml
│   │   │   │   │   │   ├── customer_lifetime.view.lkml
│   │   │   │   │   │   ├── date_dim.view.lkml
│   │   │   │   │   │   ├── order_fact.view.lkml
│   │   │   │   │   │   ├── product_dim.view.lkml
│   │   │   │   │   │   └── returns.view.lkml
│   │   │   │   │   ├── complex_retail.dashboard.lookml
│   │   │   │   │   └── complex_retail.model.lkml
│   │   │   │   ├── e2e-sales/
│   │   │   │   │   ├── customers.view.lkml
│   │   │   │   │   ├── data.json
│   │   │   │   │   ├── e2e.dashboard.lookml
│   │   │   │   │   ├── e2e.model.lkml
│   │   │   │   │   └── ... (+3 more files)
│   │   │   │   ├── readiness-chain-extends/
│   │   │   │   │   ├── readiness.model.lkml
│   │   │   │   │   └── readiness.view.lkml
│   │   │   │   ├── skilltest-course-performance/
│   │   │   │   │   ├── views/
│   │   │   │   │   │   ├── enrollment_metrics.view.lkml
│   │   │   │   │   │   └── period_bridge.view.lkml
│   │   │   │   │   ├── course_performance.dashboard.lookml
│   │   │   │   │   ├── course_performance.model.lkml
│   │   │   │   │   ├── oracle_expected.json
│   │   │   │   │   └── warehouse_rows.json
│   │   │   │   ├── skilltest-derived/
│   │   │   │   │   ├── views/
│   │   │   │   │   │   ├── perf_base.view.lkml
│   │   │   │   │   │   ├── perf_incremental.view.lkml
│   │   │   │   │   │   ├── perf_nested.view.lkml
│   │   │   │   │   │   ├── perf_pdt.view.lkml
│   │   │   │   │   │   └── perf_plain.view.lkml
│   │   │   │   │   └── demo.model.lkml
│   │   │   │   ├── skilltest-looks/
│   │   │   │   │   ├── views/
│   │   │   │   │   │   ├── customer_dim.view.lkml
│   │   │   │   │   │   ├── date_dim.view.lkml
│   │   │   │   │   │   ├── order_fact.view.lkml
│   │   │   │   │   │   ├── product_dim.view.lkml
│   │   │   │   │   │   ├── promo_dim.view.lkml
│   │   │   │   │   │   └── store_dim.view.lkml
│   │   │   │   │   ├── demo_thelook.model.lkml
│   │   │   │   │   ├── look_bar.contract.json
│   │   │   │   │   ├── look_custom_measure.contract.json
│   │   │   │   │   ├── look_dims_only.contract.json
│   │   │   │   │   └── ... (+3 more files)
│   │   │   │   ├── skilltest-orders/
│   │   │   │   │   ├── views/
│   │   │   │   │   │   ├── customer_dim.view.lkml
│   │   │   │   │   │   └── order_fact.view.lkml
│   │   │   │   │   ├── skilltest_orders.dashboard.lookml
│   │   │   │   │   └── skilltest_orders.model.lkml
│   │   │   │   ├── skilltest-orders-dynamic/
│   │   │   │   │   ├── views/
│   │   │   │   │   │   ├── customer_dim.view.lkml
│   │   │   │   │   │   └── order_fact.view.lkml
│   │   │   │   │   ├── skilltest_orders.dashboard.lookml
│   │   │   │   │   └── skilltest_orders.model.lkml
│   │   │   │   └── sources.json
│   │   │   ├── scripts/
│   │   │   │   ├── lib/
│   │   │   │   │   ├── lkml.mjs
│   │   │   │   │   └── looker-api.mjs
│   │   │   │   ├── fetch_looker_dashboard.py
│   │   │   │   ├── fetch_looker_look.py
│   │   │   │   ├── looker-render-dashboard.py
│   │   │   │   ├── looker-render-look.py
│   │   │   │   ├── looker_api.py
│   │   │   │   └── parse_lookml_dashboard.py
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   ├── read-metabase/
│   │   │   ├── assessment/
│   │   │   │   ├── fixtures/
│   │   │   │   │   ├── 101.card.json
│   │   │   │   │   ├── 102.card.json
│   │   │   │   │   ├── 103.card.json
│   │   │   │   │   ├── 104.card.json
│   │   │   │   │   ├── 201.dashboard.json
│   │   │   │   │   └── 202.dashboard.json
│   │   │   │   ├── refs/
│   │   │   │   │   ├── mb-rest.md
│   │   │   │   │   ├── scoring-rubric.md
│   │   │   │   │   └── usage-telemetry.md
│   │   │   │   ├── scripts/
│   │   │   │   │   ├── discover-metabase.sh
│   │   │   │   │   ├── dup-dashboards.py
│   │   │   │   │   ├── mb-bulk-split.py
│   │   │   │   │   ├── pmbql-normalize.mjs
│   │   │   │   │   ├── render-report.mjs
│   │   │   │   │   └── score-coverage.mjs
│   │   │   │   ├── PRIVACY.md
│   │   │   │   ├── README.md
│   │   │   │   └── SKILL.md
│   │   │   ├── converter/
│   │   │   │   └── pmbql-normalize.mjs
│   │   │   ├── samples/
│   │   │   │   ├── e2e-sales/
│   │   │   │   │   ├── data.json
│   │   │   │   │   ├── export.json
│   │   │   │   │   └── sources.json
│   │   │   │   ├── bq-estate.card.json
│   │   │   │   ├── complex-ops.dashboard.json
│   │   │   │   ├── exec-overview.dashboard.json
│   │   │   │   ├── legacy-grid.dashboard.json
│   │   │   │   └── ... (+11 more files)
│   │   │   ├── scripts/
│   │   │   │   ├── lib/
│   │   │   │   │   ├── metabase-api.mjs
│   │   │   │   │   └── pmbql-normalize.mjs
│   │   │   │   ├── get-metabase-session.sh
│   │   │   │   └── metabase-discover.sh
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   ├── read-microstrategy/
│   │   │   ├── assessment/
│   │   │   │   ├── scripts/
│   │   │   │   │   ├── assess.py
│   │   │   │   │   └── dup-dashboards.py
│   │   │   │   ├── PRIVACY.md
│   │   │   │   └── SKILL.md
│   │   │   ├── refs/
│   │   │   │   └── mstr-rest-api.md
│   │   │   ├── samples/
│   │   │   │   ├── e2e-sales/
│   │   │   │   │   ├── bundle.json
│   │   │   │   │   ├── data.json
│   │   │   │   │   └── sources.json
│   │   │   │   ├── BUILD_SPEC.md
│   │   │   │   ├── ae_winners.json
│   │   │   │   ├── build_schema.py
│   │   │   │   ├── bundle-charts.json
│   │   │   │   └── ... (+5 more files)
│   │   │   ├── scripts/
│   │   │   │   ├── lib/
│   │   │   │   │   └── mstr-api.mjs
│   │   │   │   ├── extract-cube.py
│   │   │   │   ├── extract_datamodel.py
│   │   │   │   ├── microstrategy-render-source.py
│   │   │   │   └── mstr.py
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   ├── read-mode/
│   │   │   ├── assessment/
│   │   │   │   ├── scripts/
│   │   │   │   │   └── dup-dashboards.py
│   │   │   │   └── SKILL.md
│   │   │   ├── samples/
│   │   │   │   ├── e2e-sales/
│   │   │   │   │   ├── data.json
│   │   │   │   │   ├── report.json
│   │   │   │   │   └── sources.json
│   │   │   │   ├── query-run-succeeded.json
│   │   │   │   ├── report-fixture.json
│   │   │   │   └── report-r1.json
│   │   │   ├── scripts/
│   │   │   │   ├── lib/
│   │   │   │   │   ├── mode-api.mjs
│   │   │   │   │   └── mode_rest.rb
│   │   │   │   └── mode-discover.rb
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   ├── read-omni/
│   │   │   ├── assessment/
│   │   │   │   ├── scripts/
│   │   │   │   │   ├── dup-dashboards.py
│   │   │   │   │   └── omni-inventory.rb
│   │   │   │   └── SKILL.md
│   │   │   ├── refs/
│   │   │   │   └── omni-source-contract.md
│   │   │   ├── samples/
│   │   │   │   ├── complex-retail/
│   │   │   │   │   ├── public/
│   │   │   │   │   │   ├── orders.view
│   │   │   │   │   │   ├── products.view
│   │   │   │   │   │   ├── returns.view
│   │   │   │   │   │   └── users.view
│   │   │   │   │   ├── dashboard-export.json
│   │   │   │   │   ├── model.yaml
│   │   │   │   │   ├── orders.topic
│   │   │   │   │   └── relationships.yaml
│   │   │   │   ├── e2e-sales/
│   │   │   │   │   ├── main/
│   │   │   │   │   │   ├── orders.view
│   │   │   │   │   │   └── users.view
│   │   │   │   │   ├── dashboard-export.json
│   │   │   │   │   ├── data.json
│   │   │   │   │   ├── orders.topic
│   │   │   │   │   ├── relationships.yaml
│   │   │   │   │   └── sources.json
│   │   │   │   └── orders-overview/
│   │   │   │       ├── public/
│   │   │   │       │   ├── orders.view
│   │   │   │       │   ├── scratch.query.view
│   │   │   │       │   └── users.view
│   │   │   │       ├── dashboard-export.json
│   │   │   │       ├── model.yaml
│   │   │   │       ├── orders.topic
│   │   │   │       └── relationships.yaml
│   │   │   ├── scripts/
│   │   │   │   ├── lib/
│   │   │   │   │   ├── omni-api.mjs
│   │   │   │   │   ├── omni_export.rb
│   │   │   │   │   ├── omni_model.rb
│   │   │   │   │   └── omni_rest.rb
│   │   │   │   └── omni-discover.rb
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   ├── read-powerbi/
│   │   │   ├── assessment/
│   │   │   │   ├── fixtures/
│   │   │   │   │   └── sample-readout/
│   │   │   │   │       ├── README.md
│   │   │   │   │       ├── complexity.json
│   │   │   │   │       ├── inventory.json
│   │   │   │   │       ├── migration-plan.json
│   │   │   │   │       └── ... (+3 more files)
│   │   │   │   ├── refs/
│   │   │   │   │   ├── fabric-fields.md
│   │   │   │   │   ├── output-shapes.md
│   │   │   │   │   ├── readout-template.md
│   │   │   │   │   └── token-model.json
│   │   │   │   ├── scripts/
│   │   │   │   │   ├── build-shortlist.rb
│   │   │   │   │   ├── dup-dashboards.py
│   │   │   │   │   ├── fabric-inventory.py
│   │   │   │   │   ├── migration-plan.rb
│   │   │   │   │   ├── probe-admin.py
│   │   │   │   │   ├── probe-admin.rb
│   │   │   │   │   ├── render-readout-html.rb
│   │   │   │   │   ├── render-readout.rb
│   │   │   │   │   ├── requirements.txt
│   │   │   │   │   └── score-complexity.rb
│   │   │   │   ├── PRIVACY.md
│   │   │   │   ├── README.md
│   │   │   │   └── SKILL.md
│   │   │   ├── extract-to-warehouse/
│   │   │   │   └── powerbi-import-to-snowflake/
│   │   │   │       ├── fixtures/
│   │   │   │       │   └── sample-manifest.json
│   │   │   │       ├── refs/
│   │   │   │       │   ├── naming-alignment.md
│   │   │   │       │   ├── pagination.md
│   │   │   │       │   ├── sync-and-grant.md
│   │   │   │       │   └── what-gets-landed.md
│   │   │   │       ├── scripts/
│   │   │   │       │   └── pbi_import_to_snowflake.py
│   │   │   │       ├── PRIVACY.md
│   │   │   │       ├── README.md
│   │   │   │       └── SKILL.md
│   │   │   ├── samples/
│   │   │   │   ├── complex-pbip/
│   │   │   │   │   ├── Retail.Report/
│   │   │   │   │   │   ├── StaticResources/
│   │   │   │   │   │   │   └── SharedResources/
│   │   │   │   │   │   │       └── BaseThemes/
│   │   │   │   │   │   │           └── CY24SU10.json
│   │   │   │   │   │   ├── definition/
│   │   │   │   │   │   │   ├── bookmarks/
│   │   │   │   │   │   │   │   ├── bm1.bookmark.json
│   │   │   │   │   │   │   │   └── bookmarks.json
│   │   │   │   │   │   │   ├── pages/
│   │   │   │   │   │   │   │   ├── detail/
│   │   │   │   │   │   │   │   │   ├── visuals/
│   │   │   │   │   │   │   │   │   │   ├── fn1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── m1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── mp1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── sc1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   └── t1/
│   │   │   │   │   │   │   │   │   │       └── visual.json
│   │   │   │   │   │   │   │   │   └── page.json
│   │   │   │   │   │   │   │   ├── drill/
│   │   │   │   │   │   │   │   │   ├── visuals/
│   │   │   │   │   │   │   │   │   │   ├── d1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── d2/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── d3/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   └── d4/
│   │   │   │   │   │   │   │   │   │       └── visual.json
│   │   │   │   │   │   │   │   │   └── page.json
│   │   │   │   │   │   │   │   ├── overview/
│   │   │   │   │   │   │   │   │   ├── visuals/
│   │   │   │   │   │   │   │   │   │   ├── btn1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── c1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── c2/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── c3/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── c4/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── img1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── sl1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── sl2/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── sl3/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── txt1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── v1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── v2/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── v3/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── v4/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── v5/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── v6/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── v7/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   └── v8/
│   │   │   │   │   │   │   │   │   │       └── visual.json
│   │   │   │   │   │   │   │   │   └── page.json
│   │   │   │   │   │   │   │   ├── returns/
│   │   │   │   │   │   │   │   │   ├── visuals/
│   │   │   │   │   │   │   │   │   │   ├── rc1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── rc2/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── rc3/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── rd1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── rg1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── rg2/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── rk1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── rm1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── rs1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── rs2/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── rs3/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── rt1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── rv1/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   ├── rv2/
│   │   │   │   │   │   │   │   │   │   │   └── visual.json
│   │   │   │   │   │   │   │   │   │   └── rv3/
│   │   │   │   │   │   │   │   │   │       └── visual.json
│   │   │   │   │   │   │   │   │   └── page.json
│   │   │   │   │   │   │   │   └── pages.json
│   │   │   │   │   │   │   ├── report.json
│   │   │   │   │   │   │   └── version.json
│   │   │   │   │   │   └── definition.pbir
│   │   │   │   │   ├── Retail.SemanticModel/
│   │   │   │   │   │   ├── definition/
│   │   │   │   │   │   │   ├── roles/
│   │   │   │   │   │   │   │   ├── Online Only.tmdl
│   │   │   │   │   │   │   │   └── West Managers.tmdl
│   │   │   │   │   │   │   ├── tables/
│   │   │   │   │   │   │   │   ├── Big Order Threshold.tmdl
│   │   │   │   │   │   │   │   ├── Calendar.tmdl
│   │   │   │   │   │   │   │   ├── Category.tmdl
│   │   │   │   │   │   │   │   ├── Customer.tmdl
│   │   │   │   │   │   │   │   └── ... (+4 more files)
│   │   │   │   │   │   │   ├── expressions.tmdl
│   │   │   │   │   │   │   ├── model.tmdl
│   │   │   │   │   │   │   └── relationships.tmdl
│   │   │   │   │   │   └── definition.pbism
│   │   │   │   │   └── Retail.pbip
│   │   │   │   ├── conditional_formats/
│   │   │   │   │   ├── matrix_databars_bcapps.visual.json
│   │   │   │   │   ├── tableEx_gradient_databars.visual.json
│   │   │   │   │   └── tableEx_rules_thresholds.visual.json
│   │   │   │   ├── native_query_cor_pl/
│   │   │   │   │   └── model.bim
│   │   │   │   ├── sales-pbip/
│   │   │   │   │   ├── Sales.Report/
│   │   │   │   │   │   ├── definition/
│   │   │   │   │   │   │   └── pages/
│   │   │   │   │   │   │       ├── p1/
│   │   │   │   │   │   │       │   ├── visuals/
│   │   │   │   │   │   │       │   │   ├── v1/
│   │   │   │   │   │   │       │   │   │   └── visual.json
│   │   │   │   │   │   │       │   │   ├── v2/
│   │   │   │   │   │   │       │   │   │   └── visual.json
│   │   │   │   │   │   │       │   │   ├── v3/
│   │   │   │   │   │   │       │   │   │   └── visual.json
│   │   │   │   │   │   │       │   │   └── v4/
│   │   │   │   │   │   │       │   │       └── visual.json
│   │   │   │   │   │   │       │   └── page.json
│   │   │   │   │   │   │       └── pages.json
│   │   │   │   │   │   └── definition.pbir
│   │   │   │   │   └── Sales.SemanticModel/
│   │   │   │   │       ├── definition/
│   │   │   │   │       │   ├── roles/
│   │   │   │   │       │   │   └── West.tmdl
│   │   │   │   │       │   ├── tables/
│   │   │   │   │       │   │   ├── Customer.tmdl
│   │   │   │   │       │   │   └── Sales.tmdl
│   │   │   │   │       │   ├── expressions.tmdl
│   │   │   │   │       │   ├── model.tmdl
│   │   │   │   │       │   └── relationships.tmdl
│   │   │   │   │       └── definition.pbism
│   │   │   │   ├── sqlite-pbip/
│   │   │   │   │   ├── Shop.Report/
│   │   │   │   │   │   ├── definition/
│   │   │   │   │   │   │   └── pages/
│   │   │   │   │   │   │       ├── p1/
│   │   │   │   │   │   │       │   ├── visuals/
│   │   │   │   │   │   │       │   │   ├── kpi/
│   │   │   │   │   │   │       │   │   │   └── visual.json
│   │   │   │   │   │   │       │   │   ├── rank/
│   │   │   │   │   │   │       │   │   │   └── visual.json
│   │   │   │   │   │   │       │   │   ├── reg/
│   │   │   │   │   │   │       │   │   │   └── visual.json
│   │   │   │   │   │   │       │   │   ├── size/
│   │   │   │   │   │   │       │   │   │   └── visual.json
│   │   │   │   │   │   │       │   │   ├── sl1/
│   │   │   │   │   │   │       │   │   │   └── visual.json
│   │   │   │   │   │   │       │   │   ├── sl2/
│   │   │   │   │   │   │       │   │   │   └── visual.json
│   │   │   │   │   │   │       │   │   ├── tab/
│   │   │   │   │   │   │       │   │   │   └── visual.json
│   │   │   │   │   │   │       │   │   └── trend/
│   │   │   │   │   │   │       │   │       └── visual.json
│   │   │   │   │   │   │       │   └── page.json
│   │   │   │   │   │   │       └── pages.json
│   │   │   │   │   │   └── definition.pbir
│   │   │   │   │   └── Shop.SemanticModel/
│   │   │   │   │       ├── definition.pbism
│   │   │   │   │       └── model.bim
│   │   │   │   ├── fixture_01_mechanical.bim
│   │   │   │   ├── fixture_02_time_intelligence.bim
│   │   │   │   ├── fixture_03_filter_context.bim
│   │   │   │   ├── fixture_04_iterators_rank_var.bim
│   │   │   │   └── ... (+7 more files)
│   │   │   ├── scripts/
│   │   │   │   ├── lib/
│   │   │   │   │   └── powerbi/
│   │   │   │   │       ├── calctable.mjs
│   │   │   │   │       ├── daxfmt.mjs
│   │   │   │   │       ├── daxparse.mjs
│   │   │   │   │       ├── mparse.mjs
│   │   │   │   │       ├── pbi-read.mjs
│   │   │   │   │       ├── tmdl.mjs
│   │   │   │   │       └── zip.mjs
│   │   │   │   ├── export-pbi-pages.py
│   │   │   │   ├── extract-bookmarks.py
│   │   │   │   ├── extract-model-pbix.py
│   │   │   │   ├── extract-pbir.py
│   │   │   │   ├── extract-report-classic.py
│   │   │   │   ├── fabric-auth-check.py
│   │   │   │   ├── fabric-extract-batch.py
│   │   │   │   ├── fabric-extract.py
│   │   │   │   ├── pbi-freshness.py
│   │   │   │   └── pbi_fabric.py
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   ├── read-qlik/
│   │   │   ├── assessment/
│   │   │   │   ├── refs/
│   │   │   │   │   ├── complexity-scoring.md
│   │   │   │   │   ├── output-shapes.md
│   │   │   │   │   ├── readout-template.md
│   │   │   │   │   └── token-model.json
│   │   │   │   ├── scripts/
│   │   │   │   │   ├── dup-dashboards.py
│   │   │   │   │   ├── qlik-inventory.py
│   │   │   │   │   └── render-readout-html.rb
│   │   │   │   ├── PRIVACY.md
│   │   │   │   ├── README.md
│   │   │   │   └── SKILL.md
│   │   │   ├── samples/
│   │   │   │   ├── calendar-sheet-unbuild/
│   │   │   │   │   ├── objects/
│   │   │   │   │   │   └── sheet-overview.json
│   │   │   │   │   ├── app-properties.json
│   │   │   │   │   ├── connections.yml
│   │   │   │   │   ├── corectl.yml
│   │   │   │   │   ├── dimensions.json
│   │   │   │   │   ├── measures.json
│   │   │   │   │   └── script.qvs
│   │   │   │   ├── corectl-country-unbuild/
│   │   │   │   │   ├── objects/
│   │   │   │   │   │   └── sheet-country-overview.json
│   │   │   │   │   ├── app-properties.json
│   │   │   │   │   ├── connections.yml
│   │   │   │   │   ├── corectl.yml
│   │   │   │   │   ├── dimensions.json
│   │   │   │   │   ├── measures.json
│   │   │   │   │   └── script.qvs
│   │   │   │   ├── crosstab-files-unbuild/
│   │   │   │   │   ├── objects/
│   │   │   │   │   │   └── sheet.json
│   │   │   │   │   ├── app-properties.json
│   │   │   │   │   ├── connections.yml
│   │   │   │   │   ├── corectl.yml
│   │   │   │   │   ├── dimensions.json
│   │   │   │   │   ├── measures.json
│   │   │   │   │   └── script.qvs
│   │   │   │   ├── map-layers/
│   │   │   │   │   ├── map-layout.json
│   │   │   │   │   └── map-properties.json
│   │   │   │   ├── qlikview-retail-prj/
│   │   │   │   │   ├── CH01.xml
│   │   │   │   │   ├── CH02.xml
│   │   │   │   │   ├── CH03.xml
│   │   │   │   │   ├── CH04.xml
│   │   │   │   │   └── ... (+4 more files)
│   │   │   │   ├── retail-orders/
│   │   │   │   │   ├── app-meta.json
│   │   │   │   │   ├── charts.json
│   │   │   │   │   ├── converter-input.json
│   │   │   │   │   ├── converter-out.json
│   │   │   │   │   └── ... (+6 more files)
│   │   │   │   ├── sales-advanced-unbuild/
│   │   │   │   │   ├── objects/
│   │   │   │   │   │   └── sheet-sales.json
│   │   │   │   │   ├── app-properties.json
│   │   │   │   │   ├── connections.yml
│   │   │   │   │   ├── corectl.yml
│   │   │   │   │   ├── dimensions.json
│   │   │   │   │   └── ... (+3 more files)
│   │   │   │   └── README.md
│   │   │   ├── scripts/
│   │   │   │   ├── lib/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   └── args.mjs
│   │   │   │   │   ├── qconn.mjs
│   │   │   │   │   ├── qdisc.mjs
│   │   │   │   │   └── qvs.mjs
│   │   │   │   ├── qlik-connections.mjs
│   │   │   │   ├── qlik-discover.py
│   │   │   │   ├── qlik-onprem-shim.py
│   │   │   │   ├── qlik-prj-discover.py
│   │   │   │   ├── qlik-screenshot.py
│   │   │   │   ├── qlik-unbuild-discover.py
│   │   │   │   ├── qlik_design_manifest.py
│   │   │   │   ├── qlik_load_expr.py
│   │   │   │   ├── qlik_load_script.py
│   │   │   │   └── qlik_object_props.py
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   ├── read-quicksight/
│   │   │   ├── assessment/
│   │   │   │   ├── fixtures/
│   │   │   │   │   └── sample-readout/
│   │   │   │   │       ├── README.md
│   │   │   │   │       ├── complexity.json
│   │   │   │   │       ├── inventory.json
│   │   │   │   │       ├── migration-plan.json
│   │   │   │   │       ├── readout.md
│   │   │   │   │       └── shortlist.json
│   │   │   │   ├── refs/
│   │   │   │   │   ├── output-shapes.md
│   │   │   │   │   └── readout-template.md
│   │   │   │   ├── scripts/
│   │   │   │   │   ├── build-shortlist.rb
│   │   │   │   │   ├── dup-dashboards.py
│   │   │   │   │   ├── migration-plan.rb
│   │   │   │   │   ├── quicksight-inventory.py
│   │   │   │   │   ├── render-readout-html.rb
│   │   │   │   │   ├── render-readout.rb
│   │   │   │   │   ├── requirements.txt
│   │   │   │   │   └── score-quicksight-complexity.rb
│   │   │   │   ├── PRIVACY.md
│   │   │   │   ├── README.md
│   │   │   │   └── SKILL.md
│   │   │   ├── samples/
│   │   │   │   ├── complex-retail/
│   │   │   │   │   ├── analysis.json
│   │   │   │   │   ├── dataset-orders-enriched.json
│   │   │   │   │   └── dataset-regional-targets.json
│   │   │   │   ├── e2e-sales/
│   │   │   │   │   ├── analysis.json
│   │   │   │   │   ├── data.json
│   │   │   │   │   ├── dataset.json
│   │   │   │   │   └── sources.json
│   │   │   │   ├── dataset-orders-enriched.json
│   │   │   │   └── orders-overview-analysis.json
│   │   │   ├── scripts/
│   │   │   │   ├── quicksight-discover.py
│   │   │   │   └── quicksight-render-source.py
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   ├── read-sisense/
│   │   │   ├── assessment/
│   │   │   │   ├── scripts/
│   │   │   │   │   └── assess.py
│   │   │   │   ├── PRIVACY.md
│   │   │   │   └── SKILL.md
│   │   │   ├── refs/
│   │   │   │   └── sisense-rest-api.md
│   │   │   ├── samples/
│   │   │   │   ├── complex-retail/
│   │   │   │   │   ├── dashboards.json
│   │   │   │   │   └── model_ecommerce.json
│   │   │   │   ├── e2e-sales/
│   │   │   │   │   ├── dashboards.json
│   │   │   │   │   ├── data.json
│   │   │   │   │   ├── model.json
│   │   │   │   │   └── sources.json
│   │   │   │   ├── dashboards.json
│   │   │   │   └── model_ecommerce.json
│   │   │   ├── scripts/
│   │   │   │   ├── lib/
│   │   │   │   │   └── sisense-api.mjs
│   │   │   │   ├── discover.py
│   │   │   │   └── sisense-auth.sh
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   ├── read-spotfire/
│   │   │   ├── assessment/
│   │   │   │   ├── fixtures/
│   │   │   │   │   ├── full/
│   │   │   │   │   │   └── manifest.json
│   │   │   │   │   └── metadata-only/
│   │   │   │   │       └── library-items.json
│   │   │   │   ├── refs/
│   │   │   │   │   ├── complexity-scoring.md
│   │   │   │   │   ├── evidence-tiers.md
│   │   │   │   │   └── library-rest-v2.md
│   │   │   │   ├── scripts/
│   │   │   │   │   ├── assess.py
│   │   │   │   │   └── dup-dashboards.py
│   │   │   │   ├── PRIVACY.md
│   │   │   │   ├── README.md
│   │   │   │   ├── SKILL.md
│   │   │   │   └── run-offline.sh
│   │   │   ├── refs/
│   │   │   │   ├── spotfire-exporter.md
│   │   │   │   ├── spotfire-source-map.example.json
│   │   │   │   └── spotfire-source-map.schema.json
│   │   │   ├── samples/
│   │   │   │   ├── complex-retail/
│   │   │   │   │   ├── source-map.json
│   │   │   │   │   └── spotfire-manifest.json
│   │   │   │   ├── e2e-sales/
│   │   │   │   │   ├── data.json
│   │   │   │   │   ├── source-map.json
│   │   │   │   │   ├── sources.json
│   │   │   │   │   └── spotfire-manifest.json
│   │   │   │   ├── source-map.json
│   │   │   │   └── spotfire-manifest.json
│   │   │   ├── scripts/
│   │   │   │   ├── export_spotfire_manifest.py
│   │   │   │   └── inspect_dxp.py
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   ├── read-streamlit/
│   │   │   ├── assessment/
│   │   │   │   ├── refs/
│   │   │   │   │   └── migration-readout.md
│   │   │   │   ├── scripts/
│   │   │   │   │   ├── assess-streamlit.py
│   │   │   │   │   └── dup-dashboards.py
│   │   │   │   └── SKILL.md
│   │   │   ├── converter/
│   │   │   │   ├── analyzer.py
│   │   │   │   └── model.py
│   │   │   ├── samples/
│   │   │   │   ├── complex-retail/
│   │   │   │   │   ├── pages/
│   │   │   │   │   │   └── 2_Returns.py
│   │   │   │   │   ├── sql/
│   │   │   │   │   │   └── orders.sql
│   │   │   │   │   └── streamlit_app.py
│   │   │   │   ├── e2e-app/
│   │   │   │   │   ├── data.json
│   │   │   │   │   ├── sources.json
│   │   │   │   │   └── streamlit_app.py
│   │   │   │   ├── retail-fulfillment-control-tower/
│   │   │   │   │   ├── .streamlit/
│   │   │   │   │   │   └── config.toml
│   │   │   │   │   ├── app_pages/
│   │   │   │   │   │   ├── exceptions.py
│   │   │   │   │   │   ├── executive.py
│   │   │   │   │   │   ├── fulfillment.py
│   │   │   │   │   │   └── returns.py
│   │   │   │   │   ├── lib/
│   │   │   │   │   │   ├── data.py
│   │   │   │   │   │   ├── filters.py
│   │   │   │   │   │   └── metrics.py
│   │   │   │   │   ├── sql/
│   │   │   │   │   │   └── orders.sql
│   │   │   │   │   ├── EXPECTED.md
│   │   │   │   │   ├── INTERACTION-VALIDATION.md
│   │   │   │   │   ├── pyproject.toml
│   │   │   │   │   ├── snowflake.yml
│   │   │   │   │   ├── source-validation.sql
│   │   │   │   │   └── streamlit_app.py
│   │   │   │   └── simple-retail/
│   │   │   │       ├── .streamlit/
│   │   │   │       │   └── config.toml
│   │   │   │       ├── pyproject.toml
│   │   │   │       ├── snowflake.yml
│   │   │   │       └── streamlit_app.py
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   ├── read-tableau/
│   │   │   ├── assessment/
│   │   │   │   ├── refs/
│   │   │   │   │   ├── admin-insights-fields.md
│   │   │   │   │   ├── output-shapes.md
│   │   │   │   │   ├── readout-template.md
│   │   │   │   │   └── token-model.json
│   │   │   │   ├── scripts/
│   │   │   │   │   ├── aggregate-complexity.rb
│   │   │   │   │   ├── analyze-datasources.rb
│   │   │   │   │   ├── analyze-users.rb
│   │   │   │   │   ├── analyze-views.rb
│   │   │   │   │   ├── build-shortlist.rb
│   │   │   │   │   ├── consolidation-candidates.rb
│   │   │   │   │   ├── fetch-all-twbs.rb
│   │   │   │   │   ├── fetch-metadata-graph.rb
│   │   │   │   │   ├── get-tableau-token.sh
│   │   │   │   │   ├── inventory-rest.rb
│   │   │   │   │   ├── migration-plan.rb
│   │   │   │   │   ├── probe-admin-insights.rb
│   │   │   │   │   ├── render-readout-html.rb
│   │   │   │   │   ├── render-readout.rb
│   │   │   │   │   ├── setup-tableau.sh
│   │   │   │   │   └── test-predicted-parity.rb
│   │   │   │   ├── PRIVACY.md
│   │   │   │   ├── README.md
│   │   │   │   └── SKILL.md
│   │   │   ├── extract-to-warehouse/
│   │   │   │   └── tableau-vds-to-cdw/
│   │   │   │       ├── refs/
│   │   │   │       │   └── collision-provenance.md
│   │   │   │       ├── scripts/
│   │   │   │       │   ├── test_vds_landing_lib.py
│   │   │   │       │   └── vds_landing_lib.py
│   │   │   │       └── SKILL.md
│   │   │   ├── refs/
│   │   │   │   ├── extract-landing.md
│   │   │   │   └── tableau-rest.md
│   │   │   ├── samples/
│   │   │   │   ├── complex-retail.twb
│   │   │   │   ├── group-fields.twb
│   │   │   │   ├── join-object-graph.twb
│   │   │   │   ├── retail-joins.twb
│   │   │   │   └── ... (+3 more files)
│   │   │   ├── scripts/
│   │   │   │   ├── lib/
│   │   │   │   │   ├── powerbi/
│   │   │   │   │   │   ├── daxfmt.mjs
│   │   │   │   │   │   └── zip.mjs
│   │   │   │   │   ├── streamlit/
│   │   │   │   │   │   └── sqlgen.mjs
│   │   │   │   │   ├── cli_encoding.rb
│   │   │   │   │   ├── fcp_normalize.rb
│   │   │   │   │   ├── mcp_source.rb
│   │   │   │   │   ├── migration_process.rb
│   │   │   │   │   ├── py_resolve.rb
│   │   │   │   │   ├── ruby_compat.rb
│   │   │   │   │   ├── tableau-rest.mjs
│   │   │   │   │   ├── tableau_rest.py
│   │   │   │   │   ├── tableau_rest.rb
│   │   │   │   │   ├── tcalc-parse.mjs
│   │   │   │   │   ├── twb.mjs
│   │   │   │   │   ├── twb_xml.rb
│   │   │   │   │   ├── workdir_guard.py
│   │   │   │   │   ├── workdir_guard.rb
│   │   │   │   │   ├── xml.mjs
│   │   │   │   │   └── zip_extract.rb
│   │   │   │   ├── extract-calc-fields.rb
│   │   │   │   ├── extract-custom-sql.rb
│   │   │   │   ├── extract-custom-views.py
│   │   │   │   ├── fetch-view-data.rb
│   │   │   │   ├── get-tableau-token.py
│   │   │   │   ├── get-tableau-token.sh
│   │   │   │   ├── hydrate-custom-sql.rb
│   │   │   │   ├── import-tableau-mcp.rb
│   │   │   │   ├── land-extracts.py
│   │   │   │   ├── parse-twb-layout.py
│   │   │   │   ├── parse-twb-layout.rb
│   │   │   │   ├── published_datasource.py
│   │   │   │   ├── resolve-published-ds.rb
│   │   │   │   ├── setup-tableau.py
│   │   │   │   ├── setup-tableau.rb
│   │   │   │   ├── tableau-discover.py
│   │   │   │   ├── tableau-discover.rb
│   │   │   │   └── tableau_source.py
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   └── read-thoughtspot/
│   │       ├── assessment/
│   │       │   ├── refs/
│   │       │   │   ├── output-shapes.md
│   │       │   │   ├── readout-template.md
│   │       │   │   └── token-model.json
│   │       │   ├── scripts/
│   │       │   │   ├── dup-dashboards.py
│   │       │   │   ├── render-readout-html.rb
│   │       │   │   ├── render_html.py
│   │       │   │   ├── scan.py
│   │       │   │   └── ts_lib.py
│   │       │   ├── PRIVACY.md
│   │       │   ├── README.md
│   │       │   └── SKILL.md
│   │       ├── samples/
│   │       │   ├── complex-retail/
│   │       │   │   ├── complex_retail_liveboard.tml
│   │       │   │   └── complex_retail_model.tml
│   │       │   ├── e2e-sales/
│   │       │   │   ├── data.json
│   │       │   │   ├── liveboard.tml
│   │       │   │   ├── model.tml
│   │       │   │   ├── sources.json
│   │       │   │   └── tables.tml
│   │       │   ├── complex-retail-liveboard.tml
│   │       │   ├── complex-retail-model.tml
│   │       │   ├── retail-analytics-liveboard.tml
│   │       │   └── retail-analytics-model.tml
│   │       ├── scripts/
│   │       │   ├── lib/
│   │       │   │   └── ts-api.mjs
│   │       │   ├── thoughtspot-render-source.py
│   │       │   ├── ts_discover.py
│   │       │   ├── ts_lib.py
│   │       │   └── ts_screenshot.py
│   │       ├── MANIFEST.json
│   │       └── SKILL.md
│   ├── write/
│   │   ├── write-omni/
│   │   │   ├── refs/
│   │   │   │   └── from-bi-summary.md
│   │   │   ├── scripts/
│   │   │   │   └── lib/
│   │   │   │       └── omni-api.mjs
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   ├── write-powerbi/
│   │   │   ├── refs/
│   │   │   │   └── from-bi-summary.md
│   │   │   ├── scripts/
│   │   │   │   ├── lib/
│   │   │   │   │   └── powerbi/
│   │   │   │   │       ├── args.mjs
│   │   │   │   │       ├── daxfmt.mjs
│   │   │   │   │       ├── desktop.mjs
│   │   │   │   │       ├── fabric.mjs
│   │   │   │   │       ├── kit.mjs
│   │   │   │   │       ├── mquery.mjs
│   │   │   │   │       ├── parity.mjs
│   │   │   │   │       ├── pbip.mjs
│   │   │   │   │       ├── sqlexpr.mjs
│   │   │   │   │       ├── sqlreport.mjs
│   │   │   │   │       └── zip.mjs
│   │   │   │   └── desktop-check.mjs
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   ├── write-quicksight/
│   │   │   ├── refs/
│   │   │   │   └── from-bi-summary.md
│   │   │   ├── scripts/
│   │   │   │   └── lib/
│   │   │   │       ├── powerbi/
│   │   │   │       │   └── daxfmt.mjs
│   │   │   │       └── quicksight/
│   │   │   │           ├── qsdeploy.mjs
│   │   │   │           ├── qskit.mjs
│   │   │   │           └── qsparity.mjs
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   ├── write-streamlit/
│   │   │   ├── refs/
│   │   │   │   └── from-bi-summary.md
│   │   │   ├── scripts/
│   │   │   │   └── lib/
│   │   │   │       └── streamlit/
│   │   │   │           ├── appgen.mjs
│   │   │   │           ├── parity.mjs
│   │   │   │           ├── runtime-py.mjs
│   │   │   │           └── sqlgen.mjs
│   │   │   ├── MANIFEST.json
│   │   │   └── SKILL.md
│   │   └── write-tableau/
│   │       ├── refs/
│   │       │   └── from-bi-summary.md
│   │       ├── scripts/
│   │       │   └── lib/
│   │       │       ├── tableau-rest.mjs
│   │       │       └── xmlw.mjs
│   │       ├── MANIFEST.json
│   │       └── SKILL.md
│   ├── BIM_AGENTS.md
│   ├── README.md
│   └── capability-matrix.json
├── bi-migrator-handoff/
│   ├── design/
│   │   ├── design-systems/
│   │   │   ├── paltech-ds/
│   │   │   │   ├── README.md
│   │   │   │   └── colors_and_type.css
│   │   │   └── pt-palette/
│   │   │       ├── README.md
│   │   │       └── palette-tokens.css
│   │   └── screens/
│   │       ├── Main.dc.html
│   │       ├── NewMigration.dc.html
│   │       ├── Pipeline.dc.html
│   │       ├── Rail.dc.html
│   │       ├── Report.dc.html
│   │       ├── Tests.dc.html
│   │       └── canvas.json
│   ├── reference/
│   │   ├── portage-template.html
│   │   └── q2p-ui-template.html
│   └── CLAUDE.md
├── docs/
│   └── mcp-and-tools-plan.md
├── server/
│   ├── bim/
│   │   ├── __pycache__/   [generated/vendor — excluded]
│   │   ├── api/
│   │   │   ├── __pycache__/   [generated/vendor — excluded]
│   │   │   ├── __init__.py
│   │   │   ├── assistant.py
│   │   │   ├── data_sources.py
│   │   │   ├── extensions.py
│   │   │   ├── jobs.py
│   │   │   ├── projects.py
│   │   │   ├── system.py
│   │   │   └── tests.py
│   │   ├── catalog/
│   │   │   ├── capability-matrix.json
│   │   │   └── seed.json
│   │   ├── pipeline/
│   │   │   ├── __pycache__/   [generated/vendor — excluded]
│   │   │   ├── __init__.py
│   │   │   ├── agent.py
│   │   │   ├── chatbot.py
│   │   │   ├── compiled.py
│   │   │   ├── connections.py
│   │   │   ├── datacheck.py
│   │   │   ├── doctor.py
│   │   │   ├── needs.py
│   │   │   ├── orchestrator.py
│   │   │   ├── precheck.py
│   │   │   ├── sourcedata.py
│   │   │   ├── stages.py
│   │   │   └── test_agent.py
│   │   ├── __init__.py
│   │   ├── assistant.py
│   │   ├── cleanup.py
│   │   ├── common.py
│   │   ├── config.py
│   │   ├── crypto.py
│   │   ├── db.py
│   │   ├── eula.py
│   │   ├── ids.py
│   │   ├── main.py
│   │   ├── mcp_check.py
│   │   ├── models.py
│   │   ├── platforms.py
│   │   ├── questions.py
│   │   ├── results.py
│   │   ├── security.py
│   │   ├── seed.py
│   │   ├── settings.py
│   │   ├── signin_env.py
│   │   ├── static.py
│   │   ├── summarize.py
│   │   ├── vendor_checks.py
│   │   └── views.py
│   ├── bim_mcp/
│   │   ├── __pycache__/   [generated/vendor — excluded]
│   │   ├── app/
│   │   │   ├── __init__.py
│   │   │   └── server.py
│   │   ├── read/
│   │   │   ├── __pycache__/   [generated/vendor — excluded]
│   │   │   ├── qlik/
│   │   │   │   ├── qvf.mjs
│   │   │   │   ├── qvf_unbuild.mjs
│   │   │   │   ├── qvfdata.mjs
│   │   │   │   └── read_qlik.mjs
│   │   │   ├── __init__.py
│   │   │   ├── core.py
│   │   │   ├── qlik.py
│   │   │   ├── qlik_cloud.py
│   │   │   ├── qlik_extract.py
│   │   │   ├── server.py
│   │   │   └── uploads.py
│   │   ├── verify/
│   │   │   ├── __pycache__/   [generated/vendor — excluded]
│   │   │   ├── pbi/
│   │   │   │   ├── datacheck.mjs
│   │   │   │   └── pbipcheck.mjs
│   │   │   ├── __init__.py
│   │   │   ├── core.py
│   │   │   └── server.py
│   │   ├── __init__.py
│   │   ├── __main__.py
│   │   └── paths.py
│   ├── bim_server.egg-info/
│   │   ├── PKG-INFO
│   │   ├── SOURCES.txt
│   │   ├── dependency_links.txt
│   │   ├── entry_points.txt
│   │   ├── requires.txt
│   │   └── top_level.txt
│   ├── tests/
│   │   ├── __pycache__/   [generated/vendor — excluded]
│   │   ├── fixtures/
│   │   │   └── qlik/
│   │   │       ├── crosstab-files-unbuild/
│   │   │       │   ├── objects/
│   │   │       │   │   └── sheet.json
│   │   │       │   ├── app-properties.json
│   │   │       │   ├── connections.yml
│   │   │       │   ├── corectl.yml
│   │   │       │   ├── dimensions.json
│   │   │       │   ├── measures.json
│   │   │       │   └── script.qvs
│   │   │       ├── retail-orders/
│   │   │       │   ├── app-meta.json
│   │   │       │   ├── charts.json
│   │   │       │   ├── converter-input.json
│   │   │       │   ├── dimensions.json
│   │   │       │   └── ... (+4 more files)
│   │   │       └── sales-advanced-unbuild/
│   │   │           ├── objects/
│   │   │           │   └── sheet-sales.json
│   │   │           ├── app-properties.json
│   │   │           ├── connections.yml
│   │   │           ├── corectl.yml
│   │   │           ├── dimensions.json
│   │   │           └── ... (+3 more files)
│   │   ├── conftest.py
│   │   ├── test_api.py
│   │   ├── test_compiled.py
│   │   ├── test_compiled_sources.py
│   │   ├── test_compiled_targets.py
│   │   ├── test_connections.py
│   │   ├── test_datacheck.py
│   │   ├── test_pipeline.py
│   │   ├── test_read.py
│   │   ├── test_skills.py
│   │   ├── test_vendor_checks.py
│   │   ├── test_verify.py
│   │   └── verify_fixtures.py
│   ├── README.md
│   └── pyproject.toml
├── web/
│   ├── .angular/   [generated/vendor — excluded]
│   ├── dist/   [generated/vendor — excluded]
│   ├── node_modules/   [generated/vendor — excluded]
│   ├── public/
│   │   └── favicon.ico
│   ├── src/
│   │   ├── app/
│   │   │   ├── core/
│   │   │   │   ├── activity.store.ts
│   │   │   │   ├── api.service.ts
│   │   │   │   ├── connections.store.ts
│   │   │   │   ├── customize.store.ts
│   │   │   │   ├── live-status.ts
│   │   │   │   ├── migration.store.ts
│   │   │   │   ├── notify.service.ts
│   │   │   │   ├── one-shot-param.ts
│   │   │   │   ├── projects.store.ts
│   │   │   │   ├── sample-data.ts
│   │   │   │   ├── settings.store.ts
│   │   │   │   ├── source-data.ts
│   │   │   │   ├── source-uploads.ts
│   │   │   │   ├── test-library.store.ts
│   │   │   │   └── tools.ts
│   │   │   ├── pages/
│   │   │   │   ├── activity/
│   │   │   │   │   └── activity.ts
│   │   │   │   ├── assistant/
│   │   │   │   │   ├── assistant.css
│   │   │   │   │   ├── assistant.html
│   │   │   │   │   └── assistant.ts
│   │   │   │   ├── connections/
│   │   │   │   │   ├── connections.css
│   │   │   │   │   ├── connections.html
│   │   │   │   │   └── connections.ts
│   │   │   │   ├── customize/
│   │   │   │   │   ├── customize.css
│   │   │   │   │   ├── customize.html
│   │   │   │   │   └── customize.ts
│   │   │   │   ├── migration/
│   │   │   │   │   ├── analysis.html
│   │   │   │   │   ├── analysis.ts
│   │   │   │   │   ├── changes.ts
│   │   │   │   │   ├── connect.html
│   │   │   │   │   ├── connect.ts
│   │   │   │   │   ├── desktop-card.ts
│   │   │   │   │   ├── gap-review.ts
│   │   │   │   │   ├── migration-shell.css
│   │   │   │   │   ├── migration-shell.html
│   │   │   │   │   ├── migration-shell.ts
│   │   │   │   │   ├── pipeline.css
│   │   │   │   │   ├── pipeline.html
│   │   │   │   │   ├── pipeline.ts
│   │   │   │   │   ├── questions-card.ts
│   │   │   │   │   ├── report.html
│   │   │   │   │   ├── report.ts
│   │   │   │   │   ├── scope.css
│   │   │   │   │   ├── scope.html
│   │   │   │   │   ├── scope.ts
│   │   │   │   │   ├── source-upload.ts
│   │   │   │   │   ├── stage-checks.ts
│   │   │   │   │   ├── stage-results.ts
│   │   │   │   │   ├── tests-live.ts
│   │   │   │   │   ├── tests.css
│   │   │   │   │   ├── tests.html
│   │   │   │   │   ├── tests.ts
│   │   │   │   │   └── thread-questions.ts
│   │   │   │   ├── new-migration/
│   │   │   │   │   ├── new-migration.css
│   │   │   │   │   ├── new-migration.html
│   │   │   │   │   └── new-migration.ts
│   │   │   │   ├── overview/
│   │   │   │   │   ├── overview.css
│   │   │   │   │   ├── overview.html
│   │   │   │   │   └── overview.ts
│   │   │   │   ├── projects/
│   │   │   │   │   ├── project-detail.html
│   │   │   │   │   ├── project-detail.ts
│   │   │   │   │   ├── projects.html
│   │   │   │   │   └── projects.ts
│   │   │   │   ├── settings/
│   │   │   │   │   ├── settings.css
│   │   │   │   │   ├── settings.html
│   │   │   │   │   └── settings.ts
│   │   │   │   └── test-library/
│   │   │   │       ├── test-library.css
│   │   │   │       ├── test-library.html
│   │   │   │       └── test-library.ts
│   │   │   ├── ui/
│   │   │   │   ├── activity-feed.css
│   │   │   │   ├── activity-feed.html
│   │   │   │   ├── activity-feed.ts
│   │   │   │   ├── changes-list.ts
│   │   │   │   ├── icon.ts
│   │   │   │   ├── markdown.ts
│   │   │   │   ├── rail.css
│   │   │   │   ├── rail.html
│   │   │   │   ├── rail.ts
│   │   │   │   ├── report-picker.ts
│   │   │   │   └── tool-tile.ts
│   │   │   ├── app.config.ts
│   │   │   ├── app.routes.ts
│   │   │   └── app.ts
│   │   ├── styles/
│   │   │   └── paltech-tokens.css
│   │   ├── index.html
│   │   ├── main.ts
│   │   └── styles.css
│   ├── .editorconfig
│   ├── .gitignore
│   ├── .prettierrc
│   ├── README.md
│   ├── angular.json
│   ├── package-lock.json
│   ├── package.json
│   ├── proxy.conf.json
│   ├── tsconfig.app.json
│   ├── tsconfig.json
│   └── tsconfig.spec.json
├── .gitignore
├── HANDOVER.md
└── PROJECT_REFERENCE.md
```
