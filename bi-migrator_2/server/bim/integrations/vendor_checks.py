"""Signing in to a BI tool to check a connection, from the backend.

The secret is decrypted in the backend for the one request and never logged, stored in the
result, or sent anywhere except the address the person entered for that connection.

Qlik Cloud is checked today (API key → GET /api/v1/users/me, then the apps the key can see).
Other tools report that their sign-in check isn't built yet.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

TIMEOUT = 15
MAX_PAGES = 20  # 100 apps a page: count up to 2,000, then say "2,000+"


@dataclass
class CheckResult:
    checks: list[dict[str, str]] = field(default_factory=list)
    found: str | None = None

    def add(self, name: str, state: str, detail: str) -> None:
        self.checks.append({"name": name, "state": state, "detail": detail})

    @property
    def failed(self) -> bool:
        return any(c["state"] == "fail" for c in self.checks)


def tenant_base(host: str) -> str:
    """https://<tenant> from what the person typed (with or without https://, a trailing path)."""
    h = host.strip()
    if "://" not in h:
        h = "https://" + h
    u = urlsplit(h)
    if u.scheme != "https" or not u.hostname:
        raise ValueError("The address must be an https:// Qlik Cloud tenant, e.g. https://your-tenant.eu.qlikcloud.com.")
    return f"https://{u.netloc}"


def _get(url: str, key: str) -> tuple[int, Any]:
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {key}", "Accept": "application/json",
                                               "User-Agent": "BI-Migrator/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:  # noqa: S310 — https only (tenant_base)
            return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        return e.code, None


def _reason(status: int) -> str:
    return {
        401: "The tenant refused the API key (401): it has expired, was revoked, or belongs to another tenant. "
             "Generate a new one under Profile settings → API keys and paste it here.",
        403: "The tenant accepted the key but refused access (403). API keys may be turned off for this tenant, "
             "or your role lacks the Developer permission.",
        404: "That address answered, but not as a Qlik Cloud tenant (404). Check the tenant address.",
    }.get(status, f"The tenant answered with an error ({status}).")


def check_qlik_cloud(host: str, api_key: str) -> CheckResult:
    res = CheckResult()
    try:
        base = tenant_base(host)
    except ValueError as e:
        res.add("Qlik Cloud sign-in", "fail", str(e))
        return res
    try:
        status, me = _get(f"{base}/api/v1/users/me", api_key)
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        why = getattr(e, "reason", e)
        res.add("Tenant reachable", "fail", f"{urlsplit(base).hostname} didn’t answer from this computer ({why}). "
                                            "Check the address and your network or proxy.")
        return res
    res.add("Tenant reachable", "ok", f"{urlsplit(base).hostname} answered.")
    if status != 200 or not isinstance(me, dict):
        res.add("Qlik Cloud sign-in", "fail", _reason(status))
        return res
    who = me.get("name") or me.get("subject") or "the key’s owner"
    res.add("Qlik Cloud sign-in", "ok", f"Signed in as {who} with the API key.")

    # Apps the key can read (the items API pages with links.next).
    url: str | None = f"{base}/api/v1/items?resourceType=app&limit=100"
    n, pages = 0, 0
    while url and pages < MAX_PAGES:
        status, body = _get(url, api_key)
        if status != 200 or not isinstance(body, dict):
            res.add("Apps readable", "fail", f"Couldn’t list apps: {_reason(status)}")
            return res
        n += len(body.get("data") or [])
        nxt = ((body.get("links") or {}).get("next") or {}).get("href")
        url = nxt if nxt and nxt.startswith(base) else None
        pages += 1
    more = "+" if url else ""
    res.found = f"{n:,}{more} app{'s' if n != 1 else ''}"
    res.add("Apps readable", "ok" if n else "untested",
            f"The key can see {res.found}." if n else "Signed in, but the key can’t see any apps yet (share a space with it, or check your role).")
    return res


# ---------------------------------------------------------------- other tools
# Written against each vendor's documented REST sign-in; tried live only for Qlik Cloud so far.


def _req(method: str, url: str, headers: dict[str, str] | None = None, data: bytes | None = None) -> tuple[int, Any]:
    if not url.startswith("https://"):
        raise ValueError("The address must start with https://.")
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={"Accept": "application/json", "User-Agent": "BI-Migrator/1.0", **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:  # noqa: S310 — https only
            raw = r.read()
            return r.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        return e.code, None


def _base(host: str) -> str:
    h = host.strip()
    h = h if "://" in h else "https://" + h
    u = urlsplit(h)
    return f"https://{u.netloc}{u.path.rstrip('/')}" if u.scheme == "https" else ""


def _pair(secret: str) -> tuple[str, str]:
    a, sep, b = secret.partition(":")
    return (a.strip(), b.strip()) if sep else ("", secret.strip())


def _http_checker(name: str, items: str, sign_in: Any) -> Any:
    """Wraps a sign-in function (host, auth, secret) -> (who, count | None) into a CheckResult."""

    def run(host: str, secret: str, auth: str = "") -> CheckResult:
        res = CheckResult()
        try:
            who, n = sign_in(host, auth, secret)
        except PermissionError as e:
            res.add(f"{name} sign-in", "fail", str(e))
            return res
        except ValueError as e:
            res.add(f"{name} sign-in", "fail", str(e))
            return res
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            res.add(f"{name} reachable", "fail", f"It didn’t answer from this computer ({getattr(e, 'reason', e)}).")
            return res
        res.add(f"{name} sign-in", "ok", f"Signed in{(' as ' + who) if who else ''}.")
        if n is not None:
            res.found = f"{n:,} {items}"
            res.add(f"{items.capitalize()} readable", "ok" if n else "untested", f"Can see {res.found}.")
        return res

    return run


def _refused(status: int) -> PermissionError:
    return PermissionError({401: "Refused (401): the secret is wrong, expired or revoked.",
                            403: "Signed in but refused access (403): check the account's role."}.get(status, f"The server answered {status}."))


def _tableau(host: str, auth: str, secret: str) -> tuple[str | None, int | None]:
    u = urlsplit(host if "://" in host else "https://" + host)
    site = u.fragment.split("/site/", 1)[1].split("/")[0] if "/site/" in u.fragment else ""
    server = f"https://{u.netloc}"
    name, value = _pair(secret)
    if not name:
        raise ValueError("Enter the token as name:secret.")
    body = json.dumps({"credentials": {"personalAccessTokenName": name, "personalAccessTokenSecret": value, "site": {"contentUrl": site}}}).encode()
    st, r = _req("POST", f"{server}/api/3.21/auth/signin", {"Content-Type": "application/json"}, body)
    if st != 200 or not isinstance(r, dict):
        raise _refused(st)
    cred = r["credentials"]
    tok, site_id = cred["token"], cred["site"]["id"]
    st, w = _req("GET", f"{server}/api/3.21/sites/{site_id}/workbooks?pageSize=1", {"X-Tableau-Auth": tok})
    _req("POST", f"{server}/api/3.21/auth/signout", {"X-Tableau-Auth": tok})
    n = int(((w or {}).get("pagination") or {}).get("totalAvailable", 0)) if st == 200 else None
    return f"token “{name}”", n


def _looker(host: str, auth: str, secret: str) -> tuple[str | None, int | None]:
    base = _base(host)
    cid, cs = _pair(secret)
    if not cid:
        raise ValueError("Enter the API credentials as client_id:client_secret.")
    from urllib.parse import urlencode  # noqa: PLC0415

    st, r = _req("POST", f"{base}/api/4.0/login", {"Content-Type": "application/x-www-form-urlencoded"},
                 urlencode({"client_id": cid, "client_secret": cs}).encode())
    if st != 200 or not isinstance(r, dict):
        raise _refused(st)
    h = {"Authorization": f"token {r['access_token']}"}
    _, me = _req("GET", f"{base}/api/4.0/user?fields=display_name", h)
    st, d = _req("GET", f"{base}/api/4.0/dashboards?fields=id", h)
    return (me or {}).get("display_name"), len(d) if st == 200 and isinstance(d, list) else None


def _metabase(host: str, auth: str, secret: str) -> tuple[str | None, int | None]:
    base = _base(host)
    h = {"x-api-key": secret}
    st, me = _req("GET", f"{base}/api/user/current", h)
    if st != 200:
        raise _refused(st)
    st, d = _req("GET", f"{base}/api/dashboard", h)
    return (me or {}).get("common_name"), len(d) if st == 200 and isinstance(d, list) else None


def _domo(host: str, auth: str, secret: str) -> tuple[str | None, int | None]:
    import base64  # noqa: PLC0415

    cid, cs = _pair(secret)
    if not cid:
        raise ValueError("Enter the API client as client_id:client_secret.")
    basic = base64.b64encode(f"{cid}:{cs}".encode()).decode()
    st, r = _req("GET", "https://api.domo.com/oauth/token?grant_type=client_credentials&scope=data", {"Authorization": f"Basic {basic}"})
    if st != 200 or not isinstance(r, dict):
        raise _refused(st)
    st, d = _req("GET", "https://api.domo.com/v1/datasets?limit=50", {"Authorization": f"Bearer {r['access_token']}"})
    return None, len(d) if st == 200 and isinstance(d, list) else None


def _bearer_list(path: str, count: Any) -> Any:
    def fn(host: str, auth: str, secret: str) -> tuple[str | None, int | None]:
        st, d = _req("GET", f"{_base(host)}{path}", {"Authorization": f"Bearer {secret}"})
        if st != 200:
            raise _refused(st)
        return None, count(d)
    return fn


# ---------------------------------------------------------------- listing the reports in a connection

MAX_ITEMS = 2000
Item = dict[str, Any]  # {id, name, kind, folder, owner, updatedAt}


class ListError(Exception):
    pass


def _list_qlik(host: str, auth: str, secret: str) -> list[Item]:
    base = tenant_base(host)
    status, _ = _get(f"{base}/api/v1/users/me", secret)
    if status != 200:
        raise ListError(_reason(status))
    spaces: dict[str, str] = {}
    url: str | None = f"{base}/api/v1/spaces?limit=100"
    while url:
        st, body = _get(url, secret)
        if st != 200 or not isinstance(body, dict):
            break
        spaces.update({s["id"]: s.get("name", "") for s in body.get("data") or [] if isinstance(s, dict) and s.get("id")})
        nxt = ((body.get("links") or {}).get("next") or {}).get("href")
        url = nxt if nxt and nxt.startswith(base) else None
    out: list[Item] = []
    url = f"{base}/api/v1/items?resourceType=app&limit=100"
    while url and len(out) < MAX_ITEMS:
        st, body = _get(url, secret)
        if st != 200 or not isinstance(body, dict):
            raise ListError(f"Couldn’t list apps: {_reason(st)}")
        for it in body.get("data") or []:
            if not isinstance(it, dict):
                continue
            sid = it.get("spaceId") or ""
            out.append({"id": it.get("resourceId") or it.get("id"), "name": it.get("name") or "(no name)", "kind": "app",
                        "folder": spaces.get(sid) or ("Personal" if not sid else sid), "owner": None,
                        "updatedAt": it.get("updatedAt") or it.get("resourceUpdatedAt")})
        nxt = ((body.get("links") or {}).get("next") or {}).get("href")
        url = nxt if nxt and nxt.startswith(base) else None
    return out


def _list_tableau(host: str, auth: str, secret: str) -> list[Item]:
    u = urlsplit(host if "://" in host else "https://" + host)
    site = u.fragment.split("/site/", 1)[1].split("/")[0] if "/site/" in u.fragment else ""
    server = f"https://{u.netloc}"
    name, value = _pair(secret)
    body = json.dumps({"credentials": {"personalAccessTokenName": name, "personalAccessTokenSecret": value, "site": {"contentUrl": site}}}).encode()
    st, r = _req("POST", f"{server}/api/3.21/auth/signin", {"Content-Type": "application/json"}, body)
    if st != 200 or not isinstance(r, dict):
        raise ListError(str(_refused(st)))
    tok, sid = r["credentials"]["token"], r["credentials"]["site"]["id"]
    out: list[Item] = []
    page = 1
    try:
        while len(out) < MAX_ITEMS:
            st, w = _req("GET", f"{server}/api/3.21/sites/{sid}/workbooks?pageSize=100&pageNumber={page}", {"X-Tableau-Auth": tok})
            if st != 200 or not isinstance(w, dict):
                break
            rows = (w.get("workbooks") or {}).get("workbook") or []
            out += [{"id": b.get("id"), "name": b.get("name"), "kind": "workbook", "folder": (b.get("project") or {}).get("name"),
                     "owner": None, "updatedAt": b.get("updatedAt")} for b in rows]
            if len(rows) < 100:
                break
            page += 1
    finally:
        _req("POST", f"{server}/api/3.21/auth/signout", {"X-Tableau-Auth": tok})
    return out


def _list_looker(host: str, auth: str, secret: str) -> list[Item]:
    from urllib.parse import urlencode  # noqa: PLC0415

    base = _base(host)
    cid, cs = _pair(secret)
    st, r = _req("POST", f"{base}/api/4.0/login", {"Content-Type": "application/x-www-form-urlencoded"},
                 urlencode({"client_id": cid, "client_secret": cs}).encode())
    if st != 200 or not isinstance(r, dict):
        raise ListError(str(_refused(st)))
    st, d = _req("GET", f"{base}/api/4.0/dashboards?fields=id,title,folder(name),updated_at", {"Authorization": f"token {r['access_token']}"})
    if st != 200 or not isinstance(d, list):
        raise ListError(f"Couldn’t list dashboards ({st}).")
    return [{"id": str(x.get("id")), "name": x.get("title"), "kind": "dashboard", "folder": (x.get("folder") or {}).get("name"),
             "owner": None, "updatedAt": x.get("updated_at")} for x in d[:MAX_ITEMS]]


def _list_metabase(host: str, auth: str, secret: str) -> list[Item]:
    st, d = _req("GET", f"{_base(host)}/api/dashboard", {"x-api-key": secret})
    if st != 200 or not isinstance(d, list):
        raise ListError(str(_refused(st)))
    return [{"id": str(x.get("id")), "name": x.get("name"), "kind": "dashboard", "folder": (x.get("collection") or {}).get("name"),
             "owner": None, "updatedAt": x.get("updated_at")} for x in d[:MAX_ITEMS]]


LISTERS = {("ql", "API key"): _list_qlik, ("tb", "Personal access token"): _list_tableau,
           ("lk", "API client ID and secret"): _list_looker, ("mb", "API key"): _list_metabase}


def list_items(tool: str | None, host: str, auth: str, secret: str) -> list[Item]:
    fn = LISTERS.get((tool or "", auth))
    if not fn:
        raise ListError("Listing reports isn’t built for this tool or sign-in yet. Upload an export, or name the report yourself.")
    try:
        items = fn(host, auth, secret)
    except ValueError as e:
        raise ListError(str(e)) from None
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise ListError(f"The tool didn’t answer from this computer ({getattr(e, 'reason', e)}).") from None
    return sorted((i for i in items if i.get("id")), key=lambda i: (str(i.get("folder") or ""), str(i.get("name") or "").lower()))


CHECKERS = {
    ("ql", "API key"): check_qlik_cloud,
    ("tb", "Personal access token"): _http_checker("Tableau", "workbooks", _tableau),
    ("lk", "API client ID and secret"): _http_checker("Looker", "dashboards", _looker),
    ("mb", "API key"): _http_checker("Metabase", "dashboards", _metabase),
    ("do", "API client ID and secret"): _http_checker("Domo", "datasets", _domo),
    ("gd", "API token"): _http_checker("GoodData", "workspaces",
                                      _bearer_list("/api/v1/entities/workspaces", lambda d: len((d or {}).get("data") or []))),
    ("ss", "API token"): _http_checker("Sisense", "dashboards",
                                      _bearer_list("/api/v1/dashboards", lambda d: len(d) if isinstance(d, list) else None)),
}


def checker(tool: str | None, auth: str):  # noqa: ANN201
    return CHECKERS.get((tool or "", auth))
