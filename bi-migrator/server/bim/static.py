"""Serves the built Angular app at / with a fallback to index.html for client-side routes (t2p static.py)."""

from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, HTMLResponse

PLACEHOLDER = """<!doctype html><meta charset="utf-8"><title>BI Migrator</title>
<body style="font-family:system-ui;margin:3rem;max-width:40rem">
<h1>BI Migrator backend is running</h1>
<p>The web app hasn't been built. Run <code>npm run build</code> in <code>web/</code>, or use
<code>npm start</code> there and open <a href="http://localhost:4200">localhost:4200</a>.</p>
<p>API docs: <a href="/api/docs">/api/docs</a></p></body>"""


def mount_spa(app: FastAPI, web_dir: Path) -> None:
    root = web_dir.resolve()

    @app.get("/{path:path}", include_in_schema=False)
    def spa(path: str):  # noqa: ANN202
        if path.startswith("api/") or path == "api":
            raise HTTPException(404)
        index = root / "index.html"
        if not index.exists():
            return HTMLResponse(PLACEHOLDER)
        if path:
            f = (root / path).resolve()
            # Only files inside the build folder.
            if f.is_file() and f.is_relative_to(root):
                return FileResponse(f)
        return FileResponse(index, headers={"Cache-Control": "no-cache"})
