import { REGISTER_CLOSE_CODES, type CommandResult } from '@hear-my-cart/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { MINUTE, START_MS } from '../../http/session/test-support.js';
import {
  advance,
  basketOf,
  connect,
  connectLane,
  finish,
  lineOf,
  noteSecret,
  openLane,
  seamRequest,
  startWorld,
  until,
  type Draft,
  type RegisterWorld,
  type SocketClient,
} from './test-support.js';

afterEach(finish);

const APPLIED: CommandResult = { outcome: 'applied' };
const ALREADY_APPLIED: CommandResult = { outcome: 'rejected', reason: 'alreadyApplied' };
const NOT_FOUND: CommandResult = { outcome: 'rejected', reason: 'notFound' };
const SET_COFFEE_TO_ONE = { sku: 'COF-I', proposal: { kind: 'setQuantity', quantity: 1 } };
const SESSION_ENDED = { code: REGISTER_CLOSE_CODES.sessionEnded, reason: 'session ended' };

/** The source health a newly opened socket's Snapshot shows for the lane. */
async function shownHealth(world: RegisterWorld, cookie: string): Promise<string> {
  const client = await connect(world, { cookie });
  const snapshot = await until(() => {
    const [first] = client.ofType('Snapshot');
    if (first === undefined) throw new Error('no snapshot yet');
    return first;
  });
  client.ws.close();
  await client.closing();
  return snapshot.basket.sourceHealth;
}

/** Notes every pairing code a socket was shown, as values no log line may hold. */
function noteCodes(client: SocketClient): void {
  for (const frame of client.ofType('PairingState'))
    if (frame.code !== null) noteSecret(frame.code);
}

describe('[T13] heartbeats keep the lane’s register source live', () => {
  it('[T13] heartbeats keep the lane live; staleAfterMs without one makes it stale, as a new socket’s Snapshot shows; the next heartbeat makes it live again', async () => {
    const world = await startWorld();
    const { heartbeatMs, staleAfterMs } = world.config.timing;
    const lane = await openLane(world);
    const client = await connectLane(world, lane);

    expect(await client.run({ type: 'Heartbeat' })).toEqual(APPLIED);
    for (let beat = 0; beat < 6; beat += 1) {
      await advance(world, heartbeatMs);
      expect(await client.run({ type: 'Heartbeat' })).toEqual(APPLIED);
    }
    expect(await shownHealth(world, lane.cookie)).toBe('live');

    await advance(world, staleAfterMs - 1);
    expect(world.services.store.current(lane.lane)?.sourceHealth).toBe('live');
    expect(await shownHealth(world, lane.cookie)).toBe('live');
    await advance(world, 1);
    expect(world.services.store.current(lane.lane)?.sourceHealth).toBe('stale');
    expect(await shownHealth(world, lane.cookie)).toBe('stale');

    expect(await client.run({ type: 'Heartbeat' })).toEqual(APPLIED);
    expect(world.services.store.current(lane.lane)?.sourceHealth).toBe('live');
    expect(await shownHealth(world, lane.cookie)).toBe('live');

    // Source health reaches a socket in a snapshot only: one for each change, of the same
    // generation and revision, and none for a heartbeat that changed nothing.
    expect(await client.run({ type: 'Heartbeat' })).toEqual(APPLIED);
    await client.sync();
    expect(
      client.frames.filter((frame) => frame.type !== 'Ack').map((frame) => frame.type),
    ).toEqual(['Snapshot', 'PairingState', 'Snapshot', 'Snapshot']);
    const snapshots = client.ofType('Snapshot').map(({ basket }) => basket);
    expect(snapshots.map((basket) => basket.sourceHealth)).toEqual(['live', 'stale', 'live']);
    expect(new Set(snapshots.map((basket) => basket.generation)).size).toBe(1);
    expect(new Set(snapshots.map((basket) => basket.revision)).size).toBe(1);
  });
});

describe('[T07] render receipts', () => {
  it('[T07] CardRendered for a QUEUED card makes it DELIVERED with one CardUpdate; a second receipt, or one after the card closed, changes nothing', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const first = await connectLane(world, lane);
    const second = await connectLane(world, lane);
    expect(await first.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    const created = await seamRequest(world, lane.lane, SET_COFFEE_TO_ONE);
    const receipt = {
      type: 'CardRendered',
      generation: created.generation,
      requestId: created.requestId,
      requestVersion: created.requestVersion,
    };

    expect(await first.run(receipt)).toEqual(APPLIED);
    for (const client of [first, second]) {
      await until(() => {
        expect(client.ofType('CardUpdate').map((frame) => frame.card.status)).toEqual([
          'DELIVERED',
        ]);
      });
    }
    const delivered = world.services.requests.openCards(lane.lane);

    expect(await first.run(receipt)).toEqual(ALREADY_APPLIED);
    expect(await second.run(receipt)).toEqual(ALREADY_APPLIED);
    const [card] = delivered;
    if (card === undefined) throw new Error('expected the card');
    expect(await second.run({ ...receipt, requestVersion: card.requestVersion })).toEqual(
      ALREADY_APPLIED,
    );
    await first.sync();
    await second.sync();
    expect(world.services.requests.openCards(lane.lane)).toEqual(delivered);
    expect(first.ofType('CardUpdate')).toHaveLength(1);
    expect(second.ofType('CardUpdate')).toHaveLength(1);

    // Declined: the card is closed, and a receipt changes nothing.
    expect(
      await first.run({
        type: 'Decline',
        generation: card.generation,
        requestId: card.requestId,
        requestVersion: card.requestVersion,
      }),
    ).toEqual(APPLIED);
    await until(() => {
      expect(second.ofType('CardUpdate').map((frame) => frame.card.status)).toEqual([
        'DELIVERED',
        'DECLINED',
      ]);
    });
    expect(await first.run({ ...receipt, requestVersion: card.requestVersion + 1 })).toEqual(
      ALREADY_APPLIED,
    );
    expect(await first.run(receipt)).toEqual(ALREADY_APPLIED);
    await first.sync();
    await second.sync();
    expect(first.ofType('CardUpdate')).toHaveLength(2);
    expect(second.ofType('CardUpdate')).toHaveLength(2);
    expect(world.services.requests.openCards(lane.lane)).toEqual([]);
  });

  it('[T07] a receipt naming another lane’s card, or a card of another generation, changes nothing', async () => {
    const world = await startWorld();
    const laneA = await openLane(world);
    const laneB = await openLane(world);
    const a = await connectLane(world, laneA);
    const b = await connectLane(world, laneB);
    expect(await a.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    expect(await b.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    const other = await seamRequest(world, laneB.lane, SET_COFFEE_TO_ONE);

    // Another lane's card.
    expect(
      await a.run({
        type: 'CardRendered',
        generation: other.generation,
        requestId: other.requestId,
        requestVersion: other.requestVersion,
      }),
    ).toEqual(NOT_FOUND);
    await b.sync();
    expect(world.services.requests.openCards(laneB.lane).map((card) => card.status)).toEqual([
      'QUEUED',
    ]);
    expect(b.ofType('CardUpdate')).toEqual([]);

    // A card of the earlier generation, and the earlier generation named for a new card.
    const earlier = await seamRequest(world, laneA.lane, SET_COFFEE_TO_ONE);
    expect(await a.run({ type: 'Reset', generation: 1 })).toEqual(APPLIED);
    expect(await a.run({ type: 'LoadSample', generation: 2 })).toEqual(APPLIED);
    const later = await seamRequest(world, laneA.lane, SET_COFFEE_TO_ONE);
    await until(() => {
      expect(a.ofType('Card').map((frame) => frame.card.requestId)).toEqual([
        earlier.requestId,
        later.requestId,
      ]);
    });
    await a.sync();
    const updates = a.ofType('CardUpdate').length;
    const open = world.services.requests.openCards(laneA.lane);

    expect(
      await a.run({
        type: 'CardRendered',
        generation: 1,
        requestId: later.requestId,
        requestVersion: later.requestVersion,
      }),
    ).toEqual(NOT_FOUND);
    expect(
      await a.run({
        type: 'CardRendered',
        generation: 2,
        requestId: earlier.requestId,
        requestVersion: earlier.requestVersion,
      }),
    ).toEqual(NOT_FOUND);
    expect(
      await a.run({
        type: 'CardRendered',
        generation: 1,
        requestId: earlier.requestId,
        requestVersion: earlier.requestVersion,
      }),
    ).not.toEqual(APPLIED);
    await a.sync();
    expect(a.ofType('CardUpdate')).toHaveLength(updates);
    expect(world.services.requests.openCards(laneA.lane)).toEqual(open);
    expect(open.map((card) => [card.requestId, card.status])).toEqual([
      [later.requestId, 'QUEUED'],
    ]);
  });
});

describe('[F08] the idle session', () => {
  it('[F08] every command but Heartbeat and CardRendered restarts the idle period, ExtendSession included', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const client = await connectLane(world, lane);
    expect(await client.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
    const created = await seamRequest(world, lane.lane, SET_COFFEE_TO_ONE);
    const bread = lineOf(world, lane.lane, 'BRD');
    const card = {
      generation: created.generation,
      requestId: created.requestId,
      requestVersion: 99,
    };
    // Whatever each one's result, each restarts the idle period before it reaches the adapter.
    const drafts: Draft[] = [
      { type: 'Scan', generation: 1, sku: 'TEA' },
      {
        type: 'SetQuantity',
        generation: 1,
        lineId: bread.lineId,
        expectedLineVersion: 99,
        absoluteQuantity: 2,
      },
      { type: 'ApplyRiceOffer', generation: 1, lineId: bread.lineId, expectedLineVersion: 99 },
      { type: 'IssueCode', generation: 1 },
      { type: 'AcceptPair', generation: 1, offerId: 'offer-none' },
      { type: 'RejectPair', generation: 1, offerId: 'offer-none' },
      { type: 'ApplyRequest', ...card },
      { type: 'Discuss', ...card },
      { type: 'Decline', ...card },
      { type: 'CloseReview', ...card },
      { type: 'Ready', generation: 1 },
      { type: 'End', generation: 1, state: 'SCANNING' },
      { type: 'Reset', generation: 1 },
      { type: 'LoadSample', generation: 2 },
      { type: 'ExtendSession' },
    ];
    // Each gap is shorter than the idle period less the warning, and longer than half of it: a
    // command that did not restart the period would let the warning through in the next gap.
    let lastAction = START_MS;
    for (const draft of drafts) {
      await advance(world, 20 * MINUTE);
      await client.sync();
      expect(client.ofType('SessionWarning')).toEqual([]);
      await client.run(draft);
      lastAction = world.scheduler.now();
    }
    noteCodes(client);

    await advance(world, 28 * MINUTE - 1);
    await client.sync();
    expect(client.ofType('SessionWarning')).toEqual([]);
    await advance(world, 1);
    await until(() => {
      expect(client.ofType('SessionWarning')).toEqual([
        { type: 'SessionWarning', expiresAt: lastAction + 30 * MINUTE },
      ]);
    });
  });

  it('[F08] a repeated action ID gets the first result and leaves the idle period alone: the warning comes at the first command’s warning time', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const client = await connectLane(world, lane);

    await advance(world, 5 * MINUTE);
    const scan = { type: 'Scan', generation: 1, sku: 'TEA' };
    const actionId = client.send(scan);
    expect(await client.ack(actionId)).toEqual(APPLIED);
    const first = world.scheduler.now();
    expect(first).toBe(START_MS + 5 * MINUTE);

    // Twenty minutes on, the same action ID again: it is answered, and restarts nothing.
    await advance(world, 20 * MINUTE);
    client.sendAs(actionId, scan);
    await until(() => {
      expect(client.acksFor(actionId)).toEqual([APPLIED, APPLIED]);
    });
    expect(basketOf(world, lane.lane).lines.map((line) => line.sku)).toEqual(['TEA']);

    // The idle period runs from the first: its warning is due 28 minutes after it.
    await advance(world, 8 * MINUTE - 1);
    await client.sync();
    expect(client.ofType('SessionWarning')).toEqual([]);
    await advance(world, 1);
    await until(() => {
      expect(client.ofType('SessionWarning')).toEqual([
        { type: 'SessionWarning', expiresAt: first + 30 * MINUTE },
      ]);
    });
  });

  it('[F08] Heartbeat and CardRendered do not restart the idle period', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const client = await connectLane(world, lane);
    expect(await client.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);

    await advance(world, 10 * MINUTE);
    // A card made now, so that its receipt is taken: the seam is not a cashier action.
    const created = await seamRequest(world, lane.lane, SET_COFFEE_TO_ONE);
    expect(await client.run({ type: 'Heartbeat' })).toEqual(APPLIED);
    expect(
      await client.run({
        type: 'CardRendered',
        generation: created.generation,
        requestId: created.requestId,
        requestVersion: created.requestVersion,
      }),
    ).toEqual(APPLIED);
    await advance(world, 18 * MINUTE - 1);
    expect(await client.run({ type: 'Heartbeat' })).toEqual(APPLIED);
    expect(client.ofType('SessionWarning')).toEqual([]);
    await advance(world, 1);
    await until(() => {
      expect(client.ofType('SessionWarning')).toEqual([
        { type: 'SessionWarning', expiresAt: START_MS + 30 * MINUTE },
      ]);
    });
  });

  it('[F08] a standing warning is withdrawn with exactly one SessionWarning null on every socket, by a command or by ExtendSession', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const first = await connectLane(world, lane);
    const second = await connectLane(world, lane);

    await advance(world, 28 * MINUTE);
    const warned = { type: 'SessionWarning', expiresAt: START_MS + 30 * MINUTE };
    for (const client of [first, second]) {
      await until(() => {
        expect(client.ofType('SessionWarning')).toEqual([warned]);
      });
    }
    expect(await first.run({ type: 'Scan', generation: 1, sku: 'TEA' })).toEqual(APPLIED);
    for (const client of [first, second]) {
      await until(() => {
        expect(client.ofType('SessionWarning')).toEqual([
          warned,
          { type: 'SessionWarning', expiresAt: null },
        ]);
      });
    }
    const scanned = world.scheduler.now();

    await advance(world, 28 * MINUTE);
    const again = { type: 'SessionWarning', expiresAt: scanned + 30 * MINUTE };
    expect(await second.run({ type: 'ExtendSession' })).toEqual(APPLIED);
    for (const client of [first, second]) {
      await until(() => {
        expect(client.ofType('SessionWarning')).toEqual([
          warned,
          { type: 'SessionWarning', expiresAt: null },
          again,
          { type: 'SessionWarning', expiresAt: null },
        ]);
      });
      await client.sync();
      expect(client.ofType('SessionWarning')).toHaveLength(4);
    }
    // A cashier action with no warning standing withdraws nothing.
    expect(await first.run({ type: 'ExtendSession' })).toEqual(APPLIED);
    await first.sync();
    expect(first.ofType('SessionWarning')).toHaveLength(4);
  });

  it('[F08] at idle expiry every socket of the lane gets Error sessionExpired, then 4001, and nothing after; its cookie then opens nothing; another lane goes on', async () => {
    const world = await startWorld();
    const lane = await openLane(world);
    const otherLane = await openLane(world);
    const first = await connectLane(world, lane);
    const second = await connectLane(world, lane);
    const other = await connectLane(world, otherLane);
    await advance(world, 10 * MINUTE);
    expect(await other.run({ type: 'Scan', generation: 1, sku: 'TEA' })).toEqual(APPLIED);

    await advance(world, 20 * MINUTE);
    for (const client of [first, second]) {
      expect(await client.closing()).toEqual(SESSION_ENDED);
      expect(client.frames.map((frame) => frame.type)).toEqual([
        'Snapshot',
        'PairingState',
        'SessionWarning',
        'Error',
      ]);
      expect(client.frames.at(-1)).toEqual({ type: 'Error', reason: 'sessionExpired' });
    }
    expect(world.services.store.current(lane.lane)).toBeNull();

    const late = await connect(world, { cookie: lane.cookie });
    expect(await late.closing()).toEqual(SESSION_ENDED);
    expect(late.texts).toEqual([]);

    expect(await other.run({ type: 'Heartbeat' })).toEqual(APPLIED);
    expect(other.closed()).toBeNull();
    expect(other.ofType('Error')).toEqual([]);
    expect(basketOf(world, otherLane.lane).lines).toHaveLength(1);
  });
});
