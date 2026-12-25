import type { ActionId, CommandResult, LaneLabel, RequestCard } from '@hear-my-cart/contracts';
import { REGISTER_CLOSE_CODES } from '@hear-my-cart/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

import {
  advance,
  basketOf,
  connect,
  connectLane,
  finish,
  newActionId,
  openLane,
  seamRequest,
  startWorld,
  until,
  type Draft,
  type OpenedLane,
  type RegisterWorld,
  type SocketClient,
} from '../../../apps/server/src/register/ws/test-support.js';
import { CATALOG } from '../../e2e/register/demo-data.js';
import { laneState, laneWithSample } from './t15-support.js';

/*
 * What one browser can ask of the register socket (docs/TRD.md section 14, rate limits). The limits
 * themselves are the server's own and are not written here: each test goes up to an amount no honest
 * cashier reaches and looks at what holds once the server has held the browser off.
 *
 * Time is the server's fake clock, so a flood arrives in one instant of it.
 */

afterEach(finish);

const APPLIED: CommandResult = { outcome: 'applied' };
const SKUS = CATALOG.map(({ sku }) => sku);
const skuAt = (index: number): string => SKUS[index % SKUS.length] ?? 'TEA';

/** Commands in one instant, and sockets of one session: far more than any cashier needs. */
const TOO_MANY_COMMANDS = 3_000;
const TOO_MANY_SOCKETS = 200;
/** What may wait in the server for one browser that reads nothing. */
const TOO_MUCH_HELD = 4 * 1024 * 1024;

/** How many of each item the lane's basket holds. */
function quantitiesOf(world: RegisterWorld, lane: LaneLabel): Record<string, number> {
  const held = Object.fromEntries(SKUS.map((sku) => [sku, 0]));
  for (const line of basketOf(world, lane).lines) {
    held[line.sku] = (held[line.sku] ?? 0) + line.quantity;
  }
  return held;
}

/** No close may tell the browser that its session is over: it would then give the lane up. */
function expectSessionGoesOn(client: SocketClient): void {
  expect(client.closed()?.code).not.toBe(REGISTER_CLOSE_CODES.sessionEnded);
  expect(client.ofType('Error').map(({ reason }) => reason)).not.toContain('sessionExpired');
}

/**
 * The browser comes back with the same cookie, as the page does: at once, then again after a pause,
 * for a minute at most. The new socket starts with a snapshot of the basket as it is.
 */
async function comeBack(world: RegisterWorld, opened: OpenedLane): Promise<SocketClient> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const client = await connectLane(world, opened).catch(() => null);
    if (client !== null && client.closed() === null) {
      expect(client.frames[0]).toMatchObject({
        type: 'Snapshot',
        basket: { lines: basketOf(world, opened.lane).lines },
      });
      return client;
    }
    if (client !== null) expectSessionGoesOn(client);
    await advance(world, 5_000);
  }
  throw new Error('The session took no new socket for a minute.');
}

/** One message of a flood: a command with its action ID, or a text that is no command. */
type Message = { readonly actionId: ActionId; readonly draft: Draft } | { readonly text: string };

interface Flood {
  readonly name: string;
  /** Gives the messages of one flood, one after the other. */
  readonly start: () => (index: number) => Message;
}

const scanOf = (index: number): Message => ({
  actionId: newActionId(),
  draft: { type: 'Scan', generation: 1, sku: skuAt(index) },
});

const FLOODS: readonly Flood[] = [
  { name: 'scans', start: () => scanOf },
  {
    name: 'heartbeats',
    start: () => () => ({ actionId: newActionId(), draft: { type: 'Heartbeat' } }),
  },
  {
    name: 'one scan repeated with its action ID',
    start: () => {
      const once = scanOf(0);
      return () => once;
    },
  },
  { name: 'messages that are no command', start: () => () => ({ text: '{"type":"Scan"}' }) },
];

const FLOOD_CHUNK = 100;
/** How long the server may leave a chunk unanswered before the test takes it for held off. */
const HELD_MS = 500;

/** True once the server has refused a message for being one too many. */
function rateLimited(client: SocketClient): boolean {
  return client.frames.some(
    (frame) =>
      (frame.type === 'Error' && frame.reason === 'rateLimited') ||
      (frame.type === 'Ack' &&
        frame.result.outcome === 'rejected' &&
        frame.result.reason === 'rateLimited'),
  );
}

/**
 * Sends a flood in chunks in one instant until the server holds it off: it closes the socket, answers
 * that it is too much, or leaves messages unanswered. Then sends two chunks more, as a browser
 * that does not listen would. Gives every message sent, and whether the server held it off at all.
 */
async function pour(
  client: SocketClient,
  flood: Flood,
): Promise<{ readonly sent: readonly Message[]; readonly heldOff: boolean }> {
  const next = flood.start();
  const sent: Message[] = [];
  const answers = (): number =>
    client.frames.filter(({ type }) => type === 'Ack' || type === 'Error').length;
  const sendChunk = (): void => {
    for (let count = 0; count < FLOOD_CHUNK; count += 1) {
      const message = next(sent.length);
      sent.push(message);
      if ('text' in message) client.sendText(message.text);
      else client.sendAs(message.actionId, message.draft);
    }
  };
  const heldOff = async (): Promise<boolean> => {
    const deadline = performance.now() + HELD_MS;
    await until(() => {
      const settled = client.closed() !== null || answers() >= sent.length;
      if (!settled && performance.now() < deadline) throw new Error('not all answered yet');
    });
    return client.closed() !== null || rateLimited(client) || answers() < sent.length;
  };

  let held = false;
  while (!held && sent.length < TOO_MANY_COMMANDS) {
    sendChunk();
    held = await heldOff();
  }
  if (held) {
    sendChunk();
    sendChunk();
    await heldOff();
  }
  return { sent, heldOff: held };
}

/** The first result of each action ID this socket was given an answer for. */
function resultsOf(client: SocketClient): Map<ActionId, CommandResult> {
  const results = new Map<ActionId, CommandResult>();
  for (const { actionId, result } of client.ofType('Ack')) {
    if (!results.has(actionId)) results.set(actionId, result);
  }
  return results;
}

describe('[T15] a flood on one register socket', () => {
  it.each(FLOODS)(
    '[T15] $name: the flood is held off, what was accepted ran once and is answered, the session goes on and the other lane is not touched',
    async (flood) => {
      const world = await startWorld();
      const [mine, other] = [await openLane(world), await laneWithSample(world)];
      const neighbour = await connectLane(world, other);
      const client = await connectLane(world, mine);
      const otherBefore = laneState(world, other.lane);

      const { sent, heldOff } = await pour(client, flood);
      expect(heldOff, `${String(sent.length)} messages in one instant were held off`).toBe(true);
      expectSessionGoesOn(client);

      // While the flood is held off, the other lane is as it was and its cashier is served.
      expect(laneState(world, other.lane)).toBe(otherBefore);
      expect(await neighbour.run({ type: 'Scan', generation: 1, sku: 'TEA' })).toEqual(APPLIED);
      expect(neighbour.closed()).toBeNull();

      const again = await comeBack(world, mine);
      client.ws.terminate();
      await advance(world, 60_000);

      // Every command the browser had no answer for is sent again with its action ID, and so are
      // some it had one for: at the pace of a person, each is answered.
      const first = resultsOf(client);
      const commands = new Map<ActionId, Draft>();
      for (const message of sent) {
        if ('draft' in message) commands.set(message.actionId, message.draft);
      }
      const applied = [...first].filter(([, { outcome }]) => outcome === 'applied');
      const repeated = new Map(applied.slice(-10));
      const results = new Map(first);
      for (const [actionId, draft] of commands) {
        if (first.has(actionId) && !repeated.has(actionId)) continue;
        const before = quantitiesOf(world, mine.lane);
        again.sendAs(actionId, draft);
        const result = await again.ack(actionId);
        const known = repeated.get(actionId);
        if (known === undefined) {
          results.set(actionId, result);
        } else {
          expect(result, 'a repeated action is given its first result').toEqual(known);
          expect(quantitiesOf(world, mine.lane), 'and is not run again').toEqual(before);
        }
        await advance(world, 1_000);
      }
      expect(again.closed(), 'the pace of a person is never held off').toBeNull();

      // The basket is what the commands with the result `applied` made it, and nothing else.
      const expected = Object.fromEntries(SKUS.map((sku) => [sku, 0]));
      for (const [actionId, { outcome }] of results) {
        const draft = commands.get(actionId);
        if (outcome !== 'applied' || draft?.type !== 'Scan') continue;
        const sku = String(draft['sku']);
        expected[sku] = (expected[sku] ?? 0) + 1;
      }
      expect(quantitiesOf(world, mine.lane)).toEqual(expected);
      expect(await again.run({ type: 'Heartbeat' })).toEqual(APPLIED);
    },
  );
});

describe('[T15] a great many register sockets for one session', () => {
  it('[T15] they are held off, those that stay open are served, the session goes on and another lane still connects', async () => {
    const world = await startWorld();
    const [mine, other] = [await laneWithSample(world), await laneWithSample(world)];
    const otherBefore = laneState(world, other.lane);

    const opened: SocketClient[] = [];
    for (let count = 0; count < TOO_MANY_SOCKETS; count += 1) {
      const client = await connect(world, { cookie: mine.cookie }).catch(() => null);
      if (client !== null) opened.push(client);
    }
    const open = (): SocketClient[] =>
      opened.filter(
        (client) => client.closed() === null && client.ws.readyState === WebSocket.OPEN,
      );
    await until(() => {
      expect(open().length, 'sockets open at once').toBeLessThan(TOO_MANY_SOCKETS);
    });
    for (const client of opened) expectSessionGoesOn(client);

    const [served] = open();
    if (served === undefined) throw new Error('no socket of the session was left open');
    expect(await served.run({ type: 'Scan', generation: 1, sku: 'TEA' })).toEqual(APPLIED);

    expect(laneState(world, other.lane)).toBe(otherBefore);
    const neighbour = await connectLane(world, other);
    expect(await neighbour.run({ type: 'Heartbeat' })).toEqual(APPLIED);

    for (const client of opened) client.ws.terminate();
    const again = await comeBack(world, mine);
    expect(await again.run({ type: 'Scan', generation: 1, sku: 'TEA' })).toEqual(APPLIED);
    expect(quantitiesOf(world, mine.lane)['TEA']).toBe(3);
    expect(neighbour.closed()).toBeNull();
  });
});

describe('[T15] a browser that reads nothing', () => {
  it('[T15] on a busy lane little is held for it; its command ran once, another tab and another lane go on, and it comes back to the basket as it is', async () => {
    const world = await startWorld();
    const [mine, other] = [await laneWithSample(world), await laneWithSample(world)];
    const neighbour = await connectLane(world, other);
    const tab = await connectLane(world, mine);
    const deaf = await connectLane(world, mine);
    await seamRequest(world, mine.lane, { sku: 'COF-I', proposal: { kind: 'remove' } });
    const [shown] = world.services.requests.openCards(mine.lane);
    if (shown === undefined) throw new Error('expected a card');
    const otherBefore = laneState(world, other.lane);

    deaf.ws.pause();
    const actionId = newActionId();
    const scan: Draft = { type: 'Scan', generation: 1, sku: 'TEA' };
    deaf.sendAs(actionId, scan);
    await until(() => {
      expect(quantitiesOf(world, mine.lane)['TEA']).toBe(2);
    });

    // The lane sends each of its sockets far more than the network between them can hold. The card
    // is one of the lane's own, with the longest name a card may have.
    const card: RequestCard = { ...shown, itemName: '\u20b9'.repeat(80) };
    const size = Buffer.byteLength(JSON.stringify({ type: 'Card', card }));
    const held = (): number =>
      [...world.fastify.websocketServer.clients].reduce(
        (most, socket) => Math.max(most, socket.bufferedAmount),
        0,
      );
    let mostHeld = 0;
    for (let sent = 0; sent < 5 * TOO_MUCH_HELD; sent += 100 * size) {
      for (let count = 0; count < 100; count += 1) {
        world.services.bus.card(mine.lane, 'update', card);
      }
      await tab.sync();
      await advance(world, 1_000);
      mostHeld = Math.max(mostHeld, held());
      if (mostHeld > TOO_MUCH_HELD) break;
    }
    expect(mostHeld, 'bytes held for the browser that reads nothing').toBeLessThanOrEqual(
      TOO_MUCH_HELD,
    );

    expect(tab.closed()).toBeNull();
    expect(await tab.run({ type: 'Scan', generation: 1, sku: 'BRD' })).toEqual(APPLIED);
    expect(laneState(world, other.lane)).toBe(otherBefore);
    expect(await neighbour.run({ type: 'Heartbeat' })).toEqual(APPLIED);

    // Once it reads again it may find its socket closed, but never its session over.
    deaf.ws.resume();
    await until(() => {
      expect(deaf.closed() !== null || deaf.acksFor(actionId).length > 0).toBe(true);
    });
    expectSessionGoesOn(deaf);
    const again = await comeBack(world, mine);
    again.sendAs(actionId, scan);
    expect(await again.ack(actionId)).toEqual(APPLIED);
    expect(quantitiesOf(world, mine.lane)['TEA']).toBe(2);
  });
});

describe('[T15] an honest cashier meets no limit', () => {
  it('[T15] forty items scanned in a minute, with heartbeats in five tabs of the session: every command is acknowledged and no socket closes', async () => {
    const world = await startWorld();
    const mine = await openLane(world);
    const tabs: SocketClient[] = [];
    for (let count = 0; count < 5; count += 1) tabs.push(await connectLane(world, mine));
    const [scanning] = tabs;
    if (scanning === undefined) throw new Error('expected a tab');
    const heartbeatMs = scanning.ofType('Snapshot')[0]?.heartbeatMs;
    if (heartbeatMs === undefined) throw new Error('expected a heartbeat interval');

    const STEP_MS = 500;
    const SCAN_EVERY_MS = 1_500;
    const results: CommandResult[] = [];
    let scans = 0;
    for (let passed = 0; passed < 60_000; passed += STEP_MS) {
      const asked: Promise<CommandResult>[] = [];
      if (passed % heartbeatMs === 0) {
        asked.push(...tabs.map((tab) => tab.run({ type: 'Heartbeat' })));
      }
      if (passed % SCAN_EVERY_MS === 0) {
        asked.push(scanning.run({ type: 'Scan', generation: 1, sku: skuAt(scans) }));
        scans += 1;
      }
      results.push(...(await Promise.all(asked)));
      await advance(world, STEP_MS);
    }
    expect(scans).toBe(40);
    expect(results).toHaveLength(40 + 5 * (60_000 / heartbeatMs));
    expect(results.filter(({ outcome }) => outcome !== 'applied')).toEqual([]);
    expect(quantitiesOf(world, mine.lane)).toEqual(
      Object.fromEntries(SKUS.map((sku) => [sku, 40 / SKUS.length])),
    );
    for (const tab of tabs) {
      await tab.sync();
      expect(tab.closed()).toBeNull();
      expect(tab.ofType('Error')).toEqual([]);
      expect(tab.ofType('Delta')).toHaveLength(40);
    }
  });
});
