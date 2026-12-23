"""Finds a speaker's address on the home network.

Adapted from sl_discovery.py in wealthystudent/ha-nanit (MIT).
"""

from __future__ import annotations

import asyncio
import ipaddress
import logging

from zeroconf import ServiceStateChange
from zeroconf.asyncio import AsyncServiceBrowser, AsyncServiceInfo, AsyncZeroconf

LOG = logging.getLogger(__name__)
SERVICE = "_http._tcp.local."
TIMEOUT = 5.0


def usable_address(info: AsyncServiceInfo, uid: str) -> str | None:
    """The private IPv4 address, if this advertisement belongs to the speaker."""
    advertised = (info.properties or {}).get(b"UID")
    if advertised is not None and advertised.decode("utf-8", "replace").lower() != uid.lower():
        return None
    for address in info.parsed_addresses():
        parsed = ipaddress.ip_address(address)
        # The speaker's certificate can't be checked, so its token must never leave the LAN.
        if parsed.version == 4 and parsed.is_private:
            return address
    return None


async def find_speaker(uid: str) -> str | None:
    """Best effort: None leaves the speaker on Nanit's cloud route."""
    found: asyncio.Queue[str] = asyncio.Queue()

    def on_change(zeroconf, service_type, name, state_change) -> None:
        if state_change is not ServiceStateChange.Removed and uid.lower() in name.lower():
            found.put_nowait(name)

    try:
        async with AsyncZeroconf() as aiozc:
            browser = AsyncServiceBrowser(aiozc.zeroconf, SERVICE, handlers=[on_change])
            try:
                async with asyncio.timeout(TIMEOUT):
                    while True:
                        info = AsyncServiceInfo(SERVICE, await found.get())
                        if await info.async_request(aiozc.zeroconf, 2000) and (
                            address := usable_address(info, uid)
                        ):
                            return address
            finally:
                await browser.async_cancel()
    except TimeoutError:
        LOG.info("Speaker not found on the home network; using Nanit's cloud route")
    except Exception as err:  # discovery must never break control
        LOG.info("Home network search failed (%s); using Nanit's cloud route", type(err).__name__)
    return None
