import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { HomebridgeAPI } from '../node_modules/homebridge/dist/api.js';
import { speakerRoom } from '../src/devices.js';
import { CribsidePlatform } from '../src/platform.js';

const SPEAKER = 'Nursery Sound + Light';
const CAMERA = 'Nursery camera';
const log = Object.assign(() => {}, { info() {}, warn() {}, error() {}, debug() {} });

function fakeCribside(answers = {}) {
  return {
    calls: [],
    state: {
      device: SPEAKER, sound_playing: false, volume: 30, light_on: false, light_brightness: 0,
      light_color: '#ffa800', clock_on: true, temperature_c: 23.5, humidity: 36,
      available_tracks: ['Waves', 'Birds', 'Rain'],
    },
    async call(tool, args = {}) {
      this.calls.push([tool, args]);
      if (answers[tool]) return answers[tool](this, args);
      if (tool === 'list_devices') {
        return { devices: [{ name: SPEAKER, type: 'sound_and_light' }, { name: CAMERA, type: 'camera' }] };
      }
      if (tool === 'play_sound') Object.assign(this.state, { sound_playing: true, track: args.track ?? 'Rain' });
      return { confirmed: true, ...this.state };
    },
    commands() {
      return this.calls.filter(([tool]) => !['list_devices', 'get_status', 'get_room'].includes(tool));
    },
  };
}

async function launch(t, { cribside = fakeCribside(), cached = [], config = {} } = {}) {
  const api = new HomebridgeAPI();
  const added = [];
  const removed = [];
  api.on('registerPlatformAccessories', (list) => added.push(...list));
  api.on('unregisterPlatformAccessories', (list) => removed.push(...list));
  const platform = new CribsidePlatform(log, { platform: 'Cribside', ...config }, api, {
    client: cribside, batchMs: 20, settleMs: 60, retryMs: 30,
  });
  const old = cached.map((make) => make(api));
  for (const accessory of old) platform.configureAccessory(accessory);
  api.signalFinished();
  await platform.ready;
  t.after(() => api.signalShutdown());

  const { Service, Characteristic } = api.hap;
  const find = (name) => [...added, ...old].find((accessory) => accessory.displayName === name);
  const tile = (name) => find(name)?.services.find((service) => service.UUID !== Service.AccessoryInformation.UUID);
  return { api, platform, cribside, added, removed, find, tile, Service, Characteristic };
}

const saved = (name, context) => (api) => {
  const accessory = new api.platformAccessory(name, api.hap.uuid.generate(`saved:${name}`));
  if (context) accessory.context = context;
  if (context?.part) {
    const type = context.part.endsWith('light') ? api.hap.Service.Lightbulb : api.hap.Service.Switch;
    accessory.addService(type, name);
  }
  return accessory;
};
const set = (service, characteristic, value) => service.getCharacteristic(characteristic).handleSetRequest(value);
const value = (service, characteristic) => service.getCharacteristic(characteristic).value;
const names = (list) => list.map((accessory) => accessory.displayName);

test('gives every control its own named tile and sends no command', async (t) => {
  const home = await launch(t);

  assert.deepEqual(names(home.added), [
    'Nursery Light', 'Nursery Sound', 'Nursery Rain', 'Nursery Waves',
    'Nursery Temperature', 'Nursery Humidity', 'Nursery Camera Light',
  ]);
  for (const accessory of home.added) assert.equal(accessory.services.length, 2, accessory.displayName);
  assert.equal(value(home.tile('Nursery Temperature'), home.Characteristic.CurrentTemperature), 23.5);
  assert.equal(value(home.tile('Nursery Sound'), home.Characteristic.RotationSpeed), 30);
  assert.deepEqual(home.cribside.commands(), []);
});

test('adds a clock tile only when asked', async (t) => {
  const home = await launch(t, { config: { clock: true } });

  assert.ok(home.find('Nursery Clock'));
});

test('gives tiles only to the configured sounds, in that order', async (t) => {
  const home = await launch(t, { config: { tracks: ['Birds', 'Rain', 'Missing'] } });

  assert.deepEqual(names(home.added).slice(2, 4), ['Nursery Birds', 'Nursery Rain']);
  assert.equal(home.find('Nursery Waves'), undefined);
});

test('a scene that touches several tiles sends one command', async (t) => {
  const home = await launch(t);

  await set(home.tile('Nursery Sound'), home.Characteristic.RotationSpeed, 20);
  await set(home.tile('Nursery Waves'), home.Characteristic.On, true);
  await home.platform.idle();

  assert.deepEqual(home.cribside.commands(), [['play_sound', { device: SPEAKER, track: 'Waves', volume: 20 }]]);
  assert.equal(value(home.tile('Nursery Rain'), home.Characteristic.On), false);
  assert.equal(value(home.tile('Nursery Sound'), home.Characteristic.Active), 1);
});

test('light settings written together reach Cribside as one command', async (t) => {
  const home = await launch(t);

  await set(home.tile('Nursery Light'), home.Characteristic.On, true);
  await set(home.tile('Nursery Light'), home.Characteristic.Brightness, 20);
  await home.platform.idle();

  assert.deepEqual(home.cribside.commands(), [['set_light', { device: SPEAKER, on: true, brightness: 20 }]]);
});

test('the camera light tile reaches the camera', async (t) => {
  const home = await launch(t);

  await set(home.tile('Nursery Camera Light'), home.Characteristic.On, true);
  await home.platform.idle();

  assert.deepEqual(home.cribside.commands(), [['set_night_light', { device: CAMERA, on: true, brightness: 30 }]]);
});

test('a light that is off shows a dim level, so turning it on is never full brightness', async (t) => {
  const home = await launch(t);

  assert.equal(value(home.tile('Nursery Light'), home.Characteristic.Brightness), 30);
  assert.equal(value(home.tile('Nursery Camera Light'), home.Characteristic.Brightness), 30);
});

test('an unconfirmed command is not sent again while the speaker settles', async (t) => {
  const cribside = fakeCribside({ play_sound: (self) => ({ confirmed: false, ...self.state }) });
  const home = await launch(t, { cribside });
  const rain = home.tile('Nursery Rain');

  await set(rain, home.Characteristic.On, true);
  await home.platform.idle();
  await set(rain, home.Characteristic.On, true);
  await home.platform.idle();
  assert.equal(cribside.commands().length, 1);
  assert.equal(value(rain, home.Characteristic.On), false);

  const reads = cribside.calls.filter(([tool]) => tool === 'get_status').length;
  await sleep(150);
  assert.equal(cribside.calls.filter(([tool]) => tool === 'get_status').length, reads + 1);
});

test('a refused command puts the tile back', async (t) => {
  const cribside = fakeCribside({ play_sound: () => Promise.reject(new Error('offline')) });
  const home = await launch(t, { cribside });

  await set(home.tile('Nursery Rain'), home.Characteristic.On, true);
  await home.platform.idle();

  assert.equal(value(home.tile('Nursery Rain'), home.Characteristic.On), false);
});

test('tiles follow changes made outside Apple Home', async (t) => {
  const home = await launch(t);
  Object.assign(home.cribside.state, {
    sound_playing: true, track: 'Waves', volume: 12, light_on: true, light_brightness: 40, light_color: '#0000ff',
  });

  await home.platform.refresh();

  assert.equal(value(home.tile('Nursery Waves'), home.Characteristic.On), true);
  assert.equal(value(home.tile('Nursery Sound'), home.Characteristic.RotationSpeed), 12);
  assert.equal(value(home.tile('Nursery Light'), home.Characteristic.On), true);
  assert.equal(value(home.tile('Nursery Light'), home.Characteristic.Brightness), 40);
  assert.equal(value(home.tile('Nursery Light'), home.Characteristic.Hue), 240);
});

test('shows no response when Cribside cannot be reached', async (t) => {
  const home = await launch(t);
  home.cribside.call = () => Promise.reject(new Error('Cribside is not reachable.'));

  await home.platform.refresh();

  await assert.rejects(home.tile('Nursery Light').getCharacteristic(home.Characteristic.On).handleGetRequest());
});

test('replaces the old grouped tile and removes devices that are gone', async (t) => {
  const home = await launch(t, {
    cached: [
      saved('Nursery Sound and Light', { kind: 'sound_and_light', device: SPEAKER }),
      saved('Old Light', { kind: 'sound_and_light', device: 'Old Sound + Light', part: 'light' }),
    ],
  });

  assert.deepEqual(names(home.removed).sort(), ['Nursery Sound and Light', 'Old Light']);
  assert.ok(home.find('Nursery Light'));
});

test('keeps speaker tiles when Cribside lists no speaker for a moment', async (t) => {
  const cribside = fakeCribside({ list_devices: () => ({ devices: [{ name: CAMERA, type: 'camera' }] }) });
  const context = { kind: 'sound_and_light', device: SPEAKER, part: 'light' };
  const home = await launch(t, { cribside, cached: [saved('Nursery Light', context)] });

  assert.deepEqual(home.removed, []);
  await set(home.tile('Nursery Light'), home.Characteristic.On, true);
  await home.platform.idle();
  assert.deepEqual(cribside.commands(), [['set_light', { device: SPEAKER, on: true, brightness: 30 }]]);
});

test('keeps sound tiles when the speaker cannot be read at startup', async (t) => {
  const cribside = fakeCribside({ get_status: () => Promise.reject(new Error('offline')) });
  const context = { kind: 'sound_and_light', device: SPEAKER, part: 'track:Rain' };
  const home = await launch(t, { cribside, cached: [saved('Nursery Rain', context)] });

  assert.deepEqual(home.removed, []);
});

test('looks again soon when Cribside is not up yet', async (t) => {
  let tries = 0;
  const cribside = fakeCribside({
    list_devices: () => {
      tries += 1;
      if (tries === 1) return Promise.reject(new Error('Cribside is not reachable.'));
      return { devices: [{ name: SPEAKER, type: 'sound_and_light' }] };
    },
  });
  const home = await launch(t, { cribside });
  assert.equal(home.find('Nursery Light'), undefined);

  await sleep(150);

  assert.ok(home.find('Nursery Light'));
});

const twoRooms = (get_room) => fakeCribside({
  list_devices: () => ({ devices: [
    { name: SPEAKER, type: 'sound_and_light' },
    { name: CAMERA, type: 'camera' },
    { name: 'Playroom camera', type: 'camera' },
  ] }),
  get_room,
});

test('a room without a speaker gets its readings from the camera', async (t) => {
  const cribside = twoRooms(() => ({ temperature_c: 21.5, humidity: 47 }));
  const home = await launch(t, { cribside });

  assert.equal(value(home.tile('Playroom Temperature'), home.Characteristic.CurrentTemperature), 21.5);
  assert.equal(value(home.tile('Playroom Humidity'), home.Characteristic.CurrentRelativeHumidity), 47);
  assert.deepEqual(cribside.calls.filter(([tool]) => tool === 'get_room'), [['get_room', { device: 'Playroom camera' }]]);
});

test('adds no reading tiles until the camera has reported one', async (t) => {
  const cribside = twoRooms(() => Promise.reject(new Error('camera busy')));
  const home = await launch(t, { cribside });

  assert.equal(home.find('Playroom Temperature'), undefined);
  await set(home.tile('Playroom Camera Light'), home.Characteristic.On, true);
  await home.platform.idle();
  assert.deepEqual(cribside.commands(), [['set_night_light', { device: 'Playroom camera', on: true, brightness: 30 }]]);
});

test('reading tiles show no response when the camera stops answering', async (t) => {
  let fail = false;
  const cribside = twoRooms(() => (fail ? Promise.reject(new Error('camera gone')) : { temperature_c: 20, humidity: 40 }));
  const home = await launch(t, { cribside });

  fail = true;
  await home.platform.refresh();

  const temperature = home.tile('Playroom Temperature').getCharacteristic(home.Characteristic.CurrentTemperature);
  await assert.rejects(temperature.handleGetRequest());
  assert.equal(await home.tile('Playroom Camera Light').getCharacteristic(home.Characteristic.On).handleGetRequest(), false);
});

const sent = (cribside, tool) => cribside.commands().filter(([name]) => name === tool).map(([, args]) => args);
const reads = (cribside) => cribside.calls.filter(([tool]) => tool === 'get_status').length;
const get = (service, characteristic) => service.getCharacteristic(characteristic).handleGetRequest();
const unconfirmed = (self) => ({ confirmed: false, ...self.state });
const notSent = () => Promise.reject(Object.assign(new Error('Cribside is not reachable.'), { notSent: true }));

test('a command that never left this machine can be asked again at once', async (t) => {
  let down = true;
  const cribside = fakeCribside({ stop_sound: (self) => (down ? notSent() : { confirmed: true, ...self.state }) });
  const home = await launch(t, { cribside });
  const sound = home.tile('Nursery Sound');

  await set(sound, home.Characteristic.Active, 0);
  await home.platform.idle();
  down = false;
  await set(sound, home.Characteristic.Active, 0);
  await home.platform.idle();

  assert.equal(sent(cribside, 'stop_sound').length, 2);
});

test('after an unconfirmed command, turning on waits for the speaker to settle and be read', async (t) => {
  const cribside = fakeCribside({ set_light: unconfirmed });
  const home = await launch(t, { cribside });

  await set(home.tile('Nursery Light'), home.Characteristic.On, false);
  await home.platform.idle();
  const before = reads(cribside);
  const started = Date.now();
  await set(home.tile('Nursery Rain'), home.Characteristic.On, true);
  await home.platform.idle();

  assert.ok(Date.now() - started >= 40, 'sent before the speaker settled');
  assert.ok(reads(cribside) > before);
  assert.equal(sent(cribside, 'play_sound').length, 1);
});

test('turning something off does not wait for the speaker to settle', async (t) => {
  const cribside = fakeCribside({ play_sound: unconfirmed });
  const home = await launch(t, { cribside });

  await set(home.tile('Nursery Rain'), home.Characteristic.On, true);
  await home.platform.idle();
  const started = Date.now();
  await set(home.tile('Nursery Sound'), home.Characteristic.Active, 0);
  await home.platform.idle();

  assert.ok(Date.now() - started < 55);
  assert.equal(sent(cribside, 'stop_sound').length, 1);
});

test('off replaces an on that has not been sent yet', async (t) => {
  const cribside = fakeCribside({ set_light: unconfirmed });
  const home = await launch(t, { cribside });

  await set(home.tile('Nursery Light'), home.Characteristic.On, false);
  await home.platform.idle();
  await set(home.tile('Nursery Rain'), home.Characteristic.On, true);
  await sleep(30);
  await set(home.tile('Nursery Sound'), home.Characteristic.Active, 0);
  await home.platform.idle();
  await sleep(120);

  assert.equal(sent(cribside, 'play_sound').length, 0);
  assert.equal(sent(cribside, 'stop_sound').length, 1);
});

test('changes made while a command is on its way are combined into one', async (t) => {
  const cribside = fakeCribside({
    set_light: async (self) => {
      await sleep(80);
      return { confirmed: true, ...self.state, light_on: true, light_brightness: 10 };
    },
  });
  const home = await launch(t, { cribside });
  const light = home.tile('Nursery Light');

  for (const level of [10, 20, 30, 40, 50]) {
    await set(light, home.Characteristic.Brightness, level);
    await sleep(25);
  }
  await home.platform.idle();

  const levels = sent(cribside, 'set_light').map((args) => args.brightness);
  assert.ok(levels.length <= 3, `sent ${levels}`);
  assert.equal(levels.at(-1), 50);
});

test('cached tiles show no response and refuse changes until Cribside answers', async (t) => {
  const cribside = fakeCribside({ list_devices: () => Promise.reject(new Error('Cribside is not reachable.')) });
  const context = { kind: 'sound_and_light', device: SPEAKER, part: 'light' };
  const home = await launch(t, { cribside, cached: [saved('Nursery Light', context)] });
  const light = home.tile('Nursery Light');

  await assert.rejects(get(light, home.Characteristic.On));
  await assert.rejects(set(light, home.Characteristic.On, false));
  assert.deepEqual(cribside.commands(), []);
});

test('speaker tiles refuse changes until the speaker has been read once', async (t) => {
  const cribside = fakeCribside({ get_status: () => Promise.reject(new Error('offline')) });
  const home = await launch(t, { cribside });

  await assert.rejects(set(home.tile('Nursery Light'), home.Characteristic.On, true));
  assert.deepEqual(cribside.commands(), []);
});

test('a light set to 0 shows its last level again, so the next tap is not full brightness', async (t) => {
  const cribside = fakeCribside({
    set_light: (self, args) => ({ confirmed: true, ...self.state, light_on: args.on, light_brightness: args.brightness ?? 0 }),
  });
  const home = await launch(t, { cribside });
  const light = home.tile('Nursery Light');
  const camera = home.tile('Nursery Camera Light');

  await set(light, home.Characteristic.Brightness, 40);
  await home.platform.idle();
  await set(light, home.Characteristic.Brightness, 0);
  await set(camera, home.Characteristic.Brightness, 0);
  await home.platform.idle();

  assert.equal(value(light, home.Characteristic.Brightness), 40);
  assert.equal(value(camera, home.Characteristic.Brightness), 30);
});

test('a sound tile never shows volume 0, and turning it on is not silent or loud', async (t) => {
  const cribside = fakeCribside();
  cribside.state.volume = 0;
  const home = await launch(t, { cribside });
  const sound = home.tile('Nursery Sound');

  assert.equal(value(sound, home.Characteristic.RotationSpeed), 10);
  await set(sound, home.Characteristic.Active, 1);
  await home.platform.idle();
  assert.deepEqual(sent(cribside, 'play_sound'), [{ device: SPEAKER, volume: 10 }]);
});

test('a volume with a fraction is rounded', async (t) => {
  const home = await launch(t);

  await set(home.tile('Nursery Sound'), home.Characteristic.RotationSpeed, 33.4);
  await home.platform.idle();

  assert.deepEqual(sent(home.cribside, 'set_device'), [{ device: SPEAKER, volume: 33 }]);
});

test('switching a sound off stops it when it was started somewhere else', async (t) => {
  const home = await launch(t);
  Object.assign(home.cribside.state, { sound_playing: true, track: 'Rain' });

  await set(home.tile('Nursery Rain'), home.Characteristic.On, false);
  await home.platform.idle();

  assert.equal(sent(home.cribside, 'stop_sound').length, 1);
});

test('switching a sound off stops it while the speaker has not confirmed starting it', async (t) => {
  const cribside = fakeCribside({ play_sound: unconfirmed });
  const home = await launch(t, { cribside });

  await set(home.tile('Nursery Rain'), home.Characteristic.On, true);
  await home.platform.idle();
  await set(home.tile('Nursery Rain'), home.Characteristic.On, false);
  await home.platform.idle();

  assert.equal(sent(cribside, 'stop_sound').length, 1);
});

test('a successful command clears No Response', async (t) => {
  const home = await launch(t);
  const answer = home.cribside.call;
  home.cribside.call = () => Promise.reject(new Error('gone'));
  await home.platform.refresh();
  home.cribside.call = answer;

  await set(home.tile('Nursery Light'), home.Characteristic.On, false);
  await home.platform.idle();

  await get(home.tile('Nursery Light'), home.Characteristic.On);
});

test('camera readings that stop arriving show no response', async (t) => {
  let empty = false;
  const cribside = twoRooms(() => (empty ? {} : { temperature_c: 20, humidity: 40 }));
  const home = await launch(t, { cribside });

  empty = true;
  await home.platform.refresh();

  await assert.rejects(get(home.tile('Playroom Temperature'), home.Characteristic.CurrentTemperature));
  await assert.rejects(get(home.tile('Playroom Humidity'), home.Characteristic.CurrentRelativeHumidity));
});

test('a missing device type gets one device, however many tiles it had', async (t) => {
  const cribside = fakeCribside({ list_devices: () => ({ devices: [{ name: CAMERA, type: 'camera' }] }) });
  const context = (part) => ({ kind: 'sound_and_light', device: SPEAKER, part });
  const home = await launch(t, {
    cribside,
    cached: ['light', 'track:Rain', 'track:Waves'].map((part) => saved(`Nursery ${part}`, context(part))),
  });

  assert.equal(reads(cribside), 1);
  const registered = names(home.added);
  assert.equal(new Set(registered).size, registered.length, `added twice: ${registered}`);
});

const listed = (devices, extra = {}) => fakeCribside({ list_devices: () => ({ devices, ...extra }) });
const speaker = (name, id) => ({ name, type: 'sound_and_light', id });

test('tiles stay when Cribside reports the same speaker under another name', async (t) => {
  const cribside = listed([speaker('Kid Sound + Light', 'aaa111')]);
  const context = { kind: 'sound_and_light', device: SPEAKER, part: 'light', id: 'aaa111' };
  const home = await launch(t, { cribside, cached: [saved('Nursery Light', context)] });

  assert.deepEqual(home.removed, []);
  assert.equal(home.find('Kid Light'), undefined);
  await set(home.tile('Nursery Light'), home.Characteristic.On, true);
  await home.platform.idle();
  assert.equal(sent(cribside, 'set_light')[0].device, 'aaa111');
});

test('tiles made before devices had ids are kept and learn theirs', async (t) => {
  const cribside = listed([speaker(SPEAKER, 'aaa111')]);
  const context = { kind: 'sound_and_light', device: SPEAKER, part: 'light' };
  const home = await launch(t, { cribside, cached: [saved('Nursery Light', context)] });

  assert.deepEqual(home.removed, []);
  assert.equal(home.find('Nursery Light').context.id, 'aaa111');
});

test('a partial device list removes nothing', async (t) => {
  const cribside = listed([speaker('Other Sound + Light', 'bbb222')], { partial: true });
  const context = { kind: 'sound_and_light', device: SPEAKER, part: 'light', id: 'aaa111' };
  const home = await launch(t, { cribside, cached: [saved('Nursery Light', context)] });

  assert.deepEqual(home.removed, []);
});

test('bad settings fall back to the defaults', async (t) => {
  const home = await launch(t, { config: { pollSeconds: '2m', tracks: 'Rain' } });

  assert.equal(home.platform.pollMs, 120_000);
  assert.ok(home.find('Nursery Waves'));
});

test('a numbered speaker keeps a tidy room name', () => {
  assert.equal(speakerRoom('Nursery Sound + Light 2'), 'Nursery 2');
});

test('the first tap on a camera light after a restart sends the level its tile shows', async (t) => {
  const context = { kind: 'camera', device: CAMERA, part: 'camera-light' };
  const home = await launch(t, { cached: [saved('Nursery Camera Light', context)] });

  await set(home.tile('Nursery Camera Light'), home.Characteristic.On, true);
  await home.platform.idle();

  assert.deepEqual(sent(home.cribside, 'set_night_light'), [{ device: CAMERA, on: true, brightness: 30 }]);
});

test('a waiting change is dropped when the speaker still does not answer', async (t) => {
  let silent = false;
  const cribside = fakeCribside({
    set_light: (self) => {
      silent = true;
      return { confirmed: false, ...self.state };
    },
    get_status: (self) => (silent ? Promise.reject(new Error('offline')) : { confirmed: true, ...self.state }),
  });
  const home = await launch(t, { cribside });

  await set(home.tile('Nursery Light'), home.Characteristic.On, false);
  await home.platform.idle();
  await set(home.tile('Nursery Rain'), home.Characteristic.On, true);
  await home.platform.idle();

  assert.equal(sent(cribside, 'play_sound').length, 0);
});

// A command that stays on its way until release() is called, so later changes have to wait.
function slow(tool) {
  const gate = {};
  gate.cribside = fakeCribside({
    [tool]: (self) => new Promise((resolve) => {
      gate.release = () => resolve({ confirmed: true, ...self.state });
    }),
  });
  return gate;
}
const written = async (...args) => {
  await set(...args);
  await sleep(40);
};

test('a change refused before the speaker was read is not used later', async (t) => {
  let up = false;
  const cribside = fakeCribside({
    get_status: (self) => (up ? { confirmed: true, ...self.state } : Promise.reject(new Error('offline'))),
  });
  const home = await launch(t, { cribside });
  const light = home.tile('Nursery Light');

  await assert.rejects(set(light, home.Characteristic.Brightness, 100));
  up = true;
  await home.platform.refresh();
  await set(light, home.Characteristic.On, true);
  await home.platform.idle();

  assert.deepEqual(sent(cribside, 'set_light'), [{ device: SPEAKER, on: true, brightness: 30 }]);
});

test('a volume chosen just before switching off is still set', async (t) => {
  const gate = slow('set_light');
  Object.assign(gate.cribside.state, { sound_playing: true, track: 'Rain', volume: 50 });
  const home = await launch(t, { cribside: gate.cribside });
  const sound = home.tile('Nursery Sound');

  await written(home.tile('Nursery Light'), home.Characteristic.On, false);
  await written(sound, home.Characteristic.RotationSpeed, 10);
  await written(sound, home.Characteristic.Active, 0);
  gate.release();
  await home.platform.idle();

  assert.deepEqual(gate.cribside.commands().slice(1), [
    ['stop_sound', { device: SPEAKER }],
    ['set_device', { device: SPEAKER, volume: 10 }],
  ]);
});

test('switching the sound on cancels a sound that is waiting to be switched off', async (t) => {
  const gate = slow('set_light');
  Object.assign(gate.cribside.state, { sound_playing: true, track: 'Rain' });
  const home = await launch(t, { cribside: gate.cribside });

  await written(home.tile('Nursery Light'), home.Characteristic.On, false);
  await written(home.tile('Nursery Rain'), home.Characteristic.On, false);
  await written(home.tile('Nursery Sound'), home.Characteristic.Active, 1);
  gate.release();
  await home.platform.idle();

  assert.deepEqual(sent(gate.cribside, 'stop_sound'), []);
  assert.equal(sent(gate.cribside, 'play_sound').length, 1);
});

test('a brightness set after a waiting off turns the light on', async (t) => {
  const gate = slow('stop_sound');
  const home = await launch(t, { cribside: gate.cribside });
  const light = home.tile('Nursery Light');

  await written(home.tile('Nursery Sound'), home.Characteristic.Active, 0);
  await written(light, home.Characteristic.On, false);
  await written(light, home.Characteristic.Brightness, 50);
  gate.release();
  await home.platform.idle();

  assert.deepEqual(sent(gate.cribside, 'set_light'), [{ device: SPEAKER, on: true, brightness: 50 }]);
});

test('an off written before the waiting change goes out replaces it', async (t) => {
  const gate = slow('set_light');
  const home = await launch(t, { cribside: gate.cribside });

  await written(home.tile('Nursery Light'), home.Characteristic.On, false);
  await written(home.tile('Nursery Rain'), home.Characteristic.On, true);
  await set(home.tile('Nursery Sound'), home.Characteristic.Active, 0);
  gate.release();
  await home.platform.idle();

  assert.deepEqual(sent(gate.cribside, 'play_sound'), []);
  assert.equal(sent(gate.cribside, 'stop_sound').length, 1);
});

test('older tiles are left alone until the full device list can match them', async (t) => {
  let partial = true;
  const cribside = fakeCribside({
    list_devices: () => (partial
      ? { devices: [speaker('Kid Sound + Light', 'aaa111')], partial: true }
      : { devices: [speaker(SPEAKER, 'aaa111')] }),
  });
  const context = { kind: 'sound_and_light', device: SPEAKER, part: 'light' };
  const home = await launch(t, { cribside, cached: [saved('Nursery Light', context)] });
  assert.deepEqual([names(home.added), names(home.removed)], [[], []]);

  partial = false;
  await sleep(150);

  assert.equal(home.find('Kid Light'), undefined);
  assert.equal(home.find('Nursery Light').context.id, 'aaa111');
});
