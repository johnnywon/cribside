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

A tile shows No Response until Cribside has read its device. Turning a light on uses the brightness its tile shows.

The camera light tile shows the last change made from Apple Home. The other tiles show changes made in the Nanit app within two minutes. A speaker or camera renamed in the Nanit app keeps its tiles.

## Install

1. Start Cribside with `cribside service install`.
2. In this folder, install Homebridge and the plugin:

   ```bash
   npm pack
   npm install -g homebridge ./homebridge-cribside-0.4.0.tgz
   ```

3. Create `~/.homebridge/config.json`. Homebridge does not create it. Add a `bridge` section to choose your own name and pairing code.

   ```json
   { "platforms": [{ "platform": "Cribside", "url": "http://127.0.0.1:8787/mcp" }] }
   ```

4. Start Homebridge with `homebridge`.
5. In the Home app, tap +, Add Accessory, More options, choose the bridge and enter the code Homebridge prints.

| Setting | Meaning | Default |
| --- | --- | --- |
| `url` | Cribside's address | `http://127.0.0.1:8787/mcp` |
| `tracks` | Sounds that get a tile, such as `["Rain", "Birds"]` | Rain, White Noise, Waves, Lullaby |
| `clock` | Adds a tile for the clock display | `false` |
| `pollSeconds` | How often to read the speaker | 120 |

## Video

[homebridge-nanit-pro](https://github.com/GhostOnyx/homebridge-nanit-pro) adds the cameras. It needs `ffmpeg` on Homebridge's `PATH`.

1. Install version 1.1.17 and apply [this patch](patches/homebridge-nanit-pro-1.1.17.patch), giving the full path to your copy of it:

   ```bash
   npm install -g homebridge-nanit-pro@1.1.17
   cd "$(npm root -g)/homebridge-nanit-pro" && patch -p1 < /path/to/homebridge/patches/homebridge-nanit-pro-1.1.17.patch
   ```

2. Sign in to Nanit from this folder:

   ```bash
   node tools/nanit-signin.mjs
   ```

3. Restart Homebridge.
4. On macOS, allow `ffmpeg` in System Settings, Privacy & Security, Local Network.

The sign-in saves the token to `~/.homebridge/nanit-tokens.json` and sets the plugin up with cloud streaming and its sign-in web page off. Add `--storage <folder>` if Homebridge keeps `config.json` somewhere else.

The patch:

- Fixes cloud video, which otherwise shows No Response.
- Gets thumbnails and live view about three seconds sooner.
- Ends live view when the stream stops, so a frozen picture isn't left on screen.
- Keeps trying to sign in while the network is down.
- Sends live view over IPv6.
- Logs why `ffmpeg` failed, without the token.
- Removes the temperature, humidity, motion and recording features, which do not work in cloud mode.

`ffmpeg` receives the camera's access token on its command line, so other users of the computer can see it.

## Commands

Changes made within half a second are sent together. One command is sent at a time, and a newer change replaces one that is still waiting. After a command the speaker doesn't confirm, only off is sent for 30 seconds, then the speaker is read before anything else goes out.

## Development

```bash
npm install
npm test
```
