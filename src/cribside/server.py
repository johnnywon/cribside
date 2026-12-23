"""The MCP tools, shared by the local, phone and stdio connections."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Annotated, Any

from mcp import Client
from mcp.server import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import CallToolResult, ToolAnnotations
from pydantic import Field

from . import __version__
from .errors import CribsideError

Invoke = Callable[[str, dict[str, Any]], Awaitable[dict[str, Any]]]

INSTRUCTIONS = """\
Controls sound machines and night lights in children's rooms, and reads room conditions.
Someone may be asleep: change only what was asked, and don't try things out to test them.
Report what the result says. If a change isn't confirmed, say so and don't send it again.
If several devices exist and the person didn't say which, ask them.
This is not a baby monitor. Never tell anyone that a child is safe based on these tools."""

Device = Annotated[
    str | None,
    Field(description="Name or nickname from list_devices. Leave out if there is only one."),
]
Percent = Annotated[int, Field(ge=0, le=100)]

READ = ToolAnnotations(read_only_hint=True, open_world_hint=False)
WRITE = ToolAnnotations(
    read_only_hint=False, destructive_hint=False, idempotent_hint=True, open_world_hint=False
)


def error_text(tool: str, result: CallToolResult) -> str:
    text = " ".join(getattr(part, "text", "") for part in result.content).strip()
    return text.removeprefix(f"Error executing tool {tool}: ")


def forward_to(url: str) -> Invoke:
    """Run tools through the service that is already running on this machine."""

    async def invoke(tool: str, arguments: dict[str, Any]) -> dict[str, Any]:
        async with Client(url) as client:
            result = await client.call_tool(tool, arguments)
        if result.is_error:
            raise CribsideError(error_text(tool, result))
        return result.structured_content or {}

    return invoke


def build_server(invoke: Invoke) -> MCPServer:
    server = MCPServer(
        "cribside", instructions=INSTRUCTIONS, version=__version__, log_level="WARNING"
    )

    async def run(tool: str, **arguments: Any) -> dict[str, Any]:
        try:
            return await invoke(tool, {k: v for k, v in arguments.items() if v is not None})
        except CribsideError as err:
            raise ToolError(str(err)) from err

    @server.tool(annotations=READ)
    async def list_devices() -> dict[str, Any]:
        """List the sound machines and cameras on the account."""
        return await run("list_devices")

    @server.tool(annotations=READ)
    async def get_status(device: Device = None) -> dict[str, Any]:
        """Read a sound machine: sound, track, volume, light, clock, room temperature, humidity,
        battery and the tracks it can play."""
        return await run("get_status", device=device)

    @server.tool(annotations=WRITE)
    async def play_sound(
        device: Device = None,
        track: Annotated[
            str | None, Field(description="Track name. Leave out to play the last one.")
        ] = None,
        volume: Annotated[
            Percent | None, Field(description="Leave out to keep the current volume.")
        ] = None,
    ) -> dict[str, Any]:
        """Start sound or change the track. Powers the device on if needed, without turning on
        its light."""
        return await run("play_sound", device=device, track=track, volume=volume)

    @server.tool(annotations=WRITE)
    async def stop_sound(device: Device = None) -> dict[str, Any]:
        """Stop sound and leave the light as it is."""
        return await run("stop_sound", device=device)

    @server.tool(annotations=WRITE)
    async def set_light(
        device: Device = None,
        on: bool | None = None,
        brightness: Percent | None = None,
        color: Annotated[
            str | None, Field(description="A color name such as amber, or a hex code.")
        ] = None,
    ) -> dict[str, Any]:
        """Change the sound machine's light. Giving a brightness or color turns the light on.
        Never starts sound."""
        return await run("set_light", device=device, on=on, brightness=brightness, color=color)

    @server.tool(annotations=WRITE)
    async def set_device(
        device: Device = None,
        power: Annotated[
            bool | None, Field(description="Off stops both sound and light. On stays silent.")
        ] = None,
        volume: Percent | None = None,
        clock_on: bool | None = None,
        clock_brightness: Percent | None = None,
    ) -> dict[str, Any]:
        """Change the sound machine's power, volume or clock without starting sound."""
        return await run(
            "set_device",
            device=device,
            power=power,
            volume=volume,
            clock_on=clock_on,
            clock_brightness=clock_brightness,
        )

    @server.tool(annotations=WRITE)
    async def set_night_light(
        on: bool, device: Device = None, brightness: Percent | None = None
    ) -> dict[str, Any]:
        """Turn the camera's own night light on or off."""
        return await run("set_night_light", on=on, device=device, brightness=brightness)

    @server.tool(annotations=READ)
    async def get_room(device: Device = None) -> dict[str, Any]:
        """Read room temperature, humidity and light level from the camera's sensors."""
        return await run("get_room", device=device)

    @server.tool(annotations=READ)
    async def get_sleep_state(device: Device = None) -> dict[str, Any]:
        """Read the last sleep change Nanit recorded: asleep, awake or out of bed. It lags by
        5 to 20 minutes and is not a safety check."""
        return await run("get_sleep_state", device=device)

    return server
