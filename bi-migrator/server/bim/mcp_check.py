"""Customize → Test the MCP server: start (or connect to) it, initialize, and list its tools.

Local commands are started the way a stage starts them (BI Migrator's own bim-* servers with this
Python); remote URLs are reached over streamable HTTP with the server's saved secrets as headers.
Nothing is called beyond initialize and tools/list.
"""

from __future__ import annotations

import asyncio
import os
import shlex
import shutil
import sys
from typing import Any

TIMEOUT = 25


async def _session_tools(read: Any, write: Any) -> list[str]:
    from mcp import ClientSession  # noqa: PLC0415

    async with ClientSession(read, write) as s:
        await s.initialize()
        tools = await s.list_tools()
        return [t.name for t in tools.tools]


async def _local(endpoint: str, env: dict[str, str]) -> list[str]:
    from mcp import StdioServerParameters  # noqa: PLC0415
    from mcp.client.stdio import stdio_client  # noqa: PLC0415

    if endpoint.startswith("bim-mcp "):
        cmd, args = sys.executable, ["-m", "bim_mcp", *endpoint.split()[1:]]
    else:
        parts = shlex.split(endpoint, posix=os.name != "nt")
        exe = shutil.which(parts[0]) if parts else None
        if not exe:
            raise FileNotFoundError(f"“{parts[0] if parts else endpoint}” isn’t installed or isn’t on PATH.")
        cmd, args = exe, parts[1:]
    params = StdioServerParameters(command=cmd, args=args, env={**os.environ, **env})
    async with stdio_client(params) as (read, write):
        return await _session_tools(read, write)


async def _remote(url: str, headers: dict[str, str]) -> list[str]:
    from mcp.client.streamable_http import create_mcp_http_client, streamable_http_client  # noqa: PLC0415

    async with create_mcp_http_client(headers=headers or None) as http, streamable_http_client(url, http_client=http) as streams:
        read, write = streams[0], streams[1]
        return await _session_tools(read, write)


def check(transport: str, endpoint: str, secrets: dict[str, str], timeout: float = TIMEOUT) -> tuple[str, str]:
    """(status, detail): status is Ready, Sign-in needed, Not reachable or Not set up. A server that signs in through
    the browser (mcp-remote) gets a longer timeout, so the person has time to sign in."""
    endpoint = endpoint.strip()
    if not endpoint or "<" in endpoint:
        return "Not set up", "Enter the server’s address or command first."
    remote = transport == "Remote URL"
    if remote and not endpoint.startswith(("https://", "http://localhost", "http://127.0.0.1")):
        return "Not set up", "The address must be an https:// URL (or http://localhost)."
    try:
        coro = _remote(endpoint, secrets) if remote else _local(endpoint, secrets)
        names = asyncio.run(asyncio.wait_for(coro, timeout))
    except FileNotFoundError as e:
        return "Not reachable", str(e)
    except TimeoutError:
        return "Not reachable", f"No answer within {int(timeout)} s." + (" If a browser window opened, finish signing in, then test again." if timeout > TIMEOUT else "")
    except BaseException as e:  # noqa: BLE001 — connection errors arrive wrapped in exception groups
        text = repr(e)
        if any(code in text for code in ("401", "403", "Unauthorized", "Forbidden")):
            return "Sign-in needed", "The server refused the request: add or update its secret (for example an Authorization header)."
        msg = str(e) or type(e).__name__
        if isinstance(e, BaseExceptionGroup) and e.exceptions:
            msg = str(e.exceptions[0]) or type(e.exceptions[0]).__name__
        return "Not reachable", f"It didn’t start or answer: {msg[:300]}"
    shown = ", ".join(names[:12]) + (f" and {len(names) - 12} more" if len(names) > 12 else "")
    return "Ready", f"Started and answered · {len(names)} tool(s): {shown}." if names else "Started and answered, but lists no tools."
