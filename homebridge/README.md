# homebridge-cribside

A Homebridge plugin that adds the Nanit Sound + Light and camera night lights to Apple Home. It sends every command through Cribside, so Cribside's `max_volume` applies.

## In Apple Home

- Light: on, off, brightness and color.
- Sound: on and off. The fan speed is the volume.
- One switch for each sound.
- The clock display, temperature and humidity.
- One night light for each camera. The tile shows the last change made from Apple Home.

Changes made in the Nanit app show within two minutes.

## Install

Start Cribside first with `cribside service install`. Then, in this folder:

```bash
npm pack
npm install -g homebridge ./homebridge-cribside-0.1.0.tgz
```

Add the platform to the Homebridge `config.json`:

```json
{ "platform": "Cribside", "url": "http://127.0.0.1:8787/mcp" }
```

| Setting | Meaning | Default |
| --- | --- | --- |
| `url` | Cribside's address | `http://127.0.0.1:8787/mcp` |
| `tracks` | Sounds that get a switch, such as `["Rain", "White Noise"]` | All |
| `pollSeconds` | How often to read the speaker | 120 |

In the Home app, tap +, Add Accessory, More options, choose the bridge and enter the code Homebridge prints.

## Commands

Changes that arrive within half a second are sent together. A command the speaker doesn't confirm is not sent again for 30 seconds.

## Development

```bash
npm install
npm test
```
