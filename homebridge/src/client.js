// The little of MCP that is needed to call Cribside's service on this machine.

const PROTOCOL = '2025-06-18';

export function createClient(url, { timeoutMs = 45_000 } = {}) {
  let lastId = 0;

  async function send(method, session, body) {
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(session && { 'mcp-session-id': session, 'mcp-protocol-version': PROTOCOL }),
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new Error(`Cribside is not reachable at ${url}.`, { cause: error });
    }
    const text = await response.text();
    if (!response.ok) throw new Error(`Cribside answered with status ${response.status}.`);
    return { text, session: response.headers.get('mcp-session-id') };
  }

  async function request(method, params, session) {
    const id = ++lastId;
    const reply = await send('POST', session, { jsonrpc: '2.0', id, method, params });
    const lines = reply.text.split('\n').filter((line) => line.startsWith('data:'));
    const messages = lines.length ? lines.map((line) => line.slice(5)) : [reply.text];
    const message = messages.map((entry) => JSON.parse(entry)).find((entry) => entry.id === id);
    if (!message || message.error) throw new Error(message?.error?.message ?? 'Cribside sent no answer.');
    return { result: message.result, session: reply.session };
  }

  return {
    async call(tool, args = {}) {
      let session;
      try {
        try {
          ({ session } = await request('initialize', {
            protocolVersion: PROTOCOL,
            capabilities: {},
            clientInfo: { name: 'homebridge-cribside', version: '0.4.0' },
          }));
          await send('POST', session, { jsonrpc: '2.0', method: 'notifications/initialized' });
        } catch (error) {
          // Nothing was asked of a device yet.
          error.notSent = true;
          throw error;
        }
        const { result } = await request('tools/call', { name: tool, arguments: args }, session);
        if (result.isError) {
          const reason = result.content.map((part) => part.text ?? '').join(' ').trim();
          throw new Error(reason.replace(`Error executing tool ${tool}: `, ''));
        }
        return result.structuredContent ?? {};
      } finally {
        if (session) await send('DELETE', session).catch(() => {});
      }
    },
  };
}
