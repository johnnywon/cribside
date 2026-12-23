import { setTimeout as sleep } from 'node:timers/promises';

import { createClient } from './client.js';
import { NightLight, SoundAndLight, speakerRoom } from './devices.js';

export const PLUGIN_NAME = 'homebridge-cribside';
export const PLATFORM_NAME = 'Cribside';

const KINDS = { sound_and_light: SoundAndLight, camera: NightLight };
const CONTROLS = [
  'On', 'Brightness', 'Hue', 'Saturation', 'Active', 'RotationSpeed', 'CurrentTemperature', 'CurrentRelativeHumidity',
];

export class CribsidePlatform {
  constructor(log, config, api, options = {}) {
    this.log = log;
    this.config = config ?? {};
    this.api = api;
    this.client = options.client ?? createClient(this.config.url ?? 'http://127.0.0.1:8787/mcp');
    this.batchMs = options.batchMs ?? 400;
    this.settleMs = options.settleMs ?? 30_000;
    this.retryMs = options.retryMs ?? 10_000;
    this.cached = new Map();
    this.devices = [];
    this.discovered = false;
    this.pollMs = this.pollInterval();
    if (!config) return;
    if (this.config.tracks !== undefined && !Array.isArray(this.config.tracks)) {
      log.warn('"tracks" should be a list of sound names. Using the default four.');
    }
    api.on('didFinishLaunching', () => {
      this.ready = this.start().catch((error) => log.error(error.stack ?? error.message));
    });
    api.on('shutdown', () => this.stop());
  }

  // Longer than Cribside's 60 idle seconds by default, so it lets go of the speaker between reads.
  pollInterval() {
    const seconds = Number(this.config.pollSeconds ?? 120);
    if (!Number.isFinite(seconds)) this.log.warn('"pollSeconds" should be a number. Using 120.');
    return Math.max(Number.isFinite(seconds) ? seconds : 120, 15) * 1000;
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
    // Until its device is found, a tile from last time shows No Response and takes no changes.
    const { Characteristic, HapStatusError, HAPStatus } = this.api.hap;
    const controls = new Set(CONTROLS.map((name) => Characteristic[name].UUID));
    const fail = () => {
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    };
    for (const service of accessory.services) {
      for (const characteristic of service.characteristics) {
        if (controls.has(characteristic.UUID)) characteristic.onGet(fail).onSet(fail);
      }
    }
  }

  async start() {
    await this.discover();
    this.schedule(this.pollMs);
  }

  // Looks again soon until the devices are found, then reads them at the polling interval.
  schedule(pollMs) {
    if (this.stopped) return;
    this.timer = setTimeout(
      async () => {
        await (this.discovered ? this.refresh() : this.discover());
        this.schedule(pollMs);
      },
      this.discovered ? pollMs : this.retryMs,
    );
    this.timer.unref();
  }

  async discover() {
    let answer;
    try {
      answer = await this.client.call('list_devices');
    } catch (error) {
      this.log.warn(error.message);
      return;
    }
    if (answer.partial && this.unmatchedByName(answer.devices)) {
      this.log.warn('Nanit sent a short device list. Looking again before any tile changes.');
      return;
    }
    const found = this.match(answer);
    this.speakerRooms = new Set(
      found.filter(({ type }) => type === 'sound_and_light').map(({ name }) => speakerRoom(name)),
    );
    // Tiles from the old grouped layout, and tiles of devices that are gone.
    const claimed = new Set(found.flatMap(({ tiles }) => tiles));
    const stale = [...this.cached.values()].filter((accessory) => !claimed.has(accessory));
    for (const { name, type, id, tiles } of found) {
      const device = new KINDS[type](this, name, id);
      for (const accessory of tiles) device.adopt(accessory);
      this.devices.push(device);
      await device.refresh();
      device.sync();
    }
    if (stale.length) this.unregister(stale);
    this.discovered = true;
  }

  // Whether a tile from before devices had ids has no device of its name in the list.
  unmatchedByName(devices) {
    return [...this.cached.values()].some(
      ({ context }) =>
        context.part && KINDS[context.kind] && !context.id &&
        !devices.some(({ type, name }) => type === context.kind && name === context.device),
    );
  }

  // Pairs each device with the tiles it had last time.
  match({ devices, partial }) {
    const cached = [...this.cached.values()].filter(({ context }) => context.part && KINDS[context.kind]);
    const found = devices
      .filter(({ type }) => KINDS[type])
      .map(({ name, type, id }) => {
        const tiles = cached.filter(({ context }) => {
          if (context.kind !== type) return false;
          return id && context.id ? context.id === id : context.device === name;
        });
        // A device keeps the name its tiles were made with, so a rename doesn't replace them.
        return { type, id, name: tiles[0]?.context.device ?? name, tiles };
      });
    const claimed = new Set(found.flatMap(({ tiles }) => tiles));
    // A short list, or none at all of one kind, is more likely a hiccup than a removal.
    const listed = new Set(devices.map(({ type }) => type));
    const missing = new Map();
    for (const accessory of cached) {
      const { kind, device, id } = accessory.context;
      if (claimed.has(accessory) || (!partial && listed.has(kind))) continue;
      const key = JSON.stringify([kind, id ?? device]);
      if (!missing.has(key)) missing.set(key, { type: kind, id, name: device, tiles: [] });
      missing.get(key).tiles.push(accessory);
    }
    return [...found, ...missing.values()];
  }

  register(accessories) {
    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, accessories);
  }

  update(accessories) {
    this.api.updatePlatformAccessories(accessories);
  }

  unregister(accessories) {
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, accessories);
  }

  async refresh() {
    await Promise.all(this.devices.map((device) => device.refresh()));
  }

  // Resolves once every change written so far has been sent.
  async idle() {
    await sleep(0);
    await Promise.all(this.devices.map((device) => device.idle()));
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const device of this.devices) device.stop();
  }
}
