"""Settings and saved sign-in, kept in one private folder."""

from __future__ import annotations

import contextlib
import fcntl
import ipaddress
import json
import os
import tempfile
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

from .errors import CribsideError

DEFAULT_CONFIG = """\
# Highest sound volume Claude can set, 0 to 100.
max_volume = 50

# Volume used when the speaker's current volume is unknown.
default_volume = 30

# Seconds without a request before the speaker connection is released.
idle_seconds = 60

# Local port. Only this machine can reach it.
port = 8787

# Your own names for devices, matched to the names `cribside call list_devices` shows.
[nicknames]
# "Kids room" = "Device name from list_devices"

# Fixed speaker address, only needed if it isn't found on Wi-Fi by itself.
[speaker_ips]
# "Device name from list_devices" = "192.168.1.50"

# Phone access through a Cloudflare Tunnel. See the README before turning it on.
# [remote]
# hostname = "nursery.example.com"
# team_domain = "https://yourteam.cloudflareaccess.com"
# audience = "Application Audience (AUD) tag"
# allowed_email = "you@example.com"
# port = 8788
"""


@dataclass(frozen=True)
class Remote:
    hostname: str
    team_domain: str
    audience: str
    allowed_email: str
    port: int = 8788


@dataclass(frozen=True)
class Config:
    max_volume: int = 50
    default_volume: int = 30
    idle_seconds: float = 60
    port: int = 8787
    nicknames: dict[str, str] = field(default_factory=dict)
    speaker_ips: dict[str, str] = field(default_factory=dict)
    remote: Remote | None = None


def home() -> Path:
    if custom := os.environ.get("CRIBSIDE_HOME"):
        return Path(custom).expanduser()
    base = os.environ.get("XDG_CONFIG_HOME") or "~/.config"
    return Path(base).expanduser() / "cribside"


def ensure_home() -> Path:
    folder = home()
    folder.mkdir(parents=True, exist_ok=True)
    folder.chmod(0o700)
    config = folder / "config.toml"
    if not config.exists():
        config.write_text(DEFAULT_CONFIG)
    return folder


def _number(data: dict, key: str, default: int, low: int, high: int) -> int:
    value = data.get(key, default)
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise CribsideError(f"config.toml: {key} must be a whole number from {low} to {high}.")
    return value


def _names(data: dict, key: str) -> dict[str, str]:
    table = data.get(key, {})
    if not isinstance(table, dict) or not all(isinstance(v, str) for v in table.values()):
        raise CribsideError(f"config.toml: [{key}] must hold name = value pairs of text.")
    return table


def load_config() -> Config:
    path = ensure_home() / "config.toml"
    try:
        data = tomllib.loads(path.read_text())
    except tomllib.TOMLDecodeError as err:
        raise CribsideError(f"config.toml can't be read: {err}") from err

    ips = _names(data, "speaker_ips")
    for name, value in ips.items():
        try:
            private = ipaddress.ip_address(value).is_private
        except ValueError:
            private = False
        if not private:
            raise CribsideError(
                f"config.toml: the address for {name!r} must be on your home network."
            )

    remote = None
    if (table := data.get("remote")) is not None:
        texts = {}
        for key in ("hostname", "team_domain", "audience", "allowed_email"):
            value = table.get(key)
            if not isinstance(value, str) or not value.strip():
                raise CribsideError(f"config.toml: [remote] needs {key}.")
            texts[key] = value.strip()
        texts["team_domain"] = texts["team_domain"].rstrip("/")
        if not texts["team_domain"].startswith("https://"):
            raise CribsideError("config.toml: team_domain must start with https://")
        remote = Remote(**texts, port=_number(table, "port", 8788, 1024, 65535))

    config = Config(
        max_volume=_number(data, "max_volume", 50, 0, 100),
        default_volume=_number(data, "default_volume", 30, 0, 100),
        idle_seconds=_number(data, "idle_seconds", 60, 5, 3600),
        port=_number(data, "port", 8787, 1024, 65535),
        nicknames=_names(data, "nicknames"),
        speaker_ips=ips,
        remote=remote,
    )
    if remote and remote.port == config.port:
        raise CribsideError("config.toml: [remote] port must differ from the local port.")
    return config


class TokenStore:
    """The access and refresh tokens, in a file only this user can read."""

    def __init__(self, folder: Path) -> None:
        self.path = folder / "tokens.json"
        self._seen: tuple[int, int] | None = None

    def _stamp(self) -> tuple[int, int] | None:
        try:
            info = self.path.stat()
        except FileNotFoundError:
            return None
        return info.st_mtime_ns, info.st_ino

    def changed(self) -> bool:
        """True when another process (a new sign-in or sign-out) wrote the file."""
        return self._stamp() != self._seen

    def load(self) -> tuple[str, str] | None:
        self._seen = self._stamp()
        try:
            data = json.loads(self.path.read_text())
            return data["access_token"], data["refresh_token"]
        except (FileNotFoundError, ValueError, KeyError, TypeError):
            return None

    def save(self, access_token: str, refresh_token: str) -> None:
        # Write a private temporary file, then swap it in, so a crash can't leave half a file.
        fd, name = tempfile.mkstemp(dir=self.path.parent, prefix=".tokens-")
        try:
            with os.fdopen(fd, "w") as handle:
                json.dump({"access_token": access_token, "refresh_token": refresh_token}, handle)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(name, self.path)
        except BaseException:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(name)
            raise
        self._seen = self._stamp()

    def clear(self) -> None:
        self.path.unlink(missing_ok=True)
        self._seen = None


class OwnerLock:
    """Allows one process at a time to use the sign-in and the speaker."""

    def __init__(self, folder: Path) -> None:
        self._path = folder / "owner.lock"
        self._handle = None

    def acquire(self) -> bool:
        handle = self._path.open("w")
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            handle.close()
            return False
        self._handle = handle
        return True

    def release(self) -> None:
        if self._handle:
            self._handle.close()
            self._handle = None
