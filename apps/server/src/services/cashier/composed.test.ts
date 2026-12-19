/*
 * The register's services composed as the app builds them: the real bus, pairing service, store,
 * request service and cashier adapter, on a fake clock and scheduler, with a seeded random source,
 * captured log lines and the development fault switch. No double stands in for any part. One
 * timeline records, in order, every message delivered to the lanes and calls a test watches,
 * links included, so a test can check the order of a serial step across all of them.
 */
import type {
  CallHandle,
  CommandResult,
  Event,
  LaneLabel,
  Line,
  Request,
  RequestId,
  RequestStatus,
} from '@hear-my-cart/contracts';
import type { Announcement, BasketScope } from '@hear-my-cart/domain/effects';
import { createSeededRandom, ok } from '@hear-my-cart/domain/kernel';
import type { Proposal } from '@hear-my-cart/domain/requests';
import { describe, expect, it } from 'vitest';

import { callHandle, laneLabel, serviceDeps } from '../bus/test-support.js';
import { createFaultSwitch } from '../faults.js';
import type { CallMessage, CashierAction, LaneMessage } from '../ports.js';
import { createRegisterServices } from '../register-services.js';

const APPLIED: CommandResult = { outcome: 'applied' };
const rejected = (reason: string) => ({ outcome: 'rejected', reason });
const LANE_A = laneLabel('Lane A');
const LANE_B = laneLabel('Lane B');
const CALL_A = callHandle('call-a');
const CALL_B = callHandle('call-b');
const COFFEE = 'COF-I';
const TEA = 'TEA';
/** A reserved test number, which no real line answers. */
const TEST_NUMBER = '+15005550006';

type Entry =
  | { readonly source: 'lane'; readonly lane: LaneLabel; readonly message: LaneMessage }
  | { readonly source: 'call'; readonly call: CallHandle; readonly message: CallMessage };

/** Distributes Omit over a union, so each action keeps its own fields. */
type ActionWithout<K extends PropertyKey> = CashierAction extends infer A
  ? A extends CashierAction
    ? Omit<A, K>
    : never
  : never;

function createWorld(seed = 21) {
  const random = createSeededRandom(seed);
  const { scheduler, capture, deps } = serviceDeps({ random });
  const faults = createFaultSwitch();
  const services = createRegisterServices({ ...deps, faults });
  const timeline: Entry[] = [];

  /** Opens a lane through the services, watching everything delivered to its register. */
  function openLane(lane: LaneLabel): BasketScope {
    services.bus.subscribeLane(lane, (message) => {
      timeline.push({ source: 'lane', lane, message });
    });
    return services.openLane(lane);
  }

  function watchCall(call: CallHandle): void {
    services.bus.subscribeCall(call, (message) => {
      timeline.push({ source: 'call', call, message });
    });
  }

  function scope(lane: LaneLabel): BasketScope {
    const snapshot = services.store.current(lane);
    if (snapshot === null) throw new Error('expected an open lane');
    return { basketId: snapshot.basket.id, generation: snapshot.basket.generation };
  }

  function act(lane: LaneLabel, action: CashierAction): Promise<CommandResult> {
    return services.cashier.act({ kind: 'lane', lane }, action);
  }

  /** An action for the lane's current generation. */
  function actNow(lane: LaneLabel, action: ActionWithout<'generation'>): Promise<CommandResult> {
    return act(lane, { ...action, generation: scope(lane).generation } as CashierAction);
  }

  /** Issue code, the shopper's code and confirmation, then the cashier's accept. */
  async function pair(lane: LaneLabel, call: CallHandle): Promise<void> {
    watchCall(call);
    const { generation } = scope(lane);
    expect(await act(lane, { type: 'IssueCode', generation })).toEqual(APPLIED);
    const code = services.pairing.laneView(lane)?.state.code;
    if (code === null || code === undefined) throw new Error('expected an issued code');
    const caller = services.pairing.callerKey(TEST_NUMBER);
    expect(services.pairing.enterCode(call, code, caller)).toEqual(ok(null));
    expect(services.pairing.shopperConfirm(call)).toEqual(ok(null));
    const offer = services.pairing.laneView(lane)?.offer;
    if (offer === null || offer === undefined) throw new Error('expected an offer');
    expect(await act(lane, { type: 'AcceptPair', generation, offerId: offer.offerId })).toEqual(
      APPLIED,
    );
    expect(services.pairing.linkOf(call)).toEqual({ lane, ...scope(lane) });
  }

  async function loadSample(lane: LaneLabel): Promise<void> {
    expect(await actNow(lane, { type: 'LoadSample' })).toEqual(APPLIED);
  }

  function line(lane: LaneLabel, sku: string): Line {
    const found = services.store
      .current(lane)
      ?.basket.lines.find((candidate) => candidate.sku === sku && candidate.quantity > 0);
    if (found === undefined) throw new Error(`expected an active ${sku} line`);
    return found;
  }

  /** The shopper drafts a request on an item's active line and confirms it. */
  function send(lane: LaneLabel, sku: string, proposal: Proposal): Request {
    const at = scope(lane);
    const drafted = services.requests.draft(at, line(lane, sku).lineId, proposal);
    if (!drafted.ok) throw new Error(`expected a draft, not ${drafted.error}`);
    const submitted = services.requests.submit(at, drafted.value.draftId);
    if (!submitted.ok) throw new Error(`expected a request, not ${submitted.error}`);
    return submitted.value;
  }

  function status(at: BasketScope, requestId: RequestId): RequestStatus | undefined {
    return services.requests.request(at, requestId)?.status;
  }

  function laneMessages(lane: LaneLabel, from = 0): LaneMessage[] {
    return timeline
      .slice(from)
      .flatMap((entry) => (entry.source === 'lane' && entry.lane === lane ? [entry.message] : []));
  }

  function callMessages(call: CallHandle, from = 0): CallMessage[] {
    return timeline
      .slice(from)
      .flatMap((entry) => (entry.source === 'call' && entry.call === call ? [entry.message] : []));
  }

  function events(lane: LaneLabel, from = 0): Event[] {
    return laneMessages(lane, from).flatMap((message) =>
      message.kind === 'event' ? [message.event] : [],
    );
  }

  function heard(call: CallHandle, from = 0): Announcement[] {
    return callMessages(call, from).flatMap((message) =>
      message.kind === 'announcement' ? [message.announcement] : [],
    );
  }

  /** The position in the timeline, from `from` on, of the one entry that matches. */
  function positionOf(from: number, matches: (entry: Entry) => boolean): number {
    const positions = timeline.flatMap((entry, index) =>
      index >= from && matches(entry) ? [index] : [],
    );
    expect(positions).toHaveLength(1);
    return positions[0] ?? -1;
  }

  return {
    random,
    scheduler,
    capture,
    deps,
    faults,
    services,
    timeline,
    openLane,
    watchCall,
    scope,
    act,
    actNow,
    pair,
    loadSample,
    line,
    send,
    status,
    laneMessages,
    callMessages,
    events,
    heard,
    positionOf,
    settle: () => scheduler.advanceByAsync(0),
    advance: (ms: number) => scheduler.advanceByAsync(ms),
    problems: () => capture.records().filter((record) => Number(record['level']) >= 40),
  };
}

type World = ReturnType<typeof createWorld>;

const heardBy =
  (call: CallHandle, test: (announcement: Announcement) => boolean) =>
  (entry: Entry): boolean =>
    entry.source === 'call' &&
    entry.call === call &&
    entry.message.kind === 'announcement' &&
    test(entry.message.announcement);

const unlinked =
  (call: CallHandle) =>
  (entry: Entry): boolean =>
    entry.source === 'call' &&
    entry.call === call &&
    entry.message.kind === 'link' &&
    entry.message.link === null;

const laneEvent =
  (lane: LaneLabel, test: (event: Event) => boolean) =>
  (entry: Entry): boolean =>
    entry.source === 'lane' &&
    entry.lane === lane &&
    entry.message.kind === 'event' &&
    test(entry.message.event);

const closedEvent = (at: BasketScope) =>
  laneEvent(
    LANE_A,
    (event) =>
      event.kind === 'basketStateChanged' &&
      event.basketId === at.basketId &&
      event.payload.to === 'CLOSED',
  );

const requestEvent = (requestId: RequestId, status: RequestStatus) =>
  laneEvent(
    LANE_A,
    (event) =>
      event.kind === 'requestChanged' &&
      event.requestId === requestId &&
      event.payload.request.status === status,
  );

const requestHeard = (requestId: RequestId, status: RequestStatus) =>
  heardBy(
    CALL_A,
    (announcement) =>
      announcement.kind === 'requestStatus' &&
      announcement.request.requestId === requestId &&
      announcement.request.status === status,
  );

/** A paired lane with the sample loaded and one request sent on coffee, its card on screen. */
async function pairedWithRequest(world: World): Promise<{ at: BasketScope; request: Request }> {
  const at = world.openLane(LANE_A);
  await world.pair(LANE_A, CALL_A);
  await world.loadSample(LANE_A);
  const sent = world.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
  expect(
    await world.act(LANE_A, {
      type: 'CardRendered',
      generation: sent.generation,
      requestId: sent.requestId,
      requestVersion: sent.version,
    }),
  ).toEqual(APPLIED);
  const request = world.services.requests.request(at, sent.requestId);
  if (request === null) throw new Error('expected the request');
  expect(request.status).toBe('DELIVERED');
  return { at, request };
}

/** What the request service names as open while the call hears that the lane ended. */
function readDuringLaneEnded(world: World, at: BasketScope): (RequestStatus | null)[] {
  const seen: (RequestStatus | null)[] = [];
  world.services.bus.subscribeCall(CALL_A, (message) => {
    if (message.kind === 'announcement' && message.announcement.kind === 'laneEnded') {
      seen.push(world.services.requests.openRequest(at)?.status ?? null);
    }
  });
  return seen;
}

/**
 * Approves the request while a slow write holds the queue, then sends the lane step at once. The
 * approval runs when the slow write is recorded, and the write it hands the executor joins the
 * queue behind the lane step, so the lane step finds the request APPROVED_PENDING.
 */
async function approveBehindSlowWrite(
  world: World,
  request: Request,
  step: 'End' | 'Reset',
): Promise<number> {
  world.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: 5_000 });
  const scan = world.actNow(LANE_A, { type: 'Scan', sku: TEA });
  await world.settle();
  world.faults.clear(LANE_A);
  const approval = world.act(LANE_A, {
    type: 'ApplyRequest',
    generation: request.generation,
    requestId: request.requestId,
    requestVersion: request.version,
  });
  const laneStep = world.actNow(
    LANE_A,
    step === 'End' ? { type: step, state: 'SCANNING' } : { type: step },
  );
  const from = world.timeline.length;
  await world.advance(5_000);
  expect(await scan).toEqual(APPLIED);
  expect(await approval).toEqual(APPLIED);
  expect(await laneStep).toEqual(APPLIED);
  return from;
}

describe('[T01] pairing through the composed services', () => {
  it('[T01] a lane opened through the services shows its pairing screen, and Issue code, the shopper confirming the code and the cashier accepting link the call', async () => {
    const world = createWorld();
    const at = world.openLane(LANE_A);
    /** The last pairing screen the lane's register was shown. */
    const lastScreen = () =>
      world
        .laneMessages(LANE_A)
        .flatMap((message) => (message.kind === 'pairing' ? [message] : []))
        .at(-1);
    expect(world.laneMessages(LANE_A)[0]).toMatchObject({
      kind: 'event',
      event: { kind: 'basketStarted', basketId: at.basketId, generation: at.generation },
    });
    expect(lastScreen()).toMatchObject({
      generation: at.generation,
      screen: { kind: 'state', status: 'idle', code: null },
    });
    world.watchCall(CALL_A);

    expect(await world.actNow(LANE_A, { type: 'IssueCode' })).toEqual(APPLIED);
    const issued = world.services.pairing.laneView(LANE_A);
    const code = issued?.state.code;
    if (code === null || code === undefined) throw new Error('expected an issued code');
    expect(lastScreen()).toMatchObject({
      generation: at.generation,
      screen: { kind: 'state', status: 'issued', code },
    });

    const caller = world.services.pairing.callerKey(TEST_NUMBER);
    expect(world.services.pairing.enterCode(CALL_A, code, caller)).toEqual(ok(null));
    expect(world.services.pairing.shopperConfirm(CALL_A)).toEqual(ok(null));
    const offer = world.services.pairing.laneView(LANE_A)?.offer;
    if (offer === null || offer === undefined) throw new Error('expected an offer');
    expect(lastScreen()).toEqual({ kind: 'pairing', generation: at.generation, screen: offer });
    // Nothing links the call before the cashier accepts.
    expect(world.services.pairing.linkOf(CALL_A)).toBeNull();
    expect(world.callMessages(CALL_A)).toEqual([]);

    expect(await world.actNow(LANE_A, { type: 'AcceptPair', offerId: offer.offerId })).toEqual(
      APPLIED,
    );
    const link = { lane: LANE_A, ...at };
    expect(world.services.pairing.linkOf(CALL_A)).toEqual(link);
    expect(world.callMessages(CALL_A)).toContainEqual({ kind: 'link', link });
    expect(world.heard(CALL_A)).toEqual([{ kind: 'pairingLinked' }]);
    expect(world.services.pairing.laneView(LANE_A)?.state.status).toBe('linked');
    // A second acceptance of the same offer is refused and links nothing more.
    expect(await world.actNow(LANE_A, { type: 'AcceptPair', offerId: offer.offerId })).toEqual(
      rejected('staleVersion'),
    );
    expect(world.heard(CALL_A)).toEqual([{ kind: 'pairingLinked' }]);
    expect(world.problems()).toEqual([]);
  });
});

describe('[F08] End and Reset through the composed services', () => {
  it('[F08] End from SCANNING with a request approved behind a slow write: laneEnded, then the silent terminate, then pairing ends the link without words', async () => {
    const world = createWorld();
    const { at, request } = await pairedWithRequest(world);
    const seen = readDuringLaneEnded(world, at);

    const from = await approveBehindSlowWrite(world, request, 'End');

    expect(seen).toEqual(['APPROVED_PENDING']);
    const closed = world.positionOf(from, closedEvent(at));
    const ended = world.positionOf(
      from,
      heardBy(CALL_A, (said) => said.kind === 'laneEnded' && said.reason === 'laneCancelled'),
    );
    const unlink = world.positionOf(from, unlinked(CALL_A));
    expect(closed).toBeLessThan(ended);
    expect(ended).toBeLessThan(unlink);
    // The approved request stays open through the terminate: nothing about it between the two.
    const between = world.timeline.slice(ended, unlink);
    expect(
      between.some(
        (entry) =>
          requestEvent(request.requestId, 'EXPIRED')(entry) ||
          heardBy(CALL_A, (said) => said.kind === 'requestStatus')(entry),
      ),
    ).toBe(false);
    expect(world.services.pairing.linkOf(CALL_A)).toBeNull();
    expect(world.services.pairing.laneView(LANE_A)).toMatchObject({
      generation: at.generation,
      state: { status: 'idle' },
    });

    // The approved write then reaches a closed basket and is refused; nobody hears of it.
    await world.settle();
    expect(world.services.requests.request(at, request.requestId)).toMatchObject({
      status: 'FAILED',
      failedReason: 'basketClosed',
    });
    expect(world.positionOf(from, requestEvent(request.requestId, 'FAILED'))).toBeGreaterThan(
      unlink,
    );
    // The call heard the lane end, then its link ended without words, and nothing more.
    expect(world.callMessages(CALL_A, from)).toEqual([
      { kind: 'announcement', announcement: { kind: 'laneEnded', reason: 'laneCancelled' } },
      { kind: 'link', link: null },
    ]);
    expect(world.problems()).toEqual([]);
  });

  it('[F08] End from SCANNING with an unapproved request: laneEnded, then EXPIRED is said to the call, then pairing ends the link without words', async () => {
    const world = createWorld();
    const { at, request } = await pairedWithRequest(world);
    const seen = readDuringLaneEnded(world, at);
    const from = world.timeline.length;

    expect(await world.actNow(LANE_A, { type: 'End', state: 'SCANNING' })).toEqual(APPLIED);

    expect(seen).toEqual(['DELIVERED']);
    const closed = world.positionOf(from, closedEvent(at));
    const ended = world.positionOf(
      from,
      heardBy(CALL_A, (said) => said.kind === 'laneEnded' && said.reason === 'laneCancelled'),
    );
    const expired = world.positionOf(from, requestEvent(request.requestId, 'EXPIRED'));
    const told = world.positionOf(from, requestHeard(request.requestId, 'EXPIRED'));
    const unlink = world.positionOf(from, unlinked(CALL_A));
    expect(closed).toBeLessThan(ended);
    expect(ended).toBeLessThan(expired);
    expect(expired).toBeLessThan(told);
    expect(told).toBeLessThan(unlink);
    expect(world.heard(CALL_A, from).map(({ kind }) => kind)).toEqual([
      'laneEnded',
      'requestStatus',
    ]);
    expect(world.callMessages(CALL_A, from).at(-1)).toEqual({ kind: 'link', link: null });
    expect(world.services.requests.request(at, request.requestId)?.expiredReason).toBe(
      'laneCancelled',
    );
  });

  it('[F08] Reset with a request approved behind a slow write: laneEnded, the next generation, the silent terminate, then pairing names the new generation and ends the link without words', async () => {
    const world = createWorld();
    const { at, request } = await pairedWithRequest(world);
    const seen = readDuringLaneEnded(world, at);

    const from = await approveBehindSlowWrite(world, request, 'Reset');

    expect(seen).toEqual(['APPROVED_PENDING']);
    const next = world.scope(LANE_A);
    expect(next.generation).toBe(at.generation + 1);
    const closed = world.positionOf(from, closedEvent(at));
    const ended = world.positionOf(
      from,
      heardBy(CALL_A, (said) => said.kind === 'laneEnded' && said.reason === 'laneReset'),
    );
    const started = world.positionOf(
      from,
      laneEvent(LANE_A, (event) => event.kind === 'basketStarted' && event.generation === 2),
    );
    const unlink = world.positionOf(from, unlinked(CALL_A));
    const screen = world.positionOf(
      from,
      (entry) =>
        entry.source === 'lane' &&
        entry.message.kind === 'pairing' &&
        entry.message.generation === next.generation,
    );
    expect(closed).toBeLessThan(ended);
    expect(ended).toBeLessThan(started);
    expect(started).toBeLessThan(unlink);
    expect(unlink).toBeLessThan(screen);
    // The approved request stays open through the terminate: nothing about it before the unlink.
    expect(
      world.timeline
        .slice(ended, unlink)
        .some((entry) => requestEvent(request.requestId, 'EXPIRED')(entry)),
    ).toBe(false);
    expect(world.services.pairing.linkOf(CALL_A)).toBeNull();
    expect(world.services.pairing.laneView(LANE_A)).toMatchObject({
      generation: next.generation,
      state: { status: 'idle' },
    });

    // The approved write reaches the kept, closed basket of the old generation and is refused.
    await world.settle();
    expect(world.services.requests.request(at, request.requestId)).toMatchObject({
      status: 'FAILED',
      failedReason: 'basketClosed',
    });
    expect(world.services.store.current(LANE_A)?.basket).toMatchObject({
      generation: 2,
      revision: 0,
      lines: [],
    });
    // The call heard the lane reset, then its link ended without words, and nothing more.
    expect(world.callMessages(CALL_A, from)).toEqual([
      { kind: 'announcement', announcement: { kind: 'laneEnded', reason: 'laneReset' } },
      { kind: 'link', link: null },
    ]);
    expect(world.problems()).toEqual([]);
  });

  it('[F08] Reset with an unapproved request: laneEnded, the next generation, EXPIRED said to the call, then pairing names the new generation and ends the link', async () => {
    const world = createWorld();
    const { at, request } = await pairedWithRequest(world);
    const seen = readDuringLaneEnded(world, at);
    const from = world.timeline.length;

    expect(await world.actNow(LANE_A, { type: 'Reset' })).toEqual(APPLIED);

    expect(seen).toEqual(['DELIVERED']);
    const next = world.scope(LANE_A);
    expect(next.generation).toBe(at.generation + 1);
    const closed = world.positionOf(from, closedEvent(at));
    const ended = world.positionOf(
      from,
      heardBy(CALL_A, (said) => said.kind === 'laneEnded' && said.reason === 'laneReset'),
    );
    const started = world.positionOf(
      from,
      laneEvent(LANE_A, (event) => event.kind === 'basketStarted' && event.generation === 2),
    );
    const expired = world.positionOf(from, requestEvent(request.requestId, 'EXPIRED'));
    const told = world.positionOf(from, requestHeard(request.requestId, 'EXPIRED'));
    const unlink = world.positionOf(from, unlinked(CALL_A));
    const screen = world.positionOf(
      from,
      (entry) =>
        entry.source === 'lane' &&
        entry.message.kind === 'pairing' &&
        entry.message.generation === next.generation,
    );
    expect(closed).toBeLessThan(ended);
    expect(ended).toBeLessThan(started);
    expect(started).toBeLessThan(expired);
    expect(expired).toBeLessThan(told);
    expect(told).toBeLessThan(unlink);
    expect(unlink).toBeLessThan(screen);
    expect(world.heard(CALL_A, from).map(({ kind }) => kind)).toEqual([
      'laneEnded',
      'requestStatus',
    ]);
    expect(world.services.requests.request(at, request.requestId)?.expiredReason).toBe('laneReset');
    expect(world.services.pairing.laneView(LANE_A)).toMatchObject({
      generation: next.generation,
      state: { status: 'idle' },
    });
  });

  it('[F08] Issue code is refused while a request that outlived its call settles, and accepted once it has settled', async () => {
    const world = createWorld();
    const { at, request } = await pairedWithRequest(world);
    world.faults.setCommitFault(LANE_A, { kind: 'lost' });
    expect(
      await world.act(LANE_A, {
        type: 'ApplyRequest',
        generation: request.generation,
        requestId: request.requestId,
        requestVersion: request.version,
      }),
    ).toEqual(APPLIED);
    await world.settle();
    world.faults.clear(LANE_A);
    expect(world.status(at, request.requestId)).toBe('APPROVED_PENDING');

    // The shopper hangs up: the request book hears it first, then pairing.
    world.services.requests.callEnded(at);
    expect(world.services.pairing.callEnded(CALL_A)).toEqual(ok(null));
    expect(world.services.pairing.linkOf(CALL_A)).toBeNull();
    expect(await world.actNow(LANE_A, { type: 'IssueCode' })).toEqual(rejected('requestSettling'));

    // The cashier makes the change by hand; the request still waits on its unknown write.
    const coffee = world.line(LANE_A, COFFEE);
    expect(
      await world.actNow(LANE_A, {
        type: 'SetQuantity',
        lineId: coffee.lineId,
        expectedLineVersion: coffee.version,
        absoluteQuantity: 1,
      }),
    ).toEqual(APPLIED);
    expect(world.status(at, request.requestId)).toBe('APPROVED_PENDING');
    expect(await world.actNow(LANE_A, { type: 'IssueCode' })).toEqual(rejected('requestSettling'));
    expect(world.services.pairing.laneView(LANE_A)?.state.status).toBe('idle');

    // At its 10-second deadline it is reconciled against the register and settles.
    await world.advance(10_000);
    expect(world.status(at, request.requestId)).toBe('VERIFIED');
    expect(world.services.requests.openRequest(at)).toBeNull();
    expect(await world.actNow(LANE_A, { type: 'IssueCode' })).toEqual(APPLIED);
    expect(world.services.pairing.laneView(LANE_A)?.state.status).toBe('issued');
  });
});

describe('[F08] closing a lane through the composed services', () => {
  it('[F08] closing a lane tells its linked call the session ended, forgets the lane everywhere and leaves no timer of it', async () => {
    const world = createWorld();
    const at = world.openLane(LANE_A);
    await world.pair(LANE_A, CALL_A);
    // The code entry's rate-limit window passes; nothing of the lane is timed yet.
    await world.advance(world.deps.config.rateLimit.windowMs);
    expect(world.scheduler.pendingCount()).toBe(0);

    // The lane's own timers: its source's deadline, a request's deadlines, a slow write and a
    // held render receipt.
    await world.loadSample(LANE_A);
    expect(await world.act(LANE_A, { type: 'Heartbeat' })).toEqual(APPLIED);
    const request = world.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    world.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: 30_000 });
    world.faults.setReceiptFault(LANE_A, { kind: 'delay', delayMs: 30_000 });
    const slowWrite = world.actNow(LANE_A, { type: 'Scan', sku: TEA });
    const heldReceipt = world.act(LANE_A, {
      type: 'CardRendered',
      generation: request.generation,
      requestId: request.requestId,
      requestVersion: request.version,
    });
    await world.settle();
    expect(world.scheduler.pendingCount()).toBeGreaterThanOrEqual(5);
    const from = world.timeline.length;

    world.services.closeLane(LANE_A);

    expect(world.heard(CALL_A, from)).toEqual([{ kind: 'laneEnded', reason: 'sessionEnded' }]);
    expect(world.laneMessages(LANE_A).at(-1)).toEqual({ kind: 'laneClosed' });
    expect(world.services.store.hasLane(LANE_A)).toBe(false);
    expect(world.services.store.current(LANE_A)).toBeNull();
    expect(world.services.store.snapshot(at)).toBeNull();
    expect(world.services.requests.openCards(LANE_A)).toEqual([]);
    expect(world.services.pairing.laneView(LANE_A)).toBeNull();
    expect(world.services.pairing.linkOf(CALL_A)).toBeNull();
    expect(world.scheduler.pendingCount()).toBe(0);
    expect(await slowWrite).toEqual(rejected('sessionExpired'));
    expect(await heldReceipt).toEqual(rejected('sessionExpired'));
    expect(await world.act(LANE_A, { type: 'Heartbeat' })).toEqual(rejected('sessionExpired'));

    // Nothing more reaches the lane or the call, however long the clock runs.
    const after = world.timeline.length;
    await world.advance(600_000);
    expect(world.timeline).toHaveLength(after);
    expect(world.problems()).toEqual([]);
  });
});

describe('[T01] two lanes through the composed services', () => {
  it('[T01] with two lanes, nothing of lane A reaches lane B’s register or call', async () => {
    const world = createWorld();
    const atA = world.openLane(LANE_A);
    const atB = world.openLane(LANE_B);
    await world.pair(LANE_A, CALL_A);
    await world.pair(LANE_B, CALL_B);
    await world.loadSample(LANE_B);
    const basketB = world.services.store.current(LANE_B);
    const from = world.timeline.length;

    // Lane A goes through a whole session: edits, a request and its decisions, a refused Ready,
    // an approval whose result is lost, End, Reset, a new code, and the lane's close.
    await world.loadSample(LANE_A);
    expect(await world.act(LANE_A, { type: 'Heartbeat' })).toEqual(APPLIED);
    expect(await world.actNow(LANE_A, { type: 'Scan', sku: TEA })).toEqual(APPLIED);
    const request = world.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    const decide = (type: 'CardRendered' | 'Discuss' | 'ApplyRequest') => {
      const now = world.services.requests.request(atA, request.requestId);
      if (now === null) throw new Error('expected the request');
      return world.act(LANE_A, {
        type,
        generation: now.generation,
        requestId: now.requestId,
        requestVersion: now.version,
      });
    };
    expect(await decide('CardRendered')).toEqual(APPLIED);
    expect(await decide('Discuss')).toEqual(APPLIED);
    expect(await world.actNow(LANE_A, { type: 'Ready' })).toEqual(rejected('requestOpen'));
    world.faults.setCommitFault(LANE_A, { kind: 'lost' });
    expect(await decide('ApplyRequest')).toEqual(APPLIED);
    await world.advance(10_000);
    world.faults.clear(LANE_A);
    expect(world.status(atA, request.requestId)).toBe('UNCERTAIN');
    expect(await world.actNow(LANE_A, { type: 'End', state: 'SCANNING' })).toEqual(APPLIED);
    expect(await world.actNow(LANE_A, { type: 'Reset' })).toEqual(APPLIED);
    const nextA = world.scope(LANE_A);
    expect(await world.actNow(LANE_A, { type: 'IssueCode' })).toEqual(APPLIED);
    world.services.closeLane(LANE_A);
    await world.advance(60_000);

    // Lane A heard its own session; lane B and its call heard nothing of it.
    expect(world.laneMessages(LANE_A, from).length).toBeGreaterThan(10);
    expect(world.heard(CALL_A, from).length).toBeGreaterThan(0);
    expect(world.laneMessages(LANE_B, from)).toEqual([]);
    expect(world.callMessages(CALL_B, from)).toEqual([]);
    expect(world.services.store.current(LANE_B)).toEqual(basketB);
    expect(world.services.pairing.linkOf(CALL_B)).toEqual({ lane: LANE_B, ...atB });
    expect(world.services.pairing.laneView(LANE_B)?.state.status).toBe('linked');
    // Each register saw only its own lane's baskets.
    const basketsOf = (lane: LaneLabel) =>
      new Set(world.events(lane).map((event) => event.basketId));
    expect(basketsOf(LANE_A)).toEqual(new Set([atA.basketId, nextA.basketId]));
    expect(basketsOf(LANE_B)).toEqual(new Set([atB.basketId]));
    expect(world.problems()).toEqual([]);
  });
});
