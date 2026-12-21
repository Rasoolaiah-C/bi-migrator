"""FastAPI app: /api/* plus the built web app at / (t2p layout)."""

from __future__ import annotations

import logging
import threading
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from . import __version__
from .api import router as api_router
from .core.cleanup import start_schedule as start_cleanup
from .core.config import Config, load_config
from .core.crypto import SecretBox
from .core.db import make_engine, make_sessionmaker, session_scope
from .pipeline.agent import Agent, ClaudeCodeAgent, DryRunAgent
from .pipeline.orchestrator import Orchestrator
from .pipeline.migration_tests import TestRunner
from .core.security import CLIENT_HEADER, LocalOnly
from .catalog.seed import seed_samples, sync_builtins
from .core.static import mount_spa


def create_app(config: Config | None = None, agent: Agent | None = None) -> FastAPI:
    cfg = config or load_config()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        cfg.data_dir.mkdir(parents=True, exist_ok=True)
        engine = make_engine(cfg.db_url)
        sessions = make_sessionmaker(engine)
        secrets = SecretBox(cfg.key_file)
        runner = agent or (ClaudeCodeAgent(cfg.claude_bin, cfg.stage_timeout) if cfg.agent == "claude" else DryRunAgent(cfg.dry_run_delay))
        orch = Orchestrator(sessions, cfg, secrets, runner)
        with session_scope(sessions) as db:
            sync_builtins(db)
        orch.start()  # marks runs cut short by a restart as interrupted
        if cfg.seed:
            with session_scope(sessions) as db:
                seed_samples(db)
        app.state.config, app.state.sessions, app.state.secrets, app.state.orchestrator = cfg, sessions, secrets, orch
        app.state.tests = TestRunner(sessions, cfg, secrets, runner.name)
        stop_cleanup = threading.Event()
        start_cleanup(sessions, cfg.runs_dir, stop_cleanup)
        logging.getLogger("bim").info("BI Migrator %s · agent: %s · data: %s", __version__, runner.name, cfg.data_dir)
        try:
            yield
        finally:
            stop_cleanup.set()
            orch.stop()
            engine.dispose()

    app = FastAPI(title="BI Migrator", version=__version__, lifespan=lifespan,
                  docs_url="/api/docs", openapi_url="/api/openapi.json", redoc_url=None)
    app.add_middleware(LocalOnly, allowed_origins=cfg.allowed_origins)
    app.add_middleware(
        CORSMiddleware, allow_origins=list(cfg.allowed_origins), allow_methods=["*"],
        allow_headers=["Content-Type", CLIENT_HEADER],
    )
    app.include_router(api_router, prefix="/api")
    mount_spa(app, cfg.web_dir)
    return app


def run() -> None:
    import argparse

    import uvicorn

    ap = argparse.ArgumentParser(description="Run the BI Migrator backend")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--reload", action="store_true", help="restart on code changes (development)")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    # Local only: never bind to other interfaces.
    if args.reload:
        uvicorn.run("bim.main:create_app", factory=True, host="127.0.0.1", port=args.port, reload=True)
    else:
        uvicorn.run(create_app(), host="127.0.0.1", port=args.port)


if __name__ == "__main__":
    run()
