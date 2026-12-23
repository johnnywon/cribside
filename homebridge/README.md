# homebridge-cribside

A Homebridge plugin that adds the Nanit Sound + Light and camera night lights to Apple Home. It sends every command through Cribside, so Cribside's `max_volume` applies.

## In Apple Home

Each control is its own tile, named for the room. A speaker named `Nursery Sound + Light` gives:

| Tile | Controls |
| --- | --- |
| Nursery Light | On, off, brightness and color |
| Nursery Sound | On and off. The fan speed is the volume |
| Nursery Rain, White Noise, Waves, Lullaby | Plays that sound |
| Nursery Temperature, Nursery Humidity | Readings. A camera in a room without a speaker provides its own |
| Nursery Camera Light | The camera night light |

The camera light tile shows the last change made from Apple Home. Changes made in the Nanit app show within two minutes.

## Install

Start Cribside first with `cribside service install`. Then, in this folder:

```bash
npm pack
npm install -g homebridge ./homebridge-cribside-0.3.0.tgz
```

Add the platform to the Homebridge `config.json`:

```json
{ "platform": "Cribside", "url": "http://127.0.0.1:8787/mcp" }
```

| Setting | Meaning | Default |
| --- | --- | --- |
| `url` | Cribside's address | `http://127.0.0.1:8787/mcp` |
| `tracks` | Sounds that get a tile, such as `["Rain", "Birds"]` | Rain, White Noise, Waves, Lullaby |
| `clock` | Adds a tile for the clock display | `false` |
| `pollSeconds` | How often to read the speaker | 120 |

In the Home app, tap +, Add Accessory, More options, choose the bridge and enter the code Homebridge prints.

## Video

[homebridge-nanit-pro](https://github.com/GhostOnyx/homebridge-nanit-pro) adds the cameras. Install it next to this plugin. It needs `ffmpeg` on Homebridge's `PATH`.

Version 1.1.17 needs [this patch](patches/homebridge-nanit-pro-1.1.17.patch). Apply it with `patch -p1` in the installed package folder. It:

- Fixes cloud video, which otherwise shows No Response.
- Gets thumbnails and live view about three seconds sooner, so Home gives up less often.
- Logs why `ffmpeg` failed, without the token.
- Removes the temperature, humidity, motion and recording features, which do not work in cloud mode.

Then sign in to Nanit:

```bash
node tools/nanit-signin.mjs
```

The script saves the token to `~/.homebridge/nanit-tokens.json` and sets the plugin up with cloud streaming and its sign-in web page off. Restart Homebridge.

On macOS, allow `ffmpeg` in System Settings, Privacy & Security, Local Network.

## Commands

Changes that arrive within half a second are sent together. A command the speaker doesn't confirm is not sent again for 30 seconds.

## Development

```bash
npm install
npm test
```
