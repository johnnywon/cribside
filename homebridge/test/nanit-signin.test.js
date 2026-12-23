import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { save, signIn } from '../tools/nanit-signin.mjs';

const reply = (status, body) => ({ status, ok: status < 300, json: async () => body });
const answers = (...list) => async () => list.shift();

test('signs in with a texted code and returns the token', async () => {
  const sent = [];
  const replies = [reply(482, { mfa_token: 'step', phone_suffix: '00' }), reply(201, { refresh_token: 'token-1' })];
  const result = await signIn({
    ask: answers('parent@example.com', 'not-a-real-password', '123456'),
    fetch: async (url, options) => {
      sent.push([url, JSON.parse(options.body)]);
      return replies.shift();
    },
  });

  assert.deepEqual(result, { email: 'parent@example.com', token: 'token-1' });
  assert.equal(sent.length, 2);
  assert.equal(sent[1][0], 'https://api.nanit.com/login');
  assert.deepEqual(sent[1][1], {
    email: 'parent@example.com', password: 'not-a-real-password', mfa_token: 'step', mfa_code: '123456',
  });
});

test('a refused sign-in says so without repeating what Nanit sent', async () => {
  await assert.rejects(
    signIn({ ask: answers('parent@example.com', 'wrong'), fetch: async () => reply(401, { echo: 'wrong' }) }),
    { message: 'Nanit refused the sign-in (HTTP 401).' },
  );
});

test('saves the token privately and adds the cameras to Homebridge', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const read = (name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    bridge: { name: 'Test' },
    platforms: [{ platform: 'Cribside' }, { platform: 'NanitCamera', email: 'old@example.com' }],
  }));

  save(dir, { email: 'parent@example.com', token: 'token-1' });

  assert.equal(read('nanit-tokens.json')['nanit_refresh_parent@example.com'], 'token-1');
  const { bridge, platforms } = read('config.json');
  assert.equal(bridge.name, 'Test');
  assert.deepEqual(platforms.map((platform) => platform.platform), ['Cribside', 'NanitCamera']);
  assert.equal(platforms[1].streamMode, 'cloud');
  assert.equal(platforms[1].authServer, false);
  assert.equal(JSON.stringify(platforms).includes('token-1'), false);
  for (const name of ['config.json', 'nanit-tokens.json']) {
    assert.equal(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600, name);
  }
});
