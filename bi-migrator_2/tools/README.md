# tools/: scripts for people working on BI Migrator

**What's here:** small scripts for development. **Who runs them:** people, from the project folder; the app
never calls them. **What they write:** `check_shared_libs.py --fix` updates skill copies; nothing else writes files.

| Script | What it does |
|---|---|
| `dev.ps1` | Starts the backend from `.venv` on port 8765 (`-Agent claude|dry-run|auto`, `-Web` also starts the Angular dev server on 4200). `.claude/launch.json` uses it. |
| `check_shared_libs.py` | Four skills ship their own copy of the Power BI library (`skills/*/*/scripts/lib/powerbi/`). Checks each copy still matches `engine/lib/powerbi/`; `--fix` copies the engine's version over. Run it after changing `engine/lib/powerbi/`. |

The two test suites:

```powershell
node --test "engine/tests/*.test.mjs"                              # converter: 456 tests
cd server; ..\.venv\Scripts\python.exe -m pytest                     # backend: 104 tests
```
