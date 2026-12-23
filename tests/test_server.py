import asyncio
import socket
import time

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from mcp import Client
from starlette.testclient import TestClient

from cribside.config import Config, Remote
from cribside.errors import CribsideError
from cribside.server import build_server, forward_to
from cribside.service import unit_text
from cribside.web import local_app, remote_app, serve

REMOTE = Remote(
    "nursery.example.com", "https://team.cloudflareaccess.com", "aud1", "me@example.com"
)
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
OTHER_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
HELLO = {
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
        "protocolVersion": "2025-06-18",
        "capabilities": {},
        "clientInfo": {"name": "test", "version": "1"},
    },
}


async def test_tools_end_to_end(nursery, speaker):
    async with Client(build_server(nursery.invoke)) as client:
        tools = {tool.name: tool for tool in (await client.list_tools()).tools}
        assert set(tools) == {
            "list_devices",
            "get_status",
            "play_sound",
            "stop_sound",
            "set_light",
            "set_device",
            "set_night_light",
            "get_room",
            "get_sleep_state",
        }
        result = await client.call_tool("play_sound", {"track": "White Noise", "volume": 20})
        assert result.structured_content["confirmed"] and speaker.playing
        error = await client.call_tool("play_sound", {"track": "Thunder"})
        assert error.is_error and "Ocean Waves" in error.content[0].text
        for volume in (-1, 101, "loud"):
            assert (await client.call_tool("play_sound", {"volume": volume})).is_error
        assert len(speaker.commands) == 1


async def test_running_service_and_forwarding(nursery, speaker):
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    task = asyncio.create_task(serve(Config(port=port), nursery.invoke))
    try:
        forward = forward_to(f"http://127.0.0.1:{port}/mcp")
        for _ in range(50):
            try:
                _, writer = await asyncio.open_connection("127.0.0.1", port)
                writer.close()
                break
            except OSError:
                await asyncio.sleep(0.1)
        assert (await forward("play_sound", {"track": "White Noise"}))["confirmed"]
        with pytest.raises(CribsideError, match="^'Thunder' isn't on this speaker"):
            await forward("play_sound", {"track": "Thunder"})
    finally:
        import os
        import signal

        os.kill(os.getpid(), signal.SIGTERM)
        await asyncio.wait_for(task, 10)


class Keys:
    def get_signing_key_from_jwt(self, _token):
        return type("Key", (), {"key": KEY.public_key()})


def access_token(key=KEY, **changes):
    claims = {
        "aud": ["aud1"],
        "iss": REMOTE.team_domain,
        "email": "me@example.com",
        "exp": time.time() + 60,
    }
    claims = {k: v for k, v in (claims | changes).items() if v is not None}
    return jwt.encode(claims, key, algorithm="RS256")


async def unused(_tool, _arguments):
    raise AssertionError("no tool should run")


def post(app, host, **headers):
    with TestClient(app, base_url=f"http://{host}") as client:
        return client.post(
            "/mcp",
            json=HELLO,
            headers={"Accept": "application/json, text/event-stream", **headers},
        ).status_code


def test_phone_access_needs_the_right_person():
    def attempt(token=None, host=REMOTE.hostname):
        headers = {"Cf-Access-Jwt-Assertion": token} if token else {}
        return post(remote_app(REMOTE, unused, Keys()), host, **headers)

    assert attempt(access_token()) == 200
    assert attempt() == 403
    assert attempt("garbage") == 403
    assert attempt(access_token(OTHER_KEY)) == 403
    assert attempt(access_token(aud=["other"])) == 403
    assert attempt(access_token(iss="https://evil.example.com")) == 403
    assert attempt(access_token(exp=time.time() - 60)) == 403
    assert attempt(access_token(exp=None)) == 403
    assert attempt(access_token(email="someone@example.com")) == 403
    assert attempt(access_token(email=None)) == 403
    assert attempt(access_token(), host="other.example.com") == 421


def test_local_port_refuses_outside_names_and_web_pages():
    def attempt(host, **headers):
        return post(local_app(Config(), unused), host, **headers)

    assert attempt("127.0.0.1:8787") == 200
    assert attempt("nursery.example.com") == 421
    assert attempt("127.0.0.1:8787", Origin="https://evil.example.com") == 403


def test_service_file_quotes_paths(tmp_path):
    folder = tmp_path / "with space"
    assert f'Environment="CRIBSIDE_HOME={folder}"' in unit_text(folder)
