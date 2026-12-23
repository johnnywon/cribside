"""The account: sign-in, device list, and what each tool does."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import time
from dataclasses import dataclass
from datetime import datetime
from typing import Any

import aiohttp

from .config import Config, TokenStore
from .discovery import find_speaker
from .errors import CribsideError, SignInNeeded
from .speaker import Speaker, Transport
from .vendor.aionanit import NanitClient
from .vendor.aionanit.camera import NanitCamera
from .vendor.aionanit.exceptions import (
    NanitAuthError,
    NanitConnectionError,
    NanitError,
    NanitRequestTimeout,
)
from .vendor.aionanit.models import Baby, NightLightState

LOG = logging.getLogger(__name__)
DEVICE_LIST_SECONDS = 600

SLEEP_STATES = {
    "FELL_ASLEEP": "asleep",
    "PUT_TO_SLEEP": "asleep",
    "VISIT_FELL_ASLEEP": "asleep",
    "WOKE_UP": "awake",
    "PUT_IN_BED": "awake",
    "VISIT_WOKE_UP": "awake",
    "REMOVED": "out of bed",
    "REMOVED_ASLEEP": "out of bed",
}


def device_id(uid: str) -> str:
    """A handle that outlives renames, without repeating Nanit's own identifier."""
    return hashlib.sha256(uid.encode()).hexdigest()[:12]


@dataclass
class Camera:
    name: str
    baby: Baby
    live: NanitCamera | None = None
    idle: asyncio.Task[None] | None = None


class Nursery:
    def __init__(self, config: Config, store: TokenStore) -> None:
        self.config = config
        self._store = store
        self._http: aiohttp.ClientSession | None = None
        self._client: NanitClient | None = None
        self._speakers: dict[str, Speaker] = {}
        self._partial = False
        self._cameras: dict[str, Camera] = {}
        self._listed_at: float | None = None
        self._setup = asyncio.Lock()
        self._camera_lock = asyncio.Lock()

    # Sign-in

    def _new_client(self, http: aiohttp.ClientSession) -> NanitClient:
        return NanitClient(http)

    async def _signed_in(self) -> NanitClient:
        """A client with a working token, picking up a sign-in made while running."""
        async with self._setup:
            if self._client is None or self._store.changed():
                await self._forget_devices()
                self._client = None
                tokens = self._store.load()
                if tokens is None:
                    raise SignInNeeded
                if self._http is None:
                    self._http = aiohttp.ClientSession()
                client = self._new_client(self._http)
                client.restore_tokens(*tokens)
                assert client.token_manager
                client.token_manager.on_tokens_refreshed(self._save_tokens)
                self._client = client
            assert self._client.token_manager
            await self._client.token_manager.async_get_access_token()
            return self._client

    def _save_tokens(self, access: str, refresh: str) -> None:
        # Someone may have signed out or in while the refresh ran. Their file wins.
        if not self._store.changed():
            self._store.save(access, refresh)

    # Used while a device is already connecting, so these must not reload the sign-in:
    # that closes devices and would wait on the one that is asking.

    def _current(self) -> NanitClient:
        if self._client is None:
            raise SignInNeeded
        return self._client

    async def _access_token(self) -> str:
        manager = self._current().token_manager
        assert manager
        return await manager.async_get_access_token()

    async def _device_token(self, uid: str) -> str:
        return await self._current().async_get_device_token(uid)

    # Devices

    def _make_transport(self) -> Transport:
        transport = Transport(
            access_token_provider=self._access_token, device_token_fetcher=self._device_token
        )
        transport.set_local_host_resolver(find_speaker)
        return transport

    async def _load_devices(self) -> None:
        client = await self._signed_in()
        async with self._setup:
            if self._listed_at and time.monotonic() - self._listed_at < DEVICE_LIST_SECONDS:
                return
            babies = await client.async_get_babies()
            names = {
                baby.speaker_uid: f"{baby.name} Sound + Light" if baby.name else "Sound + Light"
                for baby in babies
                if baby.speaker_uid
            }
            partial = False
            try:
                for speaker in await client.async_get_account_speakers():
                    names[speaker.uid] = speaker.name or names.get(speaker.uid) or "Sound + Light"
            except NanitAuthError:
                raise
            except NanitConnectionError as err:
                LOG.warning("Full speaker list unavailable: %s", type(err).__name__)
                partial = True
                # Keep what is already known, so an outage doesn't rename or remove a speaker.
                names |= {uid: speaker.name for uid, speaker in self._speakers.items()}
            self._partial = partial

            names = self._distinct(names)
            for uid, name in names.items():
                if uid in self._speakers:
                    self._speakers[uid].name = name
                    continue
                self._speakers[uid] = Speaker(
                    uid,
                    name,
                    make_transport=self._make_transport,
                    max_volume=self.config.max_volume,
                    default_volume=self.config.default_volume,
                    idle_seconds=self.config.idle_seconds,
                    address=self.config.speaker_ips.get(name),
                )
            for uid in self._speakers.keys() - names.keys():
                await self._speakers.pop(uid).close()

            cameras = {baby.camera_uid: baby for baby in babies if baby.camera_uid}
            camera_names = self._distinct(
                {uid: f"{b.name} camera" if b.name else "Camera" for uid, b in cameras.items()}
            )
            for uid, baby in cameras.items():
                known = self._cameras.get(uid)
                if known:
                    known.name, known.baby = camera_names[uid], baby
                else:
                    self._cameras[uid] = Camera(camera_names[uid], baby)
            self._listed_at = time.monotonic()

    @staticmethod
    def _distinct(names: dict[str, str]) -> dict[str, str]:
        """Number repeated names, in a stable order, so each one picks a single device."""
        result: dict[str, str] = {}
        for uid in sorted(names):
            name, number = names[uid], 2
            while name in result.values():
                name = f"{names[uid]} {number}"
                number += 1
            result[uid] = name
        return result

    def _pick(self, devices: dict[str, Any], wanted: str | None, kind: str) -> Any:
        if not devices:
            raise CribsideError(f"There is no {kind} on this Nanit account.")
        choices = list(devices.values())
        if wanted is None:
            if len(choices) == 1:
                return choices[0]
            names = ", ".join(device.name for device in choices)
            raise CribsideError(f"Which {kind}? Choose from: {names}.")
        key = wanted.strip().casefold()
        for uid, device in devices.items():
            if device_id(uid) == key:
                return device
        for nickname, name in self.config.nicknames.items():
            if nickname.casefold() == key:
                key = name.casefold()
                break
        matches = [d for d in choices if d.name.casefold() == key] or [
            d for d in choices if key and key in d.name.casefold()
        ]
        if len(matches) == 1:
            return matches[0]
        names = ", ".join(device.name for device in matches or choices)
        raise CribsideError(f"{wanted!r} doesn't pick one {kind}. Choose from: {names}.")

    async def _speaker(self, device: str | None) -> Speaker:
        await self._load_devices()
        return self._pick(self._speakers, device, "Sound + Light")

    async def _camera(self, device: str | None) -> Camera:
        await self._load_devices()
        return self._pick(self._cameras, device, "camera")

    # Tools

    async def list_devices(self) -> dict[str, Any]:
        self._listed_at = None
        await self._load_devices()
        nicknames: dict[str, list[str]] = {}
        for nickname, name in self.config.nicknames.items():
            nicknames.setdefault(name, []).append(nickname)

        def entry(kind: str, uid: str, name: str, **extra: Any) -> dict[str, Any]:
            result = {"name": name, "type": kind, "id": device_id(uid), **extra}
            if name in nicknames:
                result["nicknames"] = nicknames[name]
            return result

        devices = [entry("sound_and_light", uid, s.name) for uid, s in self._speakers.items()]
        for uid, camera in self._cameras.items():
            online = camera.baby.camera_connected
            extra = {} if online is None else {"online": online}
            devices.append(entry("camera", uid, camera.name, **extra))
        return {"devices": devices} | ({"partial": True} if self._partial else {})

    async def get_status(self, device: str | None = None) -> dict[str, Any]:
        return await (await self._speaker(device)).status()

    async def play_sound(
        self, device: str | None = None, track: str | None = None, volume: int | None = None
    ) -> dict[str, Any]:
        return await (await self._speaker(device)).play(track, volume)

    async def stop_sound(self, device: str | None = None) -> dict[str, Any]:
        return await (await self._speaker(device)).stop()

    async def set_light(
        self,
        device: str | None = None,
        on: bool | None = None,
        brightness: int | None = None,
        color: str | None = None,
    ) -> dict[str, Any]:
        return await (await self._speaker(device)).light(on, brightness, color)

    async def set_device(
        self,
        device: str | None = None,
        power: bool | None = None,
        volume: int | None = None,
        clock_on: bool | None = None,
        clock_brightness: int | None = None,
    ) -> dict[str, Any]:
        speaker = await self._speaker(device)
        return await speaker.settings(power, volume, clock_on, clock_brightness)

    async def set_night_light(
        self, on: bool, device: str | None = None, brightness: int | None = None
    ) -> dict[str, Any]:
        camera = await self._camera(device)
        async with self._camera_lock:
            live = await self._open_camera(camera)
            try:
                if on and brightness is not None:
                    await live.async_set_settings(night_light_brightness=brightness)
                state = NightLightState.ON if on else NightLightState.OFF
                await live.async_set_control(night_light=state)
            except NanitRequestTimeout:
                return {
                    "device": camera.name,
                    "confirmed": False,
                    "notes": ["Sent, but the camera did not confirm it. Look before repeating it."],
                }
            result: dict[str, Any] = {
                "device": camera.name,
                "confirmed": True,
                "night_light_on": on,
            }
            if on and brightness is not None:
                result["brightness"] = brightness
            return result

    async def get_room(self, device: str | None = None) -> dict[str, Any]:
        camera = await self._camera(device)
        async with self._camera_lock:
            sensors = await (await self._open_camera(camera)).async_get_sensor_data()
        result: dict[str, Any] = {"device": camera.name}
        if sensors.temperature is not None:
            result["temperature_f"] = round(sensors.temperature * 9 / 5 + 32, 1)
            result["temperature_c"] = round(sensors.temperature, 1)
        if sensors.humidity is not None:
            result["humidity"] = round(sensors.humidity)
        if sensors.light is not None:
            result["light_lux"] = sensors.light
        return result

    async def get_sleep_state(self, device: str | None = None) -> dict[str, Any]:
        camera = await self._camera(device)
        if camera.baby.sleep_window_days == 0:
            raise CribsideError("Sleep state needs an active Nanit Insights plan.")
        client = await self._signed_in()
        now = time.time()
        feed = await client.async_get_activity_feed(
            camera.baby.uid, int(now) - 48 * 3600, int(now) + 60
        )
        for event in reversed(feed.events):
            state = SLEEP_STATES.get(event.detail_key) or SLEEP_STATES.get(event.key)
            if state:
                since = datetime.fromtimestamp(event.timestamp).astimezone()
                return {
                    "device": camera.name,
                    "state": state,
                    "since": since.isoformat(timespec="minutes"),
                    "minutes_ago": max(0, round((now - event.timestamp) / 60)),
                    "note": "Nanit reports sleep changes about 5 to 20 minutes late. "
                    "This is not a safety check.",
                }
        return {
            "device": camera.name,
            "state": "unknown",
            "note": "Nanit has no sleep changes from the last 48 hours.",
        }

    # Camera connection

    async def _open_camera(self, camera: Camera) -> NanitCamera:
        if camera.idle:
            camera.idle.cancel()
            camera.idle = None
        if camera.live is None:
            client = self._current()
            assert client.token_manager and self._http
            live = NanitCamera(
                camera.baby.camera_uid,
                camera.baby.uid,
                client.token_manager,
                client.rest_client,
                self._http,
                prefer_local=False,
            )
            try:
                await live.async_start()
            except BaseException:
                await live.async_stop()
                raise
            camera.live = live
        camera.idle = asyncio.create_task(self._release_camera(camera))
        return camera.live

    async def _release_camera(self, camera: Camera) -> None:
        await asyncio.sleep(self.config.idle_seconds)
        async with self._camera_lock:
            camera.idle = None
            live, camera.live = camera.live, None
            if live:
                await live.async_stop()

    # Shutdown

    async def _forget_devices(self) -> None:
        self._listed_at = None
        speakers, self._speakers = self._speakers, {}
        cameras, self._cameras = self._cameras, {}
        for speaker in speakers.values():
            await speaker.close()
        for camera in cameras.values():
            if camera.idle:
                camera.idle.cancel()
            if camera.live:
                await camera.live.async_stop()

    async def close(self) -> None:
        await self._forget_devices()
        if self._http:
            await self._http.close()
            self._http = None
        self._client = None

    async def invoke(self, tool: str, arguments: dict[str, Any]) -> dict[str, Any]:
        """Run a tool, turning library errors into plain ones."""
        try:
            return await getattr(self, tool)(**arguments)
        except CribsideError:
            raise
        except NanitAuthError as err:
            raise SignInNeeded from err
        except NanitConnectionError as err:
            LOG.warning("%s failed: %s", tool, type(err).__name__)
            raise CribsideError("Nanit's service can't be reached right now. Try later.") from err
        except (NanitError, ConnectionError) as err:
            LOG.warning("%s failed: %s", tool, type(err).__name__)
            raise CribsideError(
                "The device didn't respond as expected. Try again shortly."
            ) from err
