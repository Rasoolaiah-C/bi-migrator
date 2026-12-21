from __future__ import annotations

from collections.abc import Callable, Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from bim.core.config import Config
from bim.main import create_app
from bim.pipeline.agent import DryRunAgent
from bim_mcp.paths import skills_dir

HEADERS = {"X-BIM-Client": "test"}
#: <project>/test-data/<tool>/<set>/<case>: the example exports every test suite shares (test-data/README.md)
TEST_DATA = Path(__file__).resolve().parents[2] / "test-data"


def converter_case(tool_case: str) -> Path:
    """"looker/complex-retail" -> test-data/looker/converter/complex-retail."""
    tool, case = tool_case.split("/", 1)
    return TEST_DATA / tool / "converter" / case


def make_config(tmp: Path, seed: bool = True) -> Config:
    return Config(
        data_dir=tmp, web_dir=tmp / "no-web", skills_dir=skills_dir(), agent="dry-run", claude_bin="claude",
        dry_run_delay=0, max_parallel=2, seed=seed,
    )


@pytest.fixture
def make_client(tmp_path: Path) -> Iterator[Callable[..., TestClient]]:
    opened: list[TestClient] = []

    def _make(seed: bool = True, agent: DryRunAgent | None = None) -> TestClient:
        app = create_app(make_config(tmp_path, seed), agent or DryRunAgent(delay=0))
        c = TestClient(app, base_url="http://localhost", headers=HEADERS)
        c.__enter__()
        opened.append(c)
        return c

    yield _make
    for c in opened:
        try:
            c.__exit__(None, None, None)
        except RuntimeError:
            pass  # already closed by the test


@pytest.fixture
def client(make_client: Callable[..., TestClient]) -> TestClient:
    return make_client()


def settle(c: TestClient) -> None:
    assert c.app.state.orchestrator.wait_idle(30), "pipeline didn't settle"
