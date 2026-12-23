"""Command line: sign in, run the server, try a tool."""

from __future__ import annotations

import argparse
import asyncio
import getpass
import json
import logging
import sys
from typing import Any

import aiohttp

from . import __version__, service
from .config import Config, OwnerLock, TokenStore, ensure_home, load_config
from .errors import CribsideError
from .nursery import Nursery
from .server import Invoke, build_server, error_text, forward_to
from .vendor.aionanit import NanitClient
from .vendor.aionanit.exceptions import NanitAuthError, NanitConnectionError, NanitMfaRequiredError


async def sign_in(client: NanitClient, email: str, password: str, ask_code) -> dict[str, str]:
    try:
        return await client.async_login(email, password)
    except NanitMfaRequiredError as err:
        return await client.async_verify_mfa(email, password, err.mfa_token, ask_code())


async def login(store: TokenStore) -> None:
    if not sys.stdin.isatty():
        raise CribsideError(
            "Run `cribside login` yourself in a terminal. Never type the password into a chat."
        )
    email = input("Nanit email: ").strip()
    password = getpass.getpass("Nanit password (not saved): ")
    async with aiohttp.ClientSession() as http:
        try:
            tokens = await sign_in(
                NanitClient(http), email, password, lambda: input("Code Nanit sent you: ").strip()
            )
        except NanitAuthError as err:
            raise CribsideError("Nanit refused that email, password or code.") from err
        except NanitConnectionError as err:
            raise CribsideError("Nanit's service can't be reached right now.") from err
    store.save(tokens["access_token"], tokens["refresh_token"])
    print("Signed in.")


def parse_arguments(pairs: list[str]) -> dict[str, Any]:
    arguments: dict[str, Any] = {}
    for pair in pairs:
        key, separator, text = pair.partition("=")
        if not separator:
            raise CribsideError(f"Write arguments as name=value, not {pair!r}.")
        try:
            arguments[key] = json.loads(text)
        except ValueError:
            arguments[key] = text
    return arguments


async def with_backend(config: Config, folder, work) -> None:
    """Use the devices directly, or through the service when it already holds them."""
    lock = OwnerLock(folder)
    if not lock.acquire():
        await work(forward_to(f"http://127.0.0.1:{config.port}/mcp"))
        return
    nursery = Nursery(config, TokenStore(folder))
    try:
        await work(nursery.invoke)
    finally:
        await nursery.close()
        lock.release()


async def call(config: Config, folder, tool: str, pairs: list[str]) -> None:
    from mcp import Client

    arguments = parse_arguments(pairs)

    async def work(invoke: Invoke) -> None:
        async with Client(build_server(invoke)) as client:
            result = await client.call_tool(tool, arguments)
        if result.is_error:
            raise CribsideError(error_text(tool, result))
        print(json.dumps(result.structured_content, indent=2, ensure_ascii=False))

    await with_backend(config, folder, work)


async def stdio(config: Config, folder) -> None:
    async def work(invoke: Invoke) -> None:
        await build_server(invoke).run_stdio_async()

    await with_backend(config, folder, work)


async def serve(config: Config, folder) -> None:
    from .web import serve as serve_http

    lock = OwnerLock(folder)
    if not lock.acquire():
        raise CribsideError("Another copy is already using this sign-in. Stop it first.")
    nursery = Nursery(config, TokenStore(folder))
    try:
        await serve_http(config, nursery.invoke)
    finally:
        await nursery.close()
        lock.release()


def main() -> None:
    parser = argparse.ArgumentParser(prog="cribside", description=__doc__)
    parser.add_argument("--version", action="version", version=__version__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("login", help="sign in to Nanit")
    commands.add_parser("logout", help="delete the saved sign-in")
    commands.add_parser("serve", help="run the server in this terminal")
    commands.add_parser("stdio", help="connect a Claude app on this machine")
    caller = commands.add_parser("call", help="run one tool, such as: call play_sound volume=20")
    caller.add_argument("tool")
    caller.add_argument("arguments", nargs="*", metavar="name=value")
    background = commands.add_parser("service", help="run in the background")
    background.add_argument("action", choices=["install", "remove"])
    options = parser.parse_args()

    # stdout belongs to the MCP connection in stdio mode, so logs go to stderr.
    logging.basicConfig(level=logging.WARNING, format="%(asctime)s %(levelname)s %(message)s")
    logging.getLogger("cribside").setLevel(logging.INFO)
    # The borrowed code logs device IDs and retry noise below this level.
    logging.getLogger("cribside.vendor").setLevel(logging.CRITICAL)

    try:
        folder = ensure_home()
        if options.command == "login":
            asyncio.run(login(TokenStore(folder)))
        elif options.command == "logout":
            TokenStore(folder).clear()
            print("Signed out.")
        elif options.command == "service":
            print(service.install() if options.action == "install" else service.remove())
        else:
            config = load_config()
            if options.command == "call":
                work = call(config, folder, options.tool, options.arguments)
            else:
                work = (serve if options.command == "serve" else stdio)(config, folder)
            asyncio.run(work)
    except CribsideError as err:
        sys.exit(str(err))
    except (KeyboardInterrupt, EOFError):
        sys.exit(130)
