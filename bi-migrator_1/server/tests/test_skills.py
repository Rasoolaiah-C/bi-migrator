"""How a stage's skills and agent are chosen from Customize and BIM_Agents, and handed to Claude Code."""

from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient

from bim.models import Extension, Job
from bim.pipeline.agent import ClaudeCodeAgent, SkillRef, build_prompt, build_skills_plugin
from bim.pipeline.orchestrator import route_applies, skill_role
from bim_mcp.paths import agents_dir, read_skill, summarizer, write_skill


def _ctx(c: TestClient, src: str = "ql", tgt: str = "pb", stage: str = "Semantic model", role: str | None = None):  # noqa: ANN202
    jid = c.post("/api/jobs", json={"name": "Skills", "sourceTool": src, "targetTool": tgt}).json()["id"]
    with c.app.state.sessions() as db:
        return c.app.state.orchestrator._context(db, db.get(Job, jid), stage, 1, None, role=role)


def _read(c: TestClient, src: str = "ql", tgt: str = "pb"):  # noqa: ANN202
    """The read pass the BI summary stage runs first when BI Migrator can't read the source itself."""
    return _ctx(c, src, tgt, "BI summary", role="read")


def test_route_scopes() -> None:
    assert route_applies("All routes", "Qlik Sense", "Power BI")
    assert route_applies("Qlik Sense → any target", "Qlik Sense", "Tableau")
    assert route_applies("Any source → Power BI", "Tableau", "Power BI")
    assert route_applies("Qlik Sense → Power BI", "Qlik Sense", "Power BI")
    assert not route_applies("Qlik Sense → Power BI", "Qlik Sense", "Tableau")
    assert not route_applies("Tableau → any target", "Qlik Sense", "Power BI")
    assert [skill_role(s) for s in ("read/read-qlik", "bi-summarizer", "write/write-tableau", "x")] == \
        ["read", "summarize", "write", None]


def test_each_stage_gets_its_agent_and_skills(client: TestClient) -> None:
    pre = _read(client)
    assert pre.role == "read" and pre.agent_file.name == "bi-read-handoff.md"
    assert [s.folder for s in pre.skills if s.folder] == [read_skill("qlik")]
    summary = _ctx(client, stage="BI summary")
    assert summary.agent_file.name == "bi-summarizer-agent.md" and [s.folder for s in summary.skills if s.folder] == [summarizer()]
    assert _ctx(client, stage="Pre-check").role is None  # BI Migrator checks the build's needs itself, no agent
    vis = _ctx(client, stage="Visuals and pages")
    assert vis.agent_file.name == "bi-write-handoff.md" and [s.folder for s in vis.skills if s.folder] == [write_skill("powerbi")]
    assert (vis.read_key, vis.write_key, vis.route) == ("qlik", "powerbi", "read-qlik → bi-summarizer → write-powerbi")
    assert _ctx(client, stage="Publish").role is None  # files only, no agent
    # Writing to QuickSight brings its writer only; reading Tableau brings its warehouse landing.
    names = {s.name for s in _ctx(client, "tb", "qs", "Visuals and pages").skills}
    assert "write-quicksight" in names and "write-powerbi" not in names
    assert {"read-tableau", "tableau-vds-to-cdw"} <= {s.name for s in _read(client, "tb", "qs").skills}
    assert all(agents_dir() in s.folder.parents for s in (*pre.skills, *vis.skills) if s.folder)


def test_switching_a_skill_off_and_adding_your_own(client: TestClient) -> None:
    client.patch("/api/extensions/sr0/enabled", json={"enabled": False})  # read-qlik
    r = client.post("/api/extensions", json={"kind": "skill", "name": "Acme naming", "routes": "Any source → Power BI",
                                             "instructions": "Name measures in Title Case with the unit last."})
    assert r.status_code == 201
    skills = {s.name: s for s in _read(client).skills}
    assert "read-qlik" not in skills
    assert skills["Acme naming"].instructions.startswith("Name measures in Title Case")
    assert "Acme naming" in {s.name for s in _ctx(client).skills}  # the person's skills apply to every stage
    assert "Acme naming" not in {s.name for s in _ctx(client, "tb", "qs").skills}


def test_plugin_links_built_ins_and_writes_your_own(tmp_path: Path) -> None:
    hub = summarizer()
    names = build_skills_plugin([SkillRef("bi-summarizer", folder=hub), SkillRef("Acme naming", "House style", instructions="Title Case.")],
                                tmp_path / "bim-skills")
    assert names == ["bi-summarizer", "acme-naming"]
    manifest = json.loads((tmp_path / "bim-skills" / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))
    assert manifest["name"] == "bim-skills"
    linked = tmp_path / "bim-skills" / "skills" / "bi-summarizer"
    assert (linked / "SKILL.md").read_text(encoding="utf-8") == (hub / "SKILL.md").read_text(encoding="utf-8")
    assert linked.resolve() == hub.resolve()  # a link to BIM_Agents, not a copy
    own = (tmp_path / "bim-skills" / "skills" / "acme-naming" / "SKILL.md").read_text(encoding="utf-8")
    assert own.startswith("---\nname: acme-naming\ndescription: House style\n---") and "Title Case." in own


def test_prompt_carries_the_agent_definition(client: TestClient) -> None:
    ctx = _ctx(client, stage="Visuals and pages")
    p = build_prompt(ctx)
    brief = (agents_dir() / "agents" / "bi-write-handoff.md").read_text(encoding="utf-8").split("---", 2)[2].strip()
    assert "you are the `bi-write-handoff` agent" in p and brief in p
    assert f"SKILLS_HOME (BIM_Agents, read-only): {agents_dir()}" in p and str(ctx.work_dir) in p
    assert "Never record an approval in 02-summary/review.md" in p


def test_shell_runs_interpreters_only(client: TestClient) -> None:
    ctx = _ctx(client)
    cmd = ClaudeCodeAgent().command(ctx, "claude", ctx.run_dir / "mcp.json", ctx.run_dir / "bim-skills", ["bim-read"])
    assert cmd[cmd.index("--plugin-dir") + 1].endswith("bim-skills")
    allowed = cmd[cmd.index("--allowedTools") + 1:cmd.index("--disallowedTools")]
    denied = cmd[cmd.index("--disallowedTools") + 1:]
    assert "mcp__bim-read" in allowed and "Skill" in allowed and "Bash(node:*)" in allowed and "Bash(python:*)" in allowed
    assert not any(t in ("Bash", "Bash(*)") or "PowerShell" in t or "rm" in t for t in allowed)
    assert {"PowerShell", "Bash(rm:*)", "Bash(curl:*)", "WebFetch"} <= set(denied)
    assert str(ctx.work_dir) in cmd and str(agents_dir()) in cmd and "--strict-mcp-config" in cmd


def test_built_in_skills_all_resolve(client: TestClient) -> None:
    with client.app.state.sessions() as db:
        skills = [x for x in db.query(Extension).filter(Extension.kind == "skill", Extension.built_in.is_(True))]
    missing = [x.name for x in skills if not (agents_dir() / x.config["source"] / "SKILL.md").is_file()]
    assert len(skills) == 26 and not missing
    assert all(skill_role(x.config["source"]) for x in skills)
