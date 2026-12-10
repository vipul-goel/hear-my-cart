import { REGISTER_EVENTS_PATH } from '@hear-my-cart/contracts';
import type { RouteOptions } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { SOCKET_GOING_AWAY, SOCKET_MAX_PAYLOAD_BYTES } from '../../app.js';
import { REDACTED } from '../../logging/index.js';
import { REGISTER_SOCKET_CLOSES, SOCKET_ERROR_LINE, registerEventSocket } from './index.js';
import {
  connectLane,
  finish,
  openLane,
  startBareServer,
  startWorld,
  until,
  type SocketClient,
} from './test-support.js';

afterEach(finish);

/** How long the app may take to close before a test fails instead of waiting. */
const CLOSE_LIMIT_MS = 2_000;

/** Closes an app, failing instead of waiting when that takes longer than CLOSE_LIMIT_MS. */
async function closeWithinLimit(close: () => Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('the app did not close in time'));
    }, CLOSE_LIMIT_MS);
  });
  try {
    await Promise.race([close(), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** Every captured line with this message, without the logger's own time. */
function linesWith(records: Record<string, unknown>[], message: string): Record<string, unknown>[] {
  return records
    .filter((record) => record.msg === message)
    .map((record) => {
      const copy = { ...record };
      delete copy.time;
      return copy;
    });
}

describe('[F10] the register socket uses the app WebSocket registration', () => {
  it('[F10] without the registration on the root, registering throws and adds no route', async () => {
    const bare = await startBareServer(false);
    expect(bare.fastify.socketRoutes).toBeUndefined();

    await expect(registerEventSocket(bare.fastify, bare.options)).rejects.toThrow(
      'app WebSocket registration',
    );
    await bare.fastify.ready();
    expect(bare.fastify.hasRoute({ method: 'GET', url: REGISTER_EVENTS_PATH })).toBe(false);
  });

  it('[T15] registering adds the one socket route, draws nothing from the random source, starts no timer and writes no line', async () => {
    const bare = await startBareServer(true);
    const added: Pick<RouteOptions, 'method' | 'url'>[] = [];
    bare.fastify.addHook('onRoute', (route) => {
      added.push({ method: route.method, url: route.url });
    });
    const before = {
      draws: bare.random.draws(),
      timers: bare.scheduler.pendingCount(),
      lines: bare.capture.lines.length,
    };

    await bare.fastify.register(registerEventSocket, bare.options);
    await bare.fastify.ready();

    expect({
      draws: bare.random.draws(),
      timers: bare.scheduler.pendingCount(),
      lines: bare.capture.lines.length,
    }).toEqual(before);
    expect(bare.capture.lines).toEqual([]);
    expect(bare.fastify.hasRoute({ method: 'GET', url: REGISTER_EVENTS_PATH })).toBe(true);
    // One GET route; the framework adds its HEAD route, which the socket plugin answers 404.
    expect(added.map((route) => route.url)).toEqual(added.map(() => REGISTER_EVENTS_PATH));
    expect(added.map((route) => route.method)).toContain('GET');
    expect(bare.fastify.server.listenerCount('upgrade')).toBe(1);
  });

  it('[F10] the app keeps one upgrade listener and its one 64 KiB frame limit', async () => {
    const world = await startWorld();
    expect(world.fastify.server.listenerCount('upgrade')).toBe(1);
    expect(world.fastify.socketRoutes?.maxPayloadBytes).toBe(64 * 1024);
    expect(SOCKET_MAX_PAYLOAD_BYTES).toBe(64 * 1024);
  });

  it('[F10] a frame of 64 KiB is read, and one of 64 KiB and one byte closes the socket with 1009 and writes one register socket error line', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const client = await connectLane(world, lane);
    const other = await connectLane(world, lane);

    // At the limit the frame is read: it is not a command.
    client.sendText('x'.repeat(SOCKET_MAX_PAYLOAD_BYTES));
    await until(() => {
      expect(client.ofType('Error')).toEqual([{ type: 'Error', reason: 'invalidMessage' }]);
    });
    expect(client.closed()).toBeNull();

    client.sendText('x'.repeat(SOCKET_MAX_PAYLOAD_BYTES + 1));
    expect((await client.closing()).code).toBe(1009);
    await until(() => {
      // The error's code is longer than the longest identifier the logger lets through, so the
      // line carries the redaction marker in its place.
      expect(linesWith(world.capture.records(), SOCKET_ERROR_LINE)).toEqual([
        { level: 40, msg: SOCKET_ERROR_LINE, outcome: 'failed', errorType: REDACTED },
      ]);
    });
    expect(linesWith(world.capture.records(), 'socket error')).toEqual([]);

    // The other socket of the session is still served.
    expect(await other.run({ type: 'Heartbeat' })).toEqual({ outcome: 'applied' });
    expect(other.closed()).toBeNull();
  });

  it('[F10] closing the app closes every register socket with going away, and the app closes within the time limit', async () => {
    const world = await startWorld();
    const first = await openLane(world);
    const second = await openLane(world);
    const clients: SocketClient[] = [
      await connectLane(world, first),
      await connectLane(world, first),
      await connectLane(world, second),
    ];

    // The register's own going-away close: the code the browser reconnects after, and a reason that
    // differs from the app's generic close of a socket still open, so only the register's own
    // shutdown can have sent it.
    const goingAway = {
      code: REGISTER_SOCKET_CLOSES.goingAway.code,
      reason: REGISTER_SOCKET_CLOSES.goingAway.reason,
    };
    expect(goingAway.code).toBe(1001);
    expect(goingAway.code).toBe(SOCKET_GOING_AWAY.code);
    expect(goingAway.reason).not.toBe(SOCKET_GOING_AWAY.reason);

    await closeWithinLimit(() => world.app.close());
    for (const client of clients) {
      expect(await client.closing()).toEqual(goingAway);
      // Closed before the lanes could end: no session expiry reached any socket.
      expect(client.ofType('Error')).toEqual([]);
    }
    expect(world.fastify.server.listenerCount('upgrade')).toBe(0);
  });
});
