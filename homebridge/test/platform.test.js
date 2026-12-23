import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { HomebridgeAPI } from '../node_modules/homebridge/dist/api.js';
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
    const type = context.part === 'light' ? api.hap.Service.Lightbulb : api.hap.Service.Switch;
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

  assert.deepEqual(home.cribside.commands(), [['set_night_light', { device: CAMERA, on: true }]]);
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
  assert.deepEqual(cribside.commands(), [['set_light', { device: SPEAKER, on: true }]]);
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
  assert.deepEqual(cribside.commands(), [['set_night_light', { device: 'Playroom camera', on: true }]]);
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
