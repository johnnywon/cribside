"""HTTP: one port for this machine, and an optional one for phones behind Cloudflare Access."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import signal

import jwt
import uvicorn
from mcp.server.transport_security import TransportSecuritySettings
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from .config import Config, Remote
from .server import Invoke, build_server

LOG = logging.getLogger(__name__)


class AccessGuard:
    """Lets a request through only with a valid Cloudflare Access token for one person.

    Cloudflare already checks the sign-in. Checking again here means a mistake in the
    Cloudflare settings can't leave the server open.
    """

    def __init__(self, app: ASGIApp, remote: Remote, keys: jwt.PyJWKClient | None = None) -> None:
        self.app = app
        self.remote = remote
        self.keys = keys or jwt.PyJWKClient(
            f"{remote.team_domain}/cdn-cgi/access/certs", cache_keys=True, timeout=10
        )

    def _check(self, token: str) -> bool:
        try:
            claims = jwt.decode(
                token,
                self.keys.get_signing_key_from_jwt(token).key,
                algorithms=["RS256"],
                audience=self.remote.audience,
                issuer=self.remote.team_domain,
                options={"require": ["exp", "iss", "aud"]},
            )
        except jwt.PyJWTError as err:
            LOG.warning("Refused a phone request: %s", type(err).__name__)
            return False
        return str(claims.get("email", "")).casefold() == self.remote.allowed_email.casefold()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http":
            headers = dict(scope["headers"])
            token = headers.get(b"cf-access-jwt-assertion", b"").decode("latin-1")
            if not token or not await asyncio.to_thread(self._check, token):
                await JSONResponse({"error": "forbidden"}, status_code=403)(scope, receive, send)
                return
        elif scope["type"] != "lifespan":
            return
        await self.app(scope, receive, send)


def local_app(config: Config, invoke: Invoke) -> ASGIApp:
    # The Host check stops web pages, and a tunnel pointed at the wrong port, from getting in.
    names = ("127.0.0.1", "localhost")
    security = TransportSecuritySettings(
        allowed_hosts=[f"{name}:{config.port}" for name in names],
        allowed_origins=[f"http://{name}:{config.port}" for name in names],
    )
    return build_server(invoke).streamable_http_app(transport_security=security)


def remote_app(remote: Remote, invoke: Invoke, keys: jwt.PyJWKClient | None = None) -> ASGIApp:
    security = TransportSecuritySettings(
        allowed_hosts=[remote.hostname],
        allowed_origins=["https://claude.ai", "https://claude.com"],
    )
    app = build_server(invoke).streamable_http_app(
        transport_security=security, host=remote.hostname
    )
    return AccessGuard(app, remote, keys)


class _Server(uvicorn.Server):
    """Signals are handled once, by serve()."""

    def capture_signals(self):
        return contextlib.nullcontext()


async def serve(config: Config, invoke: Invoke) -> None:
    apps = [(local_app(config, invoke), config.port)]
    if config.remote:
        apps.append((remote_app(config.remote, invoke), config.remote.port))
    servers = [
        _Server(
            uvicorn.Config(
                app,
                host="127.0.0.1",
                port=port,
                log_level="warning",
                access_log=False,
                timeout_graceful_shutdown=5,
            )
        )
        for app, port in apps
    ]

    def stop() -> None:
        for server in servers:
            server.should_exit = True

    loop = asyncio.get_running_loop()
    for number in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(number, stop)
    LOG.info("Listening on http://127.0.0.1:%s/mcp", config.port)
    try:
        await asyncio.gather(*(server.serve() for server in servers))
    finally:
        stop()
