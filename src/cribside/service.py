"""Keeps the server running in the background, for this user only."""

from __future__ import annotations

import os
import plistlib
import subprocess
import sys
from pathlib import Path

from .config import ensure_home
from .errors import CribsideError

LABEL = "local.cribside"


def _plist() -> Path:
    return Path.home() / "Library/LaunchAgents" / f"{LABEL}.plist"


def _unit() -> Path:
    return Path.home() / ".config/systemd/user/cribside.service"


def _run(*command: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    try:
        result = subprocess.run(command, capture_output=True, text=True, check=False)
    except FileNotFoundError as err:
        raise CribsideError(
            f"{command[0]} isn't available here. Run `cribside serve` under your own service "
            "manager instead."
        ) from err
    if check and result.returncode:
        raise CribsideError(f"{' '.join(command)} failed: {result.stderr.strip()}")
    return result


def unit_text(folder: Path) -> str:
    def quoted(value: str) -> str:
        return '"' + value.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%") + '"'

    return f"""[Unit]
Description=Cribside MCP server
After=network-online.target

[Service]
ExecStart={quoted(sys.executable)} -m cribside serve
Environment={quoted(f"CRIBSIDE_HOME={folder}")}
Restart=on-failure
RestartSec=10
UMask=0077
NoNewPrivileges=yes

[Install]
WantedBy=default.target
"""


def install() -> str:
    folder = ensure_home()
    if sys.platform == "darwin":
        path = _plist()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(
            plistlib.dumps(
                {
                    "Label": LABEL,
                    "ProgramArguments": [sys.executable, "-m", "cribside", "serve"],
                    "EnvironmentVariables": {"CRIBSIDE_HOME": str(folder)},
                    "RunAtLoad": True,
                    "KeepAlive": {"SuccessfulExit": False},
                    "ThrottleInterval": 10,
                    "Umask": 0o077,
                    "StandardErrorPath": str(folder / "server.log"),
                }
            )
        )
        domain = f"gui/{os.getuid()}"
        _run("launchctl", "bootout", f"{domain}/{LABEL}", check=False)
        _run("launchctl", "bootstrap", domain, str(path))
        return f"Running. Log: {folder / 'server.log'}"
    path = _unit()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(unit_text(folder))
    _run("systemctl", "--user", "daemon-reload")
    _run("systemctl", "--user", "enable", "cribside.service")
    _run("systemctl", "--user", "restart", "cribside.service")
    return (
        "Running. Log: journalctl --user -u cribside\n"
        "To keep it running while you're logged out: sudo loginctl enable-linger $USER"
    )


def remove() -> str:
    if sys.platform == "darwin":
        _run("launchctl", "bootout", f"gui/{os.getuid()}/{LABEL}", check=False)
        _plist().unlink(missing_ok=True)
    else:
        _run("systemctl", "--user", "disable", "--now", "cribside.service", check=False)
        _unit().unlink(missing_ok=True)
        _run("systemctl", "--user", "daemon-reload", check=False)
    return "Removed. Your settings and sign-in are still saved."
