import {
  PairingOfferIdSchema,
  type CommandResult,
  type Request,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { createProjection, projectEvent, resync } from '@hear-my-cart/domain/events';
import { describe, expect, it } from 'vitest';

import type { CallMessage, LaneMessage } from '../ports.js';
import {
  COFFEE,
  LANE_A,
  LANE_B,
  RICE,
  callHandle,
  createBench,
  type Bench,
  type TimelineEntry,
} from './test-support.js';

const APPLIED: CommandResult = { outcome: 'applied' };
const rejected = (reason: string) => ({ outcome: 'rejected', reason });
const CALL = callHandle('call-a');

async function withSample(bench: Bench): Promise<void> {
  bench.open(LANE_A);
  await bench.loadSample(LANE_A);
  bench.linkCall(LANE_A, CALL);
}

function heardKinds(bench: Bench): string[] {
  return bench.heard(CALL).map((announcement) => announcement.kind);
}

/** The position in the timeline of the first entry that matches. */
function positionOf(bench: Bench, matches: (entry: TimelineEntry) => boolean): number {
  const index = bench.timeline.findIndex(matches);
  expect(index).toBeGreaterThanOrEqual(0);
  return index;
}

const laneEvent =
  (test: (message: Extract<LaneMessage, { kind: 'event' }>) => boolean) =>
  (entry: TimelineEntry): boolean =>
    entry.source === 'lane' && entry.message.kind === 'event' && test(entry.message);

const heard =
  (test: (message: Extract<CallMessage, { kind: 'announcement' }>) => boolean) =>
  (entry: TimelineEntry): boolean =>
    entry.source === 'call' && entry.message.kind === 'announcement' && test(entry.message);

const pairingCall =
  (method: string) =>
  (entry: TimelineEntry): boolean =>
    entry.source === 'pairing' && entry.method === method;

describe('[T11] Ready and End with a request open', () => {
  it('[T11] Ready with a request open is refused, published every time and announced once per request', async () => {
    const bench = createBench();
    await withSample(bench);
    const first = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });

    expect(await bench.actNow(LANE_A, { type: 'Ready' })).toEqual(rejected('requestOpen'));
    expect(await bench.actNow(LANE_A, { type: 'Ready' })).toEqual(rejected('requestOpen'));
    expect(bench.basket(LANE_A).state).toBe('SCANNING');
    const blocked = () => bench.eventsOf(LANE_A).filter((event) => event.kind === 'closeBlocked');
    expect(blocked()).toHaveLength(2);
    expect(heardKinds(bench).filter((kind) => kind === 'closeBlocked')).toHaveLength(1);

    // A new request is announced again when it blocks.
    expect(await bench.decide(LANE_A, 'Decline', first)).toEqual(APPLIED);
    const second = bench.send(LANE_A, RICE, { kind: 'discountReview' });
    expect(await bench.actNow(LANE_A, { type: 'Ready' })).toEqual(rejected('requestOpen'));
    expect(blocked()).toHaveLength(3);
    expect(
      bench
        .heard(CALL)
        .flatMap((announcement) =>
          announcement.kind === 'closeBlocked' ? [announcement.requestId] : [],
        ),
    ).toEqual([first.requestId, second.requestId]);

    // With no request open, Ready applies; a second Ready changes nothing.
    expect(await bench.decide(LANE_A, 'Decline', second)).toEqual(APPLIED);
    expect(await bench.actNow(LANE_A, { type: 'Ready' })).toEqual(APPLIED);
    expect(bench.basket(LANE_A).state).toBe('READY');
    expect(await bench.actNow(LANE_A, { type: 'Ready' })).toEqual(rejected('alreadyApplied'));
  });

  it('[T11] End of a ready basket with a request open is refused; End from SCANNING cancels the lane', async () => {
    const bench = createBench();
    await withSample(bench);
    expect(await bench.actNow(LANE_A, { type: 'Ready' })).toEqual(APPLIED);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });

    expect(await bench.actNow(LANE_A, { type: 'End', state: 'READY' })).toEqual(
      rejected('requestOpen'),
    );
    expect(bench.basket(LANE_A).state).toBe('READY');
    expect(bench.pairing.calls).toEqual([]);

    // The scan puts the basket back to SCANNING; End then cancels the lane, request and all.
    expect(await bench.actNow(LANE_A, { type: 'Scan', sku: 'COF-F' })).toEqual(APPLIED);
    expect(bench.basket(LANE_A).state).toBe('SCANNING');
    expect(await bench.actNow(LANE_A, { type: 'End', state: 'SCANNING' })).toEqual(APPLIED);
    expect(bench.basket(LANE_A)).toMatchObject({ state: 'CLOSED' });
    expect(bench.request(LANE_A, request.requestId)).toMatchObject({
      status: 'EXPIRED',
      expiredReason: 'laneCancelled',
    });
    expect(await bench.actNow(LANE_A, { type: 'End', state: 'SCANNING' })).toEqual(
      rejected('basketClosed'),
    );
    expect(await bench.act(LANE_A, { type: 'End', generation: 2, state: 'SCANNING' })).toEqual(
      rejected('staleGeneration'),
    );
  });

  it('[T01] End from READY completes the checkout, gives the request book no terminate, then tells pairing', async () => {
    const bench = createBench();
    await withSample(bench);
    const at = bench.scope(LANE_A);
    const drafted = bench.requests.draft(at, bench.line(LANE_A, COFFEE).lineId, {
      kind: 'remove',
    });
    if (!drafted.ok) throw new Error('expected a draft');
    expect(await bench.actNow(LANE_A, { type: 'Ready' })).toEqual(APPLIED);
    expect(await bench.actNow(LANE_A, { type: 'End', state: 'READY' })).toEqual(APPLIED);

    expect(bench.basket(LANE_A).state).toBe('CLOSED');
    expect(heardKinds(bench)).toEqual(['basketReady', 'checkoutCompleted']);
    expect(bench.pairing.calls).toEqual([{ method: 'basketClosed', args: [LANE_A, at] }]);
    // The draft was left to its own deadline: a submit on the closed basket is refused.
    expect(bench.requests.submit(at, drafted.value.draftId)).toEqual({
      ok: false,
      error: 'basketClosed',
    });
  });
});

describe('[T01] End and Reset are one serial step', () => {
  it('[T01] End from SCANNING: the lane step, then the request book, then pairing', async () => {
    const bench = createBench();
    await withSample(bench);
    const at = bench.scope(LANE_A);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    const from = bench.timeline.length;

    expect(await bench.actNow(LANE_A, { type: 'End', state: 'SCANNING' })).toEqual(APPLIED);

    const closed = positionOf(
      bench,
      laneEvent(
        ({ event }) =>
          event.kind === 'basketStateChanged' &&
          event.payload.to === 'CLOSED' &&
          event.generation === at.generation,
      ),
    );
    const ended = positionOf(
      bench,
      heard(
        ({ announcement }) =>
          announcement.kind === 'laneEnded' && announcement.reason === 'laneCancelled',
      ),
    );
    const expired = positionOf(
      bench,
      laneEvent(
        ({ event }) =>
          event.kind === 'requestChanged' && event.payload.request.status === 'EXPIRED',
      ),
    );
    const told = positionOf(
      bench,
      heard(
        ({ announcement }) =>
          announcement.kind === 'requestStatus' && announcement.request.status === 'EXPIRED',
      ),
    );
    const paired = positionOf(bench, pairingCall('basketClosed'));
    expect(closed).toBe(from);
    expect(closed).toBeLessThan(ended);
    expect(ended).toBeLessThan(expired);
    expect(expired).toBeLessThan(told);
    expect(told).toBeLessThan(paired);
    expect(bench.pairing.calls).toEqual([{ method: 'basketClosed', args: [LANE_A, at] }]);
    expect(bench.request(LANE_A, request.requestId).expiredReason).toBe('laneCancelled');
  });

  it('[T01] Reset: the lane step and the next generation, then the old request book, then pairing with the new generation', async () => {
    const bench = createBench();
    await withSample(bench);
    const old = bench.scope(LANE_A);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });

    expect(await bench.actNow(LANE_A, { type: 'Reset' })).toEqual(APPLIED);
    const next = bench.scope(LANE_A);
    expect(next.generation).toBe(old.generation + 1);
    expect(next.basketId).not.toBe(old.basketId);

    const closed = positionOf(
      bench,
      laneEvent(
        ({ event }) =>
          event.kind === 'basketStateChanged' &&
          event.payload.to === 'CLOSED' &&
          event.generation === old.generation,
      ),
    );
    const ended = positionOf(
      bench,
      heard(
        ({ announcement }) =>
          announcement.kind === 'laneEnded' && announcement.reason === 'laneReset',
      ),
    );
    const started = positionOf(
      bench,
      laneEvent(({ event }) => event.kind === 'basketStarted' && event.generation === 2),
    );
    const expired = positionOf(
      bench,
      laneEvent(
        ({ event }) =>
          event.kind === 'requestChanged' && event.payload.request.status === 'EXPIRED',
      ),
    );
    const paired = positionOf(bench, pairingCall('laneReset'));
    expect(closed).toBeLessThan(ended);
    expect(ended).toBeLessThan(started);
    expect(started).toBeLessThan(expired);
    expect(expired).toBeLessThan(paired);
    expect(bench.pairing.calls).toEqual([{ method: 'laneReset', args: [LANE_A, next] }]);

    // The old generation is kept, closed, with its book.
    expect(bench.store.snapshot(old)?.basket.state).toBe('CLOSED');
    expect(bench.request(LANE_A, request.requestId, old.generation)).toMatchObject({
      status: 'EXPIRED',
      expiredReason: 'laneReset',
    });
    expect(bench.store.current(LANE_A)?.basket).toMatchObject({
      generation: 2,
      state: 'SCANNING',
      revision: 0,
    });
  });

  it.each(['SCANNING', 'READY', 'CLOSED'] as const)(
    '[T13] Reset of a %s basket keeps the old basket exactly as the events delivered during the Reset leave it',
    async (state) => {
      const bench = createBench();
      await withSample(bench);
      if (state === 'READY') expect(await bench.actNow(LANE_A, { type: 'Ready' })).toEqual(APPLIED);
      if (state === 'CLOSED') {
        expect(await bench.actNow(LANE_A, { type: 'End', state: 'SCANNING' })).toEqual(APPLIED);
      }
      const old = bench.scope(LANE_A);
      const before = bench.store.snapshot(old);
      if (before === null) throw new Error('expected a snapshot of the current generation');
      expect(before.basket.state).toBe(state);
      const from = bench.eventsOf(LANE_A).length;

      expect(await bench.actNow(LANE_A, { type: 'Reset' })).toEqual(APPLIED);

      // A consumer that held the snapshot from before and applies what it was sent during the
      // Reset holds exactly the basket the store kept, at the same sequence.
      const delivered = bench
        .eventsOf(LANE_A)
        .slice(from)
        .filter((event) => event.basketId === old.basketId);
      let projection = resync(createProjection(), before);
      for (const event of delivered) {
        const step = projectEvent(projection, event);
        expect(step.outcome).toBe('applied');
        projection = step.projection;
      }
      const kept = bench.store.snapshot(old);
      expect(projection.basket).toEqual(kept?.basket);
      expect(projection.lastSequence).toBe(kept?.sequence);
      expect(kept?.basket).toMatchObject({ state: 'CLOSED', lines: before.basket.lines });
      expect(kept?.basket.totalPaise).toBe(before.basket.totalPaise);
      // A basket that was open is closed by the Reset itself, in one event.
      expect(delivered.map((event) => event.kind)).toEqual(
        state === 'CLOSED' ? [] : ['basketStateChanged'],
      );
    },
  );

  it('[T01] Reset of a closed basket starts the next generation and still tells pairing', async () => {
    const bench = createBench();
    await withSample(bench);
    expect(await bench.actNow(LANE_A, { type: 'End', state: 'SCANNING' })).toEqual(APPLIED);
    const heardBefore = bench.heard(CALL).length;
    expect(await bench.actNow(LANE_A, { type: 'Reset' })).toEqual(APPLIED);

    expect(bench.heard(CALL)).toHaveLength(heardBefore);
    expect(bench.pairing.calls.map(({ method }) => method)).toEqual(['basketClosed', 'laneReset']);
    expect(bench.scope(LANE_A).generation).toBe(2);
    expect(await bench.act(LANE_A, { type: 'Reset', generation: 1 })).toEqual(
      rejected('staleGeneration'),
    );
  });

  it('[F08] a lane step goes on when pairing refuses its part, and pairing is told once', async () => {
    const bench = createBench();
    await withSample(bench);
    bench.pairing.answer('basketClosed', 'unknownLane');
    expect(await bench.actNow(LANE_A, { type: 'End', state: 'SCANNING' })).toEqual(APPLIED);
    expect(bench.basket(LANE_A).state).toBe('CLOSED');
    expect(bench.pairing.calls).toHaveLength(1);
    expect(bench.problems()).toHaveLength(1);
  });
});

describe('[F08] the request that is still settling when a lane ends', () => {
  async function approvedAndLost(bench: Bench): Promise<Request> {
    await withSample(bench);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    bench.faults.setCommitFault(LANE_A, { kind: 'lost' });
    expect(await bench.decide(LANE_A, 'ApplyRequest', request)).toEqual(APPLIED);
    await bench.settle();
    bench.faults.clear(LANE_A);
    return request;
  }

  /** What the request service names while the call hears that the lane ended. */
  function readDuringLaneEnded(bench: Bench): (RequestStatus | null)[] {
    const at = bench.scope(LANE_A);
    const seen: (RequestStatus | null)[] = [];
    bench.bus.subscribeCall(CALL, (message) => {
      if (message.kind === 'announcement' && message.announcement.kind === 'laneEnded') {
        seen.push(bench.requests.openRequest(at)?.status ?? null);
      }
    });
    return seen;
  }

  it('[F08] during the laneEnded of End from SCANNING, openRequest names the APPROVED_PENDING request', async () => {
    const bench = createBench();
    const request = await approvedAndLost(bench);
    const seen = readDuringLaneEnded(bench);

    expect(await bench.actNow(LANE_A, { type: 'End', state: 'SCANNING' })).toEqual(APPLIED);
    expect(seen).toEqual(['APPROVED_PENDING']);
    // An approved request stays open, to be reconciled.
    expect(bench.request(LANE_A, request.requestId).status).toBe('APPROVED_PENDING');
    await bench.advance(10_000);
    expect(bench.request(LANE_A, request.requestId).status).toBe('UNCERTAIN');
  });

  it('[F08] during the laneEnded of a Reset, openRequest names the UNCERTAIN request', async () => {
    const bench = createBench();
    const request = await approvedAndLost(bench);
    await bench.advance(10_000);
    const at = bench.scope(LANE_A);
    const seen = readDuringLaneEnded(bench);

    expect(await bench.actNow(LANE_A, { type: 'Reset' })).toEqual(APPLIED);
    expect(seen).toEqual(['UNCERTAIN']);
    expect(bench.requests.openRequest(at)?.requestId).toBe(request.requestId);
    expect(bench.requests.openCards(LANE_A).map((card) => card.requestId)).toEqual([
      request.requestId,
    ]);
  });

  it('[F08] during the laneEnded of End, an unapproved request is still open, and EXPIRED right after', async () => {
    const bench = createBench();
    await withSample(bench);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    const seen = readDuringLaneEnded(bench);

    expect(await bench.actNow(LANE_A, { type: 'End', state: 'SCANNING' })).toEqual(APPLIED);
    expect(seen).toEqual(['QUEUED']);
    expect(bench.request(LANE_A, request.requestId).status).toBe('EXPIRED');
  });

  it('[T14] a hang-up a call listener sends during the laneEnded of End throws, and the request still expires with the lane', async () => {
    const bench = createBench();
    await withSample(bench);
    const at = bench.scope(LANE_A);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    const thrown: unknown[] = [];
    bench.bus.subscribeCall(CALL, (message) => {
      if (message.kind !== 'announcement' || message.announcement.kind !== 'laneEnded') return;
      try {
        bench.requests.callEnded(at);
      } catch (error: unknown) {
        thrown.push(error);
        throw error;
      }
    });

    expect(await bench.actNow(LANE_A, { type: 'End', state: 'SCANNING' })).toEqual(APPLIED);

    const refusal =
      'The request service refuses a hang-up while the register core performs a step: ' +
      'a bus listener must act after the step returns.';
    expect(thrown).toHaveLength(1);
    expect(thrown[0]).toBeInstanceOf(Error);
    expect(thrown[0]).toHaveProperty('message', refusal);
    // The bus reported the listener's error, and the lane's End went on as one step.
    const problems = bench.problems();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      msg: 'A bus listener failed; the other listeners still ran.',
      err: { message: refusal },
    });
    expect(bench.request(LANE_A, request.requestId)).toMatchObject({
      status: 'EXPIRED',
      expiredReason: 'laneCancelled',
    });
    expect(bench.statusesOf(LANE_A, request.requestId)).toEqual(['QUEUED', 'EXPIRED']);
    expect(bench.pairing.calls).toEqual([{ method: 'basketClosed', args: [LANE_A, at] }]);
  });
});

describe('[F08] pairing actions', () => {
  it('[F08] Issue code carries the check of the current request book, taken at that moment', async () => {
    const bench = createBench();
    await withSample(bench);
    const at = bench.scope(LANE_A);
    const issue = () => bench.actNow(LANE_A, { type: 'IssueCode' });
    const checks = () =>
      bench.pairing.calls.filter(({ method }) => method === 'issueCode').map(({ args }) => args);

    expect(await issue()).toEqual(APPLIED);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    expect(await issue()).toEqual(APPLIED);
    bench.faults.setCommitFault(LANE_A, { kind: 'lost' });
    expect(await bench.decide(LANE_A, 'ApplyRequest', request)).toEqual(APPLIED);
    expect(await issue()).toEqual(APPLIED);
    await bench.advance(10_000);
    expect(await issue()).toEqual(APPLIED);

    expect(checks()).toEqual([
      [LANE_A, at.generation, { ...at, settlingRequest: null }],
      [LANE_A, at.generation, { ...at, settlingRequest: null }],
      [LANE_A, at.generation, { ...at, settlingRequest: request.requestId }],
      [LANE_A, at.generation, { ...at, settlingRequest: request.requestId }],
    ]);
  });

  it('[F08] Issue code, accept and reject answer with the reasons of the results table', async () => {
    const bench = createBench();
    await withSample(bench);
    const offerId = PairingOfferIdSchema.parse('offer-one');
    const generation = bench.scope(LANE_A).generation;

    const cases = [
      ['issueCode', 'requestSettling', 'requestSettling'],
      ['issueCode', 'codeOpen', 'alreadyApplied'],
      ['issueCode', 'unknownLane', 'notFound'],
      ['cashierAccept', 'staleOffer', 'staleVersion'],
      ['cashierAccept', 'callLinked', 'callLinked'],
      ['cashierReject', 'notConfirmed', 'notAllowed'],
      ['cashierReject', 'rateLimited', 'notAllowed'],
    ] as const;
    for (const [method, refusal, reason] of cases) {
      bench.pairing.answer(method, refusal);
      const action =
        method === 'issueCode'
          ? ({ type: 'IssueCode', generation } as const)
          : ({
              type: method === 'cashierAccept' ? 'AcceptPair' : 'RejectPair',
              generation,
              offerId,
            } as const);
      expect(await bench.act(LANE_A, action)).toEqual(rejected(reason));
      bench.pairing.answer(method, null);
    }

    expect(await bench.act(LANE_A, { type: 'AcceptPair', generation, offerId })).toEqual(APPLIED);
    expect(await bench.act(LANE_A, { type: 'RejectPair', generation, offerId })).toEqual(APPLIED);
    expect(bench.pairing.calls.slice(-2)).toEqual([
      { method: 'cashierAccept', args: [LANE_A, generation, offerId] },
      { method: 'cashierReject', args: [LANE_A, generation, offerId] },
    ]);
  });
});

describe('[T13] register source health', () => {
  it('[T13] a lane goes stale staleAfterMs after its last heartbeat; the next heartbeat turns it live and reconciles its open requests', async () => {
    const bench = createBench();
    await withSample(bench);
    bench.open(LANE_B);
    const { staleAfterMs } = bench.deps.config.timing;
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    const coffee = bench.line(LANE_A, COFFEE);

    expect(await bench.act(LANE_A, { type: 'Heartbeat' })).toEqual(APPLIED);
    await bench.advance(staleAfterMs - 1);
    expect(bench.store.current(LANE_A)?.sourceHealth).toBe('live');
    await bench.advance(1);
    expect(bench.store.current(LANE_A)?.sourceHealth).toBe('stale');
    expect(bench.store.current(LANE_B)?.sourceHealth).toBe('live');

    // The fix by hand lands while the source is stale: it cannot settle the request yet.
    expect(
      await bench.actNow(LANE_A, {
        type: 'SetQuantity',
        lineId: coffee.lineId,
        expectedLineVersion: coffee.version,
        absoluteQuantity: 1,
      }),
    ).toEqual(APPLIED);
    expect(bench.request(LANE_A, request.requestId).status).toBe('QUEUED');

    expect(await bench.act(LANE_A, { type: 'Heartbeat' })).toEqual(APPLIED);
    expect(bench.store.current(LANE_A)?.sourceHealth).toBe('live');
    expect(bench.request(LANE_A, request.requestId)).toMatchObject({
      status: 'VERIFIED',
      origin: 'MANUAL',
    });
    expect(
      bench
        .eventsOf(LANE_A)
        .flatMap((event) =>
          event.kind === 'sourceHealthChanged' ? [event.payload.sourceHealth] : [],
        ),
    ).toEqual(['stale', 'live']);
  });

  it('[T13] when the source turns live, the open requests of every generation the lane holds are reconciled', async () => {
    const bench = createBench();
    await withSample(bench);
    const old = bench.scope(LANE_A);
    const first = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    expect(await bench.act(LANE_A, { type: 'Heartbeat' })).toEqual(APPLIED);
    await bench.advance(bench.deps.config.timing.staleAfterMs);
    expect(bench.store.current(LANE_A)?.sourceHealth).toBe('stale');

    // The write applies while the source is stale, and its result is lost.
    bench.faults.setCommitFault(LANE_A, { kind: 'appliedUnconfirmed' });
    expect(await bench.decide(LANE_A, 'ApplyRequest', first)).toEqual(APPLIED);
    await bench.settle();
    bench.faults.clear(LANE_A);
    expect(bench.line(LANE_A, COFFEE).quantity).toBe(1);
    expect(await bench.actNow(LANE_A, { type: 'Reset' })).toEqual(APPLIED);
    expect(bench.scope(LANE_A).generation).toBe(old.generation + 1);

    // UNCERTAIN at 10 s; while the source is stale the kept basket cannot settle it.
    await bench.advance(10_000);
    expect(bench.request(LANE_A, first.requestId, old.generation).status).toBe('UNCERTAIN');

    expect(await bench.act(LANE_A, { type: 'Heartbeat' })).toEqual(APPLIED);
    expect(bench.store.current(LANE_A)?.sourceHealth).toBe('live');
    expect(bench.request(LANE_A, first.requestId, old.generation)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: { quantity: 1 },
    });
  });
});
