import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { type ClientOptions } from 'ws';

import { startTerminal } from '../../../apps/server/src/dev/caller/real-server/test-support.js';
import { keyboard, productionEnv } from '../../../apps/server/src/dev/caller/test-support.js';
import { TYPED_CALL_PATH } from '../../../apps/server/src/dev/typed-call/protocol.js';
import { closeAllTestApps, createTestApp, type TestApp } from '../../support/harness.js';
import { LABEL } from './helpers/screen-words.js';

/*
 * A typed call seen from outside: one case each of a tunnel, a web page and a production server.
 * The rules of the handshake, header by header, are tested beside its code.
 */

afterEach(closeAllTestApps);

/** The messages the server logged about typed calls, in order. */
function typedCallRecords(server: TestApp): string[] {
  return server.capture
    .records()
    .map((record) => String(record['msg']))
    .filter((message) => message.startsWith('typed call'));
}

/** Makes the terminal's handshake with something added, and gives the status of the answer. */
async function handshake(server: TestApp, added: ClientOptions): Promise<number | undefined> {
  const url = `${server.origin.replace(/^http/, 'ws')}${TYPED_CALL_PATH}`;
  const socket = new WebSocket(url, { perMessageDeflate: false, ...added });
  const status = await new Promise<number | undefined>((resolve, reject) => {
    socket.once('upgrade', (response) => {
      resolve(response.statusCode);
    });
    socket.once('unexpected-response', (_request, response) => {
      resolve(response.statusCode);
    });
    socket.on('error', reject);
  });
  socket.terminate();
  return status;
}

describe('[T15] a typed call that comes from outside', () => {
  it.each([
    { from: 'through a tunnel', added: { headers: { 'X-Forwarded-For': '203.0.113.7' } } },
    { from: 'from a web page', added: { origin: 'https://example.com' } },
  ])(
    '[T15] $from is refused, and no call exists on the server; the same handshake without that header is a call',
    async ({ added }) => {
      const server = await createTestApp();
      const timers = server.scheduler.pendingCount();
      expect(await handshake(server, added)).toBe(403);
      expect(typedCallRecords(server)).toEqual(['typed call handshake refused']);
      expect(server.app.fastify.websocketServer.clients.size).toBe(0);
      expect(server.scheduler.pendingCount()).toBe(timers);

      expect(await handshake(server, {})).toBe(101);
      expect(typedCallRecords(server)).toContain('typed call connected');
    },
  );

  it('[T15] a production server takes none: the terminal says so in one sentence and exits 1, and no call exists on the server', async () => {
    const server = await createTestApp({ env: productionEnv() });
    expect(server.config.mode).toBe('production');
    const terminal = await startTerminal(server, { lines: keyboard().lines, atKeyboard: true });
    expect(terminal.code()).toBe(1);
    expect(terminal.out.text()).toBe('');
    expect(terminal.err.lines()).toEqual([
      `${LABEL} The server on port ${String(server.port)} takes no typed call, because it is not this project's server in local mode.`,
    ]);
    expect(terminal.timers()).toBe(0);
    expect(typedCallRecords(server)).toEqual([]);
    expect(server.app.fastify.websocketServer.clients.size).toBe(0);
  });
});
