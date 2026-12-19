import type { CommandResult, LaneLabel, Request, RequestStatus } from '@hear-my-cart/contracts';
import type { Announcement, BasketScope } from '@hear-my-cart/domain/effects';
import type { RequestBook } from '@hear-my-cart/domain/requests';
import { describe, expect, it, vi } from 'vitest';

import { callHandle } from '../services/bus/test-support.js';
import type * as StoreModule from '../services/store/index.js';
import {
  APPLIED,
  CALL_A,
  CALL_B,
  COFFEE,
  DISCARD_FAILURE,
  LANE_A,
  LANE_B,
  TEA,
  createWiringWorld,
  twoLinkedLanes,
  type ConnectedCall,
  type WiringWorld,
} from './test-support.js';

/*
 * The end of a call, and the end of its lane, with the register's own services: two lanes with a
 * call linked to each through the composition root's facades. Lane A and call A are the subject;
 * lane B and call B must never hear of it.
 */

/**
 * Every store core built in this file, oldest first. The store is the real one; it is kept here
 * only so that a test can read the request book of a generation, which no service shows.
 */
const cores = vi.hoisted(() => [] as StoreModule.StoreCore[]);

vi.mock('../services/store/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof StoreModule>();
  return {
    ...original,
    createStoreCore: (deps: StoreModule.StoreCoreDeps): StoreModule.StoreCore => {
      const core = original.createStoreCore(deps);
      cores.push(core);
      return core;
    },
  };
});

/** A world, and the draft that each request book of its own store holds now. */
function worldWithBooks(): {
  readonly world: WiringWorld;
  readonly draftIn: (at: BasketScope) => RequestBook['draft'];
} {
  const built = cores.length;
  const world = createWiringWorld();
  const core = cores[built];
  if (core === undefined || cores.length !== built + 1) {
    throw new Error('expected the world to build one store');
  }
  return {
    world,
    draftIn(at) {
      const generation = core.generation(at);
      if (generation === null) throw new Error('expected the store to hold the generation');
      return generation.book.draft;
    },
  };
}

const DRAFT_NOT_FOUND = { ok: false, error: 'draftNotFound' } as const;

const UNAPPROVED: readonly RequestStatus[] = ['QUEUED', 'DELIVERED', 'DISCUSS'];
const APPROVED: readonly RequestStatus[] = ['APPROVED_PENDING', 'UNCERTAIN'];

/** What the subject's bystanders look like now. */
function bystanders(world: WiringWorld, atB: BasketScope) {
  return {
    basket: world.services.store.current(LANE_B),
    link: world.services.pairing.linkOf(CALL_B),
    cards: world.services.requests.openCards(LANE_B),
    from: world.timeline.length,
    atB,
  };
}

/** Nothing of lane A's end, or of call A's, reached lane B, call B or lane B's basket. */
function expectUntouched(world: WiringWorld, before: ReturnType<typeof bystanders>): void {
  expect(world.laneMessages(LANE_B, before.from)).toEqual([]);
  expect(world.callMessages(CALL_B, 'bus', before.from)).toEqual([]);
  expect(world.callMessages(CALL_B, 'heard', before.from)).toEqual([]);
  expect(world.services.store.current(LANE_B)).toEqual(before.basket);
  expect(world.services.pairing.linkOf(CALL_B)).toEqual({ lane: LANE_B, ...before.atB });
  expect(world.services.pairing.linkOf(CALL_B)).toEqual(before.link);
  expect(world.services.requests.openCards(LANE_B)).toEqual(before.cards);
}

/** No card of lane A that the cashier has not approved is still active. */
function expectNoUnapprovedCard(world: WiringWorld, lane: LaneLabel = LANE_A): void {
  for (const card of world.services.requests.openCards(lane)) {
    expect(APPROVED).toContain(card.status);
    expect(card.actions).toEqual([]);
  }
}

/** The call hangs up: the teardown runs once, revokes its pairing and writes to no basket. */
function hangUp(world: WiringWorld, call: ConnectedCall, at: BasketScope): number {
  const basket = world.services.store.current(LANE_A)?.basket;
  const from = world.timeline.length;
  expect(world.hangUp(call, 'socket')).toBe('ended');
  expect(world.hangUp(call, 'status')).toBe('already-ended');

  expect(world.teardowns()).toEqual([{ call: call.handle, source: 'socket', outcome: 'ended' }]);
  expect(world.services.store.current(LANE_A)?.basket).toEqual(basket);
  expect(world.services.pairing.linkOf(call.handle)).toBeNull();
  expect(world.services.pairing.callPairing(call.handle).state).toBe('unpaired');
  expect(world.services.pairing.laneView(LANE_A)?.generation).toBe(at.generation);
  expect(world.services.pairing.laneView(LANE_A)?.state.status).not.toBe('linked');
  // The call heard nothing once it ended, and its facades follow no basket any more.
  expect(world.callMessages(call.handle, 'heard', from)).toEqual([]);
  expect(call.facades.query.view()).toEqual({ available: false, reason: 'notLinked' });
  expect(call.facades.draft.current()).toBeNull();
  expect(call.facades.session.standing()).toEqual({ state: 'unpaired', failedAttempts: 0 });
  return from;
}

/**
 * What the request book of lane A's generation announces from now on to the call linked there. The
 * bus counts this listener as linked to the generation, though pairing never linked it: it stands
 * for any call that could be linked there while a request of the generation is still open.
 */
function overhear(world: WiringWorld, at: BasketScope): Announcement[] {
  const heard: Announcement[] = [];
  const listener = callHandle('overhears');
  world.services.bus.subscribeCall(listener, (message) => {
    if (message.kind === 'announcement') heard.push(message.announcement);
  });
  world.services.bus.link(listener, { lane: LANE_A, ...at });
  return heard;
}

/** The call drafts and sends a request on coffee, through its own facades. */
function sendCoffee(world: WiringWorld, call: ConnectedCall): Request {
  return world.send(call, LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
}

/** The request as the services hold it now. */
function now(world: WiringWorld, at: BasketScope, request: Request): Request {
  const found = world.services.requests.request(at, request.requestId);
  if (found === null) throw new Error('expected the request');
  return found;
}

/** Drives a sent request to a status the cashier can reach on lane A. */
async function driveTo(
  world: WiringWorld,
  at: BasketScope,
  sent: Request,
  status: RequestStatus,
): Promise<Request> {
  if (status === 'QUEUED') return now(world, at, sent);
  expect(await world.onCard(LANE_A, 'CardRendered', now(world, at, sent))).toEqual(APPLIED);
  if (status === 'DISCUSS') {
    expect(await world.onCard(LANE_A, 'Discuss', now(world, at, sent))).toEqual(APPLIED);
  }
  const request = now(world, at, sent);
  expect(request.status).toBe(status);
  return request;
}

/** The shopper withdraws a request the call sent, with a fresh consent, through its own facades. */
function withdraw(
  world: WiringWorld,
  call: ConnectedCall,
  request: Request,
): ReturnType<ConnectedCall['facades']['request']['withdraw']> {
  return call.facades.request.withdraw(
    world.consent(
      call.handle,
      { kind: 'withdrawal', requestId: request.requestId },
      request.version,
    ),
  );
}

/** A status that closes a request, and how the request the call sent on lane A reaches it. */
interface Closing {
  readonly status: RequestStatus;
  readonly by: string;
  readonly reach: (world: WiringWorld, at: BasketScope, call: ConnectedCall) => Promise<Request>;
}

const CLOSING: readonly Closing[] = [
  {
    status: 'DECLINED',
    by: 'the cashier declined it',
    async reach(world, at, call) {
      const delivered = await driveTo(world, at, sendCoffee(world, call), 'DELIVERED');
      expect(await world.onCard(LANE_A, 'Decline', delivered)).toEqual(APPLIED);
      return now(world, at, delivered);
    },
  },
  {
    status: 'WITHDRAWN',
    by: 'the shopper withdrew it',
    async reach(world, at, call) {
      const delivered = await driveTo(world, at, sendCoffee(world, call), 'DELIVERED');
      expect((await withdraw(world, call, delivered)).ok).toBe(true);
      return now(world, at, delivered);
    },
  },
  {
    status: 'REVIEWED_NO_CHANGE',
    by: 'the cashier closed the review',
    async reach(world, at, call) {
      const sent = world.send(call, LANE_A, COFFEE, { kind: 'priceReview' });
      const delivered = await driveTo(world, at, sent, 'DELIVERED');
      expect(await world.onCard(LANE_A, 'CloseReview', delivered)).toEqual(APPLIED);
      return now(world, at, delivered);
    },
  },
  {
    status: 'STALE',
    by: 'the cashier set another quantity first',
    async reach(world, at, call) {
      const delivered = await driveTo(world, at, sendCoffee(world, call), 'DELIVERED');
      const coffee = world.line(LANE_A, COFFEE);
      expect(
        await world.actNow(LANE_A, {
          type: 'SetQuantity',
          lineId: coffee.lineId,
          expectedLineVersion: coffee.version,
          absoluteQuantity: 3,
        }),
      ).toEqual(APPLIED);
      await world.settle();
      return now(world, at, delivered);
    },
  },
  {
    status: 'EXPIRED',
    by: 'nobody decided it in time',
    async reach(world, at, call) {
      const sent = sendCoffee(world, call);
      await world.advance(120_000);
      return now(world, at, sent);
    },
  },
  {
    status: 'FAILED',
    by: 'the register refused the approved write',
    async reach(world, at, call) {
      const delivered = await driveTo(world, at, sendCoffee(world, call), 'DELIVERED');
      world.faults.setCommitFault(LANE_A, { kind: 'reject', rejection: 'quantityOutOfRange' });
      expect(await world.onCard(LANE_A, 'ApplyRequest', delivered)).toEqual(APPLIED);
      await world.settle();
      world.faults.clear(LANE_A);
      return now(world, at, delivered);
    },
  },
];

describe('[T14] a hang-up in each request state, with two lanes and a call linked to each', () => {
  it('[T14] a hang-up during a readback (DRAFT) clears the draft, sends no card and revokes the pairing (EC-CALL-01)', async () => {
    const world = createWiringWorld();
    const { atA, atB, callA } = await twoLinkedLanes(world);
    const made = world.draft(callA, LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    const before = bystanders(world, atB);

    hangUp(world, callA, atA);

    // The request book cleared the draft: it can no longer be sent, by anyone.
    expect(world.services.requests.submit(atA, made.draft.draftId)).toEqual({
      ok: false,
      error: 'draftNotFound',
    });
    expect(world.laneMessages(LANE_A).some((message) => message.kind === 'card')).toBe(false);
    expect(world.services.requests.openRequest(atA)).toBeNull();
    expectNoUnapprovedCard(world);
    expectUntouched(world, before);
    // Past the draft's own deadline, nothing more reaches either lane or either call.
    const after = world.timeline.length;
    await world.advance(60_000);
    expect(world.timeline).toHaveLength(after);
    expectUntouched(world, before);
    expect(world.problems()).toEqual([]);
  });

  it.each(UNAPPROVED)(
    '[T14] a hang-up while %s expires the request with the reason call ended and disables its card (EC-CALL-02 to -04; F08 AC 5, 12)',
    async (status) => {
      const world = createWiringWorld();
      const { atA, atB, callA } = await twoLinkedLanes(world);
      const request = await driveTo(world, atA, sendCoffee(world, callA), status);
      const before = bystanders(world, atB);

      const from = hangUp(world, callA, atA);

      expect(now(world, atA, request)).toMatchObject({
        status: 'EXPIRED',
        expiredReason: 'callEnded',
      });
      expect(world.cardsOf(LANE_A, request.requestId, from).at(-1)).toMatchObject({
        status: 'EXPIRED',
        expiredReason: 'callEnded',
        actions: [],
      });
      expect(world.services.requests.openCards(LANE_A)).toEqual([]);
      // The bus still told the call, but its facades passed nothing on.
      expect(world.callMessages(CALL_A, 'bus', from)).toContainEqual({
        kind: 'link',
        link: null,
      });
      expect(world.callMessages(CALL_A, 'heard', from)).toEqual([]);
      expectUntouched(world, before);
      expect(world.problems()).toEqual([]);
    },
  );

  it('[T14] a hang-up while APPROVED_PENDING leaves the request open, and the cashier’s register reconciles it on the same session with no other basket changed (EC-CALL-05; F08 AC 6)', async () => {
    const world = createWiringWorld();
    const { atA, atB, callA } = await twoLinkedLanes(world);
    const delivered = await driveTo(world, atA, sendCoffee(world, callA), 'DELIVERED');
    // The register applies the write, but its result is lost: a command that may be committed.
    world.faults.setCommitFault(LANE_A, { kind: 'appliedUnconfirmed' });
    expect(await world.onCard(LANE_A, 'ApplyRequest', delivered)).toEqual(APPLIED);
    await world.settle();
    world.faults.clear(LANE_A);
    expect(now(world, atA, delivered).status).toBe('APPROVED_PENDING');
    const before = bystanders(world, atB);

    const from = hangUp(world, callA, atA);
    const overheard = overhear(world, atA);

    expect(now(world, atA, delivered).status).toBe('APPROVED_PENDING');
    expectNoUnapprovedCard(world);
    expect(world.services.requests.openCards(LANE_A).map((card) => card.requestId)).toEqual([
      delivered.requestId,
    ]);
    // A new code waits until the request settles.
    expect(await world.actNow(LANE_A, { type: 'IssueCode' })).toEqual(
      expect.objectContaining({ outcome: 'rejected' }),
    );

    await world.advance(10_000);

    const settled = now(world, atA, delivered);
    expect(settled.status).toBe('VERIFIED');
    // The request book recorded that the request's call ended: it announced nothing more about the
    // request, its settling included, to any call linked to the generation.
    expect(overheard).toEqual([]);
    expect(world.cardsOf(LANE_A, delivered.requestId, from).at(-1)).toMatchObject({
      status: 'VERIFIED',
      actions: [],
    });
    expect(world.line(LANE_A, COFFEE).quantity).toBe(1);
    expect(world.services.store.current(LANE_A)?.basket).toMatchObject({
      id: atA.basketId,
      generation: atA.generation,
    });
    expect(world.callMessages(CALL_A, 'heard', from)).toEqual([]);
    expectUntouched(world, before);
    expect(await world.actNow(LANE_A, { type: 'IssueCode' })).toEqual(APPLIED);
    expect(world.problems()).toEqual([]);
  });

  it('[T14] a hang-up while UNCERTAIN leaves the request open for the cashier, who settles it on the same session (EC-CALL-06)', async () => {
    const world = createWiringWorld();
    const { atA, atB, callA } = await twoLinkedLanes(world);
    const delivered = await driveTo(world, atA, sendCoffee(world, callA), 'DELIVERED');
    world.faults.setCommitFault(LANE_A, { kind: 'lost' });
    expect(await world.onCard(LANE_A, 'ApplyRequest', delivered)).toEqual(APPLIED);
    await world.advance(10_000);
    world.faults.clear(LANE_A);
    expect(now(world, atA, delivered).status).toBe('UNCERTAIN');
    const before = bystanders(world, atB);

    const from = hangUp(world, callA, atA);
    const overheard = overhear(world, atA);

    expect(now(world, atA, delivered).status).toBe('UNCERTAIN');
    expectNoUnapprovedCard(world);

    // The cashier makes the change by hand on the same register: the request settles.
    const coffee = world.line(LANE_A, COFFEE);
    expect(
      await world.actNow(LANE_A, {
        type: 'SetQuantity',
        lineId: coffee.lineId,
        expectedLineVersion: coffee.version,
        absoluteQuantity: 1,
      }),
    ).toEqual(APPLIED);
    expect(now(world, atA, delivered).status).toBe('VERIFIED');
    // The request book recorded that the request's call ended: its settling was announced to no
    // call linked to the generation.
    expect(overheard).toEqual([]);
    expect(world.services.requests.openCards(LANE_A)).toEqual([]);
    expect(world.callMessages(CALL_A, 'heard', from)).toEqual([]);
    expectUntouched(world, before);
    expect(world.problems()).toEqual([]);
  });

  it('[T14] a hang-up after the request is VERIFIED leaves the basket with the cashier (EC-CALL-07)', async () => {
    const world = createWiringWorld();
    const { atA, atB, callA } = await twoLinkedLanes(world);
    const delivered = await driveTo(world, atA, sendCoffee(world, callA), 'DELIVERED');
    expect(await world.onCard(LANE_A, 'ApplyRequest', delivered)).toEqual(APPLIED);
    await world.settle();
    expect(now(world, atA, delivered).status).toBe('VERIFIED');
    const basket = world.services.store.current(LANE_A)?.basket;
    const before = bystanders(world, atB);

    hangUp(world, callA, atA);

    expect(world.services.store.current(LANE_A)?.basket).toEqual(basket);
    expect(world.services.store.current(LANE_A)?.basket.state).toBe('SCANNING');
    expect(now(world, atA, delivered).status).toBe('VERIFIED');
    expect(await world.actNow(LANE_A, { type: 'Scan', sku: TEA })).toEqual(APPLIED);
    expect(await world.actNow(LANE_A, { type: 'IssueCode' })).toEqual(APPLIED);
    expectUntouched(world, before);
    expect(world.problems()).toEqual([]);
  });

  it.each(CLOSING)(
    '[T14] a hang-up once the request is $status ($by) changes neither the request nor any basket, and leaves the lane free for a new code',
    async ({ status, reach }) => {
      const world = createWiringWorld();
      const { atA, atB, callA } = await twoLinkedLanes(world);
      const closed = await reach(world, atA, callA);
      expect(closed.status).toBe(status);
      const before = bystanders(world, atB);

      const from = hangUp(world, callA, atA);

      // The request stays as it closed, and its card gets no update.
      expect(now(world, atA, closed)).toEqual(closed);
      expect(world.cardsOf(LANE_A, closed.requestId, from)).toEqual([]);
      expect(world.services.requests.openCards(LANE_A)).toEqual([]);
      expectNoUnapprovedCard(world);
      expect(world.callMessages(CALL_A, 'heard', from)).toEqual([]);
      expectUntouched(world, before);
      expect(await world.actNow(LANE_A, { type: 'IssueCode' })).toEqual(APPLIED);
      expect(world.problems()).toEqual([]);
    },
  );

  it('[T14] a hang-up while the call’s withdrawal waits on the basket’s queue expires the request, and the withdrawal, at its turn, changes nothing', async () => {
    const world = createWiringWorld();
    const { atA, atB, callA } = await twoLinkedLanes(world);
    const request = await driveTo(world, atA, sendCoffee(world, callA), 'DELIVERED');
    const unscanned = () =>
      world.services.store.current(LANE_A)?.basket.lines.filter((line) => line.sku !== TEA);
    const lines = unscanned();
    // The cashier scans an item, and its write holds the basket's queue for five seconds.
    world.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: 5_000 });
    const scan = world.actNow(LANE_A, { type: 'Scan', sku: TEA });
    await world.settle();
    world.faults.clear(LANE_A);
    const withdrawal = withdraw(world, callA, request);
    await world.settle();
    // The withdrawal waits for its turn behind the write.
    expect(now(world, atA, request).status).toBe('DELIVERED');
    const before = bystanders(world, atB);

    const from = hangUp(world, callA, atA);

    expect(now(world, atA, request)).toMatchObject({
      status: 'EXPIRED',
      expiredReason: 'callEnded',
    });
    await world.advance(5_000);
    expect(await scan).toEqual(APPLIED);
    expect(await withdrawal).toMatchObject({ ok: false });
    // At its turn the withdrawal found the request expired and changed nothing: lane A's basket
    // changed only by the cashier's own scan, and every line but the scanned item's is as it was.
    expect(now(world, atA, request)).toMatchObject({
      status: 'EXPIRED',
      expiredReason: 'callEnded',
    });
    expect(world.cardsOf(LANE_A, request.requestId, from).map((card) => card.status)).toEqual([
      'EXPIRED',
    ]);
    expect(unscanned()).toEqual(lines);
    expect(world.scope(LANE_A)).toEqual(atA);
    expect(world.callMessages(CALL_A, 'heard', from)).toEqual([]);
    expectNoUnapprovedCard(world);
    expectUntouched(world, before);
    expect(world.problems()).toEqual([]);
  });

  it('[T14] a write result that arrives after the hang-up and a Reset changes only the original generation (EC-CALL-13)', async () => {
    const world = createWiringWorld();
    const { atA, atB, callA } = await twoLinkedLanes(world);
    const delivered = await driveTo(world, atA, sendCoffee(world, callA), 'DELIVERED');
    world.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: 5_000 });
    const approval = world.onCard(LANE_A, 'ApplyRequest', delivered);
    await world.settle();
    world.faults.clear(LANE_A);
    expect(now(world, atA, delivered).status).toBe('APPROVED_PENDING');
    const before = bystanders(world, atB);

    const from = hangUp(world, callA, atA);
    // The cashier presses Reset; it waits in the lane's queue behind the write in flight.
    const reset = world.actNow(LANE_A, { type: 'Reset' });
    await world.settle();
    expect(world.scope(LANE_A)).toEqual(atA);
    expect(now(world, atA, delivered).status).toBe('APPROVED_PENDING');

    await world.advance(5_000);
    expect(await approval).toEqual(APPLIED);
    expect(await reset).toEqual(APPLIED);

    const next = world.scope(LANE_A);
    expect(next.generation).toBe(atA.generation + 1);
    // The write reached the original generation only, and the request settled there.
    expect(now(world, atA, delivered)).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    expect(
      world.services.store
        .snapshot(atA)
        ?.basket.lines.find((line) => line.sku === COFFEE && line.quantity > 0)?.quantity,
    ).toBe(1);
    expect(world.services.requests.openRequest(next)).toBeNull();
    expect(world.services.store.current(LANE_A)?.basket).toMatchObject({
      generation: next.generation,
      revision: 0,
      lines: [],
    });
    expect(world.callMessages(CALL_A, 'heard', from)).toEqual([]);
    expectNoUnapprovedCard(world);
    expectUntouched(world, before);
    expect(world.problems()).toEqual([]);
  });

  it('[T14] a teardown ends every subscription the call’s facades made to the bus, and the other call keeps its own', async () => {
    const world = createWiringWorld();
    const { atA, callA, callB } = await twoLinkedLanes(world);
    // A draft of call A holds its own timer and subscriptions while it is read back.
    world.draft(callA, LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    const both = world.wiringSubscriptions();

    hangUp(world, callA, atA);
    const callBs = world.wiringSubscriptions();
    expect(callBs).toBeGreaterThan(0);
    expect(callBs).toBeLessThan(both);
    expect(world.services.pairing.linkOf(CALL_B)).not.toBeNull();

    world.hangUp(callB, 'socket');
    await world.settle();
    expect(world.wiringSubscriptions()).toBe(0);
    expect(world.teardowns()).toEqual([
      { call: CALL_A, source: 'socket', outcome: 'ended' },
      { call: CALL_B, source: 'socket', outcome: 'ended' },
    ]);
    expect(world.problems()).toEqual([]);
  });
});

describe('[T14] a hang-up never reaches the services inside a step of the register', () => {
  it('[T14] a hang-up heard inside a register step mutes the call at once and is put off until the step returns, the requests still before pairing', async () => {
    const world = createWiringWorld();
    const { atA, atB, callA } = await twoLinkedLanes(world);
    const sent = sendCoffee(world, callA);
    const before = bystanders(world, atB);
    // The hang-up arrives while the register performs the render receipt's step: from the
    // delivery of the card it turned DELIVERED, as nothing in the app does. No delivery to the
    // call is under way then, so only the request service's refusal can put the teardown off.
    const inside: string[] = [];
    world.services.bus.subscribeLane(LANE_A, (message) => {
      if (message.kind === 'card' && message.card.status === 'DELIVERED' && inside.length === 0) {
        inside.push(world.hangUp(callA, 'socket'));
      }
    });
    const from = world.timeline.length;

    expect(await world.onCard(LANE_A, 'CardRendered', sent)).toEqual(APPLIED);
    expect(inside).toEqual(['ended']);
    // Muted at once: the call heard nothing more, though the step went on announcing.
    expect(world.callMessages(CALL_A, 'heard', from)).toEqual([]);
    expect(world.teardowns()).toEqual([]);

    await world.settle();

    expect(world.teardowns()).toEqual([{ call: CALL_A, source: 'socket', outcome: 'endedLater' }]);
    expect(now(world, atA, sent)).toMatchObject({ status: 'EXPIRED', expiredReason: 'callEnded' });
    expect(world.services.pairing.linkOf(CALL_A)).toBeNull();
    // The request book heard the hang-up before pairing did.
    const lane = world.timeline
      .slice(from)
      .flatMap((entry) =>
        entry.source === 'lane' && entry.lane === LANE_A ? [entry.message] : [],
      );
    const expired = lane.findIndex(
      (message) => message.kind === 'card' && message.card.status === 'EXPIRED',
    );
    const unpaired = lane.findIndex(
      (message, index) => index > expired && message.kind === 'pairing',
    );
    expect(expired).toBeGreaterThan(-1);
    expect(unpaired).toBeGreaterThan(expired);
    expect(world.callMessages(CALL_A, 'heard', from)).toEqual([]);
    expectNoUnapprovedCard(world);
    expectUntouched(world, before);
    expect(world.problems()).toEqual([]);
  });

  it('[T14] a hang-up heard inside the step of the call’s own withdrawal, which the request service takes later on the basket’s queue, is put off by the service’s refusal and writes to no basket', async () => {
    const world = createWiringWorld();
    const { atA, atB, callA } = await twoLinkedLanes(world);
    const request = await driveTo(world, atA, sendCoffee(world, callA), 'DELIVERED');
    const basket = world.services.store.current(LANE_A)?.basket;
    const before = bystanders(world, atB);
    // The withdrawal's step runs on the basket's serial queue, inside a step of the register's
    // core, after the facade's own call returned: no delivery to a call and no step a facade takes
    // at once is under way then. The hang-up comes from the delivery of the WITHDRAWN card that
    // step makes, so only the request service's refusal of a hang-up there can put it off.
    let ended = -1;
    const inside: { end: string; teardowns: number }[] = [];
    world.services.bus.subscribeLane(LANE_A, (message) => {
      if (message.kind === 'card' && message.card.status === 'WITHDRAWN' && inside.length === 0) {
        ended = world.timeline.length;
        inside.push({ end: world.hangUp(callA, 'socket'), teardowns: world.teardowns().length });
      }
    });

    const withdrawn = await withdraw(world, callA, request);

    expect(withdrawn).toMatchObject({ ok: true, value: { status: 'WITHDRAWN' } });
    expect(inside).toEqual([{ end: 'ended', teardowns: 0 }]);
    // Muted at once: the step went on to announce the withdrawal to the call, which heard nothing.
    const announced = world
      .callMessages(CALL_A, 'bus', ended)
      .flatMap((message) =>
        message.kind === 'announcement' && message.announcement.kind === 'requestStatus'
          ? [message.announcement.request.status]
          : [],
      );
    expect(announced).toEqual(['WITHDRAWN']);
    expect(world.callMessages(CALL_A, 'heard', ended)).toEqual([]);
    expect(world.teardowns()).toEqual([]);

    await world.settle();

    expect(world.teardowns()).toEqual([{ call: CALL_A, source: 'socket', outcome: 'endedLater' }]);
    expect(now(world, atA, request)).toMatchObject({ status: 'WITHDRAWN' });
    expect(world.services.pairing.linkOf(CALL_A)).toBeNull();
    expect(world.services.pairing.callPairing(CALL_A).state).toBe('unpaired');
    expect(world.services.store.current(LANE_A)?.basket).toEqual(basket);
    expect(world.callMessages(CALL_A, 'heard', ended)).toEqual([]);
    expectNoUnapprovedCard(world);
    expectUntouched(world, before);
    expect(world.problems()).toEqual([]);
  });

  it('[T14] a hang-up heard inside a delivery to the call itself mutes the call at once and is put off until the delivery returns', async () => {
    const world = createWiringWorld();
    const at = world.openLane(LANE_A);
    const callA = world.connect(CALL_A, 'a');
    expect(await world.act(LANE_A, { type: 'IssueCode', generation: at.generation })).toEqual(
      APPLIED,
    );
    const code = world.services.pairing.laneView(LANE_A)?.state.code;
    if (code === null || code === undefined) throw new Error('expected an issued code');
    expect(callA.facades.session.enterCode(code).ok).toBe(true);
    expect(callA.facades.session.confirmLane().ok).toBe(true);
    // The cashier never accepts. When the acceptance window closes, pairing's own deadline, not a
    // step of the register, tells the call that pairing did not complete; the call's own listener
    // hangs up from inside that delivery, as a relay that cannot speak to a closed socket might.
    const inside: { heard: string; end: string; teardowns: number }[] = [];
    let after = 0;
    callA.facades.session.onMessage((message) => {
      if (inside.length > 0) {
        after += 1;
        return;
      }
      const heard = message.kind === 'announcement' ? message.announcement.kind : message.kind;
      const end = world.hangUp(callA, 'socket');
      inside.push({ heard, end, teardowns: world.teardowns().length });
    });

    await world.advance(30_000);

    expect(inside).toEqual([{ heard: 'pairingNotCompleted', end: 'ended', teardowns: 0 }]);
    expect(world.teardowns()).toEqual([{ call: CALL_A, source: 'socket', outcome: 'endedLater' }]);
    expect(after).toBe(0);
    expect(world.services.pairing.callPairing(CALL_A).state).toBe('unpaired');
    expect(world.problems()).toEqual([]);
  });
});

describe('[T14] a hang-up before the cashier accepts the call', () => {
  it('[T14] a hang-up after the code matched and the shopper confirmed the lane, before the cashier accepted, abandons the pairing in one teardown: the code is void, none is issued by itself, a new one can be, and nothing is linked (EC-PAIR-19)', async () => {
    const world = createWiringWorld();
    const atA = world.openLane(LANE_A);
    const atB = world.openLane(LANE_B);
    const callA = world.connect(CALL_A, 'a');
    const callB = world.connect(CALL_B, 'b');
    await world.pair(LANE_B, callB);
    await world.loadSample(LANE_A);
    await world.loadSample(LANE_B);
    expect(await world.actNow(LANE_A, { type: 'IssueCode' })).toEqual(APPLIED);
    const code = world.services.pairing.laneView(LANE_A)?.state.code;
    if (code === null || code === undefined) throw new Error('expected an issued code');
    expect(callA.facades.session.enterCode(code).ok).toBe(true);
    expect(callA.facades.session.confirmLane().ok).toBe(true);
    expect(world.services.pairing.laneView(LANE_A)?.state.status).toBe('confirmed');
    expect(world.services.pairing.laneView(LANE_A)?.offer).not.toBeNull();
    const before = bystanders(world, atB);

    const from = hangUp(world, callA, atA);

    // The pairing is abandoned: the code is void and the cashier has nothing left to accept.
    expect(world.services.pairing.laneView(LANE_A)).toMatchObject({
      generation: atA.generation,
      state: { status: 'void', voidReason: 'abandoned', code: null },
      offer: null,
    });
    // The void code reserves the lane for no other call.
    const later = world.connect(callHandle('callerc'), 'c');
    expect(later.facades.session.enterCode(code)).toEqual({ ok: false, error: 'codeNotAccepted' });
    expect(later.facades.session.standing()).toMatchObject({ state: 'unpaired' });
    // No code is issued by itself.
    await world.advance(600_000);
    expect(world.services.pairing.laneView(LANE_A)?.state).toMatchObject({
      status: 'void',
      code: null,
    });
    const issued = world
      .laneMessages(LANE_A, from)
      .filter(
        (message) =>
          message.kind === 'pairing' &&
          message.screen.kind === 'state' &&
          message.screen.status === 'issued',
      );
    expect(issued).toEqual([]);
    // The cashier can issue a new code; nothing was linked.
    expect(await world.actNow(LANE_A, { type: 'IssueCode' })).toEqual(APPLIED);
    expect(world.services.pairing.laneView(LANE_A)?.state.status).toBe('issued');
    expect(world.services.pairing.linkOf(CALL_A)).toBeNull();
    expect(world.callMessages(CALL_A, 'heard', from)).toEqual([]);
    expectUntouched(world, before);
    expect(world.problems()).toEqual([]);
  });
});

/** What a call heard, through its facades, when the lane ended, and what it could read then. */
interface HeardAtEnd {
  readonly announcement: Announcement['kind'];
  readonly open: RequestStatus | null;
  readonly latest: RequestStatus | null;
  readonly link: unknown;
  readonly standing: string;
}

/** Records, for every announcement that ends the lane, what the call could read at that moment. */
function readAtLaneEnd(world: WiringWorld, call: ConnectedCall): HeardAtEnd[] {
  const seen: HeardAtEnd[] = [];
  call.facades.session.onMessage((message) => {
    if (message.kind !== 'announcement') return;
    const { kind } = message.announcement;
    if (kind !== 'laneEnded' && kind !== 'checkoutCompleted') return;
    seen.push({
      announcement: kind,
      open: call.facades.request.open()?.status ?? null,
      latest: call.facades.request.latest()?.status ?? null,
      link: world.services.pairing.linkOf(call.handle),
      standing: call.facades.session.standing().state,
    });
  });
  return seen;
}

/** After the lane ended: the call's link is gone, and its facades follow nothing. */
function expectLinkEnded(world: WiringWorld, call: ConnectedCall, from: number): void {
  expect(world.callMessages(call.handle, 'heard', from).at(-1)).toEqual({
    kind: 'link',
    link: null,
  });
  expect(world.services.pairing.linkOf(call.handle)).toBeNull();
  expect(call.facades.session.standing().state).toBe('unpaired');
  expect(call.facades.query.view()).toEqual({ available: false, reason: 'notLinked' });
  expect(call.facades.request.open()).toBeNull();
  expect(call.facades.draft.current()).toBeNull();
}

/** One press on lane A. End names the state the basket is in as it is pressed. */
function step(world: WiringWorld, type: 'Reset' | 'End' | 'Ready'): Promise<CommandResult> {
  if (type !== 'End') return world.actNow(LANE_A, { type });
  const state = world.services.store.current(LANE_A)?.basket.state;
  if (state === undefined || state === 'CLOSED') throw new Error('expected an open basket');
  return world.actNow(LANE_A, { type, state });
}

describe('[T14] the lane ends while a call is linked: Reset, End from SCANNING, End from READY', () => {
  it.each([
    { type: 'Reset', reason: 'laneReset', edgeCase: 'EC-READY-10' },
    { type: 'End', reason: 'laneCancelled', edgeCase: 'EC-READY-08' },
  ] as const)(
    '[T14] $type with a DELIVERED request: the call hears that the lane ended while its link still names the request, then the request expires with the reason recorded and the link ends ($reason, $edgeCase)',
    async ({ type, reason }) => {
      const world = createWiringWorld();
      const { atA, atB, callA } = await twoLinkedLanes(world);
      const request = await driveTo(world, atA, sendCoffee(world, callA), 'DELIVERED');
      const seen = readAtLaneEnd(world, callA);
      const before = bystanders(world, atB);
      const from = world.timeline.length;

      expect(await step(world, type)).toEqual(APPLIED);

      expect(seen).toEqual([
        {
          announcement: 'laneEnded',
          open: 'DELIVERED',
          latest: 'DELIVERED',
          link: { lane: LANE_A, ...atA },
          standing: 'linked',
        },
      ]);
      expect(world.callMessages(CALL_A, 'heard', from)).toContainEqual({
        kind: 'announcement',
        announcement: { kind: 'laneEnded', reason },
      });
      expect(now(world, atA, request)).toMatchObject({ status: 'EXPIRED', expiredReason: reason });
      expect(world.cardsOf(LANE_A, request.requestId, from).at(-1)).toMatchObject({
        status: 'EXPIRED',
        expiredReason: reason,
        actions: [],
      });
      expect(callA.facades.request.latest()).toMatchObject({
        requestId: request.requestId,
        status: 'EXPIRED',
      });
      // Never reported as a successful checkout.
      expect(
        world
          .callMessages(CALL_A, 'heard', from)
          .some(
            (message) =>
              message.kind === 'announcement' && message.announcement.kind === 'checkoutCompleted',
          ),
      ).toBe(false);
      expectLinkEnded(world, callA, from);
      expectNoUnapprovedCard(world);
      expectUntouched(world, before);
      expect(world.teardowns()).toEqual([]);
      expect(world.problems()).toEqual([]);
    },
  );

  it.each([
    // Reset begins another generation: the old one is no longer the lane's current one.
    ['Reset', 'unknownBasket', 'unknownBasket'],
    // End from SCANNING keeps the generation current, and its terminate emptied the book.
    ['End', 'draftNotFound', 'draftNotFound'],
  ] as const)(
    '[T14] %s during a readback: the step itself takes the draft from the request book of the call’s generation, a submit of it is refused (%s), and no card is sent; the wiring’s later discard of the draft, by its ID, is refused (%s), changes nothing in any book, for either call or on either lane, and logs no problem',
    async (type, refusal, discarded) => {
      const { world, draftIn } = worldWithBooks();
      const { atA, atB, callA, callB } = await twoLinkedLanes(world);
      const made = world.draft(callA, LANE_A, COFFEE, { kind: 'remove' });
      const other = world.draft(callB, LANE_B, COFFEE, { kind: 'remove' });
      expect(draftIn(atA)?.draft).toEqual(made.draft);
      const before = bystanders(world, atB);
      const from = world.timeline.length;

      expect(await step(world, type)).toEqual(APPLIED);

      // Read before the scheduler's next turn, so before any discard the wiring puts off.
      expect(draftIn(atA)).toBeNull();
      expect(world.discards()).toEqual([]);
      expect(world.services.requests.submit(atA, made.draft.draftId)).toEqual({
        ok: false,
        error: refusal,
      });
      expect(world.laneMessages(LANE_A).some((message) => message.kind === 'card')).toBe(false);
      expectLinkEnded(world, callA, from);
      expectUntouched(world, before);
      expect(world.problems()).toEqual([]);
      const after = {
        timeline: world.timeline.length,
        kept: world.services.store.snapshot(atA),
        current: world.services.store.current(LANE_A),
        pairing: world.services.pairing.laneView(LANE_A),
        cards: world.services.requests.openCards(LANE_A),
        standing: callA.facades.session.standing(),
      };

      await world.settle();

      expect(world.discards()).toEqual([
        {
          scope: atA,
          draftId: made.draft.draftId,
          reason: 'cancelled',
          answer: { ok: false, error: discarded },
        },
      ]);
      expect(world.timeline).toHaveLength(after.timeline);
      expect(world.services.store.snapshot(atA)).toEqual(after.kept);
      expect(world.services.store.current(LANE_A)).toEqual(after.current);
      expect(world.services.pairing.laneView(LANE_A)).toEqual(after.pairing);
      expect(world.services.requests.openCards(LANE_A)).toEqual(after.cards);
      expect(callA.facades.session.standing()).toEqual(after.standing);
      expect(callA.facades.draft.current()).toBeNull();
      expect(draftIn(atA)).toBeNull();
      expect(draftIn(world.scope(LANE_A))).toBeNull();
      // Call B's draft, on the other lane, is still its book's and its facade's.
      expect(draftIn(atB)?.draft).toEqual(other.draft);
      expect(callB.facades.draft.current()).toEqual(other);
      expect(world.teardowns()).toEqual([]);
      expectUntouched(world, before);
      expect(world.problems()).toEqual([]);
    },
  );

  it('[T14] the end of the lane’s session during a readback: the call hears the link end and then that the session ended, the store forgets the lane and its generation, and the wiring’s later discard of the call’s draft, by its ID, is refused unknownBasket, changes nothing for either call or on either lane, and logs no problem', async () => {
    const { world, draftIn } = worldWithBooks();
    const { atA, atB, callA, callB } = await twoLinkedLanes(world);
    const made = world.draft(callA, LANE_A, COFFEE, { kind: 'remove' });
    const other = world.draft(callB, LANE_B, COFFEE, { kind: 'remove' });
    expect(draftIn(atA)?.draft).toEqual(made.draft);
    const before = bystanders(world, atB);
    const from = world.timeline.length;

    world.services.closeLane(LANE_A);

    // Read before the scheduler's next turn, so before the discard the wiring puts off.
    expect(world.discards()).toEqual([]);
    expect(world.callMessages(CALL_A, 'heard', from)).toEqual([
      { kind: 'link', link: null },
      { kind: 'announcement', announcement: { kind: 'laneEnded', reason: 'sessionEnded' } },
    ]);
    expect(world.services.store.hasLane(LANE_A)).toBe(false);
    expect(world.services.store.snapshot(atA)).toBeNull();
    expect(world.services.requests.submit(atA, made.draft.draftId)).toEqual({
      ok: false,
      error: 'unknownBasket',
    });
    expect(callA.facades.draft.current()).toBeNull();
    const after = {
      timeline: world.timeline.length,
      standing: callA.facades.session.standing(),
    };

    await world.settle();

    // The store forgot the lane, so the draft's generation is no current generation of any lane.
    expect(world.discards()).toEqual([
      {
        scope: atA,
        draftId: made.draft.draftId,
        reason: 'cancelled',
        answer: { ok: false, error: 'unknownBasket' },
      },
    ]);
    expect(world.timeline).toHaveLength(after.timeline);
    expect(world.services.store.hasLane(LANE_A)).toBe(false);
    expect(world.services.store.snapshot(atA)).toBeNull();
    expect(world.services.pairing.linkOf(CALL_A)).toBeNull();
    expect(callA.facades.session.standing()).toEqual(after.standing);
    expect(callA.facades.draft.current()).toBeNull();
    // Call B's draft, on the other lane, is still its book's and its facade's.
    expect(draftIn(atB)?.draft).toEqual(other.draft);
    expect(callB.facades.draft.current()).toEqual(other);
    expect(world.laneMessages(LANE_A).some((message) => message.kind === 'card')).toBe(false);
    expect(world.teardowns()).toEqual([]);
    expectUntouched(world, before);
    expect(world.problems()).toEqual([]);
  });

  it('[T14] Reset while a request is APPROVED_PENDING: the call hears the reset while its link still names the request, which is never applied to the new generation (EC-READY-11)', async () => {
    const world = createWiringWorld();
    const { atA, atB, callA } = await twoLinkedLanes(world);
    const request = await driveTo(world, atA, sendCoffee(world, callA), 'DELIVERED');
    const seen = readAtLaneEnd(world, callA);
    const before = bystanders(world, atB);

    // A slow write holds the queue; the approval runs when it is recorded, and the approval's own
    // write joins the queue behind the Reset, so the Reset finds the request APPROVED_PENDING.
    world.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: 5_000 });
    const scan = world.actNow(LANE_A, { type: 'Scan', sku: TEA });
    await world.settle();
    world.faults.clear(LANE_A);
    const approval = world.onCard(LANE_A, 'ApplyRequest', request);
    const reset = step(world, 'Reset');
    const from = world.timeline.length;
    await world.advance(5_000);
    expect(await scan).toEqual(APPLIED);
    expect(await approval).toEqual(APPLIED);
    expect(await reset).toEqual(APPLIED);

    expect(seen).toEqual([
      {
        announcement: 'laneEnded',
        open: 'APPROVED_PENDING',
        latest: 'APPROVED_PENDING',
        link: { lane: LANE_A, ...atA },
        standing: 'linked',
      },
    ]);
    await world.settle();
    const next = world.scope(LANE_A);
    expect(next.generation).toBe(atA.generation + 1);
    expect(now(world, atA, request)).toMatchObject({
      status: 'FAILED',
      failedReason: 'basketClosed',
    });
    expect(world.services.store.current(LANE_A)?.basket).toMatchObject({
      generation: next.generation,
      revision: 0,
      lines: [],
    });
    expectLinkEnded(world, callA, from);
    expectNoUnapprovedCard(world);
    expectUntouched(world, before);
    expect(world.problems()).toEqual([]);
  });

  it('[T14] End from READY with a draft: the call hears the checkout completed while still linked, then the link ends; until the scheduler’s next turn the draft is still in the request book of the closed basket, where a submit of it is refused basketClosed; then, before the call ends, the wiring takes the draft from the book by its ID: a submit of it is refused draftNotFound, and no card is sent', async () => {
    const { world, draftIn } = worldWithBooks();
    const { atA, atB, callA } = await twoLinkedLanes(world);
    expect(await step(world, 'Ready')).toEqual(APPLIED);
    const made = world.draft(callA, LANE_A, COFFEE, { kind: 'remove' });
    expect(draftIn(atA)?.draft).toEqual(made.draft);
    const seen = readAtLaneEnd(world, callA);
    const before = bystanders(world, atB);
    const from = world.timeline.length;

    expect(await step(world, 'End')).toEqual(APPLIED);

    expect(seen).toEqual([
      {
        announcement: 'checkoutCompleted',
        open: null,
        latest: null,
        link: { lane: LANE_A, ...atA },
        standing: 'linked',
      },
    ]);
    expectLinkEnded(world, callA, from);
    // End from READY gives the book no terminate. The wiring hands on the discard of the call's
    // own draft at the scheduler's next turn, once End's step has returned: until then the draft
    // is still in the book of the closed basket, where a submit of it is refused.
    expect(draftIn(atA)?.draft).toEqual(made.draft);
    expect(world.services.requests.submit(atA, made.draft.draftId)).toEqual({
      ok: false,
      error: 'basketClosed',
    });
    await world.settle();
    expect(world.teardowns()).toEqual([]);
    expect(world.discards()).toEqual([
      {
        scope: atA,
        draftId: made.draft.draftId,
        reason: 'cancelled',
        answer: { ok: true, value: null },
      },
    ]);
    expect(draftIn(atA)).toBeNull();
    expect(world.services.requests.submit(atA, made.draft.draftId)).toEqual(DRAFT_NOT_FOUND);
    // Past the draft's own deadline, nothing more happens.
    const after = world.timeline.length;
    await world.advance(45_000);
    expect(world.timeline).toHaveLength(after);
    expect(world.services.requests.submit(atA, made.draft.draftId)).toEqual(DRAFT_NOT_FOUND);
    expect(world.laneMessages(LANE_A).some((message) => message.kind === 'card')).toBe(false);
    expectUntouched(world, before);
    expect(world.problems()).toEqual([]);
  });

  it('[T14] a call that drafted twice: once End from READY ends its link, the wiring discards its newer draft by that ID alone, and the other call’s draft stays in its own book', async () => {
    const { world, draftIn } = worldWithBooks();
    const { atA, atB, callA, callB } = await twoLinkedLanes(world);
    expect(await step(world, 'Ready')).toEqual(APPLIED);
    const first = world.draft(callA, LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    const newer = world.draft(callA, LANE_A, TEA, { kind: 'remove' });
    const other = world.draft(callB, LANE_B, COFFEE, { kind: 'remove' });
    expect(newer.draft.draftId).not.toBe(first.draft.draftId);
    // The book replaced the first draft with the newer one.
    expect(draftIn(atA)?.draft).toEqual(newer.draft);
    expect(draftIn(atB)?.draft).toEqual(other.draft);

    expect(await step(world, 'End')).toEqual(APPLIED);
    await world.settle();

    expect(world.discards()).toEqual([
      {
        scope: atA,
        draftId: newer.draft.draftId,
        reason: 'cancelled',
        answer: { ok: true, value: null },
      },
    ]);
    expect(draftIn(atA)).toBeNull();
    expect(world.services.requests.submit(atA, first.draft.draftId)).toEqual(DRAFT_NOT_FOUND);
    expect(world.services.requests.submit(atA, newer.draft.draftId)).toEqual(DRAFT_NOT_FOUND);
    // Call B's draft, on the other lane, is still its book's and its facade's.
    expect(draftIn(atB)?.draft).toEqual(other.draft);
    expect(callB.facades.draft.current()?.draft).toEqual(other.draft);
    expect(world.teardowns()).toEqual([]);
    expect(world.problems()).toEqual([]);
  });

  it('[T14] Reset during a readback: the Reset’s own terminate takes the draft, and the wiring’s later discard of it, by its ID, is refused, changes nothing for the call or any book, and logs no problem', async () => {
    const { world, draftIn } = worldWithBooks();
    const { atA, atB, callA } = await twoLinkedLanes(world);
    const made = world.draft(callA, LANE_A, COFFEE, { kind: 'remove' });
    const before = bystanders(world, atB);

    expect(await step(world, 'Reset')).toEqual(APPLIED);

    expect(draftIn(atA)).toBeNull();
    expect(world.discards()).toEqual([]);
    const next = world.scope(LANE_A);
    const after = {
      timeline: world.timeline.length,
      kept: world.services.store.snapshot(atA),
      current: world.services.store.current(LANE_A),
      pairing: world.services.pairing.laneView(LANE_A),
      cards: world.services.requests.openCards(LANE_A),
      standing: callA.facades.session.standing(),
    };

    await world.settle();

    // The discard named the generation the call's link named, which the Reset left behind.
    expect(world.discards()).toEqual([
      {
        scope: atA,
        draftId: made.draft.draftId,
        reason: 'cancelled',
        answer: { ok: false, error: 'unknownBasket' },
      },
    ]);
    expect(world.timeline).toHaveLength(after.timeline);
    expect(world.services.store.snapshot(atA)).toEqual(after.kept);
    expect(world.services.store.current(LANE_A)).toEqual(after.current);
    expect(world.services.pairing.laneView(LANE_A)).toEqual(after.pairing);
    expect(world.services.requests.openCards(LANE_A)).toEqual(after.cards);
    expect(draftIn(atA)).toBeNull();
    expect(draftIn(next)).toBeNull();
    expect(callA.facades.session.standing()).toEqual(after.standing);
    expect(world.teardowns()).toEqual([]);
    expectUntouched(world, before);
    expect(world.problems()).toEqual([]);
    // The call goes on: it pairs again, with the Reset's new generation.
    await world.pair(LANE_A, callA);
    expect(world.services.pairing.linkOf(CALL_A)).toEqual({ lane: LANE_A, ...next });
  });

  it('[T14] a hang-up heard as the call hears the checkout completed, before End from READY ends the link: the muted call hears nothing of the link’s end, and its teardown still takes the call’s draft from the book by its ID', async () => {
    const { world, draftIn } = worldWithBooks();
    const { atA, atB, callA } = await twoLinkedLanes(world);
    expect(await step(world, 'Ready')).toEqual(APPLIED);
    const made = world.draft(callA, LANE_A, COFFEE, { kind: 'remove' });
    const before = bystanders(world, atB);
    // The call's own listener hangs up from inside the delivery of the checkout's end, in End's
    // step, before pairing ends the link in that same step.
    const inside: string[] = [];
    callA.facades.session.onMessage((message) => {
      if (
        inside.length === 0 &&
        message.kind === 'announcement' &&
        message.announcement.kind === 'checkoutCompleted'
      ) {
        inside.push(world.hangUp(callA, 'socket'));
      }
    });
    const from = world.timeline.length;

    expect(await step(world, 'End')).toEqual(APPLIED);

    expect(inside).toEqual(['ended']);
    expect(world.callMessages(CALL_A, 'bus', from)).toContainEqual({ kind: 'link', link: null });
    expect(world.callMessages(CALL_A, 'heard', from)).toEqual([
      { kind: 'announcement', announcement: { kind: 'checkoutCompleted' } },
    ]);
    expect(world.teardowns()).toEqual([]);
    expect(draftIn(atA)?.draft).toEqual(made.draft);

    await world.settle();

    expect(world.teardowns()).toEqual([{ call: CALL_A, source: 'socket', outcome: 'endedLater' }]);
    expect(world.discards()).toEqual([
      {
        scope: atA,
        draftId: made.draft.draftId,
        reason: 'cancelled',
        answer: { ok: true, value: null },
      },
    ]);
    expect(draftIn(atA)).toBeNull();
    expect(world.services.requests.submit(atA, made.draft.draftId)).toEqual(DRAFT_NOT_FOUND);
    expect(world.services.pairing.linkOf(CALL_A)).toBeNull();
    expect(world.laneMessages(LANE_A).some((message) => message.kind === 'card')).toBe(false);
    expectUntouched(world, before);
    expect(world.problems()).toEqual([]);
  });

  it('[T14] the end of the lane’s session with a DELIVERED request: pairing ends the link before the call hears that the session ended, while the call’s latest request still names the request; then the lane is forgotten, and a later step of the call reaches no basket', async () => {
    const world = createWiringWorld();
    const { atA, atB, callA } = await twoLinkedLanes(world);
    const coffee = world.line(LANE_A, COFFEE);
    const request = await driveTo(world, atA, sendCoffee(world, callA), 'DELIVERED');
    const seen = readAtLaneEnd(world, callA);
    const before = bystanders(world, atB);
    const from = world.timeline.length;

    world.services.closeLane(LANE_A);

    // Pairing stores the end of the link before it tells the call, so the call follows no basket
    // when it hears of the end; the store forgets the lane only after pairing has told the call.
    expect(seen).toEqual([
      {
        announcement: 'laneEnded',
        open: null,
        latest: 'DELIVERED',
        link: null,
        standing: 'unpaired',
      },
    ]);
    expect(world.callMessages(CALL_A, 'heard', from)).toEqual([
      { kind: 'link', link: null },
      { kind: 'announcement', announcement: { kind: 'laneEnded', reason: 'sessionEnded' } },
    ]);
    expect(world.services.pairing.linkOf(CALL_A)).toBeNull();
    expect(callA.facades.session.standing().state).toBe('unpaired');
    expect(callA.facades.query.view()).toEqual({ available: false, reason: 'notLinked' });
    expect(callA.facades.request.open()).toBeNull();
    expect(callA.facades.draft.current()).toBeNull();
    // The lane is forgotten, with its requests and their cards.
    expect(world.services.store.hasLane(LANE_A)).toBe(false);
    expect(world.services.requests.request(atA, request.requestId)).toBeNull();
    expect(world.services.requests.openCards(LANE_A)).toEqual([]);
    expect(callA.facades.request.latest()).toBeNull();
    // A later step of the call reaches no basket, old or new: not even a new basket opened under
    // the same lane label.
    const reopened = world.openLane(LANE_A);
    expect(reopened.basketId).not.toBe(atA.basketId);
    expect(callA.facades.draft.create(coffee.lineId, { kind: 'remove' })).toEqual({
      ok: false,
      error: 'notLinked',
    });
    expect(
      callA.facades.request.submit(
        world.consent(CALL_A, { kind: 'draft', draftId: 'draft-1' as never }, coffee.version),
      ),
    ).toEqual({ ok: false, error: 'notLinked' });
    expect(world.services.pairing.linkOf(CALL_A)).toBeNull();
    expect(world.services.requests.openRequest(reopened)).toBeNull();
    expectUntouched(world, before);
    expect(world.problems()).toEqual([]);

    // The call's hang-up afterwards ends nothing more.
    expect(world.hangUp(callA, 'socket')).toBe('ended');
    expect(world.teardowns()).toEqual([{ call: CALL_A, source: 'socket', outcome: 'ended' }]);
    expect(world.services.store.current(LANE_A)?.basket.generation).toBe(reopened.generation);
    expect(world.problems()).toEqual([]);
  });

  it('[T14] after the lane ended, the call’s later hang-up changes nothing more on either lane', async () => {
    const world = createWiringWorld();
    const { atA, atB, callA } = await twoLinkedLanes(world);
    const request = await driveTo(world, atA, sendCoffee(world, callA), 'DISCUSS');
    expect(await step(world, 'Reset')).toEqual(APPLIED);
    const next = world.scope(LANE_A);
    const basket = world.services.store.current(LANE_A);
    const before = bystanders(world, atB);
    const from = world.timeline.length;

    expect(world.hangUp(callA, 'status')).toBe('ended');

    expect(world.teardowns()).toEqual([{ call: CALL_A, source: 'status', outcome: 'ended' }]);
    expect(now(world, atA, request).expiredReason).toBe('laneReset');
    expect(world.services.store.current(LANE_A)).toEqual(basket);
    expect(world.services.pairing.laneView(LANE_A)?.generation).toBe(next.generation);
    expect(world.laneMessages(LANE_A, from)).toEqual([]);
    expectUntouched(world, before);
    expect(world.problems()).toEqual([]);
  });
});

/** A third call, which links only where a test links it. */
const CALL_C = callHandle('callerc');

/** Each problem logged so far: its level and message, and the type and message of its error. */
function problemsOf(world: WiringWorld) {
  return world.problems().map((record) => {
    const error = record['err'] as
      { readonly type?: unknown; readonly message?: unknown } | undefined;
    return {
      level: record['level'],
      msg: record['msg'],
      err: { type: error?.type, message: error?.message },
    };
  });
}

describe('[T14] the wiring’s discard of the call’s own draft', () => {
  it('[T14] a link message that names the generation the call drafted in discards nothing: the draft stays in the book and in the call’s draft facade, and once End from READY ends the link the wiring still takes it from the book by its ID', async () => {
    const { world, draftIn } = worldWithBooks();
    const { atA, atB, callA } = await twoLinkedLanes(world);
    expect(await step(world, 'Ready')).toEqual(APPLIED);
    const made = world.draft(callA, LANE_A, COFFEE, { kind: 'remove' });
    const before = bystanders(world, atB);
    const from = world.timeline.length;

    // The bus tells the call of its link again, naming the generation the call drafted in.
    world.services.bus.link(CALL_A, { lane: LANE_A, ...atA });
    await world.settle();

    expect(world.callMessages(CALL_A, 'heard', from)).toEqual([
      { kind: 'link', link: { lane: LANE_A, ...atA } },
    ]);
    expect(world.discards()).toEqual([]);
    expect(draftIn(atA)?.draft).toEqual(made.draft);
    expect(callA.facades.draft.current()).toEqual(made);
    expect(world.services.pairing.linkOf(CALL_A)).toEqual({ lane: LANE_A, ...atA });

    // The draft is still the call's own: once End from READY ends the link, the wiring takes it.
    expect(await step(world, 'End')).toEqual(APPLIED);
    await world.settle();

    expect(world.discards()).toEqual([
      {
        scope: atA,
        draftId: made.draft.draftId,
        reason: 'cancelled',
        answer: { ok: true, value: null },
      },
    ]);
    expect(draftIn(atA)).toBeNull();
    expect(world.teardowns()).toEqual([]);
    expectUntouched(world, before);
    expect(world.problems()).toEqual([]);
  });

  it('[T14] the wiring’s discard of a call’s draft acts by its ID alone: after the call hangs up, another call links to the same generation and drafts on the same line before the scheduler’s next turn; the discard is refused draftNotFound, the other call’s draft stays in the book and in its facade, and nothing else changes', async () => {
    const { world, draftIn } = worldWithBooks();
    const { atA, atB, callA } = await twoLinkedLanes(world);
    const made = world.draft(callA, LANE_A, COFFEE, { kind: 'remove' });
    const before = bystanders(world, atB);

    hangUp(world, callA, atA);

    // The teardown's terminate took the call's draft, and pairing freed the lane on the same
    // generation; the wiring's discard of the draft waits for the scheduler's next turn.
    expect(draftIn(atA)).toBeNull();
    expect(world.discards()).toEqual([]);
    const callC = world.connect(CALL_C, 'c');
    await world.pair(LANE_A, callC);
    expect(world.services.pairing.linkOf(CALL_C)).toEqual({ lane: LANE_A, ...atA });
    const next = world.draft(callC, LANE_A, COFFEE, { kind: 'remove' });
    // The two drafts differ only in their IDs.
    expect(next.draft.draftId).not.toBe(made.draft.draftId);
    expect(next.draft).toEqual({ ...made.draft, draftId: next.draft.draftId });
    expect(draftIn(atA)?.draft).toEqual(next.draft);
    expect(world.discards()).toEqual([]);
    const after = {
      timeline: world.timeline.length,
      kept: world.services.store.snapshot(atA),
      pairing: world.services.pairing.laneView(LANE_A),
      cards: world.services.requests.openCards(LANE_A),
      standing: callC.facades.session.standing(),
    };

    await world.settle();

    expect(world.discards()).toEqual([
      {
        scope: atA,
        draftId: made.draft.draftId,
        reason: 'cancelled',
        answer: { ok: false, error: 'draftNotFound' },
      },
    ]);
    expect(draftIn(atA)?.draft).toEqual(next.draft);
    expect(callC.facades.draft.current()).toEqual(next);
    expect(world.timeline).toHaveLength(after.timeline);
    expect(world.services.store.snapshot(atA)).toEqual(after.kept);
    expect(world.services.pairing.laneView(LANE_A)).toEqual(after.pairing);
    expect(world.services.requests.openCards(LANE_A)).toEqual(after.cards);
    expect(callC.facades.session.standing()).toEqual(after.standing);
    expect(world.teardowns()).toEqual([{ call: CALL_A, source: 'socket', outcome: 'ended' }]);
    expectUntouched(world, before);
    expect(world.problems()).toEqual([]);
  });

  it('[T14] a discard of the call’s draft that throws, once End from READY ends the link, is logged and changes nothing else: the link ends as it would without the throw, the draft stays in its book until the book’s own deadline, and the other call’s draft stays in its own book', async () => {
    const { world, draftIn } = worldWithBooks();
    const { atA, atB, callA, callB } = await twoLinkedLanes(world);
    expect(await step(world, 'Ready')).toEqual(APPLIED);
    const made = world.draft(callA, LANE_A, COFFEE, { kind: 'remove' });
    const other = world.draft(callB, LANE_B, COFFEE, { kind: 'remove' });
    const before = bystanders(world, atB);
    const from = world.timeline.length;
    world.failDiscards(true);
    const threw = [
      { scope: atA, draftId: made.draft.draftId, reason: 'cancelled', answer: 'threw' },
    ];
    const logged = [
      {
        level: 50,
        msg: 'A discard of the draft of a call failed.',
        err: { type: 'Error', message: DISCARD_FAILURE },
      },
    ];

    expect(await step(world, 'End')).toEqual(APPLIED);
    await world.settle();

    expectLinkEnded(world, callA, from);
    expect(world.teardowns()).toEqual([]);
    expect(world.discards()).toEqual(threw);
    expect(problemsOf(world)).toEqual(logged);
    // The throw changed no book: the draft is still in the closed basket's, and call B's in its own.
    expect(draftIn(atA)?.draft).toEqual(made.draft);
    expect(world.services.requests.submit(atA, made.draft.draftId)).toEqual({
      ok: false,
      error: 'basketClosed',
    });
    expect(draftIn(atB)?.draft).toEqual(other.draft);
    expect(callB.facades.draft.current()).toEqual(other);
    expect(world.laneMessages(LANE_A).some((message) => message.kind === 'card')).toBe(false);
    expectUntouched(world, before);

    // The book's own deadline then ends the draft.
    await world.advance(45_000);
    expect(draftIn(atA)).toBeNull();
    expect(world.services.requests.submit(atA, made.draft.draftId)).toEqual(DRAFT_NOT_FOUND);
    expect(world.discards()).toEqual(threw);
    expect(problemsOf(world)).toEqual(logged);
  });

  it('[T14] a discard of the call’s draft that throws after a hang-up is logged and changes nothing else: the teardown completes as it would without the throw, and the other call’s draft stays in its own book', async () => {
    const { world, draftIn } = worldWithBooks();
    const { atA, atB, callA, callB } = await twoLinkedLanes(world);
    const made = world.draft(callA, LANE_A, COFFEE, { kind: 'remove' });
    const other = world.draft(callB, LANE_B, COFFEE, { kind: 'remove' });
    const before = bystanders(world, atB);
    world.failDiscards(true);

    const from = hangUp(world, callA, atA);
    await world.settle();

    expect(world.discards()).toEqual([
      { scope: atA, draftId: made.draft.draftId, reason: 'cancelled', answer: 'threw' },
    ]);
    expect(problemsOf(world)).toEqual([
      {
        level: 50,
        msg: 'A discard of the draft of a call failed.',
        err: { type: 'Error', message: DISCARD_FAILURE },
      },
    ]);
    expect(world.teardowns()).toEqual([{ call: CALL_A, source: 'socket', outcome: 'ended' }]);
    expect(world.services.pairing.linkOf(CALL_A)).toBeNull();
    expect(world.services.pairing.callPairing(CALL_A).state).toBe('unpaired');
    expect(world.callMessages(CALL_A, 'heard', from)).toEqual([]);
    // The teardown's terminate had already taken the draft; the throw changed no book.
    expect(draftIn(atA)).toBeNull();
    expect(world.services.requests.submit(atA, made.draft.draftId)).toEqual(DRAFT_NOT_FOUND);
    expect(draftIn(atB)?.draft).toEqual(other.draft);
    expect(callB.facades.draft.current()).toEqual(other);
    expect(world.laneMessages(LANE_A).some((message) => message.kind === 'card')).toBe(false);
    expectUntouched(world, before);
    // The lane is free for a new code, as after any hang-up.
    expect(await world.actNow(LANE_A, { type: 'IssueCode' })).toEqual(APPLIED);
  });
});
