#!/usr/bin/env node
// Signs in to Nanit for the homebridge-nanit-pro camera plugin and saves the token where it reads it.
// Usage: node nanit-signin.mjs [--storage <Homebridge folder>] [--restart <LaunchAgent label>]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';

const LOGIN = 'https://api.nanit.com/login';

export async function signIn({ ask, fetch = globalThis.fetch }) {
  const email = (await ask('Nanit email: ')).trim();
  const password = await ask('Nanit password: ', { hidden: true });
  const post = (body) =>
    fetch(LOGIN, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'nanit-api-version': '1' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  let response = await post({ email, password });
  if (response.status === 482) {
    const { mfa_token, phone_suffix } = await response.json();
    const mfa_code = (await ask(`Code sent to the phone ending ${phone_suffix ?? '??'}: `)).trim();
    response = await post({ email, password, mfa_token, mfa_code });
  }
  if (response.status === 429) throw new Error('Nanit is limiting sign-ins. Wait 5 minutes and try again.');
  if (!response.ok) throw new Error(`Nanit refused the sign-in (HTTP ${response.status}).`);
  const { refresh_token: token } = await response.json();
  if (!token) throw new Error('Nanit did not return a token.');
  return { email, token };
}

function writePrivate(file, data) {
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function readConfig(dir) {
  const file = path.join(dir, 'config.json');
  if (!fs.existsSync(file)) throw new Error(`There is no config.json in ${dir}. Create it first, or pass --storage.`);
  return { file, config: JSON.parse(fs.readFileSync(file, 'utf8')) };
}

export function save(dir, { email, token }) {
  const { file: configFile, config } = readConfig(dir);

  const tokenFile = path.join(dir, 'nanit-tokens.json');
  const tokens = fs.existsSync(tokenFile) ? JSON.parse(fs.readFileSync(tokenFile, 'utf8')) : {};
  writePrivate(tokenFile, { ...tokens, [`nanit_refresh_${email}`]: token });

  // Cloud streaming opens no ports on the network. The plugin's sign-in web page stays off.
  const platforms = config.platforms ?? [];
  const { password, ...kept } = platforms.find((platform) => platform.platform === 'NanitCamera') ?? {};
  writePrivate(configFile, {
    ...config,
    platforms: [
      ...platforms.filter((platform) => platform.platform !== 'NanitCamera'),
      {
        name: 'Nanit Cameras',
        ...kept,
        platform: 'NanitCamera',
        email,
        refreshToken: 'saved in nanit-tokens.json',
        streamMode: 'cloud',
        authServer: false,
      },
    ],
  });
}

// Checks there is somewhere to save before asking for anything.
export async function signInAndSave({ dir, ask, fetch }) {
  readConfig(dir);
  save(dir, await signIn({ ask, fetch }));
}

export function terminal({ input = process.stdin, screen = process.stdout } = {}) {
  let muted = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!muted) screen.write(chunk, encoding);
      done();
    },
  });
  // No history, so the up arrow can't bring a password back.
  const lines = readline.createInterface({ input, output, terminal: true, historySize: 0 });
  lines.on('SIGINT', () => {
    screen.write('\nCancelled.\n');
    process.exit(130);
  });
  const ask = (question, { hidden = false } = {}) =>
    new Promise((resolve) => {
      muted = false;
      lines.question(question, (answer) => {
        if (hidden) screen.write('\n');
        // Anything typed or pasted between questions stays off the screen.
        muted = true;
        resolve(answer);
      });
      // The question is already on screen, so muting now hides only what is typed.
      muted = hidden;
    });
  return { ask, close: () => lines.close() };
}

async function main() {
  if (!process.stdin.isTTY) throw new Error('Run this in a terminal.');
  const storage = process.argv.indexOf('--storage');
  const dir = storage > 0 ? process.argv[storage + 1] : path.join(os.homedir(), '.homebridge');
  const { ask, close } = terminal();
  try {
    await signInAndSave({ dir, ask });
  } finally {
    close();
  }
  const flag = process.argv.indexOf('--restart');
  if (flag > 0) {
    execFileSync('launchctl', ['kickstart', '-k', `gui/${process.getuid()}/${process.argv[flag + 1]}`]);
    console.log('Signed in. Homebridge is restarting.');
  } else {
    console.log('Signed in. Restart Homebridge.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
