import { setTimeout as sleep } from 'node:timers/promises';

import { createClient } from './client.js';
import { NightLight, SoundAndLight, speakerRoom } from './devices.js';

export const PLUGIN_NAME = 'homebridge-cribside';
export const PLATFORM_NAME = 'Cribside';

const KINDS = { sound_and_light: SoundAndLight, camera: NightLight };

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
    if (!config) return;
    api.on('didFinishLaunching', () => {
      this.ready = this.start();
    });
    api.on('shutdown', () => this.stop());
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  async start() {
    await this.discover();
    // Longer than Cribside's 60 idle seconds, so it lets go of the speaker between reads.
    const seconds = Math.max(this.config.pollSeconds ?? 120, 15);
    this.schedule(seconds * 1000);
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
    let found;
    try {
      found = (await this.client.call('list_devices')).devices;
    } catch (error) {
      this.log.warn(error.message);
      return;
    }
    // No device of a kind at all is more likely a hiccup than a removal, so keep those tiles.
    const listed = new Set(found.map((device) => device.type));
    for (const { context } of this.cached.values()) {
      if (context.kind && !listed.has(context.kind)) found.push({ name: context.device, type: context.kind });
    }
    this.speakerRooms = new Set(
      found.filter(({ type }) => type === 'sound_and_light').map(({ name }) => speakerRoom(name)),
    );
    const names = new Set();
    for (const { name, type } of found) {
      const Kind = KINDS[type];
      if (!Kind) continue;
      names.add(`${type}:${name}`);
      const device = new Kind(this, name);
      for (const accessory of this.cached.values()) {
        const { context } = accessory;
        if (context.kind === type && context.device === name && context.part) device.adopt(accessory);
      }
      this.devices.push(device);
      await device.refresh();
      device.sync();
    }
    // Tiles from the old grouped layout, and tiles of devices that are gone.
    const stale = [...this.cached.values()].filter(
      ({ context }) => !context.part || !names.has(`${context.kind}:${context.device}`),
    );
    if (stale.length) this.unregister(stale);
    this.discovered = true;
  }

  register(accessories) {
    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, accessories);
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
