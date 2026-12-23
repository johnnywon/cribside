# Cribside

A local MCP server that controls a Nanit Sound + Light and camera night light, and reads room conditions. `README.md` explains how to install and use it.

## Rules for agents

- Someone may be asleep. Ask before any command that changes sound, light or power. Read-only commands are fine.
- If a command comes back "not confirmed", do not repeat it. Wait 30 seconds, then run `get_status`. Repeating commands can freeze the speaker.
- Never ask for a Nanit password or code. Never open or print `~/.config/cribside/tokens.json`.
- A fix is the smallest change, with a test.
- Do not edit `src/cribside/vendor` unless the bug is there.
- This is not a baby monitor.

## Check before saying done

```
uv run pytest && uv run ruff check .
(cd homebridge && npm test)
```
