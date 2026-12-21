# P04 — Web front end (web/): Angular 21 + PrimeNG SPA

> Status: IN PROGRESS — sections appended as reading proceeds. Overview, tree, route/API tables, flows, glossary, warnings at the end.

## 3. File-by-file reference

Conventions: **Imp** = importance 0–100% (how central the file is to the running app). "Reverse deps" = files that import it. All components are **standalone** (no NgModules), nearly all use `ChangeDetectionStrategy.OnPush`, state lives in Angular **signals** (`signal`, `computed`, `effect`, `input`, `output`, `model`), DI via `inject()`. The app is **zoneless** (no zone.js dependency).

### 3.1 Project / build configuration (web/)

#### `web/package.json` (33 lines) — Imp 70%
- `name: "web"`, `version: "0.0.0"`, `private: true`, `packageManager: "npm@11.16.0"`.
- Scripts: `ng`; `start` = `ng serve`; `build` = `ng build`; `watch` = `ng build --watch --configuration development`; `test` = `ng test` (no spec files exist and no `test` target in angular.json — dead).
- Dependencies: `@angular/cdk ^21.2.14`, `@angular/common|compiler|core|forms|platform-browser|router ^21.2.0`, `@primeuix/themes ^3.1.1`, `primeng ^21.1.10`, `rxjs ~7.8.0`, `tslib ^2.3.0`.
- DevDependencies: `@angular/build ^21.2.31`, `@angular/cli ^21.2.31`, `@angular/compiler-cli ^21.2.0`, `prettier ^3.8.1`, `typescript ~5.9.2`.
- No `zone.js` → zoneless (Angular 21 default). `.angular/cache/21.2.31/` exists (compiler cache) — the installed CLI is 21.2.31.
- `package-lock.json` (8006 lines) and `node_modules/` — not read (lockfile/vendor).

#### `web/angular.json` (99 lines) — Imp 60%
- Single project `web`, `projectType: application`, `root: ""`, `sourceRoot: "src"`, `prefix: "app"`. Schematics `skipTests: true` for class/component/directive/guard/interceptor/pipe/resolver/service.
- `build`: `@angular/build:application` (esbuild), `browser: src/main.ts`, `tsConfig: tsconfig.app.json`, assets = all of `public/` (glob `**/*`), styles = `src/styles.css` only (tokens imported from it).
  - `production` (default): budgets initial warn 750 kB / error 1.5 MB; anyComponentStyle warn 16 kB / error 32 kB; `outputHashing: all`.
  - `development`: `optimization: false`, `extractLicenses: false`, `sourceMap: true`.
- `serve`: `@angular/build:dev-server`, `proxyConfig: proxy.conf.json`, default `development`.
- Output → `dist/web/browser/` (default for application builder).

#### `web/tsconfig.json` (30 lines) — Imp 30%
- `strict`, `noImplicitOverride`, `noPropertyAccessFromIndexSignature`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `skipLibCheck`, `isolatedModules`, `experimentalDecorators`, `importHelpers`, `target ES2022`, `module preserve`.
- `angularCompilerOptions`: `strictInjectionParameters`, `strictInputAccessModifiers`, `strictTemplates`, `enableI18nLegacyMessageIdFormat: false`. References `tsconfig.app.json`.

#### `web/tsconfig.app.json` (15 lines) — Imp 20%
- Extends root; `outDir ./out-tsc/app`, `types: []`; include `src/**/*.ts`, exclude `src/**/*.spec.ts`.

#### `web/tsconfig.spec.json` (15 lines) — Imp 2% (dead)
- `types: ["vitest/globals"]`, include `src/**/*.d.ts`, `src/**/*.spec.ts`. No `.spec.ts` files exist, vitest isn't a dependency, angular.json has no `test` target → `npm test` fails. Dead config.

#### `web/proxy.conf.json` (8 lines) — Imp 60%
- `"/api"` → `target: "http://127.0.0.1:8765"`, `secure: false`, `changeOrigin: false`, `logLevel: "warn"`. Used by `ng serve` (port 4200). `changeOrigin:false` keeps `Host: localhost:4200`, which `server/bim/security.py: LocalOnly` accepts (hostname `localhost`); the Origin `http://localhost:4200` must be in the backend's allowed dev origins.

#### `web/README.md` (122 lines) — Imp 40% (documentation)
- Angular 21 standalone + signals + zoneless + PrimeNG 21; PalTech tokens; built from design handoff `../bi-migrator-handoff/` (see its `CLAUDE.md`).
- `npm install`, `npm start` (http://localhost:4200), `npm run build` → `dist/web`.
- Two modes shown in the left menu: **"Backend connected"** vs **"Sample data · backend not running"**.
- Live behaviour documented: New migration → `POST /api/jobs` and starts Pre-check; Pipeline polls every second; Reject/Re-run carry the message box text; "Checks and system lines show in the chat with a 'Check ·' or 'System ·' label"; **Changes required** (live) = converter gaps + number checks from bim-verify, each needs decision + reason, Validation waits for number checks and Publish for gaps (`pages/migration/gap-review.ts`); Analysis & Scope live for Qlik (.zip upload); "Connect, Report and Tests need bim-write / bim-verify lint and the test agent; for migrations other than the sample they say so and link to the sample's version" (partly stale — the code now has live Report/Tests/Desktop panels); Sales Analysis (JOB-2026-0112-01) runs live and keeps sample tabs, its Semantic model results labelled sample figures; offline only the sample opens and stages run on a timer.
- "What is real" list; platforms from `capability-matrix.json` (17 sources, 5 targets — Power BI, Tableau, QuickSight, Streamlit, Omni — 80 routes; "Sigma was removed from scope on 9-Dec-2026"); Customize: "the 26 skills", vendor MCPs, planned `bim-read/convert/write/verify`; Pipeline: "move through the 5 stages" (code has **6** stages); Activity CSV export; Settings in localStorage.
- Layout table; `@pt/palette` not on public npm → PrimeNG Aura recoloured + stand-ins `pt-icon`, `pt-tool-tile`.
- Not built yet: dark theme, real logo/tool icons, live content for several tabs. Several screens "designed in code… Worth a design review".

#### `web/.editorconfig` (17), `web/.prettierrc` (12), `web/.gitignore` (44) — Imp 5%
- editorconfig: utf-8, 2-space, single quotes for `.ts`. Prettier: `printWidth 100`, `singleQuote`, `angular` parser for `*.html`. gitignore: `/dist`, `/node_modules`, `/.angular/cache`, `/out-tsc`, IDE files… (so the shipped `dist/` is a build artefact that would normally be ignored).

#### `web/public/favicon.ico` (binary, 15 086 bytes) — Imp 5%
- Default favicon, copied to build output root.

#### `web/dist/**` — BUILD ARTEFACT (not read line by line)
- 57 files, ~1.6 MB: `dist/web/3rdpartylicenses.txt`, `dist/web/prerendered-routes.json`, `dist/web/browser/index.html`, `dist/web/browser/main-K2TBVPDR.js`, `dist/web/browser/styles-Y3TN2NPD.css`, `dist/web/browser/favicon.ico`, and ~51 `dist/web/browser/chunk-*.js` (lazy route chunks + shared chunks).
- Production output of `ng build` from `web/src`. Served by **`server/bim/static.py: mount_spa(app, web_dir)`** — catch-all `GET /{path:path}` (excluded from schema): 404 for `api/*`; placeholder HTML ("BI Migrator backend is running… The web app hasn't been built. Run `npm run build` in `web/`…") if `index.html` is missing; serves real files inside the build folder (path-traversal guarded by `is_relative_to(root)`); otherwise `index.html` with `Cache-Control: no-cache` (SPA fallback for client routes). Freshness vs src cannot be verified without rebuilding.

### 3.2 Bootstrap & shell

#### `web/src/index.html` (16 lines) — Imp 50%
- `<title>BI Migrator</title>`, `<base href="/">`, viewport, favicon; Google Fonts preconnect + stylesheet: **Figtree** 400–800, **JetBrains Mono** 400–600, **Plus Jakarta Sans** 700. Body `<app-root>`. Fonts come from the internet → offline machines fall back to system fonts.

#### `web/src/main.ts` (6 lines) — Imp 100%
- `bootstrapApplication(App, appConfig).catch((err) => console.error(err))`.

#### `web/src/app/app.config.ts` (36 lines) — Imp 100%
- `PalTechPreset = definePreset(Aura, { semantic: { primary: {50:'#f7f7ff',100:'#ececfe',200:'#d9d9fd',300:'#c3c3fb',400:'#9b9bf7',500:'#5353ef',600:'#3a3ac8',700:'#2b2b9a',800:'#1c1c6b',900:'#12124a',950:'#0c0c33'} } })` — brand `#5353EF`.
- Providers: `provideBrowserGlobalErrorListeners()`; `provideHttpClient(withFetch(), withInterceptors([bimClientHeader]))`; `provideRouter(routes, withComponentInputBinding(), withInMemoryScrolling({ scrollPositionRestoration: 'top', anchorScrolling: 'enabled' }))`; `providePrimeNG({ theme: { preset: PalTechPreset, options: { darkModeSelector: '.app-dark', cssLayer: { name: 'primeng' } } } })`; `MessageService`.
- `withComponentInputBinding()` → route params (`:id`) bind to component `input()`s named `id`.
- Deps: `app.routes.ts`, `core/api.service.ts`. Reverse: `main.ts`.

#### `web/src/app/app.routes.ts` (33 lines) — Imp 100%
- All routes lazy `loadComponent`. See §4. Child routes of `migrations/:id` have **hard-coded titles "… · Sales Analysis"** whatever migration is open. `migrations` → redirect `migrations/JOB-2026-0112-01` (`SAMPLE_MIGRATION.id`). `**` → `''`. Note `pages/activity/activity.ts` supplies two components (`MigrationActivity`, `ActivityLog`).

#### `web/src/app/app.ts` (45 lines) — Imp 100%
- `App`, selector `app-root`, OnPush, imports `RouterOutlet`, `Rail`, PrimeNG `Toast`. Host `(document:keydown)` → `onKey($event)`.
- Template: skip link "Skip to content" → `#main`; `.shell` flex with `<app-rail class="shell__rail">` (flex 0 0 248px) and `<main id="main" class="shell__main" tabindex="-1"><router-outlet/></main>`; `<p-toast position="bottom-right">`. Column layout under 900 px.
- `onKey(e)`: Ctrl/⌘+K → focus `#global-search`; if missing navigate to `/`, wait one animation frame, focus.

### 3.3 Core (web/src/app/core)

#### `core/api.service.ts` (102 lines) — Imp 100%
- `interface Health { status; version; agent: 'claude' | 'dry-run'; skills: boolean }` (shape of `GET /api/system/health`).
- **`bimClientHeader: HttpInterceptorFn`** — any request whose URL starts with `/api/` gets header **`X-BIM-Client: web`**. Backend: `server/bim/security.py: LocalOnly.dispatch` returns 403 `"Missing X-BIM-Client header"` for any non-GET/HEAD/OPTIONS `/api/` request without it (it also checks Host ∈ localhost/127.0.0.1/::1 and Origin allow-list). Additionally `server/bim/api/assistant.py:_from(request, "web")` requires the exact value `web` on `POST /assistant/chats/{cid}/approvals/{aid}/decide`, and `_from(request, "assistant")` on `POST /assistant/chats/{cid}/approvals` (sent only by the bim-app assistant process, never by the web).
- `class ApiError extends Error { readonly status }`. `messageOf(e)`: non-HTTP → message or "Something went wrong."; status 0 → "The BI Migrator backend isn’t answering."; FastAPI `detail` string, or list of validation errors (joins `msg`, strips "Value error, "); fallback "Request failed (N)."
- **`Api`** (root):
  - `online = signal<boolean|null>(null)` (null while first check runs), `health = signal<Health|null>`.
  - `ready = this.ping()` at construction; `whenReady()` returns it. **No periodic re-ping**: if the backend starts after page load the stores stay on sample data until reload (Settings page and rail may call `ping()` again — see those files).
  - `ping()`: `GET /api/system/health` (`system.py:health`) with rxjs `timeout(4000)`; `online = status==='ok'`.
  - `get<T>(path, params?)`, `post<T>(path, body={})`, `put<T>(path, body)`, `patch<T>(path, body)`, `delete(path)` — all prefix `/api`, `firstValueFrom`, errors → `ApiError`.
  - `upload<T>(path, file, name)` → `PUT /api{path}` raw body, headers `Content-Type: application/zip` (for every file type, incl. .qvf/.twbx), `X-Filename: encodeURIComponent(name)`.
- `relativeWhen(iso, now)` → "—" | "just now" | "Nm ago" | "Nh ago" | "yesterday" | locale "Mon D".
- Reverse deps: all stores, `app.config.ts`, and many pages/ui components.

#### `core/live-status.ts` (101 lines) — Imp 55%
- `liveStatus(line: LogLine|undefined, stage)` → 1–5-word "what the agent is doing" label:
  - no line → `Starting {stage}`; kind `gate` → "Running checks"; `system` → "Starting the agent" (`/^Started Claude Code/`), "Packaging the files" (`/ready to download/`), else "Working"; `agent` → "Thinking".
  - Tool lines parsed by `/^Used ([\w-]+)(?::\s*(.*))?$/s`. `mcp__*` → `mcpPhrase`: check_extract "Checking the extract", check_summary "Checking the summary", check_plan "Checking the build plan", check_report "Checking the write report", check_parity "Checking the numbers", summary_approved "Checking the approval", list_gaps "Listing the gaps", list_parity_results "Reading number checks", read_report "Reading a report", qlik_assess "Assessing the app", qlik_inventory "Taking inventory", qlik_load_script "Reading the load script", qlik_extract "Extracting the app", list_readers "Listing readers"; else `Using {name}` (≤40 chars).
  - `Read` → `readPhrase` (skill.md "Reading the skill", /agents/ "Reading its instructions", /contracts/ "Reading the contract", source-extract, bi-summary, build-plan, write-report, script.qvs|load script, /objects/|sheet "Reading the sheets", measures|dimensions|variables "Reading master items", /scripts/ "Reading the skill’s scripts", 01-read/raw|/input/ "Reading source files", else "Reading files").
  - `Write`/`Edit` → `writePhrase` (source-extract, read-notes, bi-summary.json "Writing the BI summary", bi-summary.md "Writing the summary for people", review.md "Noting open questions", build-plan "Planning the build", /build/ "Building the target", write-report, /parity/ "Saving number checks", stage-result "Wrapping up", /scratch/ "Writing|Fixing a helper script", else "Writing|Editing files").
  - `Grep`/`Glob` "Searching files"; `Skill` "Opening a skill"; `ToolSearch` "Loading tools"; `TodoWrite` "Planning next steps"; `Bash` → `bashPhrase` (jsonschema|schema.json "Validating against the contract", parity "Checking the numbers", discover|inventory|unbuild "Discovering the app", engine|qlik-engine|websocket "Querying the source", connections "Reading data connections", load_script|qvs "Parsing the load script", pbikit|pbip|tmdl|pbir "Building the Power BI project", qskit|qsdeploy "Building QuickSight", appgen|streamlit "Building the Streamlit app", twb|xmlw|tableau "Building the Tableau workbook", doctor|--version|which "Checking the tools", node|python|py|ruby "Running a script", cd/ls/cat/… "Looking around", mkdir|cp "Organising files", else "Running a command"); default "Working".
- `elapsed(fromIso, now)` → "42s" / "1m 05s".
- Encodes the agent working-folder conventions (`01-read/raw`, `source-extract`, `bi-summary.json|md`, `review.md`, `build-plan`, `build/`, `write-report`, `parity/`, `stage-result`, `scratch/`).
- Deps: type `LogLine` (migration.store). Reverse: `pages/migration/pipeline.ts`.

#### `core/notify.service.ts` (46 lines) — Imp 70%
- `Notify` (root) wraps PrimeNG `MessageService`: `notConnected(action)` (info, detail "This needs the migration backend, which isn’t connected in this build.", 4 s); `info(summary, detail?)` 4 s; `success(summary, detail?)` 3 s; `error(summary, e)` 6 s (detail = `e.message`).
- `downloadText(filename, text, type='text/plain')`, `downloadBlob(filename, blob)` (anchor + object URL, revoked next tick).

#### `core/one-shot-param.ts` (28 lines) — Imp 25%
- `oneShotQueryParams(): () => void` — call from an injection context; the returned function removes all query params via `navigateByUrl(tree, {replaceUrl: true})`; if a navigation is in progress (`router.currentNavigation()`) it waits for the next `NavigationEnd`. Used by pages that accept one-time triggers such as `?new=1`, `?tool=`, `?project=`.

#### `core/source-uploads.ts` (39 lines) — Imp 60%
- `interface SourceUploadSpec { accept; hint; help? }`. Comment: mirrors backend `bim_mcp/read/uploads.py UPLOADS` and ATA `ATA/app/lib/converters.mjs`.
- **`SOURCE_UPLOADS`** (exact accept lists):

| id | accept | hint (abridged) / help |
|---|---|---|
| `ql` | `.qvf,.zip` | app’s .qvf, or .zip of a qlik app unbuild / corectl unbuild folder · help: a .qvf is read as is, with data from its last reload |
| `tb` | `.twb,.twbx,.tds,.tdsx,.zip` | a .twb or .twbx · help: .twbx unpacked; packaged text/Excel files are read and checked against; .hyper extracts must be landed in a warehouse |
| `pb` | `.pbit,.bim,.json,.zip` | PBIP folder (.zip), .pbit or model.bim · help: File → Save as → Power BI project / Export → template; **a .pbix can’t be read** |
| `lk` | `.lkml,.lookml,.zip` | LookML project folder as .zip |
| `ts` | `.tml,.yaml,.yml,.json,.zip` | exported TML: model, tables, Liveboards |
| `om` | `.view,.topic,.yaml,.yml,.json,.zip` | Omni model files + dashboard export JSON |
| `md` | `.json,.csv,.zip` | Mode report JSON + query result CSVs |
| `hx` | `.yaml,.yml,.csv,.zip` | Hex project YAML export |
| `mb` | `.json,.zip` | metadata, dashboard and question JSON from the Metabase API |
| `st` | `.py,.toml,.zip` | app folder (.zip) or .py · help: the Python is read, never run |
| `do` | `.json,.zip` | Domo discovery folder or raw card definitions · help: land DataSets in your warehouse first |
| `qs` | `.json,.zip` | describe-analysis-definition (or dashboard) JSON + describe-data-set JSON |
| `ss` | `.json,.dash,.smodel,.zip` | Sisense data model export + dashboards |
| `gd` | `.json,.zip` | GoodData declarative workspace layout JSON |
| `ms` | `.json,.zip` | MicroStrategy bundle.json or data model definition |
| `sf` | `.json,.zip` | spotfire-manifest.json + source map |
| `cg` | `.xml,.json,.zip` | Cognos report specification XML or .zip |

- `acceptsFile(tool, name)` — lower-cased name ends with one of the extensions (false for unknown tool).

#### `core/tools.ts` (134 lines) — Imp 95%
- `type ToolId = 'ql'|'tb'|'pb'|'lk'|'ts'|'do'|'om'|'qs'|'st'|'cg'|'gd'|'hx'|'mb'|'ms'|'md'|'ss'|'sf'|'fb'` (`fb` Fabric = Power BI publish option, kept for display).
- `interface Tool { id; key; name; code; bg; fg }`. **`TOOLS`**: ql qlik "Qlik Sense" Ql #d9f3e2/#10533a · tb tableau "Tableau" Tb #ffe4c4/#8a3f00 · pb powerbi "Power BI" PB #fef3c7/#6f3d00 · lk looker "Looker" Lk #f0e0ff/#4a4493 · ts thoughtspot "ThoughtSpot" TS #ffe3e0/#7a1a14 · do domo "Domo" Do #e9e9e9/#323232 · om omni "Omni" Om #ececfe/#3a3ac8 · qs quicksight "Amazon QuickSight" QS #ffe4c4/#b75400 · st streamlit "Streamlit" St #ffe3e0/#7a1a14 · cg cognos "IBM Cognos Analytics" Cg #d9d9fd/#1c1c6b · gd gooddata "GoodData" GD #d9f3e2/#176c49 · hx hex "Hex" Hx #f2f2f2/#1e1e1e · mb metabase "Metabase" Mb #ececfe/#3a3ac8 · ms microstrategy "Strategy (MicroStrategy)" MS #ffe3e0/#b3261e · md mode "Mode" Md #d9f3e2/#10533a · ss sisense "Sisense" Ss #fef3c7/#6f3d00 · sf spotfire "Spotfire" Sf #f0e0ff/#65269a · fb fabric "Microsoft Fabric" Fb #d9f3e2/#176c49.
- **`SOURCES`** (17, "most-used first"): ql, tb, pb, lk, ts, do, qs, om, mb, ms, ss, gd, cg, sf, hx, md, st — each `{ input, conn: {label, hint} }` (e.g. ql "Qlik Cloud tenant, or a .qvf" / "Qlik Cloud tenant"; pb "Fabric workspace, .pbip, .pbit or .pbix" / "Fabric workspace" "You get a code to sign in with your Microsoft account."; st "App Python source, read statically" / "Folder or Git repo").
- **`TARGETS`** (5): pb "PBIP project: semantic model and report; publish to a workspace or Fabric"; tb "Workbook (.twb), optionally published"; om "Views, topics and dashboards on a model branch"; qs "Datasets, analysis and dashboard via the AWS CLI"; st "App: warehouse SQL and Altair charts" (+ `converts` text each).
- `Maturity = 'gold'|'live'|'foundation'|'scaffold'`; `MATURITY_LABEL`.
- **`PAIRS`** — 80 routes `"src>dst"`: all `live` or `foundation` (none gold/scaffold in data). `live`: cg/do/gd/hx/lk/mb/ms/ql/ss/ts → pb, qs, st; tb → pb, qs, st; pb → qs, st; st → pb, qs. Everything else (→om, →tb, and all md/om/qs/sf sources) `foundation`. No self-routes.
- `writer(to)` fb→pb; `pairMaturity(from,to)`; `pairSkill(from,to)` → `read-{key} → bi-summarizer → write-{key}`; `isRouteBlocked(from,to)`; `routeLabel(from,to)` → "Name → Name".
- The SPA keeps its **own copy** of the capability matrix and never calls `GET /api/platforms` (`system.py:platforms`) — comment says backend `tests/test_api.py` checks equality.

#### `core/activity.store.ts` (108 lines) — Imp 75%
- `ActorKind = 'person'|'agent'|'system'`; `ActivityType = 'approval'|'agent'|'run'|'publish'|'test'|'change'|'setup'`; `ActivityEvent { id; at: Date; actor{kind,name}; type; job?; migration?; text; detail? }`.
- `TYPE_LABEL`: approval "Gate decisions", agent "Agent work", run "Runs", publish "Publishing", test "Tests", change "Checklist and scope", setup "Setup".
- `seed()` — 23 sample events at `ago(min)` (1 min … 72 h) for Sales Analysis + Regional P&L (JOB-2026-0108-01), Customer 360 (JOB-2026-0105-03), Inventory Health (JOB-2026-0104-01), Executive KPIs (JOB-2026-0098-02), Sales Targets (JOB-2026-0111-01), Cash Flow (JOB-2026-0107-01); actors "You", "Migration agent", "Test agent", "BI Migrator".
- `ActivityStore` (root): `events = signal(seed())`, `seq = -1` (local ids negative). ctor → `reload()` if online.
  - `reload()` → **`GET /api/activity?limit=1000`** (`system.py:activity`), `at` → Date; errors swallowed.
  - `log(e)` → prepend local event (actor default You); if online and actor is a person → **`POST /api/activity`** `{type,text,detail,job,migration}` (`system.py:add_activity`), replacing the local row with the saved one.
- `SAMPLE_REF = { job: 'JOB-2026-0112-01', migration: 'Sales Analysis' }`.

#### `core/connections.store.ts` (184 lines) — Imp 80%
- `ConnKind 'bi'|'db'`; `DbType 'SQL Server'|'Snowflake'|'PostgreSQL'|'Oracle'|'Databricks'`; `ConnState 'ok'|'untested'|'fail'`; `DB_TYPES`.
- **`TOOL_AUTH`** `{host, placeholder, auths[], items}`: ql Tenant host `acme.eu.qlikcloud.com` [API key] apps; tb Site URL [Personal access token] workbooks; pb/fb Workspace "Finance (Prod)" [Microsoft sign-in, Service principal] reports/items; lk Instance URL [API client ID and secret] dashboards; ts Cluster URL [Secret key (trusted auth), Username and password] Liveboards; do Instance [API client ID and secret] cards; om Instance URL [API key] dashboards; qs AWS account and region [AWS profile, Access key] dashboards; st Deploy folder or Community Cloud URL [None (local folder), GitHub token] apps; cg Cognos URL [API key, Username and password] reports; gd Organisation URL [API token]; hx Workspace URL [API token, Project export file (none)] projects; mb Instance URL [API key]; ms Library URL [Username and password, Identity token] dossiers; md Workspace [API token and secret] reports; ss Instance URL [API token]; sf Spotfire Server URL [Client ID and secret, Analysis files (none)] analyses.
- **`DB_AUTH`**: SQL Server [Windows sign-in, SQL login]; Snowflake [Key pair, Username and password, SSO (browser)]; PostgreSQL / Oracle [Username and password]; Databricks [Personal access token, OAuth (browser)].
- **`NO_SECRET_AUTHS`**: Microsoft sign-in, Windows sign-in, SSO (browser), OAuth (browser), AWS profile, None (local folder), Project export file (none), Analysis files (none).
- `Connection { id; kind; tool?; dbType?; name; host; auth; secretSet; state; stateText; checks[]; found?; usedBy; checked; note? }`.
- `INITIAL` (offline sample): c1 Acme Qlik Cloud (EU) ok 42 apps usedBy 9; c2 Northwind Sandbox fail (401 expired key); c3 acme · Tableau Cloud; c4 Finance (Prod) pb Microsoft sign-in 64 reports usedBy 11; c5 Sales (Dev) untested; c6 Acme Looker; c7 Acme ThoughtSpot; c8 Acme Domo fail (missing "data" scope); c10 Acme Omni; d1 SalesDW (SQL Server, SQL login); d2 Snowflake_DW (Key pair); d3 SQL_CRM fail (not reachable).
- `ConnectionsStore` (root): `items`, `seq=100`, `fromBackend = signal(false)`.
  - `reload()` → **`GET /api/data-sources`** (`data_sources.py:list_connections`); `checkedAt` → `checked` via relativeWhen; `fromBackend=true`.
  - `counts` {bi, db, fail}; `forTool(tool)` BI connections for the tool (pb/fb share).
  - `save(c, secret='')` online: edit → **`PATCH /api/data-sources/{id}`** (`update_connection`) `{name,host,auth,note,secret?}`; new → **`POST /api/data-sources`** (`create_connection`) + `kind` and `tool`|`dbType`. Offline: in-memory + activity log. Returns id.
  - `check(id)` → **`POST /api/data-sources/{id}/check`** (`check_connection`) (null offline).
  - `remove(id)` → **`DELETE /api/data-sources/{id}`** (`delete_connection`) online; offline filter + log.

#### `core/customize.store.ts` (276 lines) — Imp 60%
- `ExtKind 'skill'|'mcp'|'package'|'utility'`; `Agent 'Migration agent'|'Test agent'|'Assistant'`; `McpTransport 'Local command'|'Remote URL'`; `Ecosystem 'Runtime'|'CLI'|'Python'|'npm'|'gem'|'NuGet'`; `McpStatus 'Ready'|'Sign-in needed'|'Not checked yet'|'Planned'`.
- `AGENTS`; **`STAGES`** ['Every stage','BI summary','Pre-check','Semantic model','Visuals and pages','Validation','Publish']; `ROUTE_SCOPES` = 'All routes' + "{source} → any target" ×17 + "Any source → {target}" ×5.
- `Extension` (id, kind, name, description, builtIn, vendor?, note?, enabled, usedBy; skill: routes, source, instructions; mcp: transport, endpoint, secrets, tools, status; package: ecosystem, version; utility: when 'Before'|'After', stage, command, blocking).
- `KIND_META` per kind {label, a, plural, icon book|plug|package|wrench, lede}.
- Offline sample `INITIAL`: 26 built-in skills — 17 `read-{key}` (ids sr0–sr16, source `read/read-{key}`), `bi-summarizer` (sh0), 5 `write-{key}` (sw0–sw4), `domo-import-to-snowflake` (sx1), `powerbi-import-to-snowflake` (sx2), `tableau-vds-to-cdw` (sx3) — + user `sk-acme` "Acme finance naming". MCP: vendor mv1 Power BI Modeling MCP (Microsoft, Preview, `powerbi-modeling-mcp`), mv2 Power BI remote MCP, mv3 Tableau MCP, mv4 Qlik MCP Server (Qlik Cloud only), mv5 MCP Toolbox for Looker, mv6 ThoughtSpot Agentic MCP (off), mv7 Omni MCP, mv10 AWS API MCP Server (`uvx awslabs.aws-api-mcp-server`), mv11 Metabase (off), mv12 Strategy (off), mv13 Sisense (off), mv14 GoodData (off), mv15 Hex (off), mv16 Domo (off), mv17 Snowflake-managed MCP, mv18 Databricks (off), mv19 Playwright MCP (`npx @playwright/mcp`); PalTech mp1 **bim-read** (`bim-mcp read`, Ready, note "Qlik exports"), mp3 **bim-write** (Planned), mp4 **bim-verify** (`bim-mcp verify`, Ready, "Hub contracts"); user `mc-acme` Acme data catalog (secrets "Authorization"). No `mp2` (bim-convert) although README names it. Packages pk1–pk12 + user `pk-acme`. Utilities ut1 Environment doctor (`bim doctor --route {pair}`, Before Pre-check, blocking), ut2 Warehouse check, ut12 Source extract check (`bim-verify check_extract`), ut3 Summary check, ut4 Format DAX, ut13 Build plan check, ut5 Layout and control lint, ut6 Screenshots and look-alike, ut7 Parity gate (`bim-verify check_parity`), ut8 Gaps reviewed gate (`bim-verify assert_gaps_reviewed`, Before Publish), ut9 Gap escalation, ut10 Evidence ledger, ut11 Write migration notes; user `ut-acme` Post summary to Teams.
- `CustomizeStore` (root): `items`, `seq=100`, `counts` per kind {total, on}.
  - `reload()` → **`GET /api/extensions`** (`extensions.py:list_extensions`).
  - `check(id)` → **`POST /api/extensions/{id}/check`** (`check_extension`) → `{…, status, checkDetail}`.
  - `setEnabled(id, enabled)` optimistic → **`PATCH /api/extensions/{id}/enabled`** (`set_enabled`), rollback + rethrow on error.
  - `save(ext, secretLines)` strips id/builtIn/enabled/status/tools/vendor/note/source/secrets, adds `secrets` text if given; edit → **`PUT /api/extensions/{id}`** (`replace_extension`); new → **`POST /api/extensions`** (`create_extension`).
  - `remove(id)` → **`DELETE /api/extensions/{id}`** (`delete_extension`).

#### `core/projects.store.ts` (231 lines) — Imp 80%
- `RunMode`; `ReportRow { job; name; from; to; status; tone; stage; ok; not; todo; changes; tests; when }`; `Project { id; name; description; runMode; targetConnection; reports }`.
- `INITIAL`: PRJ-2026-0007 "FY25 Sales Migration" (Review each stage, Finance (Prod); 6 ql→pb reports: Sales Analysis JOB-2026-0112-01 "Waiting for you"/"Semantic model gate" 42/6/0, 4 changes, tests 3/6; Sales Targets; Pipeline Forecast; Customer Churn (Migrating); Product Mix; Rep Scorecard); PRJ-2026-0006 "Finance Close Q3" (Regional P&L pb→tb "Check failed", Cash Flow, Balance Sheet, Close Tracker); PRJ-2026-0004 "Executive KPIs" (Automatic, Acme Omni; Executive KPIs, Board Pack pb→om); PRJ-2026-0003 "Supply Chain Ops" (Inventory Health do→fb Failed "Pre-check: source returned 401", Customer 360 ts→pb, Supplier Scorecard, Logistics, Warehouse KPIs); PRJ-2026-0002 "Customer 360 Pilot" (4 Tableau→PBI not started).
- `ProjectGroup 'needs'|'running'|'published'|'other'`; `ProjectSummary`. `summarise(p)` precedence: no reports "No reports yet"/idle; any bad "Some failed"; any warn "Waiting for you"; any run "Migrating"; all published "Published"; else "Not started". Tests "x/y" summed; `meterLabel` "N of T migrated, K not" | "Not analysed yet"; `when` = first report's.
- `JobRow` = row of `GET /api/jobs`.
- `ProjectsStore` (root): `projects`, `summaries`, `seq=8`, `jobs = signal<JobRow[]|null>(null)`.
  - `reload()` → **`GET /api/projects`** (`projects.py:list_projects`) ∥ **`GET /api/jobs`** (`jobs.py:list_jobs`).
  - `find(id)`.
  - `add(name, description, runMode, targetConnection)` → **`POST /api/projects`** (`create_project`) / offline `PRJ-2026-000N`.
  - `remove(id, migrations)` → **`DELETE /api/projects/{id}?migrations=delete|keep`** (`delete_project`) — no offline branch.
  - `removeJob(id)` → **`DELETE /api/jobs/{id}`** (`delete_job`).
  - `update(id, patch)` → **`PATCH /api/projects/{id}`** (`update_project`) / offline merge + activity detail.
- `fromApi` maps report `updatedAt` → `when`.

#### `core/settings.store.ts` (110 lines) — Imp 60%
- `Settings`: runMode, gates (stage→stops?), onUnconvertible 'placeholder'|'stop', numberTolerance, parityNotRun 'skip'|'sign-off', gapsReview 'list'|'decide', lookAlike, refineRounds, migrationModel/testModel (`'Claude Opus 5.5'|'Claude Sonnet 5.5'|'Claude Haiku 5.5'`), maxTurns, agentSees 'structure'|'samples'|'results', keepDays, outputFolder, dateFormat 'locale'|'iso', notifyGate, notifyTestFail, notifyPublish.
- **`DEFAULT_SETTINGS`**: runMode **'Automatic'**; gates all true except 'BI summary' false; 'placeholder'; '± 0.5%'; 'skip'; 'list'; lookAlike 95; refineRounds 2; 'Claude Opus 5.5'; 'Claude Sonnet 5.5'; maxTurns 40; 'samples'; keepDays 30; '~/BI Migrator/projects'; 'locale'; true/true/false.
- localStorage key **`bi-migrator.settings.v1`**; guarded `load()` merges saved over defaults.
- `SettingsStore` (root): `settings`, `persisted`, `ready` → online **`GET /api/settings`** (`system.py:get_settings`) merged over defaults; `save(next, changed)` → online **`PUT /api/settings`** `{settings, changed}` (`system.py:put_settings`); offline localStorage + activity log.

#### `core/test-library.store.ts` (141 lines) — Imp 55%
- `LibKind 'Data'|'Look'|'Security'|'Behaviour'`; `LibRuns 'After publish'|'Nightly'|'Manually'`; **`MIGRATIONS`** hard-coded 5 refs (Sales Analysis, Regional P&L, Customer 360, Inventory Health, Executive KPIs).
- `LibTest { id; name; kind; check; tolerance; appliesTo 'all'|string[]; runs; enabled; last }`; `TestRunRow { id; job; status 'queued'|'running'|'pass'|'fail'|'error'; result { summary, evidence[{what, expected, actual, ok, file}], costUsd, seconds }; startedAt; finishedAt }`.
- `INITIAL` lt1 "Totals by region match", lt2 "Every page looks alike", lt3 "West sales rep sees only West", lt4 "Date range: last 12 months", lt5 "Top N keeps the same order", lt6 "Fiscal year starts in April" (off).
- `TestLibraryStore` (root): `items`, `failing`, `appliedCount(t)` (uses `MIGRATIONS.length` for 'all' even when online — wrong count), `reload()` **`GET /api/tests`** (`tests.py:list_tests`, library=True default), `setEnabled` **`PATCH /api/tests/{id}/enabled`** (`tests.py:set_enabled`), `save` **`PUT /api/tests/{id}`** (`replace_test`) / **`POST /api/tests`** (`create_test`), `run(id, job?)` **`POST /api/tests/{id}/run[?job=]`** (`run_test`, 202 → `{runs}`), `runs(id, job?)` **`GET /api/tests/{id}/runs[?job=]`** (`list_runs`), `remove` **`DELETE /api/tests/{id}`** (`delete_test`).

#### `core/sample-data.ts` (302 lines) — Imp 85%
- `Tone = 'warn'|'run'|'bad'|'ok'|'idle'`.
- Overview: `NEEDS` (Sales Analysis "Semantic model gate"/Review/warn; Regional P&L "1 parity check failed"/Check/bad; Customer 360 "Microsoft sign-in waiting"/Sign in/run; Inventory Health "Source returned 401"/Failed/bad), `ROUTES_IN_USE` (ql→pb 9, tb→pb 6, pb→tb 2, pb→om 2, ts→pb 1, do→fb 1), `ProjectFilter`, `OTHER_OPEN_CHANGES = 13`.
- **`SAMPLE_MIGRATION`** `{ id: 'JOB-2026-0112-01', name: 'Sales Analysis', project: 'FY25 Sales Migration', from: 'ql', to: 'pb', workspace: 'Finance (Prod)', analysisCount: 138, scopeCount: 48 }`.
- **`STAGE_DEFS`** (6): 'BI summary' / 'Plain-English summary'; 'Pre-check' / 'Sources reachable'; 'Semantic model' / '3 issues · review'; 'Visuals and pages' / '3 pages, 27 visuals'; 'Validation' / 'Parity vs Qlik'; 'Publish' / 'Fabric workspace'.
- `GATE_STATS` (8 tiles), `REJECTED` (Returns table; Sales[Rolling 3M Sales]), `FORMULAS` (5, tones ok|fix|read|bad), `MIGRATED_KINDS` (6), `ChangeGroup 'Rebuild'|'Double-check'|'Set up'`, `ChangeItem`, **`CHANGES`** chg-1…chg-7, `CheckStatus 'PASS'|'FAIL'|'UNMATCHED_COLUMNS'|'NO_TARGET_DATA'`, `NUMBER_CHECKS` (6), `LOOK_ALIKE` (Sales summary 96, Order details 98, Regional view 89).
- Tests tab: `TestTone 'fail'|'pass'|'run'|'draft'`, `TEST_SUITE` t1–t5, `ItemType 'Filter'|'Parameter'|'Bookmark'|'Visual'|'Page'|'State'`, `PAIRED_ITEMS` i1–i8 (i8 alternate state, unmatched), `StepVerb 'Open'|'Clear'|'Select'|'Read data'|'Screenshot'`, `SOURCE_ASK`, `TARGET_ASK`, `SOURCE_STEPS`, `TARGET_STEPS`, `ASSERTIONS` (3), `SCRIPT_FILES` (`region-west-technology.spec.ts`, `bi-pages.ts` — Playwright), `RUN_ROWS` Jun–Nov (Nov 81,092.77 vs 76,410.25, −5.77%), `RUN_EXPLANATION` (UTC vs local).

#### `core/source-data.ts` (250 lines) — Imp 70%
- Sample data for Connect/Analysis/Scope (after q2p screens). `CheckState 'pass'|'warn'|'fail'`.
- Connect: `ENDPOINTS` (Source "Acme Qlik Cloud (EU)" tenant/app/App ID `7f3c2a91-5d1e-4b8a-9c0f-2e6d81b4a7c3`/svc-bi-migrator, 3 pass checks; Target "Finance (Prod)" F64 West Europe, Contributor, warn "Name is free"), `SourceKind 'File'|'Database'`, `DATA_SOURCES` (SalesDW, Snowflake_DW warn "Reachable, no rows", Products.qvd, MasterCalendar.qvd, Regions.csv, Targets_2026.xlsx), `MACHINE_CHECKS` (Power BI Desktop warn 2.138, Power BI modeling tools, Migration agent, Test browser, Storage space 184.6 GB).
- Analysis: `INVENTORY` 12 categories (sum 138), `COMPLEXITY` {level 'Medium', score 46, hoursSaved 18, drivers 6}, `SOURCE_FACTS`, `PRE_CHECKS` (5), `NO_EQUIVALENT` (Orders map, Sales flow Sankey), `TABLES` (7), `VARIABLES` (6), `LOAD_SCRIPT`.
- Scope: `ScopeCategory 'Tables'|'Master measures'|'Sheets'|'Visuals'|'Bookmarks'|'Security'`; `ScopeItem { id; cat; name; detail; sheet?; flags?: ('SET'|'AGGR'|'STATE'|'EXTENSION'|'MAP')[]; manual? }`; `SCOPE_ITEMS` = tb1–7, ms1–9, sh1–4, visuals vs1–10/vo1–8/vr1–9/vx1–4, bm1–2, sa1 (54 items); **`INITIALLY_EXCLUDED = ['sh4','bm2']`** (Scratch + its bookmark → 48 in scope); `SCOPE_CATEGORIES`.

#### `core/migration.store.ts` (630 lines) — Imp 100% (heart of the migration screens)
- Types: `StageState 'done'|'gate'|'running'|'rejected'|'next'`; `Phase 'gate'|'running'|'rejected'|'finished'|'failed'|'draft'`; `ChatMessage { id; from; text; at?; meta?; plan?; planState? }`; `ApiStageRun { id; stage; attempt; status; summary; stats; feedback; startedAt; finishedAt }`; **`ApiJob`** `{ id, name, projectId, from, to, sourceTool, targetTool, publishTo 'workspace'|'fabric'|null, runMode, gates, state 'draft'|'queued'|'running'|'waiting'|'rejected'|'failed'|'cancelled'|'published', status, tone, stage, currentStage, error, updatedAt, createdAt, stages, sourceObject? }`; private `ApiMessage { id; stageRunId; role 'agent'|'user'|'assistant'|'system'|'tool'|'gate'; text; at; stage }`; `LogLine { id; at; stage; kind 'agent'|'system'|'tool'|'gate'; text }`.
- `RUN_MS = 1400` (offline fake run), `POLL_MS = 1000`. `PHASE`: draft→draft, queued/running→running, waiting→gate, rejected→rejected, failed/cancelled→failed, published→finished.
- Signals: `jobId` (default sample id), `job`, `live` (= job≠null), `isSample`, `loadState 'ready'|'loading'|'missing'|'offline'`, `busy`, private `liveChat`, `log`, `viewIndex`, `answering`.
- **`open(id)`** (called by migration shell): no-op if same id already loaded/loading; resets state; awaits `whenReady`; offline → `ready` (sample) / `offline`; online → **`GET /api/jobs/{id}`** (`jobs.py:get_job`); non-sample → `loadAnalysis`; `fetchMessages`; `schedulePoll`. Error: sample → `ready`; 404 → `missing`; else `offline`.
- `refresh()` re-GET job + messages + schedulePoll (skipped for sample id).
- **Polling** `schedulePoll()` only when state is `queued|running`: every 1000 ms GET job + messages; on settle → `activity.reload()` + `projects.reload()`.
- `fetchMessages()` → **`GET /api/jobs/{id}/messages?after={lastMessage}`** (`jobs.py:messages`); `user`/`assistant` → chat (meta = stage); `agent|system|tool|gate` → `log`; an assistant message clears `answering`.
- `act(path, body, failure)` → **`POST /api/jobs/{id}/{path}`** → job; messages; reload activity/projects; schedulePoll; toast on error.
- Stages: offline `sampleCurrent = 2` (Semantic model), `samplePhase = 'gate'`. `current` (index of `job.currentStage`, 0 if none), `phase`, `lastRuns`, `currentRun`, `runFor(stage)`, `viewed`.
- `stages` computed — each STAGE_DEF + `index`, `state`, `note`; live notes 'Queued…'/'Running…', 'Stopped · re-run' (cancelled)/'Failed · re-run'/'Rejected · re-run', 'Waiting for review', 'Passed' (run.status==='passed')/'Approved', 'Stops for review' (runMode 'Review each stage' && gates[stage] && not BI summary)/'Runs straight on'. Offline notes from STAGE_DEFS.
- `currentStage`, `status` (live job.status/tone; offline Running/run, Rejected/bad, Published/ok, else Waiting for you/warn).
- Actions: `start()` → `POST …/start` (`jobs.py:start`); `stop()` → `POST …/cancel` (`cancel`); `approve()` live → `POST …/approve` (`approve`), offline advances (last stage → finished, ticks chg-6, logs publish); `reject(reason)` → `POST …/reject {reason}` (`reject`); `rerun(reason)` → `POST …/rerun {reason}` (`rerun`); `rerunFrom(stage, reason)` → `POST …/rerun-from {stage, reason}` (`rerun_from`), then `viewIndex=null`; private `run()` offline timer.
- Chat: `sampleChat` (3 seeded msgs; #3 plan "Calendar[MonthStart]: Text → Date / Rolling 3M Sales: regenerate", `planState 'open'`); `chat` = live ? liveChat : sampleChat. `send(text)` live → **`POST /api/jobs/{id}/ask`** `{text, stage: STAGE_DEFS[viewed].name}` (`jobs.py:ask`, 202), `answering=true`, `waitForAnswer` polls messages every **2 s, max 120 tries (4 min)**; offline canned reply "The migration agent isn’t connected…". `resolvePlan(id, 'applied'|'discarded')` (sample; applied → rerun).
- Changes (sample checklist; used offline and for the sample): `changes`, `openChanges`, `doneChanges`, `workspaceOpenChanges` (= 13 + open), `changeGroups`, `toggleChange(id)` (ignores auto), `setDone`, `addChange(item)` (id `chg-{n}`), `hasChange(title)`.
- Source analysis: `analysis`, `analysisState` ('sample'|'loading'|'unsupported'|'no-input'|'uploaded'|'reading'|'read-failed'|'ready'); private `loadAnalysis(id)` → **`GET /api/jobs/{id}/analysis`** (`jobs.py:analysis`) ∥ **`GET /api/jobs/{id}/scope`** (`get_scope`); `reason==='reading'` → re-poll every 2 s; reading→available reloads activity/projects. `uploadSource(file)` → **`PUT /api/jobs/{id}/source`** raw (`upload_source`) then GET job; `rereadSource()` → if `job.sourceObject` **`POST /api/jobs/{id}/source/fetch`** (`fetch_source`, 202) + loadAnalysis, else **`POST /api/jobs/{id}/source/read`** (`reread_source`); `restartMigration()` → **`POST /api/jobs/{id}/restart`** (`restart`); `deleteMigration()` → **`DELETE /api/jobs/{id}`** (`delete_job`); `removeSource()` → **`DELETE /api/jobs/{id}/source`** (`remove_source`). Cosmetic: two stacked JSDoc comments above `restartMigration` (the "Delete this migration…" one belongs to `deleteMigration`).
- Scope: `scopeItems`, `scopeCategories` (sample constants or analysis), `sampleExcluded`/`liveExcluded`, `excluded`, `sheetIdByName`, `outReason(item)` 'self'|'sheet'|null, `inScopeCount`, `scopeChanged`, private `setExcluded` (live → **`PUT /api/jobs/{id}/scope`** `{excluded}` (`put_scope`), serialised on a promise chain), `toggleScope`, `setScope(ids, included)`, `resetScope()`.
- `interface SourceAnalysis` (bim-read payload): `available`, `reason?`, `accept?`, `help?`, `upload?`, `files?`, `fileCount?`, `notes?`, `packagedData?`, `object?`, `error?`, `source?`, `input?`, `app`, `format`, `readAt`, `inventory`, `complexity {level, score, cost, tag, buckets, drivers[{l, pts, n, tier}]}`, `facts`, `preChecks`, `blocker?` ("Start is refused"), `noEquivalent`, `tables`, `measures`, `variables`, `script`, `scriptLines`, `connections`, `scopeItems`, `scopeCategories`.
- Injects Api, Notify, ProjectsStore, ActivityStore.

### 3.4 Shared UI (web/src/app/ui)

#### `ui/rail.ts` (70) + `ui/rail.html` (44) + `ui/rail.css` (48) — Imp 90%
- Component `Rail`, selector **`app-rail`**, OnPush, imports `RouterLink`, `PtIcon`. Injects `Router`, `TestLibraryStore`, `ProjectsStore`, `Api` (protected, used in template).
- `type RailId = 'overview'|'assistant'|'migrations'|'projects'|'tests'|'connections'|'customize'|'activity'|'settings'`; `RailItem { id, label, link, icon, count?, countKind?: 'n'|'w'|'b' }`; `M = '/migrations/JOB-2026-0112-01'`.
- `url` = `toSignal(router NavigationEnd urlAfterRedirects)`; `active` computed: any `/migrations…` → 'migrations'; else first segment if in list, else 'overview'.
- `migrations` computed: while `projects.jobs()` is null (offline / not loaded) → link `${M}/pipeline`, **count hard-coded 24**; online → newest job by `updatedAt` → `/migrations/{id}/pipeline` (or `/migrations/new` when none), count = jobs.length.
- `items`: Overview `/` (grid) · Assistant `/assistant` (message) · Migrations (migrate, count) · Projects `/projects` (folder, count = projects length) · Tests `/tests` (circle-check, count = library items) · Connections `/connections` (database) · Customize `/customize` (blocks) · Activity log `/activity` (activity) · Settings `/settings` (sliders). `countKind` 'w'/'b' styles exist but are never used.
- Template: brand link (icon "migrate", "BI Migrator", tag "Any source · any target"); **New migration** button → `/migrations/new`; nav items with `aria-current="page"`; footer: shield notice "Runs on this computer. Your original is never changed, and nothing is sent until you publish."; backend status (only once `api.online() !== null`): green dot "**Backend connected · Claude Code agent**" / "Backend connected · dry-run agent" (from `health.agent`), amber "**Sample data · backend not running**"; "Powered by PalTech" + "v3.0" (hard-coded version, not `health.version`).
- CSS: navy (`--navy-700`) sticky 100vh rail; top bar on ≤900 px (footer hidden).
- Reverse: `app.ts`.

#### `ui/icon.ts` (58) — Imp 80%
- `ICONS` map of 34 Lucide-style path strings: plus, x, terminal, search, bell, arrow-right, check, migrate, grid, folder, list-checks, circle-check, database, activity, sliders, shield, message, zap, play, download, upload, refresh, info, pencil, copy, blocks, book, plug, package, wrench, trash, lock. `type IconName = keyof typeof ICONS`.
- Component `PtIcon`, selector **`pt-icon`** (stand-in for `@pt/palette` `<pt-icon>`): inputs `icon` (required IconName), `size` (16), `stroke` (2), `filled` (false); renders an inline 24×24 SVG path. Used everywhere.

#### `ui/tool-tile.ts` (39) — Imp 70%
- `PtToolTile`, selector **`pt-tool-tile`**: input `tool` (alias of `tool$`, required ToolId), `size` (30), `label` (false → aria role img + name). Renders two-letter code with TOOLS bg/fg; radius 10 if ≥40 px else 8; font 13/12/11.
- `PtRoutePair`, selector **`pt-route-pair`**: inputs `from`, `to` (required), `size` (30), `label` (true) → tile, arrow-right icon (brand colour when ≥40), tile.

#### `ui/changes-list.ts` (47) — Imp 40%
- `ChangesList`, selector **`app-changes-list`**, host class `card`. Injects `MigrationStore`. Inline template: header "Changes required" + "{done} of {total} done"; groups from `store.changeGroups()` (Rebuild / Double-check / Set up with "N open"/"done"); each item checkbox (disabled when `auto`) → `store.toggleChange(id)`, title (struck-through when done), detail, optional `<code>`, tag.
- Operates only on the **sample checklist** (`CHANGES`). Reverse deps: `pages/migration/changes.ts`, `pages/migration/report.ts/html`.

#### `ui/markdown.ts` (87) — Imp 45%
- `renderMarkdown(src)` — small safe Markdown → HTML: escapes all HTML first (`esc`), then fenced code blocks (```), headings `#`–`####` → `<h3>`–`<h6>` (level+2), pipe tables (wrapped in `<div class="md-table">`), ordered/unordered lists (with continuation lines, `[ ]`→☐, `[x]`→☑), blockquotes, `---`/`***` → `<hr>`, paragraphs (lines joined with `<br>`). `inline()` handles inline code (placeholder `\u0000n\u0000`), `[text](http…)` links and bare http(s) URLs (target _blank, rel noopener noreferrer), `**bold**`, `*em*`, `_em_`. Result is bound with `[innerHTML]` (Angular sanitises again).
- Reverse deps: `pages/assistant/assistant.ts` (and possibly pipeline; see there).

#### `ui/report-picker.ts` (141) — Imp 55%
- `export interface SourceItem { id; name; kind; folder: string|null; updatedAt: string|null }`.
- `PtReportPicker`, selector **`pt-report-picker`**, imports `FormsModule`, `PtIcon`. Injects `Api`, `ConnectionsStore`.
- Inputs: `connectionId` (string|null), `connectionName`; **model** `selected: SourceItem[]` (two-way `[(selected)]`).
- Signals: `state 'idle'|'loading'|'ready'|'error'`, `error`, `items`, `truncated`, `query`.
- ctor `effect`: when `connections.fromBackend()` and `connectionId` change → clear selection/query and `load()`; offline sample ids are never listed (state idle).
- `load()` → **`GET /api/data-sources/{id}/items`** → `{items, truncated}` (`data_sources.py:list_items`).
- `shown` (search on name+folder), `groups` (by folder, "No folder"), `pickedIds`, `isPicked`, `allShownPicked`, `someShownPicked` (indeterminate), `toggle(it, on)`, `toggleShown(on)`.
- Template: search box + refresh button; states: "Loading the reports from {name}…", error (role alert), "Pick a connection to see its reports."; header "All"/"All shown" (n) checkbox, "{n} selected · first 2,000 listed" when truncated; folder-grouped list (max-height 280) with name + `updatedAt` date; empty: "Nothing matches the search." / "The connection has no reports the sign-in can see."
- Each ticked report becomes its own migration (see new-migration). Reverse: `pages/new-migration/new-migration.ts`.

#### `ui/activity-feed.ts` (104) + `.html` (59) + `.css` (20) — Imp 60%
- `ActivityFeed`, selector **`app-activity-feed`**, imports `RouterLink`, `PtIcon`. Injects `ActivityStore`, `Api`, `SettingsStore`.
- `TYPE_ICON`: approval list-checks, agent message, run refresh, publish upload, test circle-check, change pencil, setup sliders. `isoDate(d)`; `csvCell(v)` — quotes + prefixes `'` to cells starting with `= + - @ \t \r` (CSV-injection guard).
- Input `job?: string` (limit to one migration). Signals `query`, `type` ('all'|ActivityType), `actor` ('all'|ActorKind), `now` (ticks every **30 s** via setInterval, cleared on destroy).
- Computed: `scoped`, `types` (only types present, with counts), `filtered` (type, actor, text search over actor/text/migration/detail), `groups` by day ("Today", "Yesterday", ISO date when `settings.dateFormat==='iso'`, else locale "Mon, 14 Dec"). `when()` → "just now"/"Nm ago"/HH:MM.
- `exportCsv()` → columns Time, Who, Kind, Type, Migration, What, Detail; file `activity-{job}.csv` or `activity-log.csv`.
- Template: toolbar (search, "Who" select Everyone/People/Agents/BI Migrator, **Export CSV**, type chips "All" + per type with count); per-day `<ol>` of events: actor-kind icon (person blue, agent purple, system grey), "**{actor}** {text}", migration chip linking to `/migrations/{job}/pipeline` (only if it's the sample or backend online, and not when scoped to one job), type label, collapsible "Details" `<pre>`, time with ISO `datetime`; empty "No activity matches."

#### `pages/activity/activity.ts` (32) — Imp 40%
- Two components:
  - `ActivityLog`, selector `app-activity-log` — route **`/activity`**: topbar crumbs "Workspace / Activity log", h1 "Activity log", lede "Who did what, across every migration… Kept on this computer.", `<app-activity-feed/>`.
  - `MigrationActivity`, selector `app-migration-activity` — route **`/migrations/:id/activity`**: `<app-activity-feed [job]="store.jobId()"/>`; injects `MigrationStore`.
- No API calls of their own (feed uses ActivityStore → `GET /api/activity`). Note: the activity list is fetched once with limit 1000 and filtered client-side by job; the backend `GET /api/activity` supports other query params (see backend) that are not used.

### 3.5 Pages — Overview and New migration

#### `pages/overview/overview.ts` (88) + `.html` (149) + `.css` (34) — Imp 75%
- Component `Overview`, selector `app-overview`, route **`''`** (title "Overview · BI Migrator"). Imports `RouterLink`, `PtIcon`, `PtRoutePair`. Injects `MigrationStore` (store), `Notify` (unused in template — dead injection), `ProjectsStore`.
- `NEED_PILL`: waiting → Review/warn, failed → Failed/bad, rejected → Rejected/bad.
- `jobs` = `projectsStore.jobs` (null until `GET /api/jobs` answers); `live` computed (unused in template).
- `kpis` computed — offline hard-coded `{migrations: 24, note: '12 published · 7 routes', ok: 412, found: 451, not: 39, changes: store.workspaceOpenChanges() (=13+open sample), parity: '46/52'}`; online sums over `JobRow`s: migrations count, "{published} published · {routes} route(s)", ok/not/found(ok+not+todo), changes sum, parity = sum of `tests` "p/t" fields. `pct` = ok/found %.
- `needs` — offline `NEEDS` sample (all linking to the sample pipeline); online jobs whose `state` ∈ waiting/failed/rejected → `{name, route, what: stage or error (≤90 chars), pill, tone, when: relativeWhen(updatedAt), link: /migrations/{id}/pipeline}`.
- `routes` — offline `ROUTES_IN_USE`; online counted from jobs, sorted desc; bar `pct` relative to max.
- `filter` signal (`ProjectFilter`), `filters` (All / Needs you / Running / Published with counts from `projectsStore.summaries()`), `projects` (filtered summaries + action Review/View/Open).
- Template: topbar crumbs "Workspace / Overview"; search box `#global-search` "Search migrations, reports, items" with `Ctrl K` kbd — **the input is not wired to anything** (no binding/handler; purely decorative focus target); bell icon → `/activity`. Intro h1 "Overview", lede, **New migration** button. 5 KPI cards: Migrations, Items migrated (green, "of N found (p%)"), Items not migrated ("Placeholders to rebuild by hand"), Changes required ("Open items on the checklists"), Numbers match ("Parity checks, source vs target"). "Needs you" card (pill "{n} waiting", rows with route pair, name, route · what, tone pill, when; empty "Nothing is waiting for you."). "Routes in use" card with bars, "All routes" → `/migrations/new`. "Projects" table (chips filter, "New project" → `/projects?new=1`; columns Project (link `/projects/{id}` + id), Routes, Status pill, Items migrated meter (ok/not/todo flex segments + meterLabel), Reports published/total, Changes "n open", Tests, Last activity, action button).
- API: none directly (via ProjectsStore → `GET /api/projects`, `GET /api/jobs`).

#### `pages/new-migration/new-migration.ts` (219) + `.html` (168) + `.css` (40) — Imp 90%
- Component `NewMigration`, selector `app-new-migration`, route **`/migrations/new`**. Imports `RouterLink`, `FormsModule`, PrimeNG `InputText`, `Select`, `PtIcon`, `PtToolTile`, `PtReportPicker`. Injects Router, Notify, ProjectsStore, ConnectionsStore, ActivityStore, Api, SettingsStore.
- Input **`project`** (alias of `projectId`, from `?project=<id>` via component input binding).
- State: `from` signal (default `'ql'`), private `picked` ('pb'), `settings` = **snapshot** of `SettingsStore.settings()` at construction, `mode` ('review'|'auto', from settings.runMode — default Automatic → 'auto'), `connectBy` ('signin'|'upload'), `name` (plain field, ngModel), `project` (name string, default 'No project'), `projects` (names + 'No project'), `connection` signal, `fileName`, `publishTo` ('workspace'|'fabric'), `reports` (SourceItem[] from picker), `nameError`, `starting`, private `file`.
- Computed: `targets` (TARGETS + `blocked` + `maturity` for current source), `targetCount`, `to` (picked or first allowed), `source`, `target`, `maturity`, `skill` (`read-x → bi-summarizer → write-y`), `sourceConnections` (names from `connectionsStore.forTool(from)`), `connOptions` (+ "Add a connection…"), `connId`, `many` (signin and >1 report picked).
- ctor `effect`: when source connections change → connection = first, clear fileName.
- `ngOnInit`: if `?project=` matches → preselect project name and run mode from project.
- `pickTarget(id, blocked)`; `onConnection(value)` — "Add a connection…" navigates to **`/connections?add={from}`**; `onFile(e)` stores first file (name list shown).
- **`start()`**:
  - Offline → toast `notConnected('Start migration')` unless route is ql→pb, then navigate to `/migrations/JOB-2026-0112-01/pipeline`.
  - Online, reports picked (sign-in mode) → `startMany`.
  - Else requires name (error "Give the migration a name, usually the report’s, or tick reports in the list." + focus `#nm-name`); upload mode validates with `acceptsFile` (toast "Choose a .qvf or .zip file").
  - **`POST /api/jobs`** (`jobs.py:create_job`, body `JobIn`): `{ name, projectId, sourceTool, targetTool, publishTo (pb only), sourceConnectionId, runMode: 'Automatic'|'Review each stage', gates: settings.gates, start: !upload }`.
  - With upload: **`PUT /api/jobs/{id}/source`** (raw, `upload_source`) then **`POST /api/jobs/{id}/start`** (`start`). Navigates to `/migrations/{id}/analysis` if Qlik upload (`canRead()`), else `/pipeline`. Error after creation → toast "The migration was created, but the file couldn’t be used" and opens Analysis.
- **`startMany(picks, projectId, connId)`** — one `POST /api/jobs` per ticked report with `sourceObject: {id, name, kind, folder}`, `start: true` (name = report name, or typed name when exactly one). Toast "Started N migrations" / "They run a few at a time; each stops at its gates for you." Navigation: single or no project → first migration (`analysis` for Qlik, else `pipeline`); several with project → `/projects/{projectId}`. Partial failure toast "Started X of N; the next one failed".
- `canRead()` = source is `ql` (only Qlik is read by bim-read before Pre-check); `uploadSpec()` = `SOURCE_UPLOADS[from]`; `canUpload()`.
- Template: topbar crumbs "Migrations / New migration" + Cancel; h1 "New migration"; 4-step strip (1 Source and target [active], 2 Connect, 3 Migrate and review, 4 Publish and test — decorative, single page); "Migrating from" 17 tool buttons (tile + name + input text, `aria-pressed`); "Migrating to" 5 targets ("{n} of 5 can be written from X"), blocked ones disabled with "Same tool as the source" / "No route from X yet", maturity badge (`mat--gold|live|foundation|scaffold`); maturity explainer; "How should it run?" radio cards **Review each stage** / **Automatic**. Aside: Route card (tiles, "X → Y", "Review each stage · 5 gates" or "Automatic · report at the end" — note **"5 gates"** while 6 stages exist with BI summary off by default), "What gets converted" + skills chain + maturity; **Publish to** (only when target pb): "Power BI workspace" / "Microsoft Fabric" with hints (Direct Lake vs Import/DirectQuery); Migration name (or "Each of the N reports becomes its own migration…"); Project `p-select`. Connect card: segmented **Sign in** / **Upload a file or folder**; sign-in → connection `p-select` (label = `source.conn.label`, placeholder "No X connection yet", hint), and when a real connection is chosen `<pt-report-picker [(selected)]="reports">` "Reports to migrate"; upload → dropzone label + hidden `<input type=file [accept]=uploadSpec.accept>` with Qlik-specific hint or the spec hint + help; button "Start migration" / "Start N migrations" / "Starting…"; offline note "The backend isn’t running, so this opens the Sales Analysis sample."
- CSS: steps, tiles grid, `.tool[aria-pressed]`, modes, `.seg`, `.drop`, maturity colours (gold yellow, live green, foundation blue, scaffold grey), `.err`.
- Backend validation (`JobIn._route`): unknown tool, no route ("… can’t be migrated to …"), Fabric only for pb, unknown stage in gates, `sourceObject` requires `sourceConnectionId`. Also `target_connection_id` exists in `JobIn` but the front end never sends it.

### 3.6 Pages — Migration shell, Pipeline and its sub-components (web/src/app/pages/migration)

#### `migration-shell.ts` (218) + `.html` (77) + `.css` (14) — Imp 95%
- Component `MigrationShell`, selector `app-migration-shell`, route **`/migrations/:id`** (parent of the 8 tab routes; empty child redirects to `pipeline`). Imports `RouterOutlet`, `RouterLink`, `RouterLinkActive`, `PtIcon`, `PtRoutePair`, PrimeNG `ConfirmDialog`; **component-level provider `ConfirmationService`**. Injects Router, MigrationStore, ProjectsStore, Notify, `Title`, ConfirmationService, TestLibraryStore, Api.
- `type TabId = 'connect'|'analysis'|'scope'|'pipeline'|'report'|'changes'|'tests'|'activity'`; `TAB_LABELS` (… `changes: 'Changes required'` …). `NOT_YET` = `{}` (empty) → `notYet` computed is always undefined → the "{Tab} isn’t available for this migration yet … See it in the sample" block in the template is **dead code** (left over from when Connect/Report/Tests weren't live).
- Input **`id`** (required, route param).
- `m` computed header: sample `{id, name, from, to, project 'FY25 Sales Migration', projectLink ['/'], runMode 'Review each stage', when '1m ago'}` or live (project name from ProjectsStore by `projectId`, else "Migrations"; `projectLink` `/projects/{id}` or `/`; `when` relativeWhen(updatedAt)). `route` = routeLabel.
- `url` from NavigationEnd; `tab` = last URL segment; `tabLabel`.
- `tabs` computed: Connect (done = sample), Analysis (done when sample or analysisState ready; count = 138 for sample, else sum of `analysis.inventory`), Scope (count = `inScopeCount`), Pipeline, Report, **Changes required** (warn badge = sample `openChanges`; none for live), Tests (bad badge "1 failed" for sample only), Activity.
- ctor effects: (1) on `id()` change → `untracked(store.open(id))`; (2) document title: missing → "Migration not found · BI Migrator", ready → "{Tab} · {name}", else "{id} · BI Migrator" (overrides the hard-coded route titles).
- `canDelete` = live, not sample, state not running/queued.
- `restartMigration()` → PrimeNG confirm "Restart “{name}”?" (message: clears extract, BI summary, build and sign-offs; reads report again; runs every stage from the BI summary; answers kept) → `store.restartMigration()` → toast "Restarted".
- `deleteMigration()` → confirm "Delete “{name}”?" (Delete / Keep it) → `store.deleteMigration()` → toast, navigate `/`.
- private `runAllTests()` → **`GET /api/tests?job={id}`** (`tests.py:list_tests` with `job`, library=True default — see warning) + library tests whose `appliesTo` is 'all' or includes id, enabled only → for each `library.run(t.id, id)` → **`POST /api/tests/{tid}/run?job={id}`**; toasts "No tests to run" / "Running N test(s)".
- `action()` header button per tab: report/changes → sample `downloadNotes()` else `downloadOutput()`; tests → live `runAllTests()` else info "The Sales Analysis sample is fixed data."; other tabs → live `downloadOutput()` else `notConnected('Download files')`. `actionLabel`: "Download the build" / "Download migration notes" / "Run all tests" / "Download files".
- `downloadOutput()` → raw **`fetch('/api/jobs/{id}/output')`** (bypasses HttpClient/interceptor; GET so no header needed) → `jobs.py:output` (zip of `03-write-<target>/` build, plan, parity, write report, approved summary and sign-offs; 404 "Nothing has been built yet: the writer builds at the Visuals and pages stage."); filename from `Content-Disposition` (`"{name} - {target} build.zip"`).
- `downloadNotes()` → Markdown "# {name} — migration notes", route · id, "## Changes required", "### {group} ({label})", `- [x] **title** _(tag)_ — detail` (+ code) → `{name-kebab}-migration-notes.md`.
- Template: `<p-confirmDialog/>`; switch on `store.loadState()`: 'loading' "Loading the migration…"; 'missing' "Migration not found" + New migration; 'offline' "The backend isn’t running" + "Open the sample"; default: header (crumbs project / name / tab), route pair (40 px), h1 name, "{route} · {id} · {runMode} · last activity {when}", status pill (`store.status()`), action button (play icon on Tests), Restart + Delete (trash) when `canDelete`; tab nav (`routerLinkActive="tab--on"`, check icon when done, count/warn/bad badges); then `<router-outlet>`.

#### `changes.ts` (21) — Imp 50%
- Component `Changes`, selector `app-changes`, route **`/migrations/:id/changes`** (title "Changes required · Sales Analysis"). Imports `ChangesList`, `GapReview`. Sample → `<app-changes-list>` in a 960 px page; otherwise `<app-gap-review>`.

#### `gap-review.ts` (247) — Imp 70%
- Component `GapReview`, selector `app-gap-review`, imports `NgTemplateOutlet`, PrimeNG `Textarea`. Injects MigrationStore, Api, Notify, ActivityStore.
- Types: `Decision = 'accepted'|'fixed-by-hand'|'deferred'|'recreated'`; `Signoff {decision, reason, by, at?}`; `Gap {id, kind, table?, page?, field?, detail, security, signoff}`; `ParityResult {id, verdict, page?, title?, detail, mismatchCount?, signoff}`; `Review {pair, supported, hasOutputs, gaps, parity}`.
- `DECISIONS`: accepted "Accept as is" (The difference is fine.), fixed-by-hand "Fixed by hand", recreated "Recreated by hand", deferred "Deal with later".
- Signals: `review`, `loading`, `saving`, `editing`, private `drafts`. Computed: `mismatches` (verdict ≠ 'PASS'), `passCount`, `openGaps`, `open` (Validation → unsigned mismatches, else open gaps), `blockedHere` (job.state 'failed' and error matches `/gate failed/`).
- ctor effect: reload whenever `job.id|updatedAt` changes → `load(id)` → **`GET /api/jobs/{id}/review`** (`jobs.py:review`).
- `where(x)` (table / page / field), `label(d)`, `draftFor`, `setDraft`, `startEdit`, `save(x)` → **`PUT /api/jobs/{id}/signoff`** `{kind: 'gaps'|'parity', id, decision, reason}` (`jobs.py:signoff`) → replaces item, clears draft, reloads activity.
- Template: loading; unsupported route "Nothing for bim-verify to check on this route yet"; no outputs "Nothing to review yet" (gaps after Semantic model writes BI summary — sic; number checks after Validation); else optional callout (blocked: "Everything is signed off. Re-run {stage} to carry on." + Re-run button → `store.rerun()`, or "{stage} is waiting for your sign-off. N gap(s)/number check(s) below still need a decision"); card **"What didn’t convert"** (pill "N to sign off"/"All signed off"; lede "Publishing waits until each one has a decision and a reason."; rows); card **"Number checks"** ("x of y match", only mismatches listed, "Every check matches."). Row template: kind tag, "Security · never drop silently" pill, location, detail; signed state (decision · reason — by, "Change"); sign form with 4 radio decisions + reason textarea (placeholder "Why, and who agreed (e.g. checked with finance)") + **Sign off** (needs decision and non-empty reason).

#### `pipeline.ts` (316) + `pipeline.html` (351) + `pipeline.css` (114) — Imp 100%
- Component `Pipeline`, selector `app-pipeline`, route **`/migrations/:id/pipeline`** (default tab). Imports FormsModule, NgTemplateOutlet, RouterLink, PrimeNG Textarea, PtIcon, `StageChecks`, `StageResults`, `QuestionsCard`, `DesktopCard`, `ThreadQuestions`. Injects MigrationStore.
- Helper `label(key)` (snake/camel → "Sentence case").
- Fields: `stats = GATE_STATS`, `rejected = REJECTED`, `formulas = FORMULAS`, `total = 6`. `fromName` (from `job.sourceTool`), `toName` (from `job.to`), `draft` (chat input).
- `parityNotRun` — `job.error` starts with "Parity gate failed" and matches `NOT RUN|no parity results|no results`. `gateBlocked` — error `^(Parity gate|Gaps reviewed gate) failed` + "signed off|sign-off". `isModelStage` — sample at stage index 2 and not finished.
- Stage navigation: `pastView`, `viewedStage`, `viewedRun`, `canOpen(i)` (current, or live stages that have a run / offline earlier stages), `open(i)` sets `store.viewIndex`, `canRerunFrom` (not running/draft/busy), `rerunNote`, `askingNote`, `rerunFrom()` → `store.rerunFrom(viewedStage.name, note)`.
- **Thread mode** (`threadMode` = live && not sample): `intro` ("Read “{app}” from {Source}: 4 sheets, 31 objects…"); `items` = merged & time-sorted list of: each stage run (`kind 'stage'`, `latest` flag), a `'questions'` item placed just after the latest BI summary run (`at` suffixed with `~`), a `'desktop'` item after the first Semantic model run when target pb/fb, and all chat messages (`at ?? '9999'`). `details` set + `toggleDetails(stage)`; `statusLabel(s)` (passed Done, approved Approved, waiting Waiting for you, rejected, failed/cancelled Stopped, superseded "Replaced by a later run", interrupted, running Working); `runMeta(r)` (" · 42 s · $0.31" from `stats.seconds`/`costUsd`).
- Chat & terminal: `chatOpen`, `logOpen`/`logAll` (persisted in localStorage keys **`bim.pipeline.log`**, **`bim.pipeline.logAll`**, default on), `logLines` (all stages or viewed stage), `seenChat`, `unread`. Effects auto-scroll the terminal and thread when the reader is within 80/120 px of the bottom; mark chat read when open.
- Live status line: `now` ticks every 1 s while phase is running (`runningWatch` effect; interval not cleared on destroy — minor leak if leaving while running); `liveText` ("Waiting in the queue" if queued; else `liveStatus(last log line of current stage from this attempt)`), `liveElapsed`.
- `toggleLog()`, `toggleLogAll()`, `time(iso)`.
- `result` computed (live, not model sample): headline stats from `run.stats` excluding `issues, dryRun, turns, costUsd, seconds` (numbers or strings ≤24 chars, max 8), `issues[]` ({item, problem}), `how` ("N agent steps · S s · $C"), `dryRun`.
- `gate` computed → `{eyebrow, title, sub}` for: past view ("Stage n of 6 · {status} · attempt k"), draft ("Not started" / "Ready to start" / "Starts with BI summary…"), running ("Stage n of 6 · Running|Queued", "… is running", carries on or gate opens), rejected ("You rejected {stage}"), failed — cancelled ("was stopped"), parityNotRun ("Numbers not checked" / "The target is built; its numbers can’t be checked yet" — advises sign-off in Changes required or switching the Parity gate off in Customize), gateBlocked ("Waiting for sign-off" / "{stage} needs your sign-off"), generic ("{stage} didn’t finish" + error or "Checks below says why…"); finished (live "All 6 stages done / Published", sample "Published to Finance (Prod)"); gate default ("{stage} is waiting for your review", sample model "Built in 94.6 s. 3 issues found…").
- `note` signal; `reject()` / `rerun()` pass the note; `send()` → `store.send(draft)`; `onKey` Ctrl/⌘+Enter sends.
- localStorage helpers `readPref`, `writePref`. `interface ThreadItem`.
- Template structure:
  1. **Stage strip** `<ol class="card strip">`: 6 buttons (`stage--done|gate|running|rejected|next`, `stage--viewed`), dot (check when done / number), name, note; disabled when `!canOpen`.
  2. `#gateTpl` (ng-template): eyebrow/title, animated live status (✻ glyph + shimmer + elapsed) or `sub`; actions: past view → "Back to {current}" + "Re-run from here" (opens rerun-from form "What should the agent do differently? (optional)", placeholder "e.g. Keep calendar years; call the measure Net Sales"); else by phase: draft **Start**; gate **Re-run stage**, **Reject**, **Approve and continue**; running disabled "Running…/Queued…" + **Stop** (live); rejected **Re-run stage**; failed → parityNotRun "Open Customize" + Re-run, gateBlocked "Review and sign off" (→ `../changes`) + Re-run, else Re-run; finished "Open the report" (→ `../report`; both branches identical — redundant `@if`). Note input "Note for the agent with Reject or Re-run (optional)" shown for gate/rejected/failed.
  3. **Thread mode** (live non-sample): `<section class="card thread">` log of intro msg, stage steps (status icon, name, status label, attempt, meta, summary or live status; "What was checked" (Pre-check) / "What converted, and what didn’t" toggles embedding `<app-stage-checks>` / `<app-stage-results>`), `<app-thread-questions>`, `<app-desktop-card>`, chat bubbles, "Thinking…", then the gate template pinned at the end (`.now`); input textarea "Ask about this migration, or ask for a change" + Send.
  4. **Panel mode** (sample, or offline): gate card; note "The figures below are the design’s sample results. The dry-run agent doesn’t produce any." when the sample runs live; `result` stats grid + "Attempt n · dry-run agent · how · with your notes"; sample GATE_STATS grid at model stage. If live && not sample (unreachable here because that is thread mode — dead branch) → desktop card, questions card, stage checks/results.
  5. **Agent activity** terminal card (always): live status, "{n} lines · all stages|{stage}", "This stage only/All stages", Show/Hide; lines with time, tag (`gate` shown as "check"), stage, text; empty text differs live/sample. README's "Check ·"/"System ·" chat labels correspond to this terminal's tags.
  6. "Issues the agent found" (from `result().issues`, not in thread mode).
  7. Sample model stage: "What the Power BI instance rejected" (REJECTED, "Do this:").
  8. Sample only: "Formula translations" table (Measure / In Qlik Sense / In Power BI / Result pill `fx-ok|fix|read|bad`).
  9. Not thread mode: floating **"Ask for changes"** FAB (unread badge) → chat panel (dialog) "About {stage} · requests go to the agent when you re-run", bubbles with `meta`, sample planned-change block with **Re-run with this** / **Discard** (`store.resolvePlan`), empty-state hint, "Thinking…", textarea "Ask, or describe a change" + "Ctrl + Enter to send".
- CSS (`pipeline.css`): strip/stage states (done green, gate/running brand blue, rejected red), gate, stat tones, spinner, `.rej`, `.fx-*`, `.live` (✻ glyph animation `live-glyph`, `live-shimmer`, reduced-motion fallbacks), note row, rerun-from, terminal (`#0f172a` background, tag colours: tool amber, gate green, system slate), chat FAB/panel/bubbles/plan. Thread classes (`.thread`, `.msg`, `.step`, `.now`, `.opts`, `.opt`, `.linkish`) are not in this file (global `styles.css` — see 3.9).

#### `stage-checks.ts` (149) — Imp 55%
- Component `StageChecks`, selector `app-stage-checks`, input **`stage`** (required). Imports RouterLink, PtIcon. Injects Api, MigrationStore.
- Types: `State = 'pass'|'fail'|'skip'|'notrun'|'running'`; `Check {id, name, when, blocking, state, result, what, against, description, lines[]}`; `StageChecksView {stage, agent: {state, reason, steps, maxSteps, costUsd, seconds, attempt, stopReason?, noAgent?, quick?}|null, checks[], outputs[{path, what, present, files, size}]}`. `LABEL` (Passed/Failed/Skipped/Not run/Running), `TONE` (tone-ok/bad/idle/idle/run).
- Effect reloads when `job.id|updatedAt|state|stages.length` or stage changes (not for sample) → **`GET /api/jobs/{id}/checks?stage={stage}`** (`jobs.py:checks`).
- Template: card "Checks · {stage}" + summary ("2 passed · 1 failed…"); agent row ("Finished"/"Working"/"Didn’t finish"; "BI Migrator (no agent)" | "BI Migrator + quick Claude calls" | "The agent"; attempt, steps "of max", seconds, cost; reason; when out of steps (`stopReason==='error_max_turns'` or "ran out of steps") link "Raise “Agent steps per stage” in Settings →"); table Result / Check (when: before/after the agent or reading) / What it checks / Checked against, expandable detail lines `<pre>`; empty "No checks are switched on for this stage (Customize → Utilities)."; "What this stage should leave" outputs (✓/✗, path, what, files/size, "missing").
- Methods: `summary`, `toggle(id)`, `outOfSteps(a)`, `round`, `kb`.

#### `stage-results.ts` (138) — Imp 50%
- Component `StageResults`, selector `app-stage-results`, input **`stage`**. Imports RouterLink. Injects Api, MigrationStore.
- `ResultItem {name, kind, detail?, todo?, severity?, verdict?, tone?, page?}`; `ResultGroup {key, title, tone, hint, count, items}`; `StageResultsView {stage, available, note?, headline?, groups?, actions?}`.
- Effect → **`GET /api/jobs/{id}/results?stage={stage}`** (`jobs.py:results`) keyed on `id|updatedAt|state|stage`.
- Template: "What {stage} produced" + link "Changes required →" (`../changes`); unavailable → note; headline tiles (`head--ok|warn|bad`), "What to do" ordered actions, collapsible groups (default open when tone bad/warn) with items (name, kind · page, verdict pill, "blocks the build" when severity blocker, detail, "Do this:" todo).
- Methods: `isOpen(g)`, `toggle(key)`.

#### `questions-card.ts` (144) — Imp 35%
- Component `QuestionsCard`, selector `app-questions-card`. Imports FormsModule, Textarea. Injects Api, Notify, MigrationStore.
- `Question {id, question, blocking, answer, by, at, answeredIn: 'app'|'summary'|null}`; `QuestionsView {questions, open, blockingOpen, placeholderAnswer}`.
- Loads **`GET /api/jobs/{id}/questions`** (`jobs.py:questions`) on job changes; `save(q, text?)` → **`PUT /api/jobs/{id}/questions/{qid}`** `{answer}` (`answer_question`); `changed(q)`; `canRun`; `rerunCurrent()` → `store.rerun('Use the answers to the open questions given in BI Migrator.')`; `rerunSummary()` → `store.rerunFrom('BI summary', 'Record the reviewer’s answers to the open questions in the summary and apply them.')`.
- Template: "Questions for you" card (red border when blocking open), per-question textarea, "Not decided: use a placeholder" (uses `placeholderAnswer`), Save/Update answer, footer buttons "Update the summary (re-run BI summary)" and "Re-run {stage} with these answers".
- **Only rendered in the panel-mode branch for live non-sample migrations, which is unreachable** (thread mode takes over for those) → effectively **dead UI**; superseded by `thread-questions.ts`.

#### `thread-questions.ts` (180) — Imp 60%
- Component `ThreadQuestions`, selector `app-thread-questions`. Imports FormsModule, PtIcon. Injects Api, Notify, MigrationStore.
- `Option {id, label, recommended?, action?, needsText?}`; `Question {id, question, blocking, kind: 'needed'|'assumption', options, optionId, answer, by, at}`; `QuestionsView {questions, open, blockingOpen}`.
- Loads **`GET /api/jobs/{id}/questions`** on `id|updatedAt|state|stages.length`.
- `short(q)` — reply text: option label; `download_datafiles` → "Download the files to a local folder"; `placeholder` action → label; `needsText` → typed answer.
- `pick(q, o)` (needsText → opens typing form), `sendTyped(q)`, private `save(q, optionId, answer)` → **`PUT /api/jobs/{id}/questions/{qid}`** `{answer, optionId}` → reload + `store.refresh()` (backend may resume a stopped run once blocking questions are answered); `useRecommended()` → **`POST /api/jobs/{id}/questions/recommended`** (`answer_recommended`).
- Template (chat style): intro bubble "N questions before I build: K needed to build, the rest are assumptions to confirm. Pick an answer; the recommended one is what I'd do." + **"Use recommended for the rest"**; per-question bubble with tag "Needed to build"/"Assumption to confirm · i of n", option chips (`opt--rec` + "recommended"; "Downloading…"/"Saving…"), **Other…** free text; user reply bubble with "Change"; when all answered and job is `draft`: "Everything I need is answered. Start, and I'll run every stage on my own." + **Start the migration** (`store.start()`).

#### `desktop-card.ts` (147) — Imp 45%
- Component `DesktopCard`, selector `app-desktop-card` (Power BI / Fabric targets only). Injects Api, Notify, MigrationStore.
- `Source {id?, type?, host?, port?, database?, schema?, warehouse?, path?, auth?, note?}`; `DesktopView {applies, pbip?, pbipName?, sources?, connected?: {by, at, pbip}|null, built?, stage?, state?}`.
- Loads **`GET /api/jobs/{id}/desktop`** (`jobs.py:desktop`) on `id|updatedAt|state|currentStage` when target is pb/fb.
- `open()` → **`POST /api/jobs/{id}/desktop/open`** (`desktop_open`) — backend launches Power BI Desktop with the PBIP; toast "Opening Power BI Desktop".
- `confirm()` → **`POST /api/jobs/{id}/desktop/connected`** (`desktop_connected_now`) → sets job, calls `store.open(j.id)` (which **returns immediately** because the id is unchanged and job is set — so polling is not restarted here; see warnings); toast "Connected".
- `where(s)`, `when(iso)`.
- Template (shown when `applies && built`): "Connect in Power BI Desktop" (pill Connected / Your turn), steps: 1 Open the project in Power BI Desktop ({pbipName}, button), 2 Sign in to the source when Power BI asks (sources list with location and sign-in method; Desktop instructions Home → Refresh…), 3 Refresh until the tables load, then confirm (**"I’m connected: finish the model"**), 4 (after connected) "The model is finished in the open file" — Power BI Modeling MCP adds relationships/measures; "close Power BI Desktop without saving".

### 3.7 Pages — Connect, Analysis, Scope, Source upload

#### `connect.ts` (200) + `connect.html` (97) — Imp 60%
- Component `Connect`, selector `app-connect`, route **`/migrations/:id/connect`**. Imports FormsModule, PrimeNG `Select`, PtIcon, PtToolTile; inline styles. Injects Notify, MigrationStore, Api.
- `STATE_LABEL` pass "Passed" / warn "Not checked" / fail "Failed". Types `ApiConn` (connection as backend returns, `checkedAt`), `ConnectView {ends[{role, tool, connection|null, uploaded}], dataSources[{name, type, where, tables[], note}], extracted, machine[], options: ApiConn[]}`, `End`, `Src`. `toCheck(ok|untested|fail)` → pass|warn|fail.
- Signals: private `live` (ConnectView), `busy` (role being checked), `picking` (role being changed), field `pick` (connection id for p-select ngModel), `isSample` (alias of store signal).
- ctor effect: if live non-sample → **`GET /api/jobs/{id}/connect`** (`jobs.py:connect_view`), else sample.
- `ends` computed — sample `ENDPOINTS` (Qlik source / Power BI target); live: options "No connection" + connections of the same tool (pb also lists fb); without connection: title "Uploaded export" / "No connection picked", check text (upload on the Analysis tab / build is files only — pick a target connection for number checks); with connection: rows Report + Report id (from `job.sourceObject`), Address, Signs in with "(saved)", Found, Last checked; checks mapped; notes (source: secret set only in the agent's process for Pre-check; target: "Used for number checks against the target. Nothing is published from BI Migrator yet.").
- `sources` computed — sample `DATA_SOURCES`; live from `dataSources` (inline → kind "In the report", type "Inline or file", status "Rebuild as data"; `folder` → "Files"; else "Database", status "Not checked"). `sourcesNote` ("Pre-check hasn’t written the source extract yet."). `machine` (live `machine` or `MACHINE_CHECKS`), `machinePassed`, `toLook`.
- `checkAgain(e)` → **`POST /api/data-sources/{connId}/check`** (`check_connection`) → toast "{name}: {stateText}" → reload view. `startChange(e)` (sample → info toast), `saveChange(e)` → **`PATCH /api/jobs/{id}/connections`** `{sourceConnectionId}` or `{targetConnectionId}` (`jobs.py:set_connections`). `recheckAll()` checks each end with a connection.
- Template: two end cards (tile, "Source · Qlik Sense", title, **Check again**, **Change** → inline p-select + Use it / Cancel; `<dl class="kv">` rows; checks list with state badges; shield note); "Where the data comes from" table (Source/Type/Where/Feeds/Status/What was found, "Re-check all", "N to look at"; note "Database credentials are never taken from {source}. You sign in to each database once, in {target}."); "This computer" table (`machine` checks, "x/y passed"; labels Passed/Missing/Warning).
- Not used: backend `PUT /api/jobs/{jid}/connections/{ds_id}` (`pick_connection`) — the SPA never calls it.

#### `source-upload.ts` (149) — Imp 55%
- Component `SourceUpload`, selector `app-source-upload` (embedded by Analysis and Scope when there's no readable analysis). Imports PtIcon. Injects MigrationStore, Notify.
- Switch on `store.analysisState()`:
  - 'loading' "Reading what was uploaded…";
  - 'reading' "Reading “{object.name}” from {source}…" (opening the app without its data);
  - 'read-failed' "Couldn’t read “{name}”" + error + **Try again** (`store.rereadSource()`) + dropzone;
  - 'unsupported' "{source} can’t be uploaded yet" — pick its report from a connection instead;
  - 'uploaded' "Uploaded “{upload}”" — "{fileCount} file(s) from {source}. The agent reads them in Pre-check…", notes, collapsible file list, "Replace it: choose …" dropzone;
  - default (no-input) "Add the {source} app export|files" with upload instructions; Qlik hint: `qlik app unbuild --app <id> --dir export` or `corectl unbuild`, then zip; others show `analysis.help`.
- `input()` (analysis.input text without backticks), `isQlik()`, `accept()` = `analysis.accept` (backend copy) → else `SOURCE_UPLOADS[sourceTool].accept` → else `.zip`; `chooseLabel()`.
- `tryAgain()`; `onFile(e)` validates extension, `store.uploadSource(file)` → **`PUT /api/jobs/{id}/source`** then toast "Read “{app}”" (available) or "Added “{file}” — The agent reads it in Pre-check."

#### `analysis.ts` (106) + `analysis.html` (181) — Imp 65%
- Component `Analysis`, selector `app-analysis`, route **`/migrations/:id/analysis`**. Imports RouterLink, PtIcon, SourceUpload. Injects Notify, MigrationStore.
- `View` interface (app, inventory, cx {level, score, hoursSaved?, tag?, drivers}, facts, note?, blocker?, checks, noEquivalent, tables, measures, variables, script, scriptLines). `TAG_LABEL`: 'migrate-first' "Migrate first", 'easy-win' "Easy win", moderate, 'needs-gap-scout' "Needs a gap review first", retire.
- `SAMPLE_VIEW` from `source-data` constants (scriptLines 612, note about alternate state).
- `view` computed: sample → SAMPLE_VIEW; live → mapped from `store.analysis()` when `available` (complexity tag mapped; `hoursSaved` not provided live — `cost` and `buckets` from the backend are ignored), else null → `<app-source-upload>`.
- `fromName`, `toName`, `checkLabel` (pass Passed / warn Degraded / fail Failed); getters `v`, `total`, `maxPts`, `degraded`, `fields`.
- `readAgain()` (sample toast; live `store.rereadSource()` → `POST …/source/fetch` or `…/source/read`); `removeSource()` → `DELETE /api/jobs/{id}/source`.
- Template: "What the analysis read" (total items, **Read again** when sample or picked from a connection, else **Remove and upload another**; blocker alert "Nothing to migrate, so the migration wasn’t started."; inventory stat grid); "How hard is this one?" (level, score/100, "~18 h of manual work avoided" sample only, tag pill, driver bars); "Source" facts + note; "Before the stages run" pre-checks table (Check/Status/Detail/What to do); "Visuals with no direct {target} equivalent" list; folding sections (`<details class="fold">`): Tables and fields, Master measures (flags SET/AGGR/STATE/EXTENSION/MAP, MANUAL, "simple"), Variables, Load script (`<pre class="code-dark">`); link to Scope.

#### `scope.ts` (69) + `scope.html` (73) + `scope.css` (31) — Imp 55%
- Component `Scope`, selector `app-scope`, route **`/migrations/:id/scope`**. Imports PtIcon, SourceUpload. Injects MigrationStore.
- `Row = ScopeItem & {out}`. Signals/computed: `toName`, `total`, private `picked` (default 'Master measures'), `cat` (picked or first available), `manualOnly`, `rows` (with `store.outReason`), `cats` (per category total / in / manual), `manualCount`, `outCount`, `groups` (by sheet; `sheetOut`), `visibleIds` (excludes sheet-excluded).
- `showManual()` (filter + jump to first category with manual items), `pick(c)`.
- Template: shows `<app-source-upload>` unless analysisState is 'sample' or 'ready'. Summary "**N** of T objects in scope · K left out", **Reset** (`store.resetScope()`), callout "{n} objects need manual work, named now rather than three stages later." + Show them, "Scope changed. It applies from the next run of the {stage} stage."; category nav (manual badge, in/total); items card with "Needs manual work" chip, **Include all** / **Leave all out** (`store.setScope`), sheet groups ("Sheet · {name}", "Left out with its sheet…"), rows with checkbox (`store.toggleScope`; disabled when out with sheet), name (struck through when out), detail, "Needs manual work:" text, flags.
- API via store: live **`PUT /api/jobs/{id}/scope`** `{excluded}`.
