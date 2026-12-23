import { setTimeout as sleep } from 'node:timers/promises';

import { hexToHs, planNightLight, planSpeaker } from './plan.js';

const STALE_MS = 30_000;
const DIM = 30;

// Apple Home accepts letters, numbers, spaces, apostrophes and simple punctuation in names.
export function homeName(name) {
  return name
    .replaceAll('+', 'and')
    .replace(/[^\p{L}\p{N} '’.,-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

class Device {
  constructor(platform, name, accessory) {
    this.platform = platform;
    this.name = name;
    this.accessory = accessory;
    this.hap = platform.api.hap;
    this.state = {};
    this.pending = {};
    this.work = Promise.resolve();
    this.held = new Map();
    this.bound = new WeakSet();
    this.readAt = Date.now();
    accessory
      .getService(this.hap.Service.AccessoryInformation)
      .setCharacteristic(this.hap.Characteristic.Manufacturer, 'Nanit')
      .setCharacteristic(this.hap.Characteristic.SerialNumber, name);
  }

  service(type, name, subtype) {
    const found = subtype ? this.accessory.getServiceById(type, subtype) : this.accessory.getService(type);
    if (found) return found;
    const service = this.accessory.addService(type, name, subtype);
    service.addOptionalCharacteristic(this.hap.Characteristic.ConfiguredName);
    service.setCharacteristic(this.hap.Characteristic.ConfiguredName, name);
    return service;
  }

  // A tile left at 0% can come on at 100% when tapped.
  startDim(service) {
    const brightness = service.getCharacteristic(this.hap.Characteristic.Brightness);
    if (!brightness.value) brightness.updateValue(DIM);
  }

  bind(service, characteristic, change) {
    const target = service.getCharacteristic(characteristic);
    if (this.bound.has(target)) return;
    this.bound.add(target);
    target.onGet(() => this.read(target));
    if (change) target.onSet((value) => this.queue(change(value)));
  }

  read(target) {
    if (this.unreachable) {
      throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    if (Date.now() - this.readAt > STALE_MS) this.refresh();
    return target.value;
  }

  set(service, characteristic, value) {
    if (value !== undefined) service.updateCharacteristic(characteristic, value);
  }

  // Apple Home writes a scene one value at a time, so wait a moment and send them together.
  queue(change) {
    for (const [key, value] of Object.entries(change)) {
      this.pending[key] = typeof value === 'object' ? { ...this.pending[key], ...value } : value;
    }
    this.flushing ??= sleep(this.platform.batchMs).then(() => {
      const batch = this.pending;
      this.pending = {};
      this.flushing = undefined;
      this.work = this.work.then(() => this.send(batch));
      return this.work;
    });
  }

  async send(batch) {
    for (const [tool, args] of this.plan(batch)) {
      const key = JSON.stringify([tool, args]);
      // A command that wasn't confirmed is not sent again until the speaker has settled.
      if (this.held.has(key)) continue;
      try {
        const result = await this.platform.client.call(tool, args);
        if (result.confirmed === false) this.hold(key);
        this.take(result);
      } catch (error) {
        this.platform.log.warn(`${this.accessory.displayName}: ${error.message}`);
        this.hold(key);
      }
    }
    this.show();
  }

  hold(key) {
    const timer = setTimeout(() => {
      this.held.delete(key);
      this.refresh();
    }, this.platform.settleMs);
    timer.unref();
    this.held.set(key, timer);
  }

  async idle() {
    await this.flushing;
    await this.work;
  }

  stop() {
    for (const timer of this.held.values()) clearTimeout(timer);
  }
}

export class SoundAndLight extends Device {
  static title(name) {
    return homeName(name);
  }

  constructor(platform, name, accessory) {
    super(platform, name, accessory);
    const { Service, Characteristic } = this.hap;

    this.light = this.service(Service.Lightbulb, 'Light');
    this.startDim(this.light);
    this.bind(this.light, Characteristic.On, (on) => ({ light: { on } }));
    this.bind(this.light, Characteristic.Brightness, (brightness) => ({ light: { brightness } }));
    this.bind(this.light, Characteristic.Hue, (hue) => ({ light: { hue } }));
    this.bind(this.light, Characteristic.Saturation, (saturation) => ({ light: { saturation } }));

    // Apple Home has no volume slider, so the sound is a fan and its speed is the volume.
    this.sound = this.service(Service.Fanv2, 'Sound');
    this.bind(this.sound, Characteristic.Active, (active) => ({ sound: { on: active === 1 } }));
    this.bind(this.sound, Characteristic.RotationSpeed, (volume) => ({ sound: { volume } }));

    this.clock = this.service(Service.Switch, 'Clock', 'clock');
    this.bind(this.clock, Characteristic.On, (clock) => ({ clock }));

    this.temperature = this.service(Service.TemperatureSensor, 'Temperature');
    this.bind(this.temperature, Characteristic.CurrentTemperature);
    this.humidity = this.service(Service.HumiditySensor, 'Humidity');
    this.bind(this.humidity, Characteristic.CurrentRelativeHumidity);

    for (const track of this.trackServices()) this.bindTrack(track, track.subtype.slice('track:'.length));
  }

  trackServices() {
    return this.accessory.services.filter((service) => service.subtype?.startsWith('track:'));
  }

  bindTrack(service, name) {
    this.bind(service, this.hap.Characteristic.On, (on) => ({ tracks: { [name]: on } }));
  }

  addTracks(available) {
    if (!available.length) return;
    const chosen = this.platform.config.tracks;
    const wanted = chosen ? available.filter((name) => chosen.includes(name)) : available;
    const before = this.trackServices().length;
    let changed = false;
    for (const name of wanted) {
      changed ||= !this.accessory.getServiceById(this.hap.Service.Switch, `track:${name}`);
      this.bindTrack(this.service(this.hap.Service.Switch, name, `track:${name}`), name);
    }
    for (const service of this.trackServices()) {
      if (!wanted.includes(service.subtype.slice('track:'.length))) this.accessory.removeService(service);
    }
    if (this.registered && (changed || before !== this.trackServices().length)) {
      this.platform.api.updatePlatformAccessories([this.accessory]);
    }
  }

  refresh() {
    this.reading ??= this.platform.client
      .call('get_status', { device: this.name })
      .then((status) => {
        this.unreachable = false;
        this.readAt = Date.now();
        this.state = status;
        this.addTracks(status.available_tracks ?? []);
        this.show();
      })
      .catch((error) => {
        this.unreachable = true;
        this.platform.log.warn(`${this.accessory.displayName}: ${error.message}`);
      })
      .finally(() => {
        this.reading = undefined;
      });
    return this.reading;
  }

  plan(batch) {
    return planSpeaker(this.name, batch, this.state);
  }

  take(result) {
    this.state = result;
  }

  show() {
    const { Characteristic } = this.hap;
    const state = this.state;
    this.set(this.light, Characteristic.On, state.light_on);
    // Off reads as 0. Keep the last level so the slider doesn't collapse.
    this.set(this.light, Characteristic.Brightness, state.light_brightness || undefined);
    if (state.light_color) {
      const [hue, saturation] = hexToHs(state.light_color);
      this.set(this.light, Characteristic.Hue, hue);
      this.set(this.light, Characteristic.Saturation, saturation);
    }
    if (state.sound_playing !== undefined) {
      this.set(this.sound, Characteristic.Active, state.sound_playing ? 1 : 0);
      for (const service of this.trackServices()) {
        const playing = state.sound_playing && service.subtype === `track:${state.track}`;
        this.set(service, Characteristic.On, Boolean(playing));
      }
    }
    this.set(this.sound, Characteristic.RotationSpeed, state.volume);
    this.set(this.clock, Characteristic.On, state.clock_on);
    this.set(this.temperature, Characteristic.CurrentTemperature, state.temperature_c);
    this.set(this.humidity, Characteristic.CurrentRelativeHumidity, state.humidity);
  }
}

// Cribside can switch a camera's night light but cannot read it, so the tile shows the last change.
export class NightLight extends Device {
  static title(name) {
    return homeName(`${name.replace(/ camera( \d+)?$/i, '$1')} night light`);
  }

  constructor(platform, name, accessory) {
    super(platform, name, accessory);
    const { Service, Characteristic } = this.hap;
    this.light = this.service(Service.Lightbulb, 'Night light');
    this.startDim(this.light);
    this.bind(this.light, Characteristic.On, (on) => ({ night: { on } }));
    this.bind(this.light, Characteristic.Brightness, (brightness) => ({ night: { brightness } }));
    this.state = { on: this.light.getCharacteristic(Characteristic.On).value };
  }

  async refresh() {}

  plan(batch) {
    return planNightLight(this.name, batch.night);
  }

  take(result) {
    if (!result.confirmed) return;
    this.state = { on: result.night_light_on, brightness: result.brightness };
  }

  show() {
    this.set(this.light, this.hap.Characteristic.On, this.state.on);
    this.set(this.light, this.hap.Characteristic.Brightness, this.state.brightness);
  }
}
