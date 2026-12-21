"""Runtime configuration, read once from environment variables.

BIM_DATA_DIR      Where the database, the secret key and run files live (default: ~/.bi-migrator).
BIM_WEB_DIR       Built Angular app to serve at / (default: <project>/web/dist/web/browser).
BIM_SKILLS_DIR    The skills the agent works with (default: <project>/skills/; BIM_AGENTS_DIR is still read).
                  Nothing is read from skills installed elsewhere on the machine.
BIM_ENGINE_DIR    The code converter (default: <project>/engine/), see bim_mcp/paths.py.
BIM_AGENT         "claude" to run Claude Code, "dry-run" for the built-in stand-in,
                  "auto" (default) = claude if the CLI is on PATH, else dry-run.
BIM_CLAUDE_BIN    Claude Code executable (default: claude).
BIM_STAGE_TIMEOUT Seconds an agent may spend on one stage before it is stopped (default 1800).
BIM_DRY_RUN_DELAY Seconds between dry-run agent messages (default 0.6; tests use 0).
BIM_MAX_PARALLEL  Migrations that may run at the same time (default 2).
BIM_SEED          "1" seeds sample data into an empty database (for demos); "0" (default) leaves it empty.
"""

from __future__ import annotations

import os
import shutil
from dataclasses import dataclass, field
from pathlib import Path

from bim_mcp.paths import PROJECT, skills_dir

#: bim/catalog/: seed.json (the defaults a new database gets)
CATALOG_DIR = Path(__file__).resolve().parent.parent / "catalog"


def _path(name: str, default: Path) -> Path:
    v = os.environ.get(name)
    return Path(v).expanduser().resolve() if v else default


@dataclass(frozen=True)
class Config:
    data_dir: Path
    web_dir: Path
    #: skills/ (None when it can't be found: nothing can be read, summarized or written)
    skills_dir: Path | None
    agent: str
    claude_bin: str
    dry_run_delay: float
    max_parallel: int
    seed: bool
    stage_timeout: int = 1800
    allowed_origins: tuple[str, ...] = field(default=("http://localhost:4200", "http://127.0.0.1:4200"))

    @property
    def db_url(self) -> str:
        return f"sqlite:///{self.data_dir / 'bi-migrator.db'}"

    @property
    def runs_dir(self) -> Path:
        return self.data_dir / "runs"

    @property
    def key_file(self) -> Path:
        return self.data_dir / "secret.key"


def load_config() -> Config:
    data_dir = _path("BIM_DATA_DIR", Path.home() / ".bi-migrator")
    claude_bin = os.environ.get("BIM_CLAUDE_BIN", "claude")
    agent = os.environ.get("BIM_AGENT", "auto").lower()
    if agent == "auto":
        agent = "claude" if shutil.which(claude_bin) else "dry-run"
    if agent not in ("claude", "dry-run"):
        raise ValueError(f"BIM_AGENT must be claude, dry-run or auto, not {agent!r}")
    return Config(
        data_dir=data_dir,
        web_dir=_path("BIM_WEB_DIR", PROJECT / "web" / "dist" / "web" / "browser"),
        skills_dir=skills_dir(),
        agent=agent,
        claude_bin=claude_bin,
        dry_run_delay=float(os.environ.get("BIM_DRY_RUN_DELAY", "0.6")),
        max_parallel=max(1, int(os.environ.get("BIM_MAX_PARALLEL", "2"))),
        seed=os.environ.get("BIM_SEED", "0") == "1",
        stage_timeout=max(60, int(os.environ.get("BIM_STAGE_TIMEOUT", "1800"))),
    )
