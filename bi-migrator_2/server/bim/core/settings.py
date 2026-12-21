"""App settings: one JSON document in app_settings, validated like the web form."""

from __future__ import annotations

from typing import Literal

from pydantic import Field, field_validator, model_validator
from sqlalchemy.orm import Session

from .common import CamelModel
from .models import AppSetting
from ..catalog.platforms import STAGES

MODELS = {"Claude Opus 5.5": "claude-opus-5-5", "Claude Sonnet 5.5": "claude-sonnet-5-5", "Claude Haiku 5.5": "claude-haiku-5-5"}


class Settings(CamelModel):
    run_mode: Literal["Review each stage", "Automatic"] = "Automatic"
    gates: dict[str, bool] = Field(default_factory=lambda: {s: s != "BI summary" for s in STAGES})
    on_unconvertible: Literal["placeholder", "stop"] = "placeholder"
    number_tolerance: str = Field("± 0.5%", min_length=1, max_length=40)
    #: A number check that couldn't run (no source values, needs Power BI Desktop): "skip" lets the Parity gate pass
    #: with it listed, as ATA does; "sign-off" holds the migration until a person signs it off. Differences always hold it.
    parity_not_run: Literal["skip", "sign-off"] = "skip"
    #: Gaps (items not converted exactly): "list" reports them with the migration and carries on, as ATA does with
    #: its "Changes required" list; "decide" holds the migration at the Gaps reviewed gate until each has a decision.
    gaps_review: Literal["list", "decide"] = "list"
    look_alike: int = Field(95, ge=50, le=100)
    refine_rounds: int = Field(2, ge=0, le=5)
    migration_model: Literal["Claude Opus 5.5", "Claude Sonnet 5.5", "Claude Haiku 5.5"] = "Claude Opus 5.5"
    test_model: Literal["Claude Opus 5.5", "Claude Sonnet 5.5", "Claude Haiku 5.5"] = "Claude Sonnet 5.5"
    max_turns: int = Field(40, ge=5, le=200)
    agent_sees: Literal["structure", "samples", "results"] = "samples"
    keep_days: Literal[0, 7, 30, 90] = 30
    output_folder: str = Field("~/BI Migrator/projects", min_length=1, max_length=500)
    date_format: Literal["locale", "iso"] = "locale"
    notify_gate: bool = True
    notify_test_fail: bool = True
    notify_publish: bool = False

    @field_validator("gates")
    @classmethod
    def _known_stages(cls, v: dict[str, bool]) -> dict[str, bool]:
        unknown = set(v) - set(STAGES)
        if unknown:
            raise ValueError(f"unknown stages: {', '.join(sorted(unknown))}")
        return {s: bool(v.get(s, False)) for s in STAGES}

    @model_validator(mode="after")
    def _one_gate(self) -> Settings:
        if self.run_mode == "Review each stage" and not any(self.gates.values()):
            raise ValueError("Pick at least one stage to stop at, or choose Automatic.")
        return self


KEY = "settings"


def load(db: Session) -> Settings:
    row = db.get(AppSetting, KEY)
    if not row:
        return Settings()
    try:
        return Settings.model_validate(row.value)
    except ValueError:
        return Settings()  # stored value from an older version; fall back to defaults


def save(db: Session, s: Settings) -> None:
    row = db.get(AppSetting, KEY) or AppSetting(key=KEY)
    row.value = s.model_dump(by_alias=True)
    db.add(row)
