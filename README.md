# Cribside

A small MCP server that lets Claude control a Nanit Sound + Light and camera night light, and read room conditions. It runs on your own machine with your own Nanit sign-in.

Unofficial and not affiliated with or endorsed by Nanit. It uses Nanit's private service, which Nanit's terms restrict and which can change or stop working at any time. Nanit could suspend an account for using it.

**This is not a baby monitor.** Keep using the Nanit app for watching and alerts.

## Status

The 45 tests run against a fake cloud and a fake speaker. On a real Sound + Light I have checked the device list, status reads and one control command. Playing, stopping and light commands have not been checked on a real device.

## Install

You need a Mac or Linux machine that stays on, ideally on the same Wi-Fi as the Sound + Light. Away from that network it still works, through Nanit's cloud.

```bash
./install.sh
cribside login
cribside call list_devices
```

Run `cribside login` yourself in a terminal. Never give the password to Claude or type it into a chat. The password isn't saved. The sign-in tokens are, in `~/.config/cribside/tokens.json`, readable only by you.

## First test on the real device

Do this when nobody is asleep. If you have more than one device, add `device="name"` to each command.

```bash
cribside call get_status
cribside call play_sound volume=10
cribside call stop_sound
cribside call set_light brightness=20 color=amber
cribside call set_light on=false
```

In `get_status`, `connection` shows `local` for home Wi-Fi or `cloud`. The speaker accepts one local connection at a time, so close the Nanit app to see `local`. A Mac may ask to allow local network access the first time.

## Keep it running and connect Claude

```bash
cribside service install
claude mcp add --scope user nursery -- "$(command -v cribside)" stdio
```

For the Claude desktop app on the same machine, add this to its MCP settings, with the full path that `command -v cribside` prints:

```json
{ "mcpServers": { "nursery": { "command": "/full/path/to/cribside", "args": ["stdio"] } } }
```

## Tools

| Tool | What it does |
| --- | --- |
| `list_devices` | Names of the sound machines and cameras |
| `get_status` | Sound, volume, light, clock, temperature, humidity, battery, tracks |
| `play_sound` | Starts sound or changes the track; never turns on the light |
| `stop_sound` | Stops sound |
| `set_light` | Sound machine light, brightness and color; never starts sound |
| `set_device` | Power, volume and clock; never starts sound |
| `set_night_light` | The camera's own night light |
| `get_room` | Temperature, humidity and light from the camera |
| `get_sleep_state` | Asleep, awake or out of bed; needs Nanit Insights and runs 5 to 20 minutes late |

There is no video and no way to turn off the camera.

## Settings

Edit `~/.config/cribside/config.toml`, then run `cribside service install` again to restart.

- `max_volume` is 50. A percentage doesn't tell you how loud it is, so check with a sound meter at the crib.
- `[nicknames]` gives devices names you'd actually say.
- `[speaker_ips]` fixes a speaker's address if it isn't found on Wi-Fi.

## Claude on your phone

The phone reaches the server through Cloudflare, which handles the sign-in. The server checks that sign-in again itself.

1. In Cloudflare Zero Trust, create a self-hosted Access application for a hostname such as `nursery.example.com`. Allow only your email address.
2. In its **Advanced settings**, turn on **Managed OAuth**.
3. In its **Additional settings**, copy the **Application Audience (AUD) Tag**.
4. Fill in the `[remote]` section of `config.toml` and restart the service.
5. Create a Cloudflare Tunnel on this machine. Point the hostname at `http://127.0.0.1:8788`, not 8787.
6. In Claude on the web, add a custom connector with the URL `https://nursery.example.com/mcp`. It then appears on your phone.

Create the Access application before the tunnel. Without a valid sign-in, `https://nursery.example.com/mcp` must be refused.

## When something goes wrong

- **Not signed in:** run `cribside login` again. A running service picks it up.
- **Can't be reached:** check that the device is online in the Nanit app.
- **Not confirmed:** wait 30 seconds and check the status. Repeating commands can freeze the speaker.
- **Server log:** `~/.config/cribside/server.log` on a Mac, `journalctl --user -u cribside` on Linux.

## Remove

```bash
cribside service remove
cribside logout
claude mcp remove --scope user nursery
rm -rf ~/.local/share/cribside ~/.local/bin/cribside ~/.config/cribside
```

## Credits

The sign-in, camera and Sound + Light connection code comes from [ha-nanit](https://github.com/wealthystudent/ha-nanit), which built on [nanit-sound-light](https://github.com/com6056/nanit-sound-light). Its MIT license is kept beside the code in `src/cribside/vendor`.

## Development

```bash
uv sync
uv run pytest
uv run ruff check .
```
