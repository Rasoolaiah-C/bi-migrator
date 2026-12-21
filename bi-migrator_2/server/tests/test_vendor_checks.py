"""Checking a connection by signing in to the tool (Qlik Cloud), with the tenant stubbed out."""

from __future__ import annotations

from typing import Any

import pytest
from fastapi.testclient import TestClient

from bim.integrations import vendor_checks as vc


def _tenant(monkeypatch: pytest.MonkeyPatch, answers: dict[str, tuple[int, Any]], seen: list[tuple[str, str]]) -> None:
    def fake_get(url: str, key: str) -> tuple[int, Any]:
        seen.append((url, key))
        for prefix, ans in answers.items():
            if url.startswith(prefix):
                return ans
        return 404, None
    monkeypatch.setattr(vc, "_get", fake_get)


def test_tenant_base() -> None:
    assert vc.tenant_base("acme.eu.qlikcloud.com") == "https://acme.eu.qlikcloud.com"
    assert vc.tenant_base("https://acme.eu.qlikcloud.com/hub/") == "https://acme.eu.qlikcloud.com"
    with pytest.raises(ValueError):
        vc.tenant_base("http://acme.eu.qlikcloud.com")


def test_qlik_cloud_signs_in_and_counts_apps(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[tuple[str, str]] = []
    base = "https://t.in.qlikcloud.com"
    _tenant(monkeypatch, {
        f"{base}/api/v1/users/me": (200, {"name": "Dana"}),
        f"{base}/api/v1/items?resourceType=app&limit=100": (200, {"data": [{}] * 100, "links": {"next": {"href": f"{base}/api/v1/items?page=2"}}}),
        f"{base}/api/v1/items?page=2": (200, {"data": [{}] * 3, "links": {}}),
    }, seen)
    r = vc.check_qlik_cloud("t.in.qlikcloud.com", "k3y")
    assert not r.failed and r.found == "103 apps"
    assert [c["name"] for c in r.checks] == ["Tenant reachable", "Qlik Cloud sign-in", "Apps readable"]
    assert "Signed in as Dana" in r.checks[1]["detail"]
    assert all(u.startswith(base) and k == "k3y" for u, k in seen)  # the key only goes to the tenant
    assert not any("k3y" in c["detail"] for c in r.checks)


def test_qlik_cloud_bad_key(monkeypatch: pytest.MonkeyPatch) -> None:
    _tenant(monkeypatch, {"https://t.in.qlikcloud.com/api/v1/users/me": (401, None)}, [])
    r = vc.check_qlik_cloud("https://t.in.qlikcloud.com", "old")
    assert r.failed and "401" in r.checks[-1]["detail"] and r.found is None


def test_check_endpoint_uses_the_stored_key(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[tuple[str, str]] = []
    _tenant(monkeypatch, {"https://t.in.qlikcloud.com/api/v1/users/me": (200, {"name": "Dana"}),
                          "https://t.in.qlikcloud.com/api/v1/items": (200, {"data": [{}, {}], "links": {}})}, seen)
    c = client.post("/api/data-sources", json={"kind": "bi", "tool": "ql", "name": "Live", "host": "t.in.qlikcloud.com",
                                               "auth": "API key", "secret": "s3cret"}).json()
    r = client.post(f"/api/data-sources/{c['id']}/check").json()
    assert (r["state"], r["stateText"], r["found"]) == ("ok", "Validated", "2 apps") and r["checkedAt"]
    assert seen[0][1] == "s3cret" and "s3cret" not in str(r)
    _tenant(monkeypatch, {"https://t.in.qlikcloud.com/api/v1/users/me": (401, None)}, [])
    r = client.post(f"/api/data-sources/{c['id']}/check").json()
    assert (r["state"], r["stateText"]) == ("fail", "Will not sign in")
