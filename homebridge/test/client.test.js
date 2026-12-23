import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { createClient } from '../src/client.js';

// Answers the way Cribside's MCP server does: a session per caller, replies as server-sent events.
async function fakeCribside(t, toolResult, { notified = 202 } = {}) {
  const seen = [];
  const server = http.createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const message = text ? JSON.parse(text) : null;
    seen.push({ method: request.method, session: request.headers['mcp-session-id'], message });
    if (request.method === 'DELETE') return response.writeHead(200).end();
    if (message.id === undefined) return response.writeHead(notified).end();
    const result = message.method === 'initialize' ? { protocolVersion: '2025-06-18' } : toolResult;
    response.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'abc' });
    response.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n\n`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, seen };
}

test('calls a tool inside a session and closes the session', async (t) => {
  const cribside = await fakeCribside(t, { structuredContent: { volume: 20 } });

  const result = await createClient(cribside.url).call('get_status', { device: 'Nursery' });

  assert.deepEqual(result, { volume: 20 });
  assert.deepEqual(
    cribside.seen.map((entry) => [entry.method, entry.message?.method, entry.session]),
    [
      ['POST', 'initialize', undefined],
      ['POST', 'notifications/initialized', 'abc'],
      ['POST', 'tools/call', 'abc'],
      ['DELETE', undefined, 'abc'],
    ],
  );
  assert.deepEqual(cribside.seen[2].message.params, { name: 'get_status', arguments: { device: 'Nursery' } });
});

test('passes on the reason when Cribside refuses', async (t) => {
  const cribside = await fakeCribside(t, {
    isError: true,
    content: [{ type: 'text', text: 'Error executing tool play_sound: The speaker is offline.' }],
  });

  await assert.rejects(createClient(cribside.url).call('play_sound'), /^Error: The speaker is offline\.$/);
});

test('says when Cribside is not running', async () => {
  await assert.rejects(createClient('http://127.0.0.1:1/mcp').call('list_devices'), /Cribside is not reachable/);
});

test('marks a failure that happened before the command was sent', async () => {
  await assert.rejects(createClient('http://127.0.0.1:1/mcp').call('stop_sound'), (error) => error.notSent === true);
});

test('does not mark a refused command as unsent', async (t) => {
  const cribside = await fakeCribside(t, { isError: true, content: [{ type: 'text', text: 'It may not have been applied.' }] });

  await assert.rejects(createClient(cribside.url).call('stop_sound'), (error) => !error.notSent);
});

test('closes the session even when setting it up fails part way', async (t) => {
  const cribside = await fakeCribside(t, {}, { notified: 500 });

  await assert.rejects(createClient(cribside.url).call('stop_sound'), (error) => error.notSent === true);

  assert.equal(cribside.seen.at(-1).method, 'DELETE');
});
