"""A saved connection's sign-in, as the environment variables the skills' scripts read.

Each read-<tool> / write-<tool> SKILL.md lists the variables its scripts read (e.g. read-qlik:
QLIK_TENANT_URL, QLIK_API_KEY). BI Migrator decrypts the connection's secret in the backend and
sets these in the Claude Code process's environment for that one stage run. They are never put in
the prompt, mcp.json, the transcript or the run folder; the prompt only names the variables.

Two-part secrets (client ID and secret, PAT name and secret, username and password) are entered
in Connections as `first:second` (split on the first colon).
"""

from __future__ import annotations

from collections.abc import Callable
from urllib.parse import urlsplit

Env = dict[str, str]


def _url(host: str) -> str:
    h = host.strip().rstrip("/")
    return h if "://" in h else f"https://{h}"


def _pair(secret: str) -> tuple[str, str]:
    a, sep, b = secret.partition(":")
    return (a.strip(), b.strip()) if sep else ("", secret.strip())


def _qlik(host: str, auth: str, secret: str) -> Env:
    base = _url(host)
    return {"QLIK_TENANT_URL": base, "QLIK_TENANT": urlsplit(base).hostname or host, "QLIK_API_KEY": secret}


def _tableau(host: str, auth: str, secret: str) -> Env:
    # https://<pod>.online.tableau.com/#/site/<site>  →  server URL + site content URL
    u = urlsplit(_url(host))
    site = u.fragment.split("/site/", 1)[1].split("/")[0] if "/site/" in u.fragment else ""
    name, value = _pair(secret)
    return {"TABLEAU_SERVER_URL": f"{u.scheme}://{u.netloc}", "TABLEAU_SITE_CONTENT_URL": site,
            "TABLEAU_PAT_NAME": name, "TABLEAU_PAT_SECRET": value}


def _looker(host: str, auth: str, secret: str) -> Env:
    cid, cs = _pair(secret)
    return {"LOOKERSDK_BASE_URL": _url(host), "LOOKER_BASE_URL": _url(host), "LOOKERSDK_CLIENT_ID": cid, "LOOKERSDK_CLIENT_SECRET": cs}


def _thoughtspot(host: str, auth: str, secret: str) -> Env:
    env = {"TS_HOST": _url(host)}
    if auth.startswith("Username"):
        env["TS_USERNAME"], env["TS_PASSWORD"] = _pair(secret)
    else:
        user, key = _pair(secret)
        env["TS_SECRET_KEY"] = key
        if user:
            env["TS_USERNAME"] = user
    return env


def _domo(host: str, auth: str, secret: str) -> Env:
    cid, cs = _pair(secret)
    return {"DOMO_INSTANCE": urlsplit(_url(host)).hostname or host, "DOMO_CLIENT_ID": cid, "DOMO_CLIENT_SECRET": cs}


def _omni(host: str, auth: str, secret: str) -> Env:
    return {"OMNI_BASE_URL": _url(host), "OMNI_API_TOKEN": secret}


def _sigma(host: str, auth: str, secret: str) -> Env:
    cid, cs = _pair(secret)
    return {"SIGMA_CLIENT_ID": cid, "SIGMA_CLIENT_SECRET": cs}  # the API base URL depends on the cloud; the skill finds it


def _metabase(host: str, auth: str, secret: str) -> Env:
    return {"MB_BASE": _url(host), "MB_KEY": secret}


def _gooddata(host: str, auth: str, secret: str) -> Env:
    return {"GOODDATA_HOST": _url(host), "GOODDATA_TOKEN": secret}


def _sisense(host: str, auth: str, secret: str) -> Env:
    return {"SISENSE_BASE_URL": _url(host), "SISENSE_API_TOKEN": secret}


def _mstr(host: str, auth: str, secret: str) -> Env:
    user, pw = _pair(secret)
    return {"MSTR_BASE_URL": _url(host), "MSTR_USERNAME": user, "MSTR_PASSWORD": pw}


def _mode(host: str, auth: str, secret: str) -> Env:
    tok, sec = _pair(secret)
    return {"MODE_ACCOUNT": host.strip(), "MODE_API_TOKEN": tok, "MODE_API_SECRET": sec}


def _spotfire(host: str, auth: str, secret: str) -> Env:
    cid, cs = _pair(secret)
    return {"SPOTFIRE_BASE_URL": _url(host), "SPOTFIRE_CLIENT_ID": cid, "SPOTFIRE_CLIENT_SECRET": cs}


def _cognos(host: str, auth: str, secret: str) -> Env:
    return {"COGNOS_BASE": _url(host)}  # Cognos signs in with a session; the skill explains how


BUILDERS: dict[str, Callable[[str, str, str], Env]] = {
    "ql": _qlik, "tb": _tableau, "lk": _looker, "ts": _thoughtspot, "do": _domo, "om": _omni, "sg": _sigma,
    "mb": _metabase, "gd": _gooddata, "ss": _sisense, "ms": _mstr, "md": _mode, "sf": _spotfire, "cg": _cognos,
}


def env_for(tool: str | None, host: str, auth: str, secret: str | None) -> Env:
    """The variables for one connection; {} when the tool has none or nothing secret is stored."""
    fn = BUILDERS.get(tool or "")
    if not fn or not secret:
        return {}
    return {k: v for k, v in fn(host, auth, secret).items() if v}
