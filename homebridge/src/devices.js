import { setTimeout as sleep } from 'node:timers/promises';

import { hexToHs, planNightLight, planSpeaker } from './plan.js';

const STALE_MS = 30_000;
const DIM = 30;
const FAVORITE_SOUNDS = ['Rain', 'White Noise', 'Waves', 'Lullaby'];

// Apple Home accepts letters, numbers, spaces, apostrophes and simple punctuation in names.
export function homeName(name) {
  return name
    .replaceAll('+', 'and')
    .replace(/[^\p{L}\p{N} '’.,-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

// One physical device. Each of its controls is a separate accessory, because Apple Home
// drops the names of controls that are grouped inside one.
class Device {
  constructor(platform, name) {
    this.platform = platform;
    this.name = name;
    this.hap = platform.api.hap;
    this.state = {};
    this.pending = {};
    this.work = Promise.resolve();
    this.held = new Map();
    this.accessories = new Map();
    this.services = new Map();
    this.readAt = Date.now();
  }

  title(thing) {
    return homeName(`${this.room} ${thing}`);
  }

  // Creates tiles that are missing and removes tiles that no longer apply.
  sync() {
    const wanted = this.tiles();
    const added = [];
    for (const { part, thing } of wanted) {
      if (this.accessories.has(part)) continue;
      const uuid = this.hap.uuid.generate(`cribside:${this.kind}:${this.name}:${part}`);
      const accessory = new this.platform.api.platformAccessory(this.title(thing), uuid);
      accessory.context = { kind: this.kind, device: this.name, part };
      this.adopt(accessory);
      added.push(accessory);
    }
    const gone = [...this.accessories]
      .filter(([part]) => !wanted.some((tile) => tile.part === part) && !this.keeps(part))
      .map(([part, accessory]) => {
        this.accessories.delete(part);
        this.services.delete(part);
        return accessory;
      });
    if (added.length) this.platform.register(added);
    if (gone.length) this.platform.unregister(gone);
    if (added.length) this.show();
  }

  keeps() {
    return false;
  }

  adopt(accessory) {
    const { Service, Characteristic } = this.hap;
    const { part } = accessory.context;
    const type = Service[this.serviceName(part)];
    const service = accessory.getService(type) ?? accessory.addService(type, accessory.displayName);
    accessory
      .getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'Nanit')
      .setCharacteristic(Characteristic.SerialNumber, `${this.name} ${part}`);
    this.accessories.set(part, accessory);
    this.services.set(part, service);
    this.wire(part, service);
  }

  // A tile left at 0% can come on at 100% when tapped.
  startDim(service) {
    const brightness = service.getCharacteristic(this.hap.Characteristic.Brightness);
    if (!brightness.value) brightness.updateValue(DIM);
  }

  bind(service, characteristic, change) {
    const target = service.getCharacteristic(characteristic);
    target.onGet(() => this.read(target, service));
    if (change) target.onSet((value) => this.queue(change(value)));
  }

  offline() {
    return this.unreachable;
  }

  read(target, service) {
    if (this.offline(service)) {
      throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    if (Date.now() - this.readAt > STALE_MS) this.refresh();
    return target.value;
  }

  set(part, characteristic, value) {
    const service = this.services.get(part);
    if (service && value !== undefined) service.updateCharacteristic(characteristic, value);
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
        this.platform.log.warn(`${this.name}: ${error.message}`);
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

const SPEAKER_TILES = {
  light: 'Lightbulb',
  sound: 'Fanv2',
  clock: 'Switch',
  temperature: 'TemperatureSensor',
  humidity: 'HumiditySensor',
};

export function speakerRoom(name) {
  return name.replace(/\s*sound( \+| and) light$/i, '');
}

export class SoundAndLight extends Device {
  kind = 'sound_and_light';

  get room() {
    return speakerRoom(this.name);
  }

  tiles() {
    const chosen = this.platform.config.tracks ?? FAVORITE_SOUNDS;
    const sounds = chosen.filter((name) => this.available?.includes(name));
    return [
      { part: 'light', thing: 'Light' },
      { part: 'sound', thing: 'Sound' },
      ...sounds.map((name) => ({ part: `track:${name}`, thing: name })),
      ...(this.platform.config.clock ? [{ part: 'clock', thing: 'Clock' }] : []),
      { part: 'temperature', thing: 'Temperature' },
      { part: 'humidity', thing: 'Humidity' },
    ];
  }

  // Sound tiles stay until the speaker has said which sounds it has.
  keeps(part) {
    return !this.available && part.startsWith('track:');
  }

  serviceName(part) {
    return part.startsWith('track:') ? 'Switch' : SPEAKER_TILES[part];
  }

  wire(part, service) {
    const { Characteristic } = this.hap;
    if (part === 'light') {
      this.startDim(service);
      this.bind(service, Characteristic.On, (on) => ({ light: { on } }));
      this.bind(service, Characteristic.Brightness, (brightness) => ({ light: { brightness } }));
      this.bind(service, Characteristic.Hue, (hue) => ({ light: { hue } }));
      this.bind(service, Characteristic.Saturation, (saturation) => ({ light: { saturation } }));
    } else if (part === 'sound') {
      // Apple Home has no volume slider, so the sound is a fan and its speed is the volume.
      this.bind(service, Characteristic.Active, (active) => ({ sound: { on: active === 1 } }));
      this.bind(service, Characteristic.RotationSpeed, (volume) => ({ sound: { volume } }));
    } else if (part === 'clock') {
      this.bind(service, Characteristic.On, (clock) => ({ clock }));
    } else if (part === 'temperature') {
      this.bind(service, Characteristic.CurrentTemperature);
    } else if (part === 'humidity') {
      this.bind(service, Characteristic.CurrentRelativeHumidity);
    } else {
      const name = part.slice('track:'.length);
      this.bind(service, Characteristic.On, (on) => ({ tracks: { [name]: on } }));
    }
  }

  refresh() {
    this.reading ??= this.platform.client
      .call('get_status', { device: this.name })
      .then((status) => {
        this.unreachable = false;
        this.readAt = Date.now();
        this.state = status;
        if (status.available_tracks?.length) this.available = status.available_tracks;
        this.sync();
        this.show();
      })
      .catch((error) => {
        this.unreachable = true;
        this.platform.log.warn(`${this.name}: ${error.message}`);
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
    this.set('light', Characteristic.On, state.light_on);
    // Off reads as 0. Keep the last level so the slider doesn't collapse.
    this.set('light', Characteristic.Brightness, state.light_brightness || undefined);
    if (state.light_color) {
      const [hue, saturation] = hexToHs(state.light_color);
      this.set('light', Characteristic.Hue, hue);
      this.set('light', Characteristic.Saturation, saturation);
    }
    if (state.sound_playing !== undefined) {
      this.set('sound', Characteristic.Active, state.sound_playing ? 1 : 0);
      for (const part of this.services.keys()) {
        if (!part.startsWith('track:')) continue;
        this.set(part, Characteristic.On, state.sound_playing && part === `track:${state.track}`);
      }
    }
    this.set('sound', Characteristic.RotationSpeed, state.volume);
    this.set('clock', Characteristic.On, state.clock_on);
    this.set('temperature', Characteristic.CurrentTemperature, state.temperature_c);
    this.set('humidity', Characteristic.CurrentRelativeHumidity, state.humidity);
  }
}

const CAMERA_READINGS = [
  { part: 'temperature', thing: 'Temperature', key: 'temperature_c' },
  { part: 'humidity', thing: 'Humidity', key: 'humidity' },
];

// Cribside can switch a camera's night light but cannot read it, so the tile shows the last change.
export class NightLight extends Device {
  kind = 'camera';
  readings = {};

  get room() {
    return this.name.replace(/ camera( \d+)?$/i, '$1');
  }

  // A room with a speaker already has its temperature and humidity.
  get covered() {
    return this.platform.speakerRooms.has(this.room);
  }

  tiles() {
    const readings = this.covered ? [] : CAMERA_READINGS.filter(({ key }) => this.readings[key] !== undefined);
    return [{ part: 'camera-light', thing: 'Camera Light' }, ...readings];
  }

  // Reading tiles from last time stay until the camera answers.
  keeps(part) {
    return !this.covered && CAMERA_READINGS.some((tile) => tile.part === part && this.readings[tile.key] === undefined);
  }

  serviceName(part) {
    return part === 'camera-light' ? 'Lightbulb' : SPEAKER_TILES[part];
  }

  wire(part, service) {
    const { Characteristic } = this.hap;
    if (part === 'temperature') {
      this.bind(service, Characteristic.CurrentTemperature);
    } else if (part === 'humidity') {
      this.bind(service, Characteristic.CurrentRelativeHumidity);
    } else {
      this.startDim(service);
      this.bind(service, Characteristic.On, (on) => ({ night: { on } }));
      this.bind(service, Characteristic.Brightness, (brightness) => ({ night: { brightness } }));
      this.state = { on: service.getCharacteristic(Characteristic.On).value };
    }
  }

  offline(service) {
    return this.silent && service !== this.services.get('camera-light');
  }

  refresh() {
    if (this.covered) return Promise.resolve();
    this.reading ??= this.platform.client
      .call('get_room', { device: this.name })
      .then((readings) => {
        this.silent = false;
        this.readAt = Date.now();
        this.readings = readings;
        this.sync();
        this.show();
      })
      .catch((error) => {
        this.silent = true;
        this.platform.log.warn(`${this.name}: ${error.message}`);
      })
      .finally(() => {
        this.reading = undefined;
      });
    return this.reading;
  }

  plan(batch) {
    return planNightLight(this.name, batch.night);
  }

  take(result) {
    if (!result.confirmed) return;
    this.state = { on: result.night_light_on, brightness: result.brightness };
  }

  show() {
    const { Characteristic } = this.hap;
    this.set('camera-light', Characteristic.On, this.state?.on);
    this.set('camera-light', Characteristic.Brightness, this.state?.brightness);
    this.set('temperature', Characteristic.CurrentTemperature, this.readings.temperature_c);
    this.set('humidity', Characteristic.CurrentRelativeHumidity, this.readings.humidity);
  }
}
