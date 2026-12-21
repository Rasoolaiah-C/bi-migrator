"""Request checks for a local API that holds secrets and runs agents.

The server listens on 127.0.0.1 only, but any web page the user opens could still send requests
to it. So:
- Host must be localhost / 127.0.0.1 (stops DNS-rebinding).
- Requests that change something must carry X-BIM-Client. A custom header can't be sent
  cross-site without a CORS preflight, which only the dev server's origin passes.
- If an Origin is sent, it must be this server or the allowed dev origins.
"""

from __future__ import annotations

from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, Response

SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
CLIENT_HEADER = "x-bim-client"


class LocalOnly(BaseHTTPMiddleware):
    def __init__(self, app, allowed_origins: tuple[str, ...]):  # noqa: ANN001
        super().__init__(app)
        self.allowed_origins = set(allowed_origins)

    async def dispatch(self, request: Request, call_next) -> Response:  # noqa: ANN001
        if request.url.hostname not in LOCAL_HOSTS:
            return JSONResponse({"detail": "Host not allowed"}, status_code=403)
        origin = request.headers.get("origin")
        if origin and origin not in self.allowed_origins and origin != f"{request.url.scheme}://{request.headers.get('host')}":
            return JSONResponse({"detail": "Origin not allowed"}, status_code=403)
        if request.method not in SAFE_METHODS and request.url.path.startswith("/api/") and not request.headers.get(CLIENT_HEADER):
            return JSONResponse({"detail": "Missing X-BIM-Client header"}, status_code=403)
        return await call_next(request)
