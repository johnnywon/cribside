"""One Sound + Light: connect when needed, one command at a time, release when idle."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import struct
import time
from collections.abc import Awaitable, Callable
from typing import Any

from . import colors
from .errors import CribsideError
from .vendor.aionanit_sl.transport import SoundLightTransport

LOG = logging.getLogger(__name__)
NO_SOUND = "No sound"
ATTACH_TIMEOUT = 15.0
REPLY_TIMEOUT = 4.0
# The speaker keeps reporting old values for up to about 15 seconds after a command.
SETTLE_SECONDS = 30.0


class Transport(SoundLightTransport):
    """The borrowed transport, plus a way to wait for the answer to a status request."""

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.answered: set[int] = set()
        self.answer = asyncio.Event()

    def _resolve_pending_response(self, speaker_uid: str, response: Any) -> None:
        super()._resolve_pending_response(speaker_uid, response)
        self.answered.add(response.requestId)
        self.answer.set()

    async def ask(self, uid: str, request: Callable[[str], Awaitable[None]]) -> bool:
        before = self._message_id
        await request(uid)
        wanted = self._message_id
        if wanted == before:
            return False  # nothing was sent
        try:
            async with asyncio.timeout(REPLY_TIMEOUT):
                while wanted not in self.answered:
                    self.answer.clear()
                    await self.answer.wait()
        except TimeoutError:
            return False
        finally:
            self.answered.clear()
        return True


def percent(value: float | None) -> int | None:
    return None if value is None else round(value * 100)


def same(a: Any, b: Any) -> bool:
    """Compare a sent value with the speaker's 32-bit echo of it."""
    if isinstance(a, float) and isinstance(b, (int, float)):
        return struct.pack("<f", a) == struct.pack("<f", b)
    return a == b


class Speaker:
    def __init__(
        self,
        uid: str,
        name: str,
        *,
        make_transport: Callable[[], Transport],
        max_volume: int,
        default_volume: int,
        idle_seconds: float,
        address: str | None = None,
    ) -> None:
        self.uid = uid
        self.name = name
        self._make_transport = make_transport
        self._max = max_volume
        self._default = min(default_volume, max_volume)
        self._idle_seconds = idle_seconds
        self._address = address
        self._transport: Transport | None = None
        self._lock = asyncio.Lock()
        self._idle: asyncio.Task[None] | None = None
        self._sent: dict[str, tuple[Any, float]] = {}
        # Remembered because the speaker doesn't restore these by itself.
        self._brightness: float | None = None
        self._color: tuple[float, float] | None = None
        self._track: str | None = None

    # Connection

    @contextlib.asynccontextmanager
    async def _session(self):
        async with self._lock:
            if self._idle:
                self._idle.cancel()
                self._idle = None
            try:
                yield await self._connect()
            finally:
                if self._transport:
                    self._idle = asyncio.create_task(self._release_when_idle())

    async def _connect(self) -> Transport:
        transport = self._transport
        if transport is None:
            transport = self._transport = self._make_transport()
            transport.register_device(self.uid, self._address)
        if not transport.is_websocket_connected(self.uid):
            await transport.connect_device(self.uid)
        ready = transport.is_websocket_connected(
            self.uid
        ) and await transport.wait_for_device_attached(self.uid, ATTACH_TIMEOUT)
        if not ready:
            await self._close()
            raise CribsideError(
                f"{self.name} can't be reached. Check that it is plugged in and online in the "
                "Nanit app."
            )
        return transport

    async def _release_when_idle(self) -> None:
        await asyncio.sleep(self._idle_seconds)
        async with self._lock:
            self._idle = None
            await self._close()

    async def _close(self) -> None:
        transport, self._transport = self._transport, None
        self._sent.clear()
        if transport:
            await transport.close()

    async def close(self) -> None:
        async with self._lock:
            if self._idle:
                self._idle.cancel()
                self._idle = None
            await self._close()

    # State

    def _view(self, transport: Transport) -> dict[str, Any]:
        """What the speaker reports, with just-confirmed changes laid over its delayed echo."""
        state = dict(transport.get_device_state(self.uid))
        now = time.monotonic()
        for key, (value, expires) in list(self._sent.items()):
            if now >= expires or same(value, state.get(key)):
                del self._sent[key]
            else:
                state[key] = value
        if state.get("brightness"):
            self._brightness = state["brightness"]
        if state.get("hue") is not None and state.get("saturation") is not None:
            self._color = (state["hue"], state["saturation"])
        if state.get("current_sound") not in (None, NO_SOUND):
            self._track = state["current_sound"]
        return state

    async def _refresh(self, transport: Transport) -> dict[str, Any]:
        """Ask for current state. Commands depend on it, so silence is an error."""
        if not await transport.ask(self.uid, transport.send_ping_for_state):
            raise CribsideError(f"{self.name} is connected but isn't answering. Try again shortly.")
        return self._view(transport)

    def _describe(self, transport: Transport, state: dict[str, Any]) -> dict[str, Any]:
        on = state.get("is_on")
        sound = state.get("current_sound")
        brightness = state.get("brightness")
        lamp = None
        if on is not None and brightness is not None:
            lamp = bool(on and brightness > 0 and not state.get("no_color"))
        celsius = state.get("temperature")
        hue, saturation = state.get("hue"), state.get("saturation")
        clock = state.get("clock_brightness")
        result = {
            "device": self.name,
            "power": on,
            "sound_playing": None if on is None or sound is None else on and sound != NO_SOUND,
            "track": None if sound == NO_SOUND else sound,
            "volume": percent(state.get("volume")),
            "light_on": lamp,
            "light_brightness": percent(brightness),
            "light_color": None
            if hue is None or saturation is None
            else colors.to_hex(hue, saturation),
            "clock_on": state.get("clock_enabled"),
            "clock_brightness": None if clock is None else round(clock / 8 * 100),
            "temperature_f": None if celsius is None else round(celsius * 9 / 5 + 32, 1),
            "temperature_c": None if celsius is None else round(celsius, 1),
            "humidity": None if state.get("humidity") is None else round(state["humidity"]),
            "battery": state.get("battery_percent"),
            "charging": state.get("battery_charging"),
            "connection": transport.active_transport(self.uid),
        }
        return {key: value for key, value in result.items() if value is not None}

    async def status(self) -> dict[str, Any]:
        async with self._session() as transport:
            await self._refresh(transport)
            await transport.ask(self.uid, transport.send_status_request)  # battery, best effort
            result = self._describe(transport, self._view(transport))
            result["available_tracks"] = await self._tracks(transport)
            return result

    async def _tracks(self, transport: Transport) -> list[str]:
        def known() -> list[str]:
            listed = transport.get_device_state(self.uid).get("available_sounds", [])
            return [track for track in listed if track != NO_SOUND]

        if not known():
            await transport.ask(self.uid, transport.send_saved_sounds_request)
        return known()

    # Commands

    async def _send(self, transport: Transport, notes: list[str], **command: Any) -> dict[str, Any]:
        try:
            confirmed = await transport.send_control_command(self.uid, **command)
        except ConnectionError as err:
            LOG.warning("Command to a speaker failed: %s", type(err).__name__)
            raise CribsideError(
                f"{self.name} dropped the connection or refused the change. It may not have been "
                "applied, so check the status before trying again."
            ) from err

        if confirmed:
            expires = time.monotonic() + SETTLE_SECONDS
            fields = {key: command[key] for key in command if key not in ("sound", "color")}
            if command.get("sound"):
                fields["current_sound"] = command["sound"]
            if "color" in command:
                color = command["color"]
                fields |= {
                    "no_color": color["noColor"],
                    "hue": color["hue"],
                    "saturation": color["saturation"],
                }
            self._sent |= {key: (value, expires) for key, value in fields.items()}
        else:
            notes = [
                *notes,
                "Sent, but the speaker did not confirm it. Do not repeat the command; check the "
                "status in about 30 seconds.",
            ]
        result = {"confirmed": confirmed}
        if notes:
            result["notes"] = notes
        # An unconfirmed change isn't shown as if it had happened.
        return result | self._describe(transport, self._view(transport))

    def _capped(self, volume: int, notes: list[str]) -> float:
        if volume > self._max:
            notes.append(f"Volume limited to {self._max}% by the setting in config.toml.")
        return min(volume, self._max) / 100

    def _safe_volume(self, state: dict[str, Any], notes: list[str]) -> dict[str, float]:
        """A volume to send with any change that could start sound, if one is needed."""
        current = state.get("volume")
        if current is None:
            return {"volume": self._default / 100}
        if round(current * 100) > self._max:
            return {"volume": self._capped(round(current * 100), notes)}
        return {}

    async def play(self, track: str | None, volume: int | None) -> dict[str, Any]:
        async with self._session() as transport:
            state = await self._refresh(transport)
            notes: list[str] = []
            command: dict[str, Any] = {"is_on": True}
            if track is None:
                track = self._track
            else:
                track = self._match_track(track, await self._tracks(transport))
            command["sound"] = track  # None lets the speaker resume its last track
            if volume is None:
                command |= self._safe_volume(state, notes)
            else:
                command["volume"] = self._capped(volume, notes)
            if not state.get("is_on") and not state.get("no_color"):
                command["brightness"] = 0.0  # powering on for sound must not light the room
            result = await self._send(transport, notes, **command)
            if track is None and result["confirmed"]:
                result["sound_playing"] = True  # resumed; the track is not reported yet
            return result

    @staticmethod
    def _match_track(wanted: str, tracks: list[str]) -> str:
        if not tracks:
            raise CribsideError("The speaker didn't list its tracks. Try again in a moment.")
        key = wanted.strip().casefold()
        exact = [track for track in tracks if track.casefold() == key]
        partial = [track for track in tracks if key and key in track.casefold()]
        matches = exact or partial
        if len(matches) == 1:
            return matches[0]
        problem = "matches more than one track" if matches else "isn't on this speaker"
        raise CribsideError(f"{wanted!r} {problem}. Choose from: {', '.join(matches or tracks)}.")

    async def stop(self) -> dict[str, Any]:
        async with self._session() as transport:
            await self._refresh(transport)
            return await self._send(transport, [], sound=NO_SOUND)

    async def light(
        self, on: bool | None, brightness: int | None, color: str | None
    ) -> dict[str, Any]:
        chosen = colors.parse(color) if color else None
        if on is None and brightness is None and chosen is None:
            raise CribsideError(
                "Say whether the light should be on, or give a brightness or color."
            )
        if on is None:
            on = brightness != 0
        if on and brightness == 0:
            raise CribsideError("Brightness 0 turns the light off, which conflicts with on.")

        async with self._session() as transport:
            state = await self._refresh(transport)
            if not on:
                # Brightness 0 keeps the lamp's color, unlike the speaker's own "no color" off.
                return await self._send(transport, [], brightness=0.0)
            if brightness is not None:
                level = brightness / 100
            else:
                level = state.get("brightness") or self._brightness or 0.3
            hue, saturation = chosen or self._color or (0.0, 0.0)
            command: dict[str, Any] = {
                "is_on": True,
                "brightness": level,
                "color": {"noColor": False, "hue": hue, "saturation": saturation},
            }
            if not state.get("is_on"):
                command["sound"] = NO_SOUND  # powering on for light must not start sound
            return await self._send(transport, [], **command)

    async def settings(
        self,
        power: bool | None,
        volume: int | None,
        clock_on: bool | None,
        clock_brightness: int | None,
    ) -> dict[str, Any]:
        if power is None and volume is None and clock_on is None and clock_brightness is None:
            raise CribsideError("Give at least one setting to change.")
        async with self._session() as transport:
            state = await self._refresh(transport)
            notes: list[str] = []
            command: dict[str, Any] = {}
            if power is not None:
                command["is_on"] = power
                if power and not state.get("is_on"):
                    command["sound"] = NO_SOUND
                    command |= self._safe_volume(state, notes)
            if volume is not None:
                command["volume"] = self._capped(volume, notes)
            if clock_on is not None:
                command["clock_enabled"] = clock_on
            if clock_brightness is not None:
                command["clock_brightness"] = round(clock_brightness / 100 * 8)
            return await self._send(transport, notes, **command)
