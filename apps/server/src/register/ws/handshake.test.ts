import {
  REGISTER_CLOSE_CODES,
  REGISTER_EVENTS_PATH,
  type LaneLabel,
} from '@hear-my-cart/contracts';
import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as SessionModule from '../../http/session/index.js';
import { productionSource } from '../../http/session/test-support.js';
import type * as RegisterCoreModule from '../../services/cashier/index.js';
import type { CashierSession, SessionStoreDeps } from '../../services/index.js';
import type * as PairingModule from '../../services/pairing/index.js';
import { REGISTER_SOCKET_CLOSES, SOCKET_FAILED_LINE } from './index.js';
import {
  advance,
  attemptUpgrade,
  basketOf,
  connect,
  connectLane,
  finish,
  openLane,
  startWorld,
  until,
  type RegisterWorld,
  type SocketClient,
} from './test-support.js';

/**
 * The app's session store, watched: every `authenticate` is counted and its session kept, and a
 * test can have `authenticate` answer a session of its choosing. A test can also have pairing
 * alone, or the basket store alone, not know a lane; each delegates to the real service otherwise.
 */
const probe = vi.hoisted(() => ({
  authenticateCalls: 0,
  sessions: [] as CashierSession[],
  substitute: null as CashierSession | null,
  unknownToPairing: null as string | null,
  unknownToStore: null as string | null,
}));

vi.mock('../../services/pairing/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof PairingModule>();
  return {
    ...original,
    createPairingService: (deps: Parameters<typeof original.createPairingService>[0]) => {
      const pairing = original.createPairingService(deps);
      return Object.freeze({
        ...pairing,
        laneView: (lane: LaneLabel) =>
          probe.unknownToPairing === lane ? null : pairing.laneView(lane),
      });
    },
  };
});

vi.mock('../../services/cashier/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof RegisterCoreModule>();
  return {
    ...original,
    createRegisterCore: (deps: Parameters<typeof original.createRegisterCore>[0]) => {
      const core = original.createRegisterCore(deps);
      const store = core.store;
      return Object.freeze({
        ...core,
        store: Object.freeze({
          ...store,
          current: (lane: LaneLabel) =>
            probe.unknownToStore === lane ? null : store.current(lane),
        }),
      });
    },
  };
});

vi.mock('../../http/session/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof SessionModule>();
  return {
    ...original,
    createSessionStore: (deps: SessionStoreDeps) => {
      const store = original.createSessionStore(deps);
      return Object.freeze({
        ...store,
        authenticate(cookieHeader: string | undefined) {
          probe.authenticateCalls += 1;
          const session = probe.substitute ?? store.authenticate(cookieHeader);
          if (session !== null) probe.sessions.push(session);
          return session;
        },
      });
    },
  };
});

beforeEach(() => {
  probe.authenticateCalls = 0;
  probe.sessions = [];
  probe.substitute = null;
  probe.unknownToPairing = null;
  probe.unknownToStore = null;
});

afterEach(finish);

const SESSION_ENDED = {
  code: REGISTER_CLOSE_CODES.sessionEnded,
  reason: REGISTER_SOCKET_CLOSES.sessionEnded.reason,
};

/** Expects an accepted socket to be closed as having no live session, with no frame sent first. */
async function expectSessionEnded(client: SocketClient): Promise<void> {
  expect(await client.closing()).toEqual(SESSION_ENDED);
  expect(client.texts).toEqual([]);
}

/** The lines written because serving a socket failed: a close for no session writes none. */
function failedLines(world: RegisterWorld): Record<string, unknown>[] {
  return world.capture.records().filter((record) => record.msg === SOCKET_FAILED_LINE);
}

/** Sends an upgrade with a valid session cookie and the headers given, and expects 403 before it. */
async function expectRefused(
  world: RegisterWorld,
  cookie: string,
  headers: Record<string, string>,
): Promise<void> {
  const answer = await attemptUpgrade(world, { cookie, ...headers });
  expect(answer).toMatchObject({ upgraded: false, status: 403, body: 'Forbidden' });
  expect(answer.headers['cache-control']).toBe('no-store');
  expect(answer.headers['content-type']).toBe('text/plain; charset=utf-8');
}

describe('[T15] the origin check before the upgrade', () => {
  it('[T15] in local mode a missing, null, malformed or foreign origin, or a loopback origin for another host, gets 403 before the upgrade and no session is read', async () => {
    const world = await startWorld();
    const { cookie } = await openLane(world);
    const port = String(world.port);

    const refused: Record<string, string>[] = [
      {},
      { origin: 'null' },
      { origin: '' },
      { origin: 'not an origin' },
      { origin: `http://127.0.0.1:${port}/` },
      { origin: `http://127.0.0.1:${port}/register/events` },
      { origin: `http://127.0.0.1:${port}?x=1` },
      { origin: `http://user@127.0.0.1:${port}` },
      { origin: `ws://127.0.0.1:${port}` },
      { origin: `ftp://127.0.0.1:${port}` },
      { origin: 'https://example.net' },
      { origin: 'https://example.com' },
      // A loopback page on another port or host name than the request's Host header.
      { origin: 'http://127.0.0.1:1' },
      { origin: `http://localhost:${port}` },
      { origin: `http://127.0.0.1:${port}`, host: 'example.net' },
      { origin: `http://127.0.0.1:${port}`, host: `localhost:${port}` },
    ];
    for (const headers of refused) await expectRefused(world, cookie, headers);
    expect(probe.authenticateCalls).toBe(0);
  });

  it('[T15] in production every origin but the public one gets 403, a loopback origin with its own Host included', async () => {
    const world = await startWorld({ env: productionSource() });
    const { cookie } = await openLane(world);
    const port = String(world.port);

    const refused: Record<string, string>[] = [
      {},
      { origin: 'null' },
      { origin: `http://127.0.0.1:${port}` },
      { origin: `http://localhost:${port}`, host: `localhost:${port}` },
      { origin: 'http://example.com' },
      { origin: 'https://example.com/' },
      { origin: 'https://example.net' },
    ];
    for (const headers of refused) await expectRefused(world, cookie, headers);
    expect(probe.authenticateCalls).toBe(0);
  });

  it('[T15] in local mode a loopback origin with a matching Host header is upgraded, as localhost or 127.0.0.1', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const port = String(world.port);

    const byAddress = await connect(world, { cookie: lane.cookie });
    const byName = await connect(world, {
      cookie: lane.cookie,
      origin: `http://localhost:${port}`,
      headers: { host: `localhost:${port}` },
    });
    for (const client of [byAddress, byName]) {
      await until(() => {
        expect(client.ofType('Snapshot')).toHaveLength(1);
      });
      expect(client.ofType('Snapshot')[0]?.basket.lane).toBe(lane.lane);
    }
    expect(probe.authenticateCalls).toBe(2);
  });

  it('[T15] in production the public origin is upgraded', async () => {
    const world = await startWorld({ env: productionSource() });
    const lane = await openLane(world);
    const client = await connectLane(world, lane);
    expect(client.frames.map((frame) => frame.type)).toEqual(['Snapshot', 'PairingState']);
    expect(client.ofType('Snapshot')[0]?.basket).toEqual(basketOf(world, lane.lane));
  });

  it('[T15] a request without an upgrade is not served (404), from any origin', async () => {
    for (const env of [{}, productionSource()]) {
      const world = await startWorld({ env });
      const { cookie } = await openLane(world);
      for (const origin of [world.origin, 'https://example.net']) {
        const response = await world.fastify.inject({
          method: 'GET',
          url: REGISTER_EVENTS_PATH,
          headers: { origin, cookie },
        });
        expect(response.statusCode).toBe(404);
      }
    }
    expect(probe.authenticateCalls).toBe(0);
  });
});

describe('[T15] the session cookie is the only authority', () => {
  it('[T15] no cookie, or a malformed, unsigned, tampered, repeated or unknown one: the upgrade is accepted, then closed 4001 with no frame', async () => {
    const world = await startWorld();
    // Another app with the same secret and its own random source.
    const elsewhere = await startWorld({ random: createSeededRandom(99) });
    const lane = await openLane(world);
    // A session of the other app: well signed, and unknown here.
    const unknown = await openLane(elsewhere);
    expect(unknown.cookie).not.toBe(lane.cookie);
    const [name, value] = lane.cookie.split('=') as [string, string];
    const [id, mac] = value.split('.') as [string, string];
    const flip = (text: string): string => `${text.slice(0, -1)}${text.endsWith('A') ? 'B' : 'A'}`;

    const cookies: (string | null)[] = [
      null,
      '',
      `${name}=`,
      `${name}=garbage`,
      `${name}=${id}`,
      `${name}=${id}.`,
      `${name}=${flip(id)}.${mac}`,
      `${name}=${id}.${flip(mac)}`,
      `${name}="${value}"`,
      `${lane.cookie}; ${lane.cookie}`,
      `other=${value}`,
      unknown.cookie,
    ];
    for (const cookie of cookies) {
      await expectSessionEnded(await connect(world, { cookie }));
    }
    // The real cookie still works.
    const served = await connectLane(world, lane);
    expect(served.ofType('Snapshot')[0]?.basket.lane).toBe(lane.lane);
  });

  it('[T01] a lane label in the path, a header or another cookie grants nothing', async () => {
    const world = await startWorld();
    const first = await openLane(world);
    const second = await openLane(world);
    const label = encodeURIComponent(second.lane);

    for (const options of [
      { cookie: null, path: `${REGISTER_EVENTS_PATH}?lane=${label}` },
      { cookie: null, headers: { 'x-lane': second.lane } },
      { cookie: `lane=${label}` },
    ]) {
      await expectSessionEnded(await connect(world, options));
    }

    // With the first lane's cookie, a label of the second lane anywhere else changes nothing.
    const client = await connect(world, {
      cookie: `${first.cookie}; lane=${label}`,
      path: `${REGISTER_EVENTS_PATH}?lane=${label}`,
      headers: { 'x-lane': second.lane },
    });
    await until(() => {
      expect(client.frames.length).toBeGreaterThanOrEqual(2);
    });
    expect(client.ofType('Snapshot')[0]?.basket).toEqual(basketOf(world, first.lane));
    expect(client.texts.join('\n')).not.toContain(second.lane);
  });

  it('[T01] an expired session: its sockets are told and closed, and its cookie then gets 4001 with no frame', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const client = await connectLane(world, lane);

    await advance(world, world.config.timing.sessionIdleMs);
    expect(await client.closing()).toEqual(SESSION_ENDED);
    expect(client.frames.at(-1)).toEqual({ type: 'Error', reason: 'sessionExpired' });

    await expectSessionEnded(await connect(world, { cookie: lane.cookie }));
  });

  it('[T01] a closed lane: its cookie then gets 4001 with no frame', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const client = await connectLane(world, lane);

    world.services.closeLane(lane.lane);
    expect(await client.closing()).toEqual(SESSION_ENDED);
    await expectSessionEnded(await connect(world, { cookie: lane.cookie }));
  });

  it('[T01] a session whose lane the store no longer holds gets 4001 with no frame', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    await connectLane(world, lane);
    const [session] = probe.sessions;
    if (session === undefined) throw new Error('expected the session');

    world.services.closeLane(lane.lane);
    // The store never answers a session that ended; this stands in for one that did.
    probe.substitute = session;
    await expectSessionEnded(await connect(world, { cookie: lane.cookie }));
  });

  it('[T01] a session whose lane pairing does not know, while the store still holds it, gets 4001 with no frame', async () => {
    const world = await startWorld();
    const lane = await openLane(world);

    probe.unknownToPairing = lane.lane;
    expect(world.services.pairing.laneView(lane.lane)).toBeNull();
    expect(world.services.store.current(lane.lane)).not.toBeNull();
    await expectSessionEnded(await connect(world, { cookie: lane.cookie }));
    expect(probe.authenticateCalls).toBe(1);
    expect(failedLines(world)).toEqual([]);

    // Once pairing knows the lane again, the same cookie is served.
    probe.unknownToPairing = null;
    const served = await connectLane(world, lane);
    expect(served.ofType('Snapshot')[0]?.basket).toEqual(basketOf(world, lane.lane));
  });

  it('[T01] a session whose lane the store does not hold, while pairing still knows it, gets 4001 with no frame', async () => {
    const world = await startWorld();
    const lane = await openLane(world);

    probe.unknownToStore = lane.lane;
    expect(world.services.store.current(lane.lane)).toBeNull();
    expect(world.services.pairing.laneView(lane.lane)).not.toBeNull();
    await expectSessionEnded(await connect(world, { cookie: lane.cookie }));
    expect(probe.authenticateCalls).toBe(1);
    expect(failedLines(world)).toEqual([]);

    // Once the store holds the lane again, the same cookie is served.
    probe.unknownToStore = null;
    const served = await connectLane(world, lane);
    expect(served.ofType('Snapshot')[0]?.basket).toEqual(basketOf(world, lane.lane));
  });
});
