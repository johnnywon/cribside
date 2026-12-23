"""A pretend Nanit service and speaker that speak the real formats over real sockets."""

from __future__ import annotations

import base64
import json
import time

import websockets
from aiohttp import web

from cribside.vendor.aionanit_sl.sound_light_pb2 import Message

TRACKS = ["White Noise", "Ocean Waves", "Ocean Birds"]


def token(name: str, lifetime: int = 3600) -> str:
    def part(data: dict) -> str:
        return base64.urlsafe_b64encode(json.dumps(data).encode()).decode().rstrip("=")

    return f"{part({'alg': 'none'})}.{part({'exp': int(time.time()) + lifetime, 'n': name})}.x"


class FakeSpeaker:
    def __init__(self) -> None:
        self.on = True
        self.brightness = 0.0
        self.volume = 0.25
        self.track = ""
        self.hue, self.saturation = 0.1, 1.0
        self.clock_on, self.clock_brightness = True, 4
        self.commands: list = []
        self.connections = 0
        self.open = 0
        self.mode = "normal"  # or: silent, reject, drop, detached
        self.lag = False  # acknowledge changes but keep reporting the old state

    @property
    def playing(self) -> bool:
        return self.on and bool(self.track)

    @property
    def lit(self) -> bool:
        return self.on and self.brightness > 0

    async def __aenter__(self):
        self.server = await websockets.serve(self.handle, "127.0.0.1", 0)
        self.port = self.server.sockets[0].getsockname()[1]
        return self

    async def __aexit__(self, *_):
        self.server.close()
        await self.server.wait_closed()

    async def handle(self, socket) -> None:
        assert socket.request.headers["Authorization"].startswith("token ")
        self.connections += 1
        self.open += 1
        try:
            if self.mode != "detached":
                hello = Message()
                hello.backend.device.status = 1
                await socket.send(hello.SerializeToString())
            async for raw in socket:
                message = Message()
                message.ParseFromString(raw)
                request = message.request
                if request.HasField("settings"):
                    self.commands.append(request.settings)
                    if self.mode == "silent":
                        continue
                    if self.mode == "drop":
                        await socket.close()
                        return
                reply = Message()
                reply.response.requestId = request.id
                reply.response.statusCode = 200
                if request.HasField("settings"):
                    if self.mode == "reject":
                        reply.response.statusCode = 400
                    elif not self.lag:
                        self.apply(request.settings)
                elif request.HasField("getSettings"):
                    self.report(reply.response.settings)
                elif request.HasField("getStatus"):
                    reply.response.status.battery.soc = 3
                await socket.send(reply.SerializeToString())
        finally:
            self.open -= 1

    def apply(self, s) -> None:
        if s.HasField("isOn"):
            self.on = s.isOn
        if s.HasField("brightness"):
            self.brightness = s.brightness
        if s.HasField("volume"):
            self.volume = s.volume
        if s.HasField("sound"):
            self.track = "" if s.sound.noSound else (s.sound.track or self.track or TRACKS[0])
        if s.HasField("color"):
            self.hue, self.saturation = s.color.hue, s.color.saturation
        if s.clock.HasField("enabled"):
            self.clock_on = s.clock.enabled
        if s.clock.HasField("brightness"):
            self.clock_brightness = s.clock.brightness

    def report(self, s) -> None:
        s.isOn = self.on
        s.brightness = self.brightness
        s.volume = self.volume
        s.color.hue, s.color.saturation = self.hue, self.saturation
        s.clock.enabled, s.clock.brightness = self.clock_on, self.clock_brightness
        s.temperature, s.humidity = 21.5, 44.0
        s.soundList.tracks.extend(TRACKS)
        if self.track:
            s.sound.track = self.track
        else:
            s.sound.noSound = True


class FakeCloud:
    """The parts of Nanit's web service used here."""

    def __init__(self) -> None:
        self.access, self.refresh = token("first"), "refresh-0"
        self.refreshes = 0
        self.speakers = [{"uid": "S1", "name": "Blue room"}]
        self.speakers_down = False
        self.babies = [
            {
                "uid": "B1",
                "name": "Kid",
                "camera_uid": "C1",
                "speaker": {"speaker": {"uid": "S1"}},
            }
        ]
        self.feed: list[dict] = []

    async def __aenter__(self):
        app = web.Application()
        app.router.add_post("/login", self.login)
        app.router.add_post("/tokens/refresh", self.do_refresh)
        app.router.add_get("/babies", self.authorized(lambda: {"babies": self.babies}))
        app.router.add_get("/speakers", self.authorized(self.speaker_list))
        app.router.add_get("/babies/B1/feed", self.authorized(lambda: {"feed": self.feed}))
        self.runner = web.AppRunner(app)
        await self.runner.setup()
        site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await site.start()
        self.url = f"http://127.0.0.1:{site._server.sockets[0].getsockname()[1]}"
        return self

    async def __aexit__(self, *_):
        await self.runner.cleanup()

    def speaker_list(self):
        if self.speakers_down:
            raise web.HTTPInternalServerError
        return {"speakers": self.speakers}

    def authorized(self, body):
        async def handler(request):
            if self.access not in request.headers.get("Authorization", ""):
                return web.json_response({}, status=401)
            return web.json_response(body())

        return handler

    async def login(self, request):
        data = await request.json()
        if data["password"] != "right":
            return web.json_response({}, status=401)
        if data.get("mfa_code") != "1234":
            return web.json_response({"mfa_token": "m"}, status=482)
        return web.json_response({"access_token": self.access, "refresh_token": self.refresh})

    async def do_refresh(self, request):
        if (await request.json())["refresh_token"] != self.refresh:
            return web.json_response({}, status=404)
        self.refreshes += 1
        self.access, self.refresh = token(f"r{self.refreshes}"), f"refresh-{self.refreshes}"
        return web.json_response({"access_token": self.access, "refresh_token": self.refresh})
