import type { CommandResult } from '@hear-my-cart/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as SessionModule from '../../http/session/index.js';
import type * as AdapterModule from '../../services/cashier/adapter.js';
import type { CashierAdapterDeps } from '../../services/cashier/adapter.js';
import type * as RegisterCoreModule from '../../services/cashier/index.js';
import type {
  CashierAction,
  CashierCapability,
  CashierSession,
  SessionStoreDeps,
} from '../../services/index.js';
import { ACTION_FAILED_LINE, REGISTER_SOCKET_CLOSES, SOCKET_FAILED_LINE } from './index.js';
import {
  SYNC_REQUEST_ID,
  basketOf,
  connect,
  connectLane,
  finish,
  openLane,
  startWorld,
  until,
  type RegisterWorld,
} from './test-support.js';

/**
 * The app's cashier adapter, session store and basket store, watched: each adapter call is kept,
 * and a test can have the next calls fail, by a rejected promise, a throw, or a result that cannot
 * be written as JSON; a test can have the session store's `authenticate` or `warning` throw, or its
 * `touch` answer that the session is gone; and a test can have the basket store answer once that
 * it does not hold the generation a socket asks it for.
 */
const probe = vi.hoisted(() => ({
  calls: [] as CashierAction[],
  failActs: [] as ('reject' | 'throw' | 'unwritable')[],
  failAuthenticate: false,
  failWarning: false,
  sessionGone: false,
  loseSnapshot: false,
}));

vi.mock('../../services/cashier/adapter.js', async (importOriginal) => {
  const original = await importOriginal<typeof AdapterModule>();
  return {
    ...original,
    createCashierAdapter: (deps: CashierAdapterDeps) => {
      const adapter = original.createCashierAdapter(deps);
      return Object.freeze({
        act(capability: CashierCapability, action: CashierAction): Promise<CommandResult> {
          probe.calls.push(action);
          const failure = probe.failActs.shift();
          if (failure === 'reject') return Promise.reject(new Error('quietmarker rejected'));
          if (failure === 'throw') throw new Error('quietmarker thrown');
          if (failure === 'unwritable') {
            // The action is performed; its result throws when it is written as JSON.
            return adapter.act(capability, action).then((result) =>
              Object.assign(
                {
                  toJSON(): never {
                    throw new Error('quietmarker unwritable');
                  },
                },
                result,
              ),
            );
          }
          return adapter.act(capability, action);
        },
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
          snapshot(scope: Parameters<typeof store.snapshot>[0]) {
            if (!probe.loseSnapshot) return store.snapshot(scope);
            probe.loseSnapshot = false;
            return null;
          },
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
          if (probe.failAuthenticate) throw new Error('quietmarker authenticate');
          return store.authenticate(cookieHeader);
        },
        touch(session: CashierSession) {
          return probe.sessionGone ? false : store.touch(session);
        },
        warning(session: CashierSession) {
          if (probe.failWarning) throw new Error('quietmarker warning');
          return store.warning(session);
        },
      });
    },
  };
});

beforeEach(() => {
  probe.calls = [];
  probe.failActs = [];
  probe.failAuthenticate = false;
  probe.failWarning = false;
  probe.sessionGone = false;
  probe.loseSnapshot = false;
});

afterEach(finish);

const APPLIED: CommandResult = { outcome: 'applied' };
const UNKNOWN: CommandResult = { outcome: 'unknown' };
const SESSION_EXPIRED: CommandResult = { outcome: 'rejected', reason: 'sessionExpired' };
const INTERNAL_ERROR = {
  code: REGISTER_SOCKET_CLOSES.internalError.code,
  reason: REGISTER_SOCKET_CLOSES.internalError.reason,
};

/** Every captured line with this message, without the logger's own time. */
function linesWith(world: RegisterWorld, message: string): Record<string, unknown>[] {
  return world.capture
    .records()
    .filter((record) => record.msg === message)
    .map((record) => {
      const copy = { ...record };
      delete copy.time;
      return copy;
    });
}

/** Every captured line at error level, without the logger's own time. */
function errorLines(world: RegisterWorld): Record<string, unknown>[] {
  return world.capture
    .records()
    .filter((record) => typeof record.level === 'number' && record.level >= 50)
    .map((record) => {
      const copy = { ...record };
      delete copy.time;
      return copy;
    });
}

/** The adapter calls of one type, without the receipts `sync` sends. */
function callsOf(type: CashierAction['type']): CashierAction[] {
  return probe.calls.filter(
    (action) =>
      action.type === type &&
      !(action.type === 'CardRendered' && action.requestId === SYNC_REQUEST_ID),
  );
}

describe('[T15] a failed action', () => {
  it('[T15] an action the adapter fails, by rejecting or throwing, is answered unknown with one fixed line each; a repeat gets unknown again and reaches no service', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const client = await connectLane(world, lane);
    const scan = { type: 'Scan', generation: 1, sku: 'TEA' };

    probe.failActs = ['reject'];
    const rejectedId = client.send(scan);
    expect(await client.ack(rejectedId)).toEqual(UNKNOWN);
    probe.failActs = ['throw'];
    const thrownId = client.send(scan);
    expect(await client.ack(thrownId)).toEqual(UNKNOWN);
    expect(linesWith(world, ACTION_FAILED_LINE)).toEqual([
      { level: 50, msg: ACTION_FAILED_LINE },
      { level: 50, msg: ACTION_FAILED_LINE },
    ]);

    client.sendAs(rejectedId, scan);
    client.sendAs(thrownId, scan);
    await until(() => {
      expect(client.acksFor(rejectedId)).toEqual([UNKNOWN, UNKNOWN]);
      expect(client.acksFor(thrownId)).toEqual([UNKNOWN, UNKNOWN]);
    });
    expect(callsOf('Scan')).toHaveLength(2);
    expect(linesWith(world, ACTION_FAILED_LINE)).toHaveLength(2);
    expect(basketOf(world, lane.lane).lines).toEqual([]);

    // The socket is still served.
    expect(await client.run(scan)).toEqual(APPLIED);
    expect(client.closed()).toBeNull();
    expect(world.capture.lines.join('')).not.toContain('quietmarker');
  });
});

describe('[T15] a throw while serving a socket', () => {
  it('[T15] ends that socket alone with 1011 and one fixed line; the lane’s other socket and the app go on', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const kept = await connectLane(world, lane);

    probe.failWarning = true;
    const failed = await connect(world, { cookie: lane.cookie });
    expect(await failed.closing()).toEqual(INTERNAL_ERROR);
    probe.failWarning = false;
    expect(failed.frames.map((frame) => frame.type)).toEqual(['Snapshot', 'PairingState']);
    expect(linesWith(world, SOCKET_FAILED_LINE)).toEqual([{ level: 50, msg: SOCKET_FAILED_LINE }]);

    expect(await kept.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    await until(() => {
      expect(kept.ofType('Delta')).toHaveLength(1);
    });
    expect(kept.closed()).toBeNull();
    const another = await connectLane(world, lane);
    expect(another.ofType('Snapshot')[0]?.basket).toEqual(basketOf(world, lane.lane));
    const otherLane = await openLane(world);
    await connectLane(world, otherLane);
    expect(linesWith(world, SOCKET_FAILED_LINE)).toHaveLength(1);
    expect(world.capture.lines.join('')).not.toContain('quietmarker');
  });

  it('[T15] a throw before the socket is served closes it with 1011, sends nothing, and writes one fixed line', async () => {
    const world = await startWorld();
    const lane = await openLane(world);

    probe.failAuthenticate = true;
    const failed = await connect(world, { cookie: lane.cookie });
    expect(await failed.closing()).toEqual(INTERNAL_ERROR);
    probe.failAuthenticate = false;
    expect(failed.texts).toEqual([]);
    expect(linesWith(world, SOCKET_FAILED_LINE)).toEqual([{ level: 50, msg: SOCKET_FAILED_LINE }]);

    const served = await connectLane(world, lane);
    expect(served.closed()).toBeNull();
    expect(world.capture.lines.join('')).not.toContain('quietmarker');
  });

  it('[T15] a lane delivery that throws ends that socket alone with 1011 and one fixed line; the lane’s other socket goes on receiving frames, and the app goes on', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    // Subscribed first, so it hears each lane delivery before the other socket does.
    const failed = await connectLane(world, lane);
    const kept = await connectLane(world, lane);
    expect(await kept.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);

    // The store answers once that it does not hold the generation Reset starts, so the first
    // socket to hear that generation's basketStarted throws while serving it.
    probe.loseSnapshot = true;
    expect(await kept.run({ type: 'Reset', generation: 1 })).toEqual(APPLIED);
    expect(await failed.closing()).toEqual(INTERNAL_ERROR);
    expect(probe.loseSnapshot).toBe(false);
    // One error line, the socket's own: the bus saw no listener fail.
    expect(errorLines(world)).toEqual([{ level: 50, msg: SOCKET_FAILED_LINE }]);
    expect(failed.ofType('Snapshot').map((snapshot) => snapshot.basket.generation)).toEqual([1]);

    // The lane's other socket was sent the new generation, and goes on receiving frames.
    await until(() => {
      expect(kept.ofType('Snapshot').map((snapshot) => snapshot.basket.generation)).toEqual([1, 2]);
    });
    expect(await kept.run({ type: 'LoadSample', generation: 2 })).toEqual(APPLIED);
    await until(() => {
      expect(kept.ofType('Delta').at(-1)).toMatchObject({
        generation: 2,
        fromRevision: 0,
        revision: 1,
      });
    });
    expect(kept.closed()).toBeNull();

    // The session and the app go on: its cookie opens a socket on the new generation, and another
    // lane is served.
    const again = await connectLane(world, lane);
    expect(again.ofType('Snapshot')[0]?.basket).toEqual(basketOf(world, lane.lane));
    await connectLane(world, await openLane(world));
    expect(errorLines(world)).toHaveLength(1);
  });

  it('[T15] an Ack that cannot be written ends that socket alone with 1011 and one fixed line; the lane’s other socket goes on receiving frames, and the app goes on', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const failed = await connectLane(world, lane);
    const kept = await connectLane(world, lane);

    probe.failActs = ['unwritable'];
    failed.send({ type: 'Scan', generation: 1, sku: 'TEA' });
    expect(await failed.closing()).toEqual(INTERNAL_ERROR);
    expect(probe.failActs).toEqual([]);
    expect(failed.ofType('Ack')).toEqual([]);
    expect(errorLines(world)).toEqual([{ level: 50, msg: SOCKET_FAILED_LINE }]);

    // The scan was performed, the lane's other socket was sent it, and it goes on.
    await until(() => {
      expect(kept.ofType('Delta')).toHaveLength(1);
    });
    expect(basketOf(world, lane.lane).lines.map((line) => line.sku)).toEqual(['TEA']);
    expect(await kept.run({ type: 'Scan', generation: 1, sku: 'BRD' })).toEqual(APPLIED);
    await until(() => {
      expect(kept.ofType('Delta')).toHaveLength(2);
    });
    expect(kept.closed()).toBeNull();

    const again = await connectLane(world, lane);
    expect(again.ofType('Snapshot')[0]?.basket).toEqual(basketOf(world, lane.lane));
    await connectLane(world, await openLane(world));
    expect(errorLines(world)).toHaveLength(1);
    expect(world.capture.lines.join('')).not.toContain('quietmarker');
  });
});

describe('[F08] a session the store says is gone', () => {
  it('[F08] ExtendSession and every cashier action are answered sessionExpired without reaching the adapter; Heartbeat and CardRendered still reach it', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const client = await connectLane(world, lane);

    probe.sessionGone = true;
    expect(await client.run({ type: 'ExtendSession' })).toEqual(SESSION_EXPIRED);
    expect(await client.run({ type: 'Scan', generation: 1, sku: 'TEA' })).toEqual(SESSION_EXPIRED);
    expect(await client.run({ type: 'Reset', generation: 1 })).toEqual(SESSION_EXPIRED);
    expect(await client.run({ type: 'Heartbeat' })).toEqual(APPLIED);
    await client.sync();

    expect(callsOf('Scan')).toEqual([]);
    expect(callsOf('Reset')).toEqual([]);
    expect(callsOf('Heartbeat')).toHaveLength(1);
    expect(probe.calls.filter((action) => action.type === 'CardRendered')).toHaveLength(1);
    expect(basketOf(world, lane.lane)).toMatchObject({ generation: 1, revision: 0 });
  });
});
