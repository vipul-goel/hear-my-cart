import type { CommandResult } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { MINUTE, START_MS } from '../../http/session/test-support.js';
import {
  MAX_COMMANDS_PER_WINDOW,
  MAX_MESSAGES_PER_WINDOW,
  MAX_SOCKETS_PER_SESSION,
  MAX_UNSENT_BYTES,
  REMEMBERED_RESULTS_PER_SESSION,
  SOCKET_LIMIT_LINES,
  SOCKET_WINDOW_MS,
} from './index.js';
import { createWindowLimiter } from './limits.js';
import {
  advance,
  basketOf,
  connectLane,
  finish,
  lineOf,
  newActionId,
  openLane,
  seamRequest,
  startWorld,
  until,
  type OpenedLane,
  type RegisterWorld,
  type SocketClient,
} from './test-support.js';

/*
 * The limits on the register socket (docs/TRD.md section 14; docs/TEST_PLAN.md, T15): each one
 * stops a flood, and none of them ends a session or loses an action that ran (T09).
 */

afterEach(finish);

const APPLIED: CommandResult = { outcome: 'applied' };
const TOO_MANY: CommandResult = { outcome: 'rejected', reason: 'rateLimited' };
/** A connection that ended without a close code. The page reconnects after it. */
const LOST = { code: 1006, reason: '' };
const SCAN = { type: 'Scan', generation: 1, sku: 'COF-I' };
const HEARTBEAT = { type: 'Heartbeat' };

const linesWith = (world: RegisterWorld, text: string): number =>
  world.capture.records().filter((record) => record.msg === text).length;

async function connectMany(
  world: RegisterWorld,
  lane: OpenedLane,
  count: number,
): Promise<SocketClient[]> {
  const clients: SocketClient[] = [];
  for (let index = 0; index < count; index += 1) clients.push(await connectLane(world, lane));
  return clients;
}

/** Uses up a socket's allowance with heartbeats, and waits until each one is answered. */
async function useAllowance(client: SocketClient, count: number): Promise<void> {
  let last = newActionId();
  for (let sent = 0; sent < count; sent += 1) {
    last = newActionId();
    client.sendAs(last, HEARTBEAT);
  }
  expect(await client.ack(last)).toEqual(APPLIED);
}

/** The server's side of the only socket that is open. */
function serverSocketOf(world: RegisterWorld): object {
  const sockets = [...world.fastify.websocketServer.clients];
  const [only] = sockets;
  if (only === undefined || sockets.length !== 1) throw new Error('expected one open socket');
  return only;
}

describe('[T15] sockets of one session', () => {
  it('[T15] one socket over the limit cuts off the one heard from longest ago; the others, the session and other lanes are untouched', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const other = await connectLane(world, await openLane(world));
    const clients = await connectMany(world, lane, MAX_SOCKETS_PER_SESSION);
    // All are served at once. The third one says nothing more; every other one does.
    const quiet = clients[2];
    if (quiet === undefined) throw new Error('expected a third socket');
    for (const client of clients) if (client !== quiet) await client.sync();
    expect(clients.every((client) => client.closed() === null)).toBe(true);
    expect(linesWith(world, SOCKET_LIMIT_LINES.sockets)).toBe(0);

    const newest = await connectLane(world, lane);
    expect(await quiet.closing()).toEqual(LOST);
    expect(await newest.run(SCAN)).toEqual(APPLIED);
    for (const client of clients) {
      if (client === quiet) continue;
      await client.sync();
      expect(client.closed()).toBeNull();
      expect(client.ofType('Delta')).toHaveLength(1);
    }
    await other.sync();
    expect(other.closed()).toBeNull();
    expect(linesWith(world, SOCKET_LIMIT_LINES.sockets)).toBe(1);

    // The page that was cut off reconnects with the same session.
    const back = await connectLane(world, lane);
    expect(back.ofType('Snapshot')[0]?.basket).toEqual(basketOf(world, lane.lane));
    expect(back.closed()).toBeNull();
  });

  it('[T09] an action of a socket that was cut off keeps its first result, and a repeat after the reconnect runs nothing', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const first = await connectLane(world, lane);
    const actionId = newActionId();
    first.sendAs(actionId, SCAN);
    expect(await first.ack(actionId)).toEqual(APPLIED);
    await connectMany(world, lane, MAX_SOCKETS_PER_SESSION);
    expect(await first.closing()).toEqual(LOST);

    const back = await connectLane(world, lane);
    back.sendAs(actionId, SCAN);
    expect(await back.ack(actionId)).toEqual(APPLIED);
    expect(lineOf(world, lane.lane, 'COF-I').quantity).toBe(1);
  });
});

describe('[T15] commands of one socket', () => {
  it('[T15] a command over the limit is refused, runs nothing and restarts no idle period; the socket stays, and commands run again when the span has passed', async () => {
    const world = await startWorld();
    const { sessionIdleMs, sessionWarnMs } = world.config.timing;
    const lane = await openLane(world);
    const client = await connectLane(world, lane);
    const second = await connectLane(world, lane);
    const scanned = newActionId();
    client.sendAs(scanned, SCAN);
    expect(await client.ack(scanned)).toEqual(APPLIED);
    const warnAt = START_MS + sessionIdleMs - sessionWarnMs;

    await advance(world, 5 * MINUTE);
    await useAllowance(client, MAX_COMMANDS_PER_WINDOW);
    expect(linesWith(world, SOCKET_LIMIT_LINES.commands)).toBe(0);
    const refused = newActionId();
    client.sendAs(refused, SCAN);
    expect(await client.ack(refused)).toEqual(TOO_MANY);
    expect(await client.run(SCAN)).toEqual(TOO_MANY);
    expect(lineOf(world, lane.lane, 'COF-I').quantity).toBe(1);
    // The flood is logged once, not once for each command.
    expect(linesWith(world, SOCKET_LIMIT_LINES.commands)).toBe(1);

    // Each action ID still has its first result, on this socket and on the session's other one.
    client.sendAs(scanned, SCAN);
    await until(() => {
      expect(client.acksFor(scanned)).toEqual([APPLIED, APPLIED]);
    });
    second.sendAs(refused, SCAN);
    expect(await second.ack(refused)).toEqual(TOO_MANY);
    // A message that is no command is answered as always.
    client.sendText('{}');
    await until(() => {
      expect(client.ofType('Error')).toEqual([{ type: 'Error', reason: 'invalidMessage' }]);
    });

    // The refused scans restarted no idle period: the warning comes when the first scan said.
    await advance(world, warnAt - world.scheduler.now() - 1);
    await client.sync();
    expect(client.ofType('SessionWarning')).toEqual([]);
    await advance(world, 1);
    await until(() => {
      expect(client.ofType('SessionWarning')).toHaveLength(1);
    });

    expect(client.closed()).toBeNull();
    expect(await client.run(SCAN)).toEqual(APPLIED);
    expect(lineOf(world, lane.lane, 'COF-I').quantity).toBe(2);
    // The repeat of a refused ID is refused again; a new ID is a new command.
    client.sendAs(refused, SCAN);
    await until(() => {
      expect(client.acksFor(refused)).toEqual([TOO_MANY, TOO_MANY]);
    });
    expect(lineOf(world, lane.lane, 'COF-I').quantity).toBe(2);
  });

  it('[T15] another socket of the same session has an allowance of its own', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const flooding = await connectLane(world, lane);
    const quiet = await connectLane(world, lane);
    await useAllowance(flooding, MAX_COMMANDS_PER_WINDOW);
    expect(await flooding.run(SCAN)).toEqual(TOO_MANY);
    expect(await quiet.run(SCAN)).toEqual(APPLIED);
  });

  it('[T09] a flood of refused commands pushes out no result of an action that ran', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const client = await connectLane(world, lane);
    const scanned = newActionId();
    client.sendAs(scanned, SCAN);
    expect(await client.ack(scanned)).toEqual(APPLIED);
    await useAllowance(client, MAX_COMMANDS_PER_WINDOW - 1);
    // As many refusals as the socket can get with one message left. With what ran they are more
    // than a session keeps, so kept together they would push out the scan, the oldest.
    const refusals = MAX_MESSAGES_PER_WINDOW - MAX_COMMANDS_PER_WINDOW - 1;
    expect(MAX_COMMANDS_PER_WINDOW + refusals).toBeGreaterThan(REMEMBERED_RESULTS_PER_SESSION);
    let last = newActionId();
    for (let sent = 0; sent < refusals; sent += 1) {
      last = newActionId();
      client.sendAs(last, SCAN);
    }
    expect(await client.ack(last)).toEqual(TOO_MANY);
    client.sendAs(scanned, SCAN);
    await until(() => {
      expect(client.acksFor(scanned)).toEqual([APPLIED, APPLIED]);
    });
    expect(lineOf(world, lane.lane, 'COF-I').quantity).toBe(1);
  });

  it('[T15] the limit is far above a person: a scan every quarter second beside heartbeats is never refused', async () => {
    const world = await startWorld();
    const { heartbeatMs } = world.config.timing;
    const lane = await openLane(world);
    const client = await connectLane(world, lane);
    const stepMs = 250;
    for (let at = 0; at < 2 * SOCKET_WINDOW_MS; at += stepMs) {
      if (at % heartbeatMs === 0) expect(await client.run(HEARTBEAT)).toEqual(APPLIED);
      expect((await client.run({ ...SCAN, sku: 'TEA' })).outcome).not.toBe('unknown');
      await advance(world, stepMs);
    }
    expect(client.frames.filter((frame) => frame.type === 'Ack')).not.toContainEqual(
      expect.objectContaining({ result: TOO_MANY }),
    );
    // What was sent in one span is a small part of what may be.
    const perSpan = SOCKET_WINDOW_MS / stepMs + SOCKET_WINDOW_MS / heartbeatMs;
    expect(perSpan * 10).toBeLessThan(MAX_COMMANDS_PER_WINDOW);
  });

  it('[T15] the span slides: a command stops counting when it is as old as the span, and a clock set back holds nobody', () => {
    const scheduler = createFakeScheduler(START_MS);
    const limiter = createWindowLimiter(scheduler, 2, 100);
    expect(limiter.take()).toBe(true);
    scheduler.advanceBy(60);
    expect(limiter.take()).toBe(true);
    expect(limiter.take()).toBe(false);
    scheduler.advanceBy(39);
    expect(limiter.take()).toBe(false);
    scheduler.advanceBy(1);
    expect(limiter.take()).toBe(true);
    // The one at 60 ms and the one just now count.
    expect(limiter.take()).toBe(false);

    let now = START_MS;
    const setBack = createWindowLimiter({ now: () => now }, 1, 100);
    expect(setBack.take()).toBe(true);
    now -= 60 * MINUTE;
    expect(setBack.take()).toBe(true);
    expect(setBack.take()).toBe(false);
  });
});

describe('[T15] data that waits for one socket', () => {
  it('[T15] a socket that does not take what it is sent is cut off once more than the limit waits; its action ran, and its result is there after the reconnect', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const client = await connectLane(world, lane);
    // The limit is far above what a register is ever sent at once.
    expect((client.texts[0]?.length ?? Infinity) * 100).toBeLessThan(MAX_UNSENT_BYTES);

    let waiting = MAX_UNSENT_BYTES;
    Object.defineProperty(serverSocketOf(world), 'bufferedAmount', { get: () => waiting });
    expect(await client.run(SCAN)).toEqual(APPLIED);

    waiting += 1;
    const actionId = newActionId();
    client.sendAs(actionId, SCAN);
    expect(await client.closing()).toEqual(LOST);
    expect(client.acksFor(actionId)).toEqual([]);
    expect(linesWith(world, SOCKET_LIMIT_LINES.unsent)).toBe(1);
    expect(lineOf(world, lane.lane, 'COF-I').quantity).toBe(2);

    const back = await connectLane(world, lane);
    back.sendAs(actionId, SCAN);
    expect(await back.ack(actionId)).toEqual(APPLIED);
    expect(lineOf(world, lane.lane, 'COF-I').quantity).toBe(2);
  });

  it('[T15] a client that stops reading is cut off while the server goes on, with the real amount that waits', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const slow = await connectLane(world, lane);
    const reading = await connectLane(world, lane);
    expect(await reading.run(SCAN)).toEqual(APPLIED);
    await seamRequest(world, lane.lane, { sku: 'COF-I', proposal: { kind: 'remove' } });
    const [card] = world.services.requests.openCards(lane.lane);
    if (card === undefined) throw new Error('expected a card');
    slow.ws.pause();
    // What the lane sends all its sockets: more than the network between them holds, in steps.
    const cut = (): boolean => linesWith(world, SOCKET_LIMIT_LINES.unsent) > 0;
    for (let step = 0; step < 1_000 && !cut(); step += 1) {
      for (let sent = 0; sent < 100; sent += 1) {
        world.services.bus.card(lane.lane, 'update', card);
      }
      await reading.sync();
      await advance(world, 1_000);
    }
    expect(cut()).toBe(true);
    expect(await reading.run(SCAN)).toEqual(APPLIED);
    expect(reading.closed()).toBeNull();
  });
});

describe('[T15] messages of one socket', () => {
  it.each([
    ['a repeat of an action that ran', 'repeat'],
    ['a message that is no command', 'text'],
    ['a binary frame', 'binary'],
    ['a new command', 'new'],
  ] as const)(
    '[T15] %s is answered up to the limit; the one after it cuts the socket off, and the session goes on with every result',
    async (_name, kind) => {
      const world = await startWorld();
      const lane = await openLane(world);
      const client = await connectLane(world, lane);
      const other = await connectLane(world, lane);
      const scanned = newActionId();
      client.sendAs(scanned, SCAN);
      expect(await client.ack(scanned)).toEqual(APPLIED);

      const sendOne = (): void => {
        if (kind === 'repeat') client.sendAs(scanned, SCAN);
        else if (kind === 'text') client.sendText('{"type":"Scan"}');
        else if (kind === 'binary') client.sendBinary(Buffer.from('{}'));
        else client.send(HEARTBEAT);
      };
      const answers = (): number =>
        client.frames.filter(({ type }) => type === 'Ack' || type === 'Error').length;
      // The scan was the first message.
      for (let sent = 1; sent < MAX_MESSAGES_PER_WINDOW; sent += 1) sendOne();
      await until(() => {
        expect(answers()).toBe(MAX_MESSAGES_PER_WINDOW);
      });
      expect(client.closed()).toBeNull();
      expect(linesWith(world, SOCKET_LIMIT_LINES.messages)).toBe(0);
      if (kind === 'repeat') {
        expect(new Set(client.acksFor(scanned).map((result) => result.outcome))).toEqual(
          new Set(['applied']),
        );
      }

      sendOne();
      sendOne();
      expect(await client.closing()).toEqual(LOST);
      expect(answers()).toBe(MAX_MESSAGES_PER_WINDOW);
      expect(linesWith(world, SOCKET_LIMIT_LINES.messages)).toBe(1);
      expect(client.ofType('Error').map(({ reason }) => reason)).not.toContain('sessionExpired');

      await other.sync();
      expect(other.closed()).toBeNull();
      const back = await connectLane(world, lane);
      back.sendAs(scanned, SCAN);
      expect(await back.ack(scanned)).toEqual(APPLIED);
      expect(lineOf(world, lane.lane, 'COF-I').quantity).toBe(1);
    },
  );
});
