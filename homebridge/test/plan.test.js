import assert from 'node:assert/strict';
import test from 'node:test';

import { hexToHs, hsToHex, planNightLight, planSpeaker, supersede } from '../src/plan.js';

const device = 'Nursery Sound + Light';
const quiet = { sound_playing: false, volume: 30, light_color: '#ffa800' };
const rain = { ...quiet, sound_playing: true, track: 'Rain' };
const plan = (changes, state = quiet) => planSpeaker(device, changes, state);

test('light settings sent together become one command', () => {
  assert.deepEqual(plan({ light: { on: true, brightness: 20, hue: 0, saturation: 100 } }), [
    ['set_light', { device, on: true, brightness: 20, color: '#ff0000' }],
  ]);
});

test('a new hue keeps the saturation the lamp already has', () => {
  assert.deepEqual(plan({ light: { hue: 120 } }), [['set_light', { device, on: true, color: '#00ff00' }]]);
});

test('turning the light off ignores the other light settings', () => {
  const off = [['set_light', { device, on: false }]];
  assert.deepEqual(plan({ light: { on: false, brightness: 40 } }), off);
  assert.deepEqual(plan({ light: { brightness: 0 } }), off);
});

test('the volume slider alone changes volume without starting sound', () => {
  assert.deepEqual(plan({ sound: { volume: 25 } }), [['set_device', { device, volume: 25 }]]);
});

test('turning sound on plays the last track, at the volume sent with it', () => {
  assert.deepEqual(plan({ sound: { on: true } }), [['play_sound', { device }]]);
  assert.deepEqual(plan({ sound: { on: true, volume: 20 } }), [['play_sound', { device, volume: 20 }]]);
});

test('turning sound off only stops it', () => {
  const stop = [['stop_sound', { device }]];
  assert.deepEqual(plan({ sound: { on: false, volume: 40 } }, rain), stop);
  assert.deepEqual(plan({ sound: { volume: 0 } }, rain), stop);
  assert.deepEqual(plan({ sound: { on: false }, tracks: { Rain: true } }, rain), stop);
});

test('a track switch plays that track, even when a scene turns the others off', () => {
  assert.deepEqual(plan({ tracks: { Waves: true, Rain: false }, sound: { volume: 20 } }, rain), [
    ['play_sound', { device, track: 'Waves', volume: 20 }],
  ]);
});

test('turning off the playing track stops it, and any other track switch does nothing', () => {
  assert.deepEqual(plan({ tracks: { Rain: false } }, rain), [['stop_sound', { device }]]);
  assert.deepEqual(plan({ tracks: { Waves: false } }, rain), []);
  assert.deepEqual(plan({ tracks: { Rain: false } }, quiet), []);
});

test('the clock and volume share one command', () => {
  assert.deepEqual(plan({ clock: false, sound: { volume: 15 } }), [
    ['set_device', { device, volume: 15, clock_on: false }],
  ]);
});

test('the camera night light', () => {
  const camera = 'Nursery camera';
  assert.deepEqual(planNightLight(camera, { on: true, brightness: 30 }), [
    ['set_night_light', { device: camera, on: true, brightness: 30 }],
  ]);
  assert.deepEqual(planNightLight(camera, { on: false, brightness: 30 }), [
    ['set_night_light', { device: camera, on: false }],
  ]);
});

test('colors convert both ways', () => {
  assert.equal(hsToHex(0, 0), '#ffffff');
  assert.equal(hsToHex(240, 100), '#0000ff');
  assert.deepEqual(hexToHs('#ff0000'), [0, 100]);
  assert.deepEqual(hexToHs('#00ff00'), [120, 100]);
});

test('a volume waiting on its own survives a sound tile being switched off', () => {
  assert.equal(supersede({ volume: 10 }, { tracks: { Rain: false } }).volume, 10);
});

test('a newer volume replaces one waiting on its own, so it is set once', () => {
  const next = supersede({ volume: 10 }, { sound: { volume: 25 } });

  assert.deepEqual([next.volume, next.sound.volume], [25, undefined]);
});

test('a volume waiting on its own goes with a sound that is switched on', () => {
  const next = supersede({ volume: 10 }, { sound: { on: true } });

  assert.deepEqual([next.volume, next.sound.volume], [undefined, 10]);
});

const stops = (next) => planSpeaker('d', { sound: next.sound }).some(([tool]) => tool === 'stop_sound');

test('a volume of 0 stays an off whatever volume was waiting', () => {
  assert.equal(stops(supersede({ sound: { on: false, volume: 40 } }, { sound: { volume: 0 } })), true);
  assert.equal(stops(supersede({ volume: 40 }, { sound: { volume: 0 } })), true);
  assert.equal(stops(supersede(supersede({}, { sound: { volume: 0 } }), { sound: { volume: 25 } })), true);
});
