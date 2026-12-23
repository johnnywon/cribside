import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { HomebridgeAPI } from '../node_modules/homebridge/dist/api.js';
import { CribsidePlatform } from '../src/platform.js';

const SPEAKER = 'Nursery Sound + Light';
const CAMERA = 'Nursery camera';
// Apple Home does not accept a plus sign in a name.
const TILE = 'Nursery Sound and Light';
const log = Object.assign(() => {}, { info() {}, warn() {}, error() {}, debug() {} });

function fakeCribside(answers = {}) {
  const cribside = {
    calls: [],
    state: {
      device: SPEAKER, sound_playing: false, volume: 30, light_on: false, light_brightness: 0,
      light_color: '#ffa800', clock_on: true, temperature_c: 23.5, humidity: 36,
      available_tracks: ['Rain', 'Waves'],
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
      return this.calls.filter(([tool]) => !['list_devices', 'get_status'].includes(tool));
    },
  };
  return cribside;
}

async function launch(t, { cribside = fakeCribside(), cached = [], config = {} } = {}) {
  const api = new HomebridgeAPI();
  const added = [];
  const removed = [];
  api.on('registerPlatformAccessories', (list) => added.push(...list));
  api.on('unregisterPlatformAccessories', (list) => removed.push(...list));
  const platform = new CribsidePlatform(log, { platform: 'Cribside', ...config }, api, {
    client: cribside, batchMs: 20, settleMs: 60,
  });
  for (const accessory of cached) platform.configureAccessory(accessory);
  api.signalFinished();
  await platform.ready;
  t.after(() => api.signalShutdown());

  const { Service, Characteristic } = api.hap;
  const find = (name) => [...added, ...cached].find((accessory) => accessory.displayName === name);
  const light = () => find(TILE).getService(Service.Lightbulb);
  const sound = () => find(TILE).getService(Service.Fanv2);
  const track = (name) => find(TILE).getServiceById(Service.Switch, `track:${name}`);
  const nightLight = () => find('Nursery night light').getService(Service.Lightbulb);
  return { api, platform, cribside, added, removed, find, light, sound, track, nightLight, Service, Characteristic };
}

const set = (service, characteristic, value) => service.getCharacteristic(characteristic).handleSetRequest(value);
const value = (service, characteristic) => service.getCharacteristic(characteristic).value;

test('adds the speaker and night light without sending any command', async (t) => {
  const home = await launch(t);

  assert.deepEqual(home.added.map((accessory) => accessory.displayName), [TILE, 'Nursery night light']);
  assert.ok(home.light() && home.sound() && home.track('Rain') && home.track('Waves'));
  assert.ok(home.find(TILE).getServiceById(home.Service.Switch, 'clock'));
  assert.equal(value(home.find(TILE).getService(home.Service.TemperatureSensor), home.Characteristic.CurrentTemperature), 23.5);
  assert.equal(value(home.sound(), home.Characteristic.RotationSpeed), 30);
  assert.deepEqual(home.cribside.commands(), []);
});

test('light settings written together reach Cribside as one command', async (t) => {
  const home = await launch(t);

  await set(home.light(), home.Characteristic.On, true);
  await set(home.light(), home.Characteristic.Brightness, 20);
  await home.platform.idle();

  assert.deepEqual(home.cribside.commands(), [['set_light', { device: SPEAKER, on: true, brightness: 20 }]]);
});

test('a track switch plays the track and the other tiles follow', async (t) => {
  const home = await launch(t);

  await set(home.track('Rain'), home.Characteristic.On, true);
  await home.platform.idle();

  assert.deepEqual(home.cribside.commands(), [['play_sound', { device: SPEAKER, track: 'Rain' }]]);
  assert.equal(value(home.track('Waves'), home.Characteristic.On), false);
  assert.equal(value(home.sound(), home.Characteristic.Active), 1);
});

test('only the configured tracks get switches', async (t) => {
  const home = await launch(t, { config: { tracks: ['Waves'] } });

  assert.ok(home.track('Waves'));
  assert.equal(home.track('Rain'), undefined);
});

test('an unconfirmed command is not sent again while the speaker settles', async (t) => {
  const cribside = fakeCribside({ play_sound: (self) => ({ confirmed: false, ...self.state }) });
  const home = await launch(t, { cribside });

  await set(home.track('Rain'), home.Characteristic.On, true);
  await home.platform.idle();
  await set(home.track('Rain'), home.Characteristic.On, true);
  await home.platform.idle();
  assert.equal(cribside.commands().length, 1);
  assert.equal(value(home.track('Rain'), home.Characteristic.On), false);

  const reads = cribside.calls.filter(([tool]) => tool === 'get_status').length;
  await sleep(150);
  assert.equal(cribside.calls.filter(([tool]) => tool === 'get_status').length, reads + 1);
});

test('a refused command puts the tile back', async (t) => {
  const cribside = fakeCribside({ play_sound: () => Promise.reject(new Error('offline')) });
  const home = await launch(t, { cribside });

  await set(home.track('Rain'), home.Characteristic.On, true);
  await home.platform.idle();

  assert.equal(value(home.track('Rain'), home.Characteristic.On), false);
});

test('tiles follow changes made outside Apple Home', async (t) => {
  const home = await launch(t);
  Object.assign(home.cribside.state, {
    sound_playing: true, track: 'Waves', volume: 12, light_on: true, light_brightness: 40, light_color: '#0000ff',
  });

  await home.platform.refresh();

  assert.equal(value(home.track('Waves'), home.Characteristic.On), true);
  assert.equal(value(home.sound(), home.Characteristic.RotationSpeed), 12);
  assert.equal(value(home.light(), home.Characteristic.On), true);
  assert.equal(value(home.light(), home.Characteristic.Brightness), 40);
  assert.equal(value(home.light(), home.Characteristic.Hue), 240);
});

test('shows no response when Cribside cannot be reached', async (t) => {
  const home = await launch(t);
  home.cribside.call = () => Promise.reject(new Error('Cribside is not reachable.'));

  await home.platform.refresh();

  await assert.rejects(home.light().getCharacteristic(home.Characteristic.On).handleGetRequest());
});

test('the night light switch reaches the camera', async (t) => {
  const home = await launch(t);

  await set(home.nightLight(), home.Characteristic.On, true);
  await home.platform.idle();

  assert.deepEqual(home.cribside.commands(), [['set_night_light', { device: CAMERA, on: true }]]);
});

test('removes accessories for devices that are gone', async (t) => {
  const api = new HomebridgeAPI();
  const old = new api.platformAccessory('Old speaker', api.hap.uuid.generate('cribside:sound_and_light:Old speaker'));

  const home = await launch(t, { cached: [old] });

  assert.deepEqual(home.removed.map((accessory) => accessory.displayName), ['Old speaker']);
});

test('keeps the speaker tile when Cribside lists no speaker for a moment', async (t) => {
  const api = new HomebridgeAPI();
  const cached = new api.platformAccessory(TILE, api.hap.uuid.generate(`cribside:sound_and_light:${SPEAKER}`));
  cached.context = { kind: 'sound_and_light', device: SPEAKER };
  const cribside = fakeCribside({ list_devices: () => ({ devices: [{ name: CAMERA, type: 'camera' }] }) });

  const home = await launch(t, { cribside, cached: [cached] });

  assert.deepEqual(home.removed, []);
  await set(home.light(), home.Characteristic.On, true);
  await home.platform.idle();
  assert.deepEqual(cribside.commands(), [['set_light', { device: SPEAKER, on: true }]]);
});

test('a light that is off shows a dim level, so turning it on is never full brightness', async (t) => {
  const home = await launch(t);

  assert.equal(value(home.light(), home.Characteristic.Brightness), 30);
  assert.equal(value(home.nightLight(), home.Characteristic.Brightness), 30);
});
