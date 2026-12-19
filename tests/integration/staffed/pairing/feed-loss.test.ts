import { randomUUID } from 'node:crypto';

import {
  CreateLaneResponseSchema,
  DEMO_LANES_PATH,
  REGISTER_EVENTS_PATH,
  ServerEventSchema,
  type CommandResult,
} from '@hear-my-cart/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { closeAllTestApps } from '../../../support/harness.js';
import { checkWatchedLogs, closeCallers } from '../../voice/voice-call.js';
import {
  APPLIED,
  CONNECTED,
  accept,
  advance,
  basketOf,
  createStaffedWorld,
  dial,
  expectCleanCalls,
  heard,
  issueCode,
  linkOf,
  loadSample,
  press,
  scan,
  settle,
  type StaffedCall,
  type StaffedWorld,
  type WatchedLane,
} from './staffed-call.js';

/*
 * The register stops sending, through the real app (docs/TEST_PLAN.md, T13; docs/EDGE_CASES.md,
 * EC-FRESH-01 to EC-FRESH-03, EC-FRESH-07 and EC-CALL-12; docs/FEATURES.md, F07 and F08). A lane is
 * opened as the cashier's browser opens it, with a request for a lane and a register socket that
 * carries its cookie, and that socket sends the heartbeats. A phone call is paired with the lane.
 * Time moves only as the test says, so the moment each line is heard is exact.
 */

/** The feed-loss notice, word for word. */
const NOTICE = 'There is a connection problem. I cannot give current bill details right now.';
const TOTAL_UNAVAILABLE =
  'The total is unavailable right now, because the register has stopped sending updates.';

/** The total of the sample, then with one more loaf of bread, or one more packet of tea. */
const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
const TOTAL_1240 = 'Your current total is one thousand two hundred forty rupees.';
const TOTAL_1300 = 'Your current total is one thousand three hundred rupees.';

const CALLER_A = '+14155550101';
const CALLER_B = '+14155550102';

/** From the last change of the bill to the correction of a value it made stale. */
const SETTLED_MS = 900;

/** How a test waits for a frame on a real socket: until it is there, and never for a fixed time. */
const WAIT = { timeout: 3_000, interval: 1 };

/** The cookies of the registers of a test: no log line may hold one. */
const cookies: string[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  cookies.length = 0;
  closeCallers();
  await closeAllTestApps();
  checkWatchedLogs();
});

/* ------------------------------------------------------------------------------------------ *
 * The cashier's browser
 * ------------------------------------------------------------------------------------------ */

/** A lane with the sample on its bill, and the register in the cashier's browser. */
interface Register {
  readonly lane: WatchedLane;
  /** Sends one heartbeat on the register socket, and waits until the server has taken it. */
  heartbeat(): Promise<void>;
  /** Time goes on by this many heartbeat intervals, each with its heartbeat at the end. */
  beats(count: number): Promise<void>;
  /** The browser's connection ends. */
  disconnect(): Promise<void>;
  /** The browser connects again, with the cookie it has, and has its first frames. */
  connect(): Promise<void>;
}

async function openRegister(world: StaffedWorld): Promise<Register> {
  const { testApp, services } = world;
  const host = `127.0.0.1:${String(testApp.port)}`;
  const origin = `http://${host}`;
  const response = await testApp.app.fastify.inject({
    method: 'POST',
    url: DEMO_LANES_PATH,
    headers: { host, origin, 'content-type': 'application/json' },
    payload: '{}',
  });
  expect(response.statusCode, 'a lane is opened').toBe(201);
  const { lane } = CreateLaneResponseSchema.parse(response.json());
  const cookie = String(response.headers['set-cookie']).split(';', 1)[0] ?? '';
  expect(cookie.length).toBeGreaterThan(16);
  cookies.push(cookie);

  const watched: WatchedLane = { lane, digits: lane.replace(/\D/g, ''), messages: [] };
  services.bus.subscribeLane(lane, (message) => {
    watched.messages.push(message);
  });
  world.lanes.push(watched);

  let socket: WebSocket | null = null;
  const acks = new Map<string, CommandResult>();
  const connect = async (): Promise<void> => {
    const opened = new WebSocket(`ws://${host}${REGISTER_EVENTS_PATH}`, {
      origin,
      headers: { cookie },
    });
    sockets.push(opened);
    socket = opened;
    const types: string[] = [];
    opened.on('message', (data: Buffer) => {
      const frame = ServerEventSchema.parse(JSON.parse(data.toString('utf8')));
      types.push(frame.type);
      if (frame.type === 'Ack') acks.set(frame.actionId, frame.result);
    });
    await vi.waitFor(() => {
      expect(types).toContain('Snapshot');
    }, WAIT);
  };
  const heartbeat = async (): Promise<void> => {
    const actionId = `a${randomUUID().replaceAll('-', '')}`;
    socket?.send(JSON.stringify({ type: 'Heartbeat', actionId }));
    await vi.waitFor(() => {
      expect(acks.get(actionId), 'the server took the heartbeat').toEqual(APPLIED);
    }, WAIT);
    await settle(world);
  };

  await connect();
  await loadSample(world, watched);
  await heartbeat();
  return {
    lane: watched,
    heartbeat,
    async beats(count) {
      for (let beat = 0; beat < count; beat += 1) {
        await advance(world, testApp.config.timing.heartbeatMs);
        await heartbeat();
      }
    },
    async disconnect() {
      const open = socket;
      if (open === null) throw new Error('expected the register connected');
      const closed = new Promise((resolve) => open.once('close', resolve));
      open.close();
      await closed;
      await settle(world);
    },
    connect,
  };
}

/** A call paired with the lane, its first lines heard long ago, with the register sending. */
async function pairedCall(
  world: StaffedWorld,
  registers: readonly Register[],
  register: Register,
  number: string,
): Promise<StaffedCall> {
  const call = await dial(world, number);
  await press(world, call, '2');
  await press(world, call, await issueCode(world, register.lane));
  await press(world, call, '1');
  expect(await accept(world, register.lane)).toEqual(APPLIED);
  await settle(world);
  expect(heard(call)).toEqual([CONNECTED]);
  for (let beat = 0; beat < 6; beat += 1) {
    await advance(world, world.testApp.config.timing.heartbeatMs);
    for (const each of registers) await each.heartbeat();
  }
  expect(heard(call)).toEqual([]);
  return call;
}

/** A whole world with one register and one call paired with it. */
async function oneCall(): Promise<{ world: StaffedWorld; register: Register; call: StaffedCall }> {
  const world = await createStaffedWorld();
  const register = await openRegister(world);
  const call = await pairedCall(world, [register], register, CALLER_A);
  return { world, register, call };
}

/* ------------------------------------------------------------------------------------------ *
 * Tests
 * ------------------------------------------------------------------------------------------ */

describe('[T13] the register’s heartbeats stop during a staffed call through the real app', () => {
  it('[T13][F08] the register disconnects: 15 seconds after its last heartbeat the caller hears the notice, once; the total is withheld until the register is back; the call stays paired and nobody is told to pair again; a second loss is told again (EC-FRESH-01, EC-FRESH-03, EC-CALL-12)', async () => {
    const { world, register, call } = await oneCall();
    const { staleAfterMs } = world.testApp.config.timing;
    expect(staleAfterMs).toBe(15_000);
    const link = linkOf(world, call);
    expect(link?.lane).toBe(register.lane.lane);

    await register.disconnect();
    await advance(world, staleAfterMs - 1);
    expect(heard(call), 'just under 15 seconds after the last heartbeat').toEqual([]);
    expect(await press(world, call, '3'), 'the bill can still be read').toEqual([TOTAL_1140]);
    await advance(world, 1);
    expect(heard(call), '15 seconds after the last heartbeat').toEqual([NOTICE]);
    expect(await press(world, call, '3')).toEqual([TOTAL_UNAVAILABLE]);
    expect(await press(world, call, '7')).toEqual([TOTAL_UNAVAILABLE]);
    await advance(world, 15_000);
    expect(heard(call), 'the notice is not said again for the same loss').toEqual([]);
    expect(linkOf(world, call), 'the call is still paired').toEqual(link);

    await register.connect();
    expect(await press(world, call, '3'), 'connected, with no heartbeat yet').toEqual([
      TOTAL_UNAVAILABLE,
    ]);
    await register.heartbeat();
    await advance(world, 5_000);
    expect(heard(call), 'the bill is back, and unchanged').toEqual([]);
    expect(await press(world, call, '3')).toEqual([TOTAL_1140]);

    await register.heartbeat();
    await advance(world, staleAfterMs);
    expect(heard(call), 'a second loss').toEqual([NOTICE]);
    expectCleanCalls(world, cookies);
  });

  it('[T13][F07] a lane with no scan for 10 minutes and a heartbeat every 5 seconds stays live: nothing is said by itself, and the total is the current one (EC-FRESH-02)', async () => {
    const { world, register, call } = await oneCall();
    const { revision } = basketOf(world, register.lane);
    await register.beats(120);
    expect(heard(call)).toEqual([]);
    expect(basketOf(world, register.lane).revision, 'nothing was scanned').toBe(revision);
    expect(await press(world, call, '3')).toEqual([TOTAL_1140]);
    expectCleanCalls(world, cookies);
  });

  it('[T13][F07] the total is being said as the source is lost, and the bill has changed when the source is back: the new total follows, once (EC-FRESH-03, EC-FRESH-07)', async () => {
    const { world, register, call } = await oneCall();
    await advance(world, 14_000);
    expect(await press(world, call, '3')).toEqual([TOTAL_1140]);
    await advance(world, 1_000);
    expect(heard(call)).toEqual([NOTICE]);
    await scan(world, register.lane, 'BRD');
    await advance(world, 5_000);
    expect(heard(call), 'no amount while the bill cannot be checked').toEqual([]);

    await register.heartbeat();
    await advance(world, SETTLED_MS - 1);
    expect(heard(call)).toEqual([]);
    await advance(world, 1);
    expect(heard(call)).toEqual([TOTAL_1240]);
    await register.beats(3);
    expect(heard(call)).toEqual([]);
    expectCleanCalls(world, cookies);
  });

  it('[T13][F07] the cashier scans bread as the caller hears the total: the new total follows, once; a scan after that is silent (EC-FRESH-07, EC-SPEECH-01)', async () => {
    const { world, register, call } = await oneCall();
    expect(await press(world, call, '3')).toEqual([TOTAL_1140]);
    await advance(world, 1_000);
    await scan(world, register.lane, 'BRD');
    await advance(world, SETTLED_MS - 1);
    expect(heard(call)).toEqual([]);
    await advance(world, 1);
    expect(heard(call)).toEqual([TOTAL_1240]);
    await register.heartbeat();
    await register.beats(4);
    await scan(world, register.lane, 'BRD');
    await register.beats(2);
    expect(heard(call)).toEqual([]);
    expectCleanCalls(world, cookies);
  });

  it('[T13][T01] with two lanes, the loss of one register is told to its own caller alone, and the other caller’s total stays available', async () => {
    const world = await createStaffedWorld();
    const lost = await openRegister(world);
    const live = await openRegister(world);
    await scan(world, live.lane, 'TEA');
    const callLost = await pairedCall(world, [lost, live], lost, CALLER_A);
    const callLive = await pairedCall(world, [lost, live], live, CALLER_B);
    await lost.disconnect();
    await live.beats(3);
    expect(heard(callLost)).toEqual([NOTICE]);
    expect(heard(callLive)).toEqual([]);
    expect(await press(world, callLost, '3')).toEqual([TOTAL_UNAVAILABLE]);
    // The bill of the other lane has one more packet of tea.
    expect(await press(world, callLive, '3')).toEqual([TOTAL_1300]);
    expectCleanCalls(world, cookies);
  });
});
