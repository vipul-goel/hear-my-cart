import {
  ActionIdSchema,
  type ActionId,
  type BasketId,
  type Generation,
  type LaneLabel,
  type Revision,
  type ServerEvent,
} from '@hear-my-cart/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { START_MS } from '../../http/session/test-support.js';
import { createLineCapture, type LineCapture } from '../../logging/index.js';
import {
  advance,
  basketOf,
  confirmCaller,
  connect,
  connectLane,
  expectQuietLines,
  finish,
  noteSecret,
  openLane,
  seamFault,
  seamRequest,
  startWorld,
  until,
  type RegisterWorld,
  type SocketClient,
} from './test-support.js';

afterEach(finish);

const APPLIED = { outcome: 'applied' } as const;
const REQUEST_OPEN = { outcome: 'rejected', reason: 'requestOpen' } as const;

/** The fixture catalog as the register sells it: the rice offer's discount, and null elsewhere. */
const CATALOG = [
  {
    sku: 'COF-I',
    variant: 'std',
    name: 'Instant coffee',
    size: '200 g',
    unitPricePaise: 24_000,
    offerDiscountPaise: null,
  },
  {
    sku: 'RIC',
    variant: 'std',
    name: 'Rice',
    size: '5 kg',
    unitPricePaise: 40_000,
    offerDiscountPaise: 4_000,
  },
  {
    sku: 'BRD',
    variant: 'std',
    name: 'Bread',
    size: '400 g',
    unitPricePaise: 10_000,
    offerDiscountPaise: null,
  },
  {
    sku: 'TEA',
    variant: 'std',
    name: 'Tea',
    size: '250 g',
    unitPricePaise: 16_000,
    offerDiscountPaise: null,
  },
  {
    sku: 'COF-F',
    variant: 'std',
    name: 'Filter coffee',
    size: '200 g',
    unitPricePaise: 26_000,
    offerDiscountPaise: null,
  },
];

const SET_COFFEE_TO_ONE = { sku: 'COF-I', proposal: { kind: 'setQuantity', quantity: 1 } };

/** The pairing frames the services would send for the lane now: its state, and its offer if any. */
function pairingNow(world: RegisterWorld, lane: LaneLabel): ServerEvent[] {
  const view = world.services.pairing.laneView(lane);
  if (view === null) throw new Error('expected pairing to know the lane');
  const { generation } = view;
  const { status, code, codeExpiresAt, voidReason } = view.state;
  const frames: ServerEvent[] = [
    { type: 'PairingState', generation, status, code, codeExpiresAt, voidReason },
  ];
  if (view.offer !== null) {
    const { offerId, expiresAt } = view.offer;
    frames.push({ type: 'PairingOffer', generation, offerId, expiresAt });
  }
  return frames;
}

/** An action ID with no digit in it, noted as a value no log line may hold. */
function fixedActionId(text: string): ActionId {
  expect(text).not.toMatch(/\d/);
  noteSecret(text);
  return ActionIdSchema.parse(text);
}

/** The frames on a socket that are not Acks, which every socket of the lane receives alike. */
function laneFrames(client: SocketClient): ServerEvent[] {
  return client.frames.filter((frame) => frame.type !== 'Ack');
}

describe('[T07] what a socket is sent on connect', () => {
  it('[F08] a new lane: its empty basket, the catalog with its offer, the configured heartbeat and the idle pairing state, and nothing else', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const client = await connectLane(world, lane);
    await client.sync();

    expect(laneFrames(client)).toEqual([
      {
        type: 'Snapshot',
        basket: basketOf(world, lane.lane),
        catalog: CATALOG,
        heartbeatMs: 5_000,
        serverTime: START_MS,
      },
      {
        type: 'PairingState',
        generation: 1,
        status: 'idle',
        code: null,
        codeExpiresAt: null,
        voidReason: null,
      },
    ]);
    expect(basketOf(world, lane.lane)).toMatchObject({
      generation: 1,
      revision: 0,
      state: 'SCANNING',
      lines: [],
      totalPaise: 0,
      lane: lane.lane,
    });
  });

  it('[T07] Snapshot, PairingState, PairingOffer, a Card per open card, then the standing SessionWarning, as the services hold them', async () => {
    const world = await startWorld({
      env: { HEARTBEAT_MS: '2500', SESSION_IDLE_MS: '60000', SESSION_WARN_MS: '50000' },
    });
    const lane = await openLane(world);
    const first = await connectLane(world, lane);
    expect(await first.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    expect(await first.run({ type: 'IssueCode', generation: 1 })).toEqual(APPLIED);
    const issued = await until(() => {
      const state = first.ofType('PairingState').find((frame) => frame.status === 'issued');
      if (state?.code == null) throw new Error('no code yet');
      return state.code;
    });
    noteSecret(issued);
    confirmCaller(world, issued);
    const created = await seamRequest(world, lane.lane, SET_COFFEE_TO_ONE);
    await advance(world, 10_000);
    await until(() => {
      expect(first.ofType('SessionWarning')).toEqual([
        { type: 'SessionWarning', expiresAt: START_MS + 60_000 },
      ]);
    });

    const second = await connect(world, { cookie: lane.cookie });
    await until(() => {
      expect(second.frames).toHaveLength(5);
    });
    const [card, ...more] = world.services.requests.openCards(lane.lane);
    expect(more).toEqual([]);
    expect(card?.requestId).toBe(created.requestId);
    expect(second.frames).toEqual([
      {
        type: 'Snapshot',
        basket: basketOf(world, lane.lane),
        catalog: CATALOG,
        heartbeatMs: 2_500,
        serverTime: START_MS + 10_000,
      },
      ...pairingNow(world, lane.lane),
      { type: 'Card', card },
      { type: 'SessionWarning', expiresAt: START_MS + 60_000 },
    ]);
    expect(second.frames.map((frame) => frame.type)).toEqual([
      'Snapshot',
      'PairingState',
      'PairingOffer',
      'Card',
      'SessionWarning',
    ]);
    expect(second.ofType('PairingState')[0]?.status).toBe('confirmed');
    expect(second.ofType('Snapshot')[0]?.basket.lines).toHaveLength(4);
  });

  it('[T07] a socket opened after a card was rendered gets that card once, as it stands', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const first = await connectLane(world, lane);
    expect(await first.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    const created = await seamRequest(world, lane.lane, SET_COFFEE_TO_ONE);
    const shown = await until(() => {
      const [frame] = first.ofType('Card');
      if (frame === undefined) throw new Error('no card yet');
      return frame.card;
    });
    expect(shown).toMatchObject({ requestId: created.requestId, status: 'QUEUED' });

    const receipt = {
      type: 'CardRendered',
      generation: shown.generation,
      requestId: shown.requestId,
      requestVersion: shown.requestVersion,
    };
    expect(await first.run(receipt)).toEqual(APPLIED);
    await until(() => {
      expect(first.ofType('CardUpdate').map((frame) => frame.card.status)).toEqual(['DELIVERED']);
    });
    first.ws.close();
    await first.closing();

    const again = await connect(world, { cookie: lane.cookie });
    await until(() => {
      expect(again.frames).toHaveLength(3);
    });
    await again.sync();
    expect(again.ofType('Card').map((frame) => frame.card)).toEqual(
      world.services.requests.openCards(lane.lane),
    );
    expect(again.ofType('Card').map((frame) => [frame.card.requestId, frame.card.status])).toEqual([
      [created.requestId, 'DELIVERED'],
    ]);
    expect(again.ofType('CardUpdate')).toEqual([]);
  });
});

describe('[T01] lanes are isolated', () => {
  it('[T01] two lanes with two sockets each: each lane frame reaches both sockets of its lane and none of the other, and an Ack only the sending socket', async () => {
    const world = await startWorld();
    const laneA = await openLane(world);
    const laneB = await openLane(world);
    const [a1, a2, b1, b2] = [
      await connectLane(world, laneA),
      await connectLane(world, laneA),
      await connectLane(world, laneB),
      await connectLane(world, laneB),
    ] as [SocketClient, SocketClient, SocketClient, SocketClient];

    const sentA = [
      a1.send({ type: 'LoadSample', generation: 1 }),
      a1.send({ type: 'Scan', generation: 1, sku: 'TEA' }),
      a1.send({ type: 'IssueCode', generation: 1 }),
    ];
    for (const actionId of sentA) expect(await a1.ack(actionId)).toEqual(APPLIED);
    const code = await until(() => {
      const state = a2.ofType('PairingState').find((frame) => frame.status === 'issued');
      if (state?.code == null) throw new Error('no code yet');
      return state.code;
    });
    noteSecret(code);
    await seamRequest(world, laneA.lane, SET_COFFEE_TO_ONE);
    // Lane B's frames are searched for lane A's code below. Its action IDs are fixed and hold no
    // digit, since a random ID in an Ack could hold the code by chance.
    const loadB = fixedActionId('load-on-lane-b');
    b2.sendAs(loadB, { type: 'LoadSample', generation: 1 });
    const sentB = [loadB];
    expect(await b2.ack(loadB)).toEqual(APPLIED);
    await until(() => {
      expect(a2.ofType('Card')).toHaveLength(1);
      expect(b1.ofType('Delta')).toHaveLength(1);
    });
    for (const client of [a1, a2]) await client.sync();
    await b1.sync(fixedActionId('sync-of-b-first'));
    await b2.sync(fixedActionId('sync-of-b-second'));

    // Each lane's two sockets saw the same frames, of their own lane only.
    expect(laneFrames(a2)).toEqual(laneFrames(a1));
    expect(laneFrames(b2)).toEqual(laneFrames(b1));
    const basketA = basketOf(world, laneA.lane);
    const basketB = basketOf(world, laneB.lane);
    expect(basketA.id).not.toBe(basketB.id);
    for (const [client, own] of [
      [a1, basketA],
      [b1, basketB],
    ] as const) {
      for (const frame of client.frames) {
        if (frame.type === 'Snapshot') expect(frame.basket.id).toBe(own.id);
        if (frame.type === 'Delta') expect(frame.basketId).toBe(own.id);
      }
    }
    expect(laneFrames(a1).map((frame) => frame.type)).toEqual([
      'Snapshot',
      'PairingState',
      'Delta',
      'Delta',
      'PairingState',
      'Card',
    ]);
    expect(laneFrames(b1).map((frame) => frame.type)).toEqual([
      'Snapshot',
      'PairingState',
      'Delta',
    ]);

    // Acks: only on the socket that sent the command.
    for (const actionId of sentA) {
      expect(a1.acksFor(actionId)).toEqual([APPLIED]);
      for (const other of [a2, b1, b2]) expect(other.acksFor(actionId)).toEqual([]);
    }
    for (const actionId of sentB) {
      expect(b2.acksFor(actionId)).toEqual([APPLIED]);
      for (const other of [a1, a2, b1]) expect(other.acksFor(actionId)).toEqual([]);
    }

    // The code shown on lane A appears on no socket of lane B, and lane A's label neither.
    for (const client of [b1, b2]) {
      const text = client.texts.join('\n');
      expect(text).not.toContain(code);
      expect(text).not.toContain(laneA.lane);
    }
    for (const client of [a1, a2]) expect(client.texts.join('\n')).not.toContain(laneB.lane);
  });
});

describe('[T15] the log check after each register socket test', () => {
  it('[T15] a code that only the logger’s own time holds passes; the same digits anywhere else fail', () => {
    const code = '314815';
    const line = { level: 30, time: Number(`1798477${code}`), msg: 'a line' };
    const captureOf = (text: string): LineCapture => {
      const capture = createLineCapture();
      capture.destination.write(`${text}\n`);
      return capture;
    };
    const quiet = captureOf(JSON.stringify(line));
    expect(quiet.lines.join('')).toContain(code);
    expect(() => expectQuietLines(quiet, [code])).not.toThrow();
    for (const leak of [
      { count: Number(code) },
      { durationMs: Number(code) },
      { detail: { time: Number(code) } },
      { note: `code ${code}` },
      { msg: `heard ${code}` },
    ]) {
      const leaked = captureOf(JSON.stringify({ ...line, ...leak }));
      // The list of leaked values is not empty: the search for the value itself failed.
      expect(() => expectQuietLines(leaked, [code])).toThrow(/to deeply equal \[\]/);
    }
    // A key written twice would lose its first value in parsing.
    const twice = captureOf(`{"level":30,"time":1,"note":"${code}","note":"x"}`);
    expect(() => expectQuietLines(twice, [code])).toThrow(/not the same after parsing/);
  });
});

describe('[F08] End and Reset on the socket', () => {
  it('[F08] Ready and End: one Delta each, from the revision of the frame before, the last to CLOSED', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const client = await connectLane(world, lane);

    for (const command of [
      { type: 'LoadSample', generation: 1 },
      { type: 'Scan', generation: 1, sku: 'COF-F' },
      { type: 'Ready', generation: 1 },
      { type: 'End', generation: 1, state: 'READY' },
    ]) {
      expect(await client.run(command)).toEqual(APPLIED);
    }
    await client.sync();

    const deltas = client.ofType('Delta');
    expect(deltas.map((delta) => [delta.fromRevision, delta.revision, delta.state])).toEqual([
      [0, 1, 'SCANNING'],
      [1, 2, 'SCANNING'],
      [2, 3, 'READY'],
      [3, 4, 'CLOSED'],
    ]);
    expect(deltas.map((delta) => delta.lines.length)).toEqual([4, 1, 0, 0]);
    const closed = basketOf(world, lane.lane);
    expect(deltas.at(-1)).toEqual({
      type: 'Delta',
      basketId: closed.id,
      generation: 1,
      fromRevision: 3,
      revision: 4,
      lines: [],
      totalPaise: closed.totalPaise,
      state: 'CLOSED',
    });
    expect(closed.totalPaise).toBe(114_000 + 26_000);
  });

  it('[F08] End while scanning cancels: one Delta to CLOSED', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const client = await connectLane(world, lane);
    expect(await client.run({ type: 'Scan', generation: 1, sku: 'BRD' })).toEqual(APPLIED);
    expect(await client.run({ type: 'End', generation: 1, state: 'SCANNING' })).toEqual(APPLIED);
    await client.sync();
    expect(
      client.ofType('Delta').map((delta) => [delta.fromRevision, delta.revision, delta.state]),
    ).toEqual([
      [0, 1, 'SCANNING'],
      [1, 2, 'CLOSED'],
    ]);
  });

  it('[F08] a Ready or End blocked by an open request: the lane hears closeBlocked, and the Ack, rejected requestOpen, is the only frame a socket gets for it', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const client = await connectLane(world, lane);
    const other = await connectLane(world, lane);
    expect(await client.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    // Ready while no request is open; a request opened on the ready basket then blocks both Ready
    // and End (End from SCANNING would cancel the lane instead).
    expect(await client.run({ type: 'Ready', generation: 1 })).toEqual(APPLIED);
    await seamRequest(world, lane.lane, SET_COFFEE_TO_ONE);
    const basket = basketOf(world, lane.lane);
    expect(basket.state).toBe('READY');
    await client.sync();
    await other.sync();
    const before = { client: client.frames.length, other: other.frames.length };

    // Everything the lane's subscribers are delivered while the two are refused.
    const heard: string[] = [];
    const unsubscribe = world.services.bus.subscribeLane(lane.lane, (message) => {
      heard.push(message.kind === 'event' ? message.event.kind : message.kind);
    });
    const ready = client.send({ type: 'Ready', generation: 1 });
    expect(await client.ack(ready)).toEqual(REQUEST_OPEN);
    const end = client.send({ type: 'End', generation: 1, state: 'READY' });
    expect(await client.ack(end)).toEqual(REQUEST_OPEN);
    unsubscribe();
    expect(heard).toEqual(['closeBlocked', 'closeBlocked']);

    // The sender got its two Acks, then the Ack of its receipt; the other socket only the Ack of
    // its own receipt.
    await client.sync();
    await other.sync();
    expect(client.frames.slice(before.client).map((frame) => frame.type)).toEqual([
      'Ack',
      'Ack',
      'Ack',
    ]);
    expect(client.acksFor(ready)).toEqual([REQUEST_OPEN]);
    expect(client.acksFor(end)).toEqual([REQUEST_OPEN]);
    expect(other.frames.slice(before.other).map((frame) => frame.type)).toEqual(['Ack']);
    expect(basketOf(world, lane.lane)).toEqual(basket);
  });

  it('[T01] Reset: the new generation’s Snapshot, then its PairingState, and a card of the earlier generation still gets its update', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const first = await connectLane(world, lane);
    const second = await connectLane(world, lane);
    expect(await first.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    const created = await seamRequest(world, lane.lane, SET_COFFEE_TO_ONE);
    // The approved write is lost: the card waits, then turns UNCERTAIN 10 s after approval.
    await seamFault(world, 'commit', lane.lane, { kind: 'lost' });
    expect(
      await first.run({
        type: 'ApplyRequest',
        generation: 1,
        requestId: created.requestId,
        requestVersion: created.requestVersion,
      }),
    ).toEqual(APPLIED);
    await until(() => {
      expect(second.ofType('CardUpdate').map((frame) => frame.card.status)).toEqual([
        'APPROVED_PENDING',
      ]);
    });

    expect(await first.run({ type: 'Reset', generation: 1 })).toEqual(APPLIED);
    await advance(world, 10_000);

    for (const client of [first, second]) {
      await until(() => {
        expect(client.ofType('CardUpdate').map((frame) => frame.card.status)).toEqual([
          'APPROVED_PENDING',
          'UNCERTAIN',
        ]);
      });
      await client.sync();
      const frames = laneFrames(client);
      const at = (match: (frame: ServerEvent) => boolean): number => frames.findIndex(match);
      const closedOld = at(
        (frame) => frame.type === 'Delta' && frame.generation === 1 && frame.state === 'CLOSED',
      );
      const snapshot = at((frame) => frame.type === 'Snapshot' && frame.basket.generation === 2);
      const pairing = at((frame) => frame.type === 'PairingState' && frame.generation === 2);
      const uncertain = at(
        (frame) => frame.type === 'CardUpdate' && frame.card.status === 'UNCERTAIN',
      );
      expect(closedOld).toBeGreaterThan(-1);
      expect(snapshot).toBeGreaterThan(closedOld);
      expect(pairing).toBeGreaterThan(snapshot);
      expect(uncertain).toBeGreaterThan(pairing);

      expect(frames[snapshot]).toMatchObject({
        type: 'Snapshot',
        basket: { generation: 2, revision: 0, state: 'SCANNING', lines: [], totalPaise: 0 },
        catalog: CATALOG,
      });
      expect(frames[pairing]).toEqual({
        type: 'PairingState',
        generation: 2,
        status: 'idle',
        code: null,
        codeExpiresAt: null,
        voidReason: null,
      });
      expect(frames[uncertain]).toMatchObject({
        card: { requestId: created.requestId, generation: 1 },
      });
      // Nothing of generation 1's basket follows the new snapshot.
      expect(
        frames.slice(snapshot).some((frame) => frame.type === 'Delta' && frame.generation === 1),
      ).toBe(false);
    }
    expect(first.ofType('Snapshot')[1]?.basket).toEqual(basketOf(world, lane.lane));
  });

  it('[F08] a basket change at or below the revision a socket was last sent, or of an earlier generation, sends nothing; one above it sends one Delta from that revision', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const client = await connectLane(world, lane);
    expect(await client.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    expect(await client.run({ type: 'Scan', generation: 1, sku: 'TEA' })).toEqual(APPLIED);
    const old = basketOf(world, lane.lane);
    expect(old.revision).toBe(2);

    // The services never publish these; a producer fault stands in, through the app's own bus.
    const ready = (basketId: BasketId, generation: Generation, revision: Revision) => {
      world.services.bus.publish({
        kind: 'basketStateChanged',
        basketId,
        generation,
        revision,
        payload: { from: 'SCANNING', to: 'READY', reason: 'ready' },
      });
    };
    /** The types of the frames a publish sends, followed by the Ack of a receipt sent after it. */
    const framesAfter = async (publish: () => void): Promise<string[]> => {
      await client.sync();
      const before = client.frames.length;
      publish();
      await client.sync();
      return client.frames.slice(before).map((frame) => frame.type);
    };

    expect(
      await framesAfter(() => {
        ready(old.id, 1, 2);
        ready(old.id, 1, 1);
      }),
    ).toEqual(['Ack']);

    expect(await client.run({ type: 'Reset', generation: 1 })).toEqual(APPLIED);
    const current = basketOf(world, lane.lane);
    expect([current.generation, current.revision]).toEqual([2, 0]);
    expect(
      await framesAfter(() => {
        ready(old.id, 1, 10);
      }),
    ).toEqual(['Ack']);

    expect(
      await framesAfter(() => {
        ready(current.id, 2, 5);
      }),
    ).toEqual(['Delta', 'Ack']);
    expect(client.ofType('Delta').at(-1)).toEqual({
      type: 'Delta',
      basketId: current.id,
      generation: 2,
      fromRevision: 0,
      revision: 5,
      lines: [],
      totalPaise: 0,
      state: 'READY',
    });
    expect(client.ofType('Delta').map((delta) => [delta.generation, delta.revision])).toEqual([
      [1, 1],
      [1, 2],
      [1, 3],
      [2, 5],
    ]);
    // No listener failed on them: nothing was logged as a warning or an error.
    const level = (record: Record<string, unknown>) => record['level'];
    expect(
      world.capture.records().filter((record) => {
        const value = level(record);
        return typeof value === 'number' && value >= 40;
      }),
    ).toEqual([]);
  });
});
