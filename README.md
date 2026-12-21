# bi-migrator

BI Migrator moves BI reports from one tool to another (for example Qlik → Power BI) through one tool-neutral
BI summary. This repository holds the project in three stages and the notes written while reviewing it.

| Folder | What it is |
|---|---|
| [`bi-migrator_2/`](bi-migrator_2/README.md) | **The current project.** Restructured so the folders follow the order a migration runs in: `engine/` (code converter), `skills/` (what the AI agent follows), `server/`, `web/`, `test-data/`, `tools/`, `docs/`. Start here. |
| [`bi-migrator_1/`](bi-migrator_1/) | The project before the restructure (`BIM_Agents/`, `server/`, `web/`), kept unchanged for reference |
| [`bi-migrator/`](bi-migrator/) | An older copy, before Sigma was removed |
| [`_onboarding/`](_onboarding/) | Review notes: project overview, flow explainers, folder guide, and the file-by-file usage audits of bi-migrator_1 (`08-file-usage.tsv`) and bi-migrator_2 (`09-bi-migrator_2-file-usage.tsv`) |
| [`_reference/`](_reference/) | Earlier code-analysis notes on the project |

To run or change the app, follow [`bi-migrator_2/README.md`](bi-migrator_2/README.md) and
[`bi-migrator_2/docs/development.md`](bi-migrator_2/docs/development.md).
