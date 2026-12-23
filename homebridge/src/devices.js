import { setTimeout as sleep } from 'node:timers/promises';

import { hexToHs, merge, planNightLight, planSpeaker, supersede } from './plan.js';

const STALE_MS = 30_000;
const DIM = 30;
const QUIET_VOLUME = 10;
const FAVORITE_SOUNDS = ['Rain', 'White Noise', 'Waves', 'Lullaby'];
// The parts of a change that become separate Cribside commands.
const PARTS = [['sound', 'tracks', 'clock'], ['volume'], ['light'], ['night']];

const quiets = ([tool, args]) =>
  tool === 'stop_sound' || ((tool === 'set_light' || tool === 'set_night_light') && args.on === false);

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
  constructor(platform, name, id) {
    this.platform = platform;
    this.name = name;
    this.id = id;
    this.hap = platform.api.hap;
    this.state = {};
    this.incoming = {};
    this.waiting = {};
    this.held = new Set();
    this.levels = {};
    this.accessories = new Map();
    this.services = new Map();
    this.readAt = Date.now();
  }

  // Cribside is asked by id where it gives one, so a rename in the Nanit app changes nothing.
  get ref() {
    return this.id ?? this.name;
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
      const uuid = this.hap.uuid.generate(`cribside:${this.kind}:${this.ref}:${part}`);
      const accessory = new this.platform.api.platformAccessory(this.title(thing), uuid);
      accessory.context = { kind: this.kind, device: this.name, part, ...(this.id && { id: this.id }) };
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
    if (this.id && !accessory.context.id) {
      accessory.context.id = this.id;
      this.platform.update([accessory]);
    }
  }

  // A tile left at 0% can come on at 100% when tapped.
  startDim(part, service) {
    const brightness = service.getCharacteristic(this.hap.Characteristic.Brightness);
    if (!brightness.value) brightness.updateValue(DIM);
    this.levels[part] = brightness.value;
  }

  // Shows a brightness or volume. Off reads as 0, so the last level stays on the tile.
  level(part, characteristic, reported, fallback) {
    const service = this.services.get(part);
    if (!service) return;
    this.levels[part] = reported || this.levels[part] || service.getCharacteristic(characteristic).value || fallback;
    service.updateCharacteristic(characteristic, this.levels[part]);
  }

  // Keeps a level that was chosen, and turns it into a change.
  chosen(part, value, change) {
    const level = Math.round(value);
    if (level > 0 && this.known) this.levels[part] = level;
    return change(level);
  }

  bind(service, characteristic, change) {
    const target = service.getCharacteristic(characteristic);
    target.onGet(() => this.read(target, service));
    if (change) target.onSet((value) => this.write(change(value)));
  }

  noResponse() {
    return new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  offline() {
    return this.unreachable;
  }

  read(target, service) {
    if (!this.known || Date.now() - this.readAt > STALE_MS) this.refresh();
    if (!this.known || this.offline(service)) throw this.noResponse();
    return target.value;
  }

  write(change) {
    if (!this.known) throw this.noResponse();
    this.queue(change);
  }

  set(part, characteristic, value) {
    const service = this.services.get(part);
    if (service && value !== undefined) service.updateCharacteristic(characteristic, value);
  }

  // Apple Home writes a scene one value at a time, so wait a moment and send them together.
  queue(change) {
    merge(this.incoming, change);
    this.batching ??= sleep(this.platform.batchMs).then(() => {
      this.waiting = supersede(this.waiting, this.incoming);
      this.incoming = {};
      this.batching = undefined;
      this.wake?.();
      if (this.draining) return;
      this.draining = true;
      this.drained = this.drain();
    });
  }

  // One command at a time. What is written meanwhile waits, and the newest value wins.
  async drain() {
    try {
      while (!this.stopped && Object.keys(this.waiting).length) {
        // A change that is still arriving may replace what is waiting.
        if (this.batching) await this.batching;
        const keys = this.nextPart();
        if (keys) await this.dispatch(keys);
        else await this.woken();
      }
    } finally {
      this.draining = false;
    }
  }

  waitingParts() {
    return PARTS.filter((keys) => keys.some((key) => key in this.waiting));
  }

  commandsFor(keys) {
    return this.plan(Object.fromEntries(keys.filter((key) => key in this.waiting).map((key) => [key, this.waiting[key]])));
  }

  // Off goes first. After an unconfirmed command, off is the only thing sent until the speaker settles.
  nextPart() {
    const parts = this.waitingParts();
    const off = parts.find((keys) => this.commandsFor(keys).some(quiets));
    if (off) return off;
    if (!this.cooling) return parts[0];
    return parts.find((keys) => this.commandsFor(keys).every((command) => this.held.has(JSON.stringify(command))));
  }

  async dispatch(keys) {
    const part = Object.fromEntries(keys.filter((key) => key in this.waiting).map((key) => [key, this.waiting[key]]));
    for (const key of keys) delete this.waiting[key];
    // Whether a sound is playing decides what switching it off means.
    if (Object.values(part.tracks ?? {}).includes(false)) await this.refresh();
    for (const command of this.plan(part)) await this.run(command);
    this.show();
  }

  async run([tool, args]) {
    const key = JSON.stringify([tool, args]);
    if (this.held.has(key)) {
      this.platform.log.warn(`${this.name}: ${tool} was not confirmed, so it is not sent again yet.`);
      return;
    }
    try {
      const result = await this.platform.client.call(tool, args);
      this.unreachable = false;
      if (result.confirmed === false) this.hold(key);
      this.take(result, tool, args);
    } catch (error) {
      this.platform.log.warn(`${this.name}: ${error.message}`);
      // A command that never reached Cribside can be asked for again at once.
      if (!error.notSent) this.hold(key);
    }
  }

  // Gives the speaker time to settle, then reads it before anything else is turned on.
  hold(key) {
    this.held.add(key);
    this.cooling = true;
    clearTimeout(this.cooldown);
    const cooldown = setTimeout(async () => {
      await this.refresh();
      if (this.cooldown !== cooldown) return;
      this.cooling = false;
      this.held.clear();
      this.settled();
      if (this.unreachable) this.abandon();
      this.wake?.();
    }, this.platform.settleMs);
    cooldown.unref();
    this.cooldown = cooldown;
  }

  settled() {}

  // Drops everything that would turn something on while the speaker is not answering.
  abandon() {
    for (const keys of this.waitingParts()) {
      if (this.commandsFor(keys).some(quiets)) continue;
      for (const key of keys) delete this.waiting[key];
      this.platform.log.warn(`${this.name}: not answering, so the last change was not sent.`);
    }
  }

  async woken() {
    this.cooldown?.ref();
    await new Promise((resolve) => {
      this.wake = resolve;
    });
    this.wake = undefined;
    this.cooldown?.unref();
  }

  async idle() {
    while (this.batching || this.draining) {
      await this.batching;
      await this.drained;
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.cooldown);
    this.wake?.();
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
  return name.replace(/\s*sound(?: \+| and) light( \d+)?$/i, '$1');
}

export class SoundAndLight extends Device {
  kind = 'sound_and_light';

  get room() {
    return speakerRoom(this.name);
  }

  tiles() {
    const chosen = Array.isArray(this.platform.config.tracks) ? this.platform.config.tracks : FAVORITE_SOUNDS;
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
      this.startDim(part, service);
      this.bind(service, Characteristic.On, (on) => ({ light: { on } }));
      this.bind(service, Characteristic.Brightness, (value) =>
        this.chosen('light', value, (brightness) => ({ light: { brightness } })),
      );
      this.bind(service, Characteristic.Hue, (hue) => ({ light: { hue } }));
      this.bind(service, Characteristic.Saturation, (saturation) => ({ light: { saturation } }));
    } else if (part === 'sound') {
      // Apple Home has no volume slider, so the sound is a fan and its speed is the volume.
      this.bind(service, Characteristic.Active, (active) => ({ sound: { on: active === 1 } }));
      this.bind(service, Characteristic.RotationSpeed, (value) =>
        this.chosen('sound', value, (volume) => ({ sound: { volume } })),
      );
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
      .call('get_status', { device: this.ref })
      .then((status) => {
        this.known = true;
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

  // Turning something on sends the level its tile shows, so it can't come on brighter or louder.
  plan(change) {
    let { light, sound } = change;
    if (light && light.on !== false && light.brightness === undefined && this.state.light_on !== true) {
      light = { ...light, brightness: this.levels.light };
    }
    const starts = sound?.on === true || Object.values(change.tracks ?? {}).includes(true);
    if (starts && sound?.volume === undefined && this.state.volume === 0) {
      sound = { ...sound, volume: this.levels.sound };
    }
    const state = { ...this.state, asked_track: this.asked };
    return planSpeaker(this.ref, { ...change, ...(light && { light }), ...(sound && { sound }) }, state);
  }

  take(result, tool, args) {
    this.state = result;
    // A sound that wasn't confirmed may still start, so switching it off has to stop it.
    if (tool === 'play_sound' || tool === 'stop_sound') {
      this.asked = result.confirmed === false ? args.track : undefined;
    }
  }

  settled() {
    this.asked = undefined;
  }

  show() {
    const { Characteristic } = this.hap;
    const state = this.state;
    this.set('light', Characteristic.On, state.light_on);
    this.level('light', Characteristic.Brightness, state.light_brightness, DIM);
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
    this.level('sound', Characteristic.RotationSpeed, state.volume, QUIET_VOLUME);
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
  // There is nothing to read about the light, so its tile takes changes at once.
  known = true;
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
      this.startDim(part, service);
      this.bind(service, Characteristic.On, (on) => ({ night: { on } }));
      this.bind(service, Characteristic.Brightness, (value) =>
        this.chosen('camera-light', value, (brightness) => ({ night: { brightness } })),
      );
      this.state = { on: service.getCharacteristic(Characteristic.On).value };
    }
  }

  offline(service) {
    const reading = CAMERA_READINGS.find(({ part }) => this.services.get(part) === service);
    return Boolean(reading) && (this.silent || this.readings[reading.key] === undefined);
  }

  refresh() {
    if (this.covered) return Promise.resolve();
    this.reading ??= this.platform.client
      .call('get_room', { device: this.ref })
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

  plan({ night }) {
    const level = night.on === true && night.brightness === undefined ? { brightness: this.levels['camera-light'] } : {};
    return planNightLight(this.ref, { ...night, ...level });
  }

  take(result) {
    if (!result.confirmed) return;
    this.state = { on: result.night_light_on, brightness: result.brightness };
  }

  show() {
    const { Characteristic } = this.hap;
    this.set('camera-light', Characteristic.On, this.state?.on);
    this.level('camera-light', Characteristic.Brightness, this.state?.brightness, DIM);
    this.set('temperature', Characteristic.CurrentTemperature, this.readings.temperature_c);
    this.set('humidity', Characteristic.CurrentRelativeHumidity, this.readings.humidity);
  }
}
