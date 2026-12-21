"""Third-party licence acceptances BI Migrator needs before it may run a tool unattended.

Microsoft's Power BI Authoring (Modeling) MCP blocks every tool until its EULA is accepted. A person
accepts it once (Customize, or on request); BI Migrator records who and when, and from then on
starts the server with PBI_MODELING_MCP_ACCEPT_EULA=true. Until then the server isn't offered to agents.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from sqlalchemy.orm import Session

from ..core.models import AppSetting

PBI_MODELING = "pbi_modeling_mcp_eula"
PBI_MODELING_EXT = "mv1"
PBI_MODELING_URL = "https://github.com/microsoft/powerbi-modeling-mcp/blob/main/EULA.txt"


def accepted(db: Session, key: str = PBI_MODELING) -> dict[str, Any] | None:
    row = db.get(AppSetting, key)
    v = row.value if row else None
    return v if isinstance(v, dict) and v.get("accepted") else None


def accept(db: Session, by: str, key: str = PBI_MODELING) -> dict[str, Any]:
    v = {"accepted": True, "by": by, "at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"), "eula": PBI_MODELING_URL}
    row = db.get(AppSetting, key) or AppSetting(key=key)
    row.value = v
    db.add(row)
    return v


def server_env(db: Session, ext_id: str) -> dict[str, str] | None:
    """Extra env for an MCP server; None means don't offer it (its licence isn't accepted)."""
    if ext_id != PBI_MODELING_EXT:
        return {}
    return {"PBI_MODELING_MCP_ACCEPT_EULA": "true"} if accepted(db) else None
