import type { CommandResult, LaneLabel } from '@hear-my-cart/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MINUTE, START_MS } from '../../http/session/test-support.js';
import type * as AdapterModule from '../../services/cashier/adapter.js';
import type { CashierAdapterDeps } from '../../services/cashier/adapter.js';
import type { CashierAction, CashierCapability } from '../../services/index.js';
import {
  SYNC_REQUEST_ID,
  advance,
  basketOf,
  connect,
  connectLane,
  finish,
  lineOf,
  newActionId,
  openLane,
  seamFault,
  seamRequest,
  startWorld,
  until,
  type Draft,
  type RegisterWorld,
} from './test-support.js';

interface AdapterCall {
  readonly capability: CashierCapability;
  readonly action: CashierAction;
  readonly result: Promise<CommandResult>;
}

/** The app's cashier adapter, watched: every call is kept, with what the adapter answered. */
const probe = vi.hoisted(() => ({ calls: [] as AdapterCall[] }));

vi.mock('../../services/cashier/adapter.js', async (importOriginal) => {
  const original = await importOriginal<typeof AdapterModule>();
  return {
    ...original,
    createCashierAdapter: (deps: CashierAdapterDeps) => {
      const adapter = original.createCashierAdapter(deps);
      return Object.freeze({
        act(capability: CashierCapability, action: CashierAction): Promise<CommandResult> {
          const result = adapter.act(capability, action);
          probe.calls.push({ capability, action, result });
          return result;
        },
      });
    },
  };
});

beforeEach(() => {
  probe.calls = [];
});

afterEach(finish);

const APPLIED: CommandResult = { outcome: 'applied' };
const rejected = (reason: string): CommandResult =>
  ({ outcome: 'rejected', reason }) as CommandResult;
const SET_COFFEE_TO_ONE = { sku: 'COF-I', proposal: { kind: 'setQuantity', quantity: 1 } };

/** The adapter calls of the test, without the receipts `sync` sends. */
function calls(): AdapterCall[] {
  return probe.calls.filter(
    (call) => !(call.action.type === 'CardRendered' && call.action.requestId === SYNC_REQUEST_ID),
  );
}

/** How many calls of one command type reached the adapter. */
function callsOf(type: CashierAction['type']): number {
  return calls().filter((call) => call.action.type === type).length;
}

/** The request as the request service holds it, on the lane's current generation. */
function requestOf(world: RegisterWorld, lane: LaneLabel, requestId: string) {
  const basket = basketOf(world, lane);
  const scope = { basketId: basket.id, generation: basket.generation };
  const request = world.services.requests.request(
    scope,
    requestId as Parameters<typeof world.services.requests.request>[1],
  );
  if (request === null) throw new Error('expected the request');
  return request;
}

describe('[T15] only a valid command is read', () => {
  it('[T15] a price, role, lane or other unknown property, a missing field, a wrong type, an unknown type, a binary frame or text that is not JSON gets Error invalidMessage, no Ack, and changes nothing', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const other = await openLane(world);
    const client = await connectLane(world, lane);
    expect(await client.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    const created = await seamRequest(world, lane.lane, SET_COFFEE_TO_ONE);
    await until(() => {
      expect(client.ofType('Card')).toHaveLength(1);
    });
    // The idle period started at START_MS with the last cashier action.
    await advance(world, 10 * MINUTE);
    const basket = basketOf(world, lane.lane);
    const cards = world.services.requests.openCards(lane.lane);
    const before = calls().length;
    const linesBefore = world.capture.lines.length;

    const scan = { type: 'Scan', generation: 1, sku: 'COF-F' };
    const card = {
      generation: 1,
      requestId: created.requestId,
      requestVersion: created.requestVersion,
    };
    const ids = Array.from({ length: 16 }, () => newActionId());
    const commands: object[] = [
      { ...scan, unitPricePaise: 1 },
      { ...scan, priceOverridePaise: 0 },
      { ...scan, role: 'manager' },
      { ...scan, lane: lane.lane },
      { ...scan, lane: other.lane },
      { ...scan, capability: { kind: 'lane', lane: other.lane } },
      { ...scan, extra: true },
      { type: 'Scan', generation: 1 },
      { ...scan, generation: '1' },
      { ...scan, sku: 42 },
      { type: 'SetQuantity', generation: 1, lineId: 'x', expectedLineVersion: 1 },
      { type: 'ApplyRequest', ...card, requestVersion: undefined, approved: true },
      { type: 'Refund', generation: 1 },
      { type: 'ExtendSession', lane: lane.lane },
      { ...scan, actionId: 'not an id!' },
      { type: 'Decline', ...card, requestId: 7 },
    ];
    commands.forEach((command, index) => {
      const actionId = ids[index];
      if (actionId === undefined) throw new Error('expected an action ID');
      client.sendText(JSON.stringify({ actionId, ...command }));
    });
    // A whole command, as a binary frame.
    const binaryId = newActionId();
    client.sendBinary(Buffer.from(JSON.stringify({ ...scan, actionId: binaryId })));
    const texts = [
      'not json',
      '',
      'null',
      '[]',
      '"Scan"',
      '42',
      `{"type":"Heartbeat","actionId":"${newActionId()}"} trailing`,
      '{"type":"Heartbeat"}',
    ];
    for (const text of texts) client.sendText(text);
    const sent = commands.length + 1 + texts.length;

    await until(() => {
      expect(client.ofType('Error')).toHaveLength(sent);
    });
    await client.sync();
    expect(client.ofType('Error')).toEqual(
      Array.from({ length: sent }, () => ({ type: 'Error', reason: 'invalidMessage' })),
    );
    for (const actionId of [...ids, binaryId]) expect(client.acksFor(actionId)).toEqual([]);
    expect(calls().length).toBe(before);
    // Refused frames are not logged.
    expect(world.capture.lines.slice(linesBefore)).toEqual([]);
    expect(basketOf(world, lane.lane)).toEqual(basket);
    expect(world.services.requests.openCards(lane.lane)).toEqual(cards);
    expect(client.ofType('Delta')).toHaveLength(1);

    // The idle period was not restarted: the warning comes when it would have.
    await advance(world, 18 * MINUTE - 1);
    await client.sync();
    expect(client.ofType('SessionWarning')).toEqual([]);
    await advance(world, 1);
    await until(() => {
      expect(client.ofType('SessionWarning')).toEqual([
        { type: 'SessionWarning', expiresAt: START_MS + 30 * MINUTE },
      ]);
    });

    // An action ID of a refused frame was never taken: a valid command may use it.
    const [reused] = ids;
    if (reused === undefined) throw new Error('expected an action ID');
    client.sendAs(reused, scan);
    expect(await client.ack(reused)).toEqual(APPLIED);
    expect(lineOf(world, lane.lane, 'COF-F').quantity).toBe(1);
  });
});

describe('[T09] every command is answered once, and a repeated action ID gets the first result', () => {
  it('[T09] one Ack per command on the sending socket; a repeat on the same socket gets the first result and reaches no service', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const first = await connectLane(world, lane);
    const second = await connectLane(world, lane);

    const scan = first.send({ type: 'Scan', generation: 1, sku: 'COF-F' });
    expect(await first.ack(scan)).toEqual(APPLIED);
    first.sendAs(scan, { type: 'Scan', generation: 1, sku: 'COF-F' });
    await until(() => {
      expect(first.acksFor(scan)).toEqual([APPLIED, APPLIED]);
    });

    // A first result that was a rejection is the result of every repeat.
    const stale = first.send({ type: 'Scan', generation: 9, sku: 'TEA' });
    expect(await first.ack(stale)).toEqual(rejected('staleGeneration'));
    first.sendAs(stale, { type: 'Scan', generation: 1, sku: 'TEA' });
    await until(() => {
      expect(first.acksFor(stale)).toEqual([
        rejected('staleGeneration'),
        rejected('staleGeneration'),
      ]);
    });

    await first.sync();
    await second.sync();
    expect(callsOf('Scan')).toBe(2);
    expect(lineOf(world, lane.lane, 'COF-F').quantity).toBe(1);
    expect(() => lineOf(world, lane.lane, 'TEA')).toThrow();
    expect(first.ofType('Delta')).toHaveLength(1);
    expect(second.ofType('Delta')).toHaveLength(1);
    for (const actionId of [scan, stale]) expect(second.acksFor(actionId)).toEqual([]);
    // Every Ack on the first socket answers a command it sent, once per frame sent.
    expect(first.ofType('Ack')).toHaveLength(5);
  });

  it('[T09] a repeat from another socket of the session, while the first is in flight and after, waits for the first result; the services see it once', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const first = await connectLane(world, lane);
    const second = await connectLane(world, lane);
    await seamFault(world, 'commit', lane.lane, { kind: 'delay', delayMs: 4_000 });

    const scan = { type: 'Scan', generation: 1, sku: 'TEA' };
    const actionId = first.send(scan);
    await first.sync();
    second.sendAs(actionId, scan);
    await second.sync();
    first.sendAs(actionId, scan);
    await first.sync();
    expect(first.acksFor(actionId)).toEqual([]);
    expect(second.acksFor(actionId)).toEqual([]);
    expect(callsOf('Scan')).toBe(1);

    await advance(world, 4_000);
    await until(() => {
      expect(first.acksFor(actionId)).toEqual([APPLIED, APPLIED]);
      expect(second.acksFor(actionId)).toEqual([APPLIED]);
    });
    second.sendAs(actionId, scan);
    await until(() => {
      expect(second.acksFor(actionId)).toEqual([APPLIED, APPLIED]);
    });
    await first.sync();
    expect(callsOf('Scan')).toBe(1);
    expect(lineOf(world, lane.lane, 'TEA').quantity).toBe(1);
    expect(first.ofType('Delta')).toHaveLength(1);
    expect(second.ofType('Delta')).toHaveLength(1);
  });

  it('[T09] a repeat on a socket opened after a reconnect gets the first result and changes nothing', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const first = await connectLane(world, lane);
    const scan = { type: 'Scan', generation: 1, sku: 'BRD' };
    const actionId = first.send(scan);
    expect(await first.ack(actionId)).toEqual(APPLIED);
    first.ws.close();
    await first.closing();
    const basket = basketOf(world, lane.lane);

    const again = await connectLane(world, lane);
    again.sendAs(actionId, scan);
    expect(await again.ack(actionId)).toEqual(APPLIED);
    await again.sync();
    expect(callsOf('Scan')).toBe(1);
    expect(basketOf(world, lane.lane)).toEqual(basket);
    expect(again.ofType('Delta')).toEqual([]);
    expect(lineOf(world, lane.lane, 'BRD').quantity).toBe(1);
  });

  it('[T09] a repeated ApplyRequest sends one register write', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const first = await connectLane(world, lane);
    const second = await connectLane(world, lane);
    expect(await first.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    const created = await seamRequest(world, lane.lane, SET_COFFEE_TO_ONE);
    const approve = {
      type: 'ApplyRequest',
      generation: created.generation,
      requestId: created.requestId,
      requestVersion: created.requestVersion,
    };

    const actionId = first.send(approve);
    expect(await first.ack(actionId)).toEqual(APPLIED);
    await until(() => {
      expect(requestOf(world, lane.lane, created.requestId).status).toBe('VERIFIED');
    });
    first.sendAs(actionId, approve);
    second.sendAs(actionId, approve);
    await until(() => {
      expect(first.acksFor(actionId)).toEqual([APPLIED, APPLIED]);
      expect(second.acksFor(actionId)).toEqual([APPLIED]);
    });
    await first.sync();
    await second.sync();

    expect(callsOf('ApplyRequest')).toBe(1);
    expect(lineOf(world, lane.lane, 'COF-I').quantity).toBe(1);
    for (const client of [first, second]) {
      // LoadSample, then the one write the approval made.
      expect(client.ofType('Delta').map((delta) => delta.lines.length)).toEqual([4, 1]);
      expect(client.ofType('CardUpdate').map((frame) => frame.card.status)).toEqual([
        'APPROVED_PENDING',
        'VERIFIED',
      ]);
    }
  });
});

describe('[T09] commands reach the services as sent, with the session as their only authority', () => {
  it('[T09] the cashier adapter gets each command without its action ID and nothing else, under the session’s capability; ExtendSession never reaches it', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const client = await connectLane(world, lane);
    expect(await client.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    const created = await seamRequest(world, lane.lane, SET_COFFEE_TO_ONE);
    const bread = lineOf(world, lane.lane, 'BRD');
    const rice = lineOf(world, lane.lane, 'RIC');
    const card = { generation: 1, requestId: created.requestId };
    const drafts: Draft[] = [
      { type: 'Scan', generation: 1, sku: 'TEA' },
      {
        type: 'SetQuantity',
        generation: 1,
        lineId: bread.lineId,
        expectedLineVersion: bread.version,
        absoluteQuantity: 3,
      },
      {
        type: 'ApplyRiceOffer',
        generation: 1,
        lineId: rice.lineId,
        expectedLineVersion: rice.version,
      },
      { type: 'IssueCode', generation: 1 },
      { type: 'AcceptPair', generation: 1, offerId: 'offer-none' },
      { type: 'RejectPair', generation: 1, offerId: 'offer-none' },
      { type: 'CardRendered', ...card, requestVersion: created.requestVersion },
      { type: 'Discuss', ...card, requestVersion: 99 },
      { type: 'Decline', ...card, requestVersion: 99 },
      { type: 'CloseReview', ...card, requestVersion: 99 },
      { type: 'ApplyRequest', ...card, requestVersion: 99 },
      { type: 'Ready', generation: 1 },
      { type: 'End', generation: 1, state: 'SCANNING' },
      { type: 'Reset', generation: 1 },
      { type: 'LoadSample', generation: 2 },
      { type: 'Heartbeat' },
    ];
    const results: CommandResult[] = [];
    probe.calls = [];
    for (const draft of drafts) results.push(await client.run(draft));
    expect(await client.run({ type: 'ExtendSession' })).toEqual(APPLIED);
    await client.sync();

    const seen = calls();
    expect(seen.map((call) => call.action)).toStrictEqual(drafts);
    for (const call of seen) {
      expect(call.capability).toStrictEqual({ kind: 'lane', lane: lane.lane });
    }
    // Each Ack carries what the adapter answered.
    expect(await Promise.all(seen.map((call) => call.result))).toEqual(results);
    expect(callsOf('ExtendSession' as CashierAction['type'])).toBe(0);
  });

  it('[T09] a stale generation, line version or request version is refused as the adapter answers, and changes nothing', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const client = await connectLane(world, lane);
    expect(await client.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    const created = await seamRequest(world, lane.lane, SET_COFFEE_TO_ONE);
    const bread = lineOf(world, lane.lane, 'BRD');
    const basket = basketOf(world, lane.lane);
    const request = requestOf(world, lane.lane, created.requestId);
    const card = { generation: 1, requestId: created.requestId };
    probe.calls = [];

    const answers = [
      await client.run({ type: 'Scan', generation: 2, sku: 'TEA' }),
      await client.run({
        type: 'SetQuantity',
        generation: 1,
        lineId: bread.lineId,
        expectedLineVersion: bread.version + 1,
        absoluteQuantity: 2,
      }),
      await client.run({ type: 'ApplyRequest', ...card, requestVersion: request.version + 1 }),
      await client.run({ type: 'CardRendered', ...card, requestVersion: request.version + 1 }),
    ];
    await client.sync();
    expect(answers).toEqual([
      rejected('staleGeneration'),
      rejected('staleVersion'),
      rejected('staleVersion'),
      rejected('staleVersion'),
    ]);
    expect(await Promise.all(calls().map((call) => call.result))).toEqual(answers);
    expect(basketOf(world, lane.lane)).toEqual(basket);
    expect(requestOf(world, lane.lane, created.requestId)).toEqual(request);
    expect(client.ofType('Delta')).toHaveLength(1);
    expect(client.ofType('CardUpdate')).toEqual([]);
  });

  it('[T01] an action naming another lane’s card is refused, and neither basket nor the request changes', async () => {
    const world = await startWorld();
    const laneA = await openLane(world);
    const laneB = await openLane(world);
    const a = await connectLane(world, laneA);
    const b = await connectLane(world, laneB);
    expect(await a.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    expect(await b.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    const created = await seamRequest(world, laneB.lane, SET_COFFEE_TO_ONE);
    await until(() => {
      expect(b.ofType('Card')).toHaveLength(1);
    });
    const basketA = basketOf(world, laneA.lane);
    const basketB = basketOf(world, laneB.lane);
    const request = requestOf(world, laneB.lane, created.requestId);
    const card = {
      generation: created.generation,
      requestId: created.requestId,
      requestVersion: created.requestVersion,
    };
    probe.calls = [];

    for (const type of ['ApplyRequest', 'CardRendered', 'Decline', 'Discuss']) {
      expect(await a.run({ type, ...card })).toEqual(rejected('notFound'));
    }
    await a.sync();
    await b.sync();
    expect(calls()).toHaveLength(4);
    expect(basketOf(world, laneA.lane)).toEqual(basketA);
    expect(basketOf(world, laneB.lane)).toEqual(basketB);
    expect(requestOf(world, laneB.lane, created.requestId)).toEqual(request);
    expect(request.status).toBe('QUEUED');
    expect(b.ofType('CardUpdate')).toEqual([]);
    for (const call of calls()) {
      expect(call.capability).toStrictEqual({ kind: 'lane', lane: laneA.lane });
    }
  });

  it('[T01] after Reset, an action bound to the earlier generation is refused and changes nothing', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const client = await connectLane(world, lane);
    expect(await client.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    expect(await client.run({ type: 'Reset', generation: 1 })).toEqual(APPLIED);
    const basket = basketOf(world, lane.lane);
    expect(basket.generation).toBe(2);

    expect(await client.run({ type: 'Scan', generation: 1, sku: 'TEA' })).toEqual(
      rejected('staleGeneration'),
    );
    expect(await client.run({ type: 'LoadSample', generation: 1 })).toEqual(
      rejected('staleGeneration'),
    );
    await client.sync();
    expect(basketOf(world, lane.lane)).toEqual(basket);
    expect(client.ofType('Snapshot').map((frame) => frame.basket.generation)).toEqual([1, 2]);
    expect(client.ofType('Delta').filter((delta) => delta.generation === 2)).toEqual([]);
  });

  it('[T15] a socket opened with a lane’s cookie acts on that lane only, whatever it sends', async () => {
    const world = await startWorld();
    const laneA = await openLane(world);
    const laneB = await openLane(world);
    const client = await connect(world, { cookie: laneA.cookie });
    await until(() => {
      expect(client.frames.length).toBeGreaterThanOrEqual(2);
    });
    probe.calls = [];
    expect(await client.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    expect(basketOf(world, laneA.lane).lines).toHaveLength(4);
    expect(basketOf(world, laneB.lane).lines).toEqual([]);
    for (const call of calls()) {
      expect(call.capability).toStrictEqual({ kind: 'lane', lane: laneA.lane });
    }
  });
});
