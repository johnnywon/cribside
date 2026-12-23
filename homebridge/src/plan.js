// Turns the values Apple Home wrote together into as few Cribside commands as possible.
// The speaker can freeze when commands pile up.

export function hsToHex(hue, saturation) {
  const s = saturation / 100;
  const channel = (n) => {
    const k = (n + hue / 60) % 6;
    return Math.round(255 * (1 - s * Math.max(0, Math.min(k, 4 - k, 1))));
  };
  return `#${[5, 3, 1].map((n) => channel(n).toString(16).padStart(2, '0')).join('')}`;
}

export function hexToHs(hex) {
  const [r, g, b] = [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  let sector = 0;
  if (delta) {
    if (max === r) sector = ((g - b) / delta + 6) % 6;
    else if (max === g) sector = (b - r) / delta + 2;
    else sector = (r - g) / delta + 4;
  }
  return [Math.round(sector * 60), max ? Math.round((delta / max) * 100) : 0];
}

const turnsOff = (light) => light.on === false || light.brightness === 0;

// Values Apple Home writes within a moment of each other belong to one request.
export function merge(into, change) {
  for (const [key, value] of Object.entries(change)) {
    into[key] = typeof value === 'object' ? { ...into[key], ...value } : value;
  }
  return into;
}

// A later request wins over one that is still waiting to be sent.
export function supersede(waiting, change) {
  const next = { ...waiting };
  if (change.clock !== undefined) next.clock = change.clock;
  for (const key of ['light', 'night']) {
    if (!change[key]) continue;
    const off = turnsOff(change[key]);
    const kept = off ? {} : { ...next[key] };
    // Anything else written about a light that is waiting to go off turns it on again.
    if (!off && kept.on === false) delete kept.on;
    if (!off && kept.brightness === 0) delete kept.brightness;
    next[key] = { ...kept, ...change[key] };
  }
  const { tracks } = change;
  // A volume of 0 means off.
  const sound = change.sound?.volume === 0 ? { on: false } : change.sound;
  if (!sound && !tracks) return next;
  const off = sound?.on === false;
  const chose = Object.values(tracks ?? {}).includes(true);
  const on = chose || sound?.on === true;
  // A volume chosen before switching off still holds.
  const earlier = waiting.volume ?? (waiting.sound?.volume || undefined);
  const older = off ? [] : Object.entries(next.tracks ?? {}).filter(([, wanted]) => !(chose && wanted) && !(on && !wanted));
  const kept = off ? {} : { ...next.sound };
  if (on) delete kept.on;
  if (on && kept.volume === 0) delete kept.volume;
  next.sound = { ...(on && earlier && { volume: earlier }), ...kept, ...sound };
  next.tracks = { ...Object.fromEntries(older), ...tracks };
  delete next.volume;
  // Around an off, the volume is set on its own.
  const apart = !on && (waiting.volume !== undefined || waiting.sound?.on === false || (earlier && next.sound.on === false));
  const level = apart ? sound?.volume || earlier : undefined;
  if (level) {
    next.volume = level;
    delete next.sound.volume;
  }
  return next;
}

export function planSpeaker(device, { light = {}, sound = {}, tracks = {}, clock, volume: level }, state = {}) {
  const commands = [];
  const settings = {};
  const wanted = Object.keys(tracks).find((name) => tracks[name]);
  const volume = sound.volume === undefined ? {} : { volume: sound.volume };

  if (sound.on === false || sound.volume === 0) commands.push(['stop_sound', { device }]);
  else if (wanted) commands.push(['play_sound', { device, track: wanted, ...volume }]);
  else if ((state.sound_playing && tracks[state.track] === false) || tracks[state.asked_track] === false) {
    commands.push(['stop_sound', { device }]);
  }
  else if (sound.on) commands.push(['play_sound', { device, ...volume }]);
  else Object.assign(settings, volume);

  if (clock !== undefined) settings.clock_on = clock;
  if (level !== undefined) settings.volume = level;
  if (Object.keys(settings).length) commands.push(['set_device', { device, ...settings }]);

  if (light.on === false || light.brightness === 0) {
    commands.push(['set_light', { device, on: false }]);
  } else if (Object.keys(light).length) {
    const args = { device, on: true };
    if (light.brightness !== undefined) args.brightness = light.brightness;
    if (light.hue !== undefined || light.saturation !== undefined) {
      const [hue, saturation] = state.light_color ? hexToHs(state.light_color) : [0, 0];
      args.color = hsToHex(light.hue ?? hue, light.saturation ?? saturation);
    }
    commands.push(['set_light', args]);
  }
  return commands;
}

export function planNightLight(device, { on, brightness }) {
  if (on === false || brightness === 0) return [['set_night_light', { device, on: false }]];
  return [['set_night_light', { device, on: true, ...(brightness !== undefined && { brightness }) }]];
}
