/*
 * The end of a call while its request is approved, written from the recovery, request-state,
 * reconciliation and pairing rules of the specification. A request that is APPROVED_PENDING or
 * UNCERTAIN when its call ends stays open and is reconciled on the same cashier session: its card
 * and its published events change with every status, as before. From the end of the call nothing
 * more about it is queued for any call, and the book records that its call ended. It is never
 * applied to the next generation. While a request is APPROVED_PENDING or UNCERTAIN, whether or not
 * its call has ended, the book names it as the request that pairing waits for before a code can be
 * issued on its generation. A request without a cashier approval is never named; when its call
 * ends it still expires, and is announced, as before.
 */
import { BasketIdSchema, type Line, type RequestId } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import type { Announcement, BasketScope, Effect, RequestTimer } from '../../../src/effects.js';
import type { Settlement } from '../../../src/reconcile/api.js';
import type { CardFacts, Proposal, RequestAction, RequestBook } from '../../../src/requests/api.js';
import {
  cardFor,
  checkCodeIssue,
  createRequestBook,
  findRequest,
  reduceRequests,
} from '../../../src/requests/index.js';
import {
  COFFEE,
  RequestHarness,
  START_MS,
  TEA,
  announcedStatuses,
  announcementsIn,
  cardsIn,
  commandCount,
  deepCopy,
  edited,
  effectsOf,
  expectApplied,
  expectNoChange,
  expectValidBook,
  expectValidEffects,
  factsOf,
  lastCard,
  lineOf,
  must,
  observedOf,
  publishedChanges,
  reasonOf,
  receiptNotices,
  type RequestStep,
  type UnapprovedStatus,
} from './request-harness.js';

/** When the cashier approves the coffee request in these tests: 3 seconds after it was sent. */
const APPROVED_AT = START_MS + 3_000;
/** When that approval's 2-second notice and its 10-second UNCERTAIN deadline come due. */
const NOTICE_DUE = APPROVED_AT + 2_000;
const UNCERTAIN_DUE = APPROVED_AT + 10_000;
/** Long after every deadline of the request. */
const LONG_AFTER = START_MS + 300_000;

const OUTCOMES = ['VERIFIED', 'STALE', 'FAILED'] as const;
type Outcome = (typeof OUTCOMES)[number];
const APPROVED = ['APPROVED_PENDING', 'UNCERTAIN'] as const;
type ApprovedStatus = (typeof APPROVED)[number];
const UNAPPROVED: readonly UnapprovedStatus[] = ['QUEUED', 'DELIVERED', 'DISCUSS'];
const LANE_ENDS = ['laneReset', 'laneCancelled'] as const;

/** Sends "change instant coffee from two to one", delivers it and approves it at APPROVED_AT. */
function approvedCoffee(h: RequestHarness): { readonly coffee: Line; readonly id: RequestId } {
  const coffee = lineOf(h.ids, COFFEE, 2);
  const { requestId: id } = h.send(coffee, { kind: 'setQuantity', quantity: 1 }, factsOf(COFFEE));
  h.advanceTo(START_MS + 1_000);
  expectApplied(h.receipt(id), 'The receipt');
  h.advanceTo(APPROVED_AT);
  expectApplied(h.approve(id, coffee), 'Change to 1');
  expect(h.request(id).status).toBe('APPROVED_PENDING');
  return { coffee, id };
}

/** A reconcile verdict that settles the coffee request, two to one, with this outcome. */
function settlementFor(outcome: Outcome, coffee: Line): Settlement {
  switch (outcome) {
    case 'VERIFIED':
      return { verdict: 'verified', origin: 'COMMAND', observed: observedOf(edited(coffee, 1), 9) };
    case 'STALE':
      return { verdict: 'stale', observed: observedOf(edited(coffee, 3), 9) };
    case 'FAILED':
      return { verdict: 'failed', reason: 'registerRejected' };
  }
}

function settle(h: RequestHarness, requestId: RequestId, settlement: Settlement): RequestStep {
  return h.dispatch({ type: 'settle', requestId, settlement });
}

/** Whether an announcement is about this request. */
function isAbout(announcement: Announcement, requestId: RequestId): boolean {
  switch (announcement.kind) {
    case 'requestStatus':
      return announcement.request.requestId === requestId;
    case 'receiptOutstanding':
    case 'approvedWaiting':
    case 'closeBlocked':
      return announcement.requestId === requestId;
    default:
      return false;
  }
}

/** The announcements about one request among some effects. */
function announcementsAbout(effects: readonly Effect[], requestId: RequestId): Announcement[] {
  return announcementsIn(effects).filter((announcement) => isAbout(announcement, requestId));
}

/** How many times the shopper was told the cashier approved and the register is awaited. */
function approvedNotices(effects: readonly Effect[], requestId: RequestId): number {
  return announcementsIn(effects).filter(
    (announcement) =>
      announcement.kind === 'approvedWaiting' && announcement.requestId === requestId,
  ).length;
}

/** The latest card for the request among the effects is its card as it now stands, as an update. */
function expectCardUpdate(h: RequestHarness, effects: readonly Effect[], id: RequestId): void {
  const card = must(
    cardsIn(effects)
      .filter((effect) => effect.card.requestId === id)
      .at(-1),
    'a card for the request',
  );
  expect(card).toEqual({
    type: 'card',
    delivery: 'update',
    basketId: h.scope.basketId,
    card: cardFor(h.entry(id)),
  });
}

/**
 * The call ends while the request is approved. The step records that and nothing else: the
 * request keeps its status and version and stays open, its ID is listed once in `callEnded`, and
 * nothing is announced, published or sent. Returns the log position before the step.
 */
function hangUpApproved(h: RequestHarness, id: RequestId): number {
  const before = h.request(id);
  const mark = h.mark();
  const step = h.terminate('callEnded');

  expectApplied(step, 'The end of the call');
  const effects = effectsOf(step);
  expect(announcementsIn(effects), 'announced at the end of the call').toEqual([]);
  expect(publishedChanges(effects), 'status changes at the end of the call').toEqual([]);
  expect(commandCount(effects), 'commands at the end of the call').toBe(0);
  expect(h.request(id), 'the request after the end of the call').toEqual(before);
  expect(h.book.open?.request.requestId).toBe(id);
  expect(h.book.callEnded.filter((ended) => ended === id)).toHaveLength(1);
  expect(h.book.callEnded.at(-1)).toBe(id);
  return mark;
}

/**
 * The request book of the basket's next generation, as a Reset starts it. It shares the first
 * book's clock, IDs and random source, and checks each step as the harness does. Its own timers
 * are not run: the tests give it deadlines by hand.
 */
class NextGeneration {
  readonly scope: BasketScope;
  readonly #h: RequestHarness;
  #book: RequestBook;

  constructor(h: RequestHarness) {
    this.#h = h;
    this.scope = { basketId: h.scope.basketId, generation: h.scope.generation + 1 };
    this.#book = createRequestBook(this.scope);
    expectValidBook(this.#book, this.scope);
  }

  get book(): RequestBook {
    return this.#book;
  }

  dispatch(action: RequestAction): RequestStep {
    const before = this.#book;
    const copy = deepCopy(before);
    const now = this.#h.now;
    const step = reduceRequests(before, action, { now, ids: this.#h.ids, random: this.#h.random });
    expect(before, 'the reducer never changes the book it is given').toEqual(copy);
    this.#book = step.state;
    expectValidBook(step.state, this.scope);
    expectValidEffects(effectsOf(step), now);
    return step;
  }

  /** Drafts and sends a request through the consent gate's submit; returns its ID. */
  send(line: Line, proposal: Proposal, facts: CardFacts): RequestId {
    expectApplied(
      this.dispatch({ type: 'draft', line, proposal, facts, basketState: 'SCANNING' }),
      'The draft',
    );
    const { draftId } = must(this.#book.draft, 'the stored draft').draft;
    expectApplied(
      this.dispatch({ type: 'submit', draftId, line, basketState: 'SCANNING' }),
      'The submit',
    );
    return must(this.#book.open, 'the new request').request.requestId;
  }
}

interface ReconcileCase {
  /** The request's status when its call ends. */
  readonly endedIn: ApprovedStatus;
  /** How the request reaches its result, for the test name. */
  readonly route: string;
  /** The 10-second deadline turns the request UNCERTAIN after its call ended. */
  readonly uncertainAfterEnd: boolean;
  /** When the result arrives. */
  readonly settleAt: number;
  readonly outcome: Outcome;
}

const RECONCILE_CASES: readonly ReconcileCase[] = OUTCOMES.flatMap((outcome): ReconcileCase[] => [
  {
    endedIn: 'APPROVED_PENDING',
    route: 'settled before 10 seconds',
    uncertainAfterEnd: false,
    settleAt: APPROVED_AT + 6_000,
    outcome,
  },
  {
    endedIn: 'APPROVED_PENDING',
    route: 'UNCERTAIN at 10 seconds',
    uncertainAfterEnd: true,
    settleAt: APPROVED_AT + 60_000,
    outcome,
  },
  {
    endedIn: 'UNCERTAIN',
    route: 'settled while UNCERTAIN',
    uncertainAfterEnd: false,
    settleAt: APPROVED_AT + 60_000,
    outcome,
  },
]);

describe('[T14] an approved request whose call ended', () => {
  test.each(RECONCILE_CASES)(
    '[T14] after a hang-up while $endedIn ($route), a $outcome result closes the request with its card update and event, and nothing more is announced',
    ({ endedIn, uncertainAfterEnd, settleAt, outcome }) => {
      const h = new RequestHarness();
      const { coffee, id } = approvedCoffee(h);
      const { commandId } = h.request(id);
      expect(commandId).not.toBeNull();

      if (endedIn === 'UNCERTAIN') {
        // While the call is up, the shopper hears the 2-second notice and then UNCERTAIN.
        h.advanceTo(UNCERTAIN_DUE);
        expect(approvedNotices(h.allEffects(), id)).toBe(1);
        expect(announcedStatuses(h.allEffects(), id)).toEqual(['QUEUED', 'DELIVERED', 'UNCERTAIN']);
        h.advanceTo(UNCERTAIN_DUE + 2_000);
      } else {
        h.advanceTo(APPROVED_AT + 1_000);
      }
      expect(h.request(id).status).toBe(endedIn);
      expect(checkCodeIssue(h.book), 'while the call is up').toEqual({
        ...h.scope,
        settlingRequest: id,
      });

      const mark = hangUpApproved(h, id);

      expect(h.book.callEnded).toEqual([id]);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: id });

      if (endedIn === 'APPROVED_PENDING') {
        // The 2-second notice comes due after the call ended: nothing is queued, nothing changes.
        const pending = h.request(id);
        h.advanceTo(NOTICE_DUE);
        expect(h.request(id)).toEqual(pending);
        expect(approvedNotices(h.allEffects(), id)).toBe(0);

        if (uncertainAfterEnd) {
          // The 10-second deadline still turns it UNCERTAIN, with its card update and event.
          const atDeadline = h.mark();
          h.advanceTo(UNCERTAIN_DUE);
          const turned = h.effectsSince(atDeadline);
          expect(h.request(id)).toMatchObject({
            status: 'UNCERTAIN',
            version: pending.version + 1,
          });
          expect(h.book.open?.request.requestId).toBe(id);
          expect(publishedChanges(turned)).toEqual([['APPROVED_PENDING', 'UNCERTAIN']]);
          expectCardUpdate(h, turned, id);
          expect(lastCard(turned).card).toMatchObject({ status: 'UNCERTAIN', actions: [] });
          expect(announcementsIn(turned)).toEqual([]);
          expect(h.book.callEnded).toEqual([id]);
          expect(checkCodeIssue(h.book).settlingRequest).toBe(id);
        }
      }

      // The request stays open until its result arrives.
      h.advanceTo(settleAt);
      const open = h.request(id);
      expect(h.book.open?.request.requestId).toBe(id);
      expect(open.status).toBe(
        endedIn === 'UNCERTAIN' || uncertainAfterEnd ? 'UNCERTAIN' : 'APPROVED_PENDING',
      );
      expect(h.book.callEnded).toEqual([id]);

      const settlement = settlementFor(outcome, coffee);
      const step = settle(h, id, settlement);

      expectApplied(step, `The ${outcome} result`);
      const effects = effectsOf(step);
      expect(h.book.open).toBeNull();
      expect(must(h.book.closed.at(-1), 'the closed request').request.requestId).toBe(id);
      expect(h.request(id)).toMatchObject({
        status: outcome,
        version: open.version + 1,
        decision: 'approved',
        commandId,
        origin: outcome === 'VERIFIED' ? 'COMMAND' : null,
        expiredReason: null,
        failedReason: outcome === 'FAILED' ? 'registerRejected' : null,
      });
      if (settlement.verdict === 'verified') {
        expect(h.request(id).observed).toEqual(settlement.observed);
      }
      expect(h.request(id).timestamps.closedAt).toBe(settleAt);
      expect(publishedChanges(effects)).toEqual([[open.status, outcome]]);
      expectCardUpdate(h, effects, id);
      expect(lastCard(effects).card).toMatchObject({ status: outcome, actions: [] });
      expect(announcementsIn(effects)).toEqual([]);
      expect(h.book.callEnded).toEqual([id]);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: null });

      // Nothing happens to it afterwards.
      const settled = h.request(id);
      const afterResult = h.mark();
      h.advanceTo(LONG_AFTER);
      expect(h.effectsSince(afterResult)).toEqual([]);
      expect(h.request(id)).toEqual(settled);
      expect(h.book.callEnded).toEqual([id]);

      // From the end of the call nothing was queued for any call. Every card shown since then
      // updates this request's card in its own generation, and its one command is the approval's.
      expect(announcementsIn(h.effectsSince(mark))).toEqual([]);
      for (const card of cardsIn(h.effectsSince(mark))) {
        expect(card).toMatchObject({
          delivery: 'update',
          basketId: h.scope.basketId,
          card: { requestId: id, generation: h.scope.generation },
        });
      }
      expect(commandCount(h.allEffects())).toBe(1);
    },
  );

  test('[T14] the request is listed in callEnded once, however often the end is reported and whatever ends after it', () => {
    const h = new RequestHarness();
    const { coffee, id } = approvedCoffee(h);
    h.advanceTo(APPROVED_AT + 1_000);
    const mark = hangUpApproved(h, id);

    // The same end of the call reported again.
    const pending = h.request(id);
    h.terminate('callEnded');
    expect(h.book.callEnded).toEqual([id]);
    expect(h.request(id)).toEqual(pending);

    h.advanceTo(UNCERTAIN_DUE);
    const uncertain = h.request(id);
    expect(uncertain.status).toBe('UNCERTAIN');
    // Reported again while UNCERTAIN, then the cashier resets the lane.
    for (const reason of ['callEnded', 'laneReset'] as const) {
      h.terminate(reason);
      expect(h.book.callEnded).toEqual([id]);
      expect(h.request(id)).toEqual(uncertain);
      expect(h.book.open?.request.requestId).toBe(id);
    }

    expectApplied(settle(h, id, settlementFor('VERIFIED', coffee)), 'The verified result');
    expect(h.book.callEnded).toEqual([id]);
    expect(announcementsIn(h.effectsSince(mark))).toEqual([]);
  });
});

describe('[T14] the next generation', () => {
  test('[T14] after a hang-up and a Reset, the approved request is reconciled in its own generation and never applied to the next', () => {
    const h = new RequestHarness();
    const { coffee, id } = approvedCoffee(h);
    h.advanceTo(APPROVED_AT + 1_000);
    const mark = hangUpApproved(h, id);

    // The cashier resets the lane: the old book hears the reset, and the next generation starts.
    h.terminate('laneReset');
    expect(h.book.open?.request).toMatchObject({ requestId: id, status: 'APPROVED_PENDING' });
    const next = new NextGeneration(h);
    expect(next.book).toMatchObject({ draft: null, open: null, closed: [], callEnded: [] });
    expect(findRequest(next.book, id)).toBeNull();

    // A new call pairs on the next generation at once, and its shopper sends a request there.
    h.advanceTo(APPROVED_AT + 1_500);
    const fresh = next.send(
      lineOf(h.ids, COFFEE, 2),
      { kind: 'setQuantity', quantity: 1 },
      factsOf(COFFEE),
    );
    const freshEntry = must(next.book.open, 'the request of the next generation');

    // The old request's results and deadlines change nothing in the next generation's book.
    const oldTimers = h
      .allEffects()
      .flatMap((effect): RequestTimer[] =>
        effect.type === 'startTimer' &&
        effect.timer.kind === 'request' &&
        effect.timer.requestId === id
          ? [effect.timer]
          : [],
      );
    expect(new Set(oldTimers.map((timer) => timer.deadline))).toEqual(
      new Set(['receiptNotice', 'preApprovalExpiry', 'approvedNotice', 'uncertain']),
    );
    for (const timer of oldTimers) expect(timer).toMatchObject(h.scope);
    for (const outcome of OUTCOMES) {
      const before = next.book;
      expectNoChange(
        next.dispatch({
          type: 'settle',
          requestId: id,
          settlement: settlementFor(outcome, coffee),
        }),
        before,
        `The old request's ${outcome} result`,
      );
    }
    for (const timer of oldTimers) {
      for (const deadline of [timer, { ...timer, generation: next.scope.generation }]) {
        const before = next.book;
        expectNoChange(
          next.dispatch({ type: 'deadline', timer: deadline }),
          before,
          `The old request's ${timer.deadline} deadline`,
        );
      }
    }
    expect(next.book.open).toEqual(freshEntry);
    expect(next.book.closed).toEqual([]);
    expect(next.book.callEnded).toEqual([]);
    expect(findRequest(next.book, id)).toBeNull();
    expect(checkCodeIssue(next.book)).toEqual({ ...next.scope, settlingRequest: null });

    // In its own generation the old request is still reconciled, and no call hears of it.
    h.advanceTo(UNCERTAIN_DUE);
    expect(h.request(id).status).toBe('UNCERTAIN');
    expectApplied(settle(h, id, settlementFor('VERIFIED', coffee)), 'The verified result');
    expect(h.request(id)).toMatchObject({
      status: 'VERIFIED',
      basketId: h.scope.basketId,
      generation: h.scope.generation,
    });
    expect(announcementsIn(h.effectsSince(mark))).toEqual([]);
    for (const card of cardsIn(h.allEffects())) {
      expect(card.card.generation).toBe(h.scope.generation);
    }
    for (const effect of h.allEffects()) {
      if (effect.type === 'publish') expect(effect.event).toMatchObject(h.scope);
    }
    expect(commandCount(h.allEffects())).toBe(1);
    expect(next.book.open?.request.requestId).toBe(fresh);
  });
});

describe('[T14] a request without a cashier approval when the call ends', () => {
  test.each(UNAPPROVED)(
    '[T14] a hang-up while %s still expires the request, announces EXPIRED as before and lists nothing in callEnded',
    (status) => {
      const h = new RequestHarness();
      const coffee = lineOf(h.ids, COFFEE, 2);
      const { requestId: id } = h.send(
        coffee,
        { kind: 'setQuantity', quantity: 1 },
        factsOf(COFFEE),
      );
      h.bringTo(id, status);
      h.advanceBy(20_000);
      const before = h.request(id);

      const step = h.terminate('callEnded');

      expectApplied(step, 'The end of the call');
      const effects = effectsOf(step);
      expect(h.request(id)).toMatchObject({
        status: 'EXPIRED',
        expiredReason: 'callEnded',
        version: before.version + 1,
        commandId: null,
      });
      expect(h.book.open).toBeNull();
      expect(announcedStatuses(effects, id)).toEqual(['EXPIRED']);
      expect(publishedChanges(effects)).toEqual([[status, 'EXPIRED']]);
      expectCardUpdate(h, effects, id);
      expect(lastCard(effects).card).toMatchObject({
        status: 'EXPIRED',
        expiredReason: 'callEnded',
        actions: [],
      });
      expect(h.book.callEnded).toEqual([]);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: null });

      h.advanceTo(LONG_AFTER);
      expect(h.request(id).status).toBe('EXPIRED');
      expect(h.book.callEnded).toEqual([]);
      expect(commandCount(h.allEffects())).toBe(0);
    },
  );

  test('[T14] a hang-up during a readback clears the draft, shows no card and lists nothing in callEnded', () => {
    const h = new RequestHarness();
    const coffee = lineOf(h.ids, COFFEE, 2);
    expectApplied(
      h.dispatch({
        type: 'draft',
        line: coffee,
        proposal: { kind: 'setQuantity', quantity: 1 },
        facts: factsOf(COFFEE),
        basketState: 'SCANNING',
      }),
      'The draft',
    );
    h.advanceBy(10_000);

    expectApplied(h.terminate('callEnded'), 'The end of the call');

    expect(h.book).toMatchObject({ draft: null, open: null, closed: [], callEnded: [] });
    expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: null });
    h.advanceTo(LONG_AFTER);
    expect(h.book).toMatchObject({ draft: null, open: null, closed: [], callEnded: [] });
    expect(cardsIn(h.allEffects())).toEqual([]);
    expect(commandCount(h.allEffects())).toBe(0);
  });
});

describe('[F01] [T14] what the request book tells pairing', () => {
  test('[F01] [T14] a new book names no request to wait for, with its own basket and generation', () => {
    const h = new RequestHarness();
    expect(h.book.callEnded).toEqual([]);
    expect(checkCodeIssue(h.book)).toEqual({
      basketId: h.scope.basketId,
      generation: h.scope.generation,
      settlingRequest: null,
    });

    const scope: BasketScope = {
      basketId: BasketIdSchema.parse('basket-other-lane'),
      generation: 5,
    };
    const book = createRequestBook(scope);
    const copy = deepCopy(book);
    expect(book.callEnded).toEqual([]);
    expect(checkCodeIssue(book)).toEqual({
      basketId: scope.basketId,
      generation: 5,
      settlingRequest: null,
    });
    expect(book, 'the check changes nothing').toEqual(copy);
  });

  test.each(APPROVED)(
    '[F01] [T14] an approved request whose call is still up is named while %s, and no longer once it settles',
    (status) => {
      const h = new RequestHarness();
      const { coffee, id } = approvedCoffee(h);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: id });
      if (status === 'UNCERTAIN') h.advanceTo(UNCERTAIN_DUE);
      h.advanceBy(1_000);
      expect(h.request(id).status).toBe(status);

      expect(h.book.callEnded).toEqual([]);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: id });

      expectApplied(settle(h, id, settlementFor('VERIFIED', coffee)), 'The verified result');

      expect(h.book.callEnded).toEqual([]);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: null });
    },
  );

  test.each(UNAPPROVED)(
    '[F01] [T14] a request the cashier has not approved is never named while %s',
    (status) => {
      const h = new RequestHarness();
      const coffee = lineOf(h.ids, COFFEE, 2);
      const { requestId: id } = h.send(
        coffee,
        { kind: 'setQuantity', quantity: 1 },
        factsOf(COFFEE),
      );
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: null });
      h.bringTo(id, status);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: null });

      // Open until the 120-second expiry, and never named on the way.
      h.advanceTo(START_MS + 119_999);
      expect(h.request(id).status).toBe(status);
      expect(h.book.open?.request.requestId).toBe(id);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: null });
      h.advanceTo(START_MS + 120_000);
      expect(h.request(id).status).toBe('EXPIRED');
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: null });
    },
  );

  test.each(OUTCOMES)(
    '[F01] [T14] a request whose call ended while APPROVED_PENDING is named, still once UNCERTAIN, and no longer once it settles %s',
    (outcome) => {
      const h = new RequestHarness();
      const { coffee, id } = approvedCoffee(h);
      expect(checkCodeIssue(h.book), 'while the call is up').toEqual({
        ...h.scope,
        settlingRequest: id,
      });
      h.advanceTo(APPROVED_AT + 1_000);

      hangUpApproved(h, id);

      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: id });
      h.advanceTo(UNCERTAIN_DUE);
      expect(h.request(id).status).toBe('UNCERTAIN');
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: id });
      h.advanceTo(UNCERTAIN_DUE + 20_000);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: id });

      expectApplied(settle(h, id, settlementFor(outcome, coffee)), `The ${outcome} result`);

      expect(h.request(id).status).toBe(outcome);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: null });
      h.advanceTo(LONG_AFTER);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: null });
    },
  );

  test('[F01] [T14] a result the book cannot confirm leaves the request open and still named', () => {
    const h = new RequestHarness();
    const { coffee, id } = approvedCoffee(h);
    h.advanceTo(APPROVED_AT + 1_000);
    hangUpApproved(h, id);
    h.advanceTo(UNCERTAIN_DUE + 5_000);

    // The bound line is still at the version the request expects, so nothing is proven.
    const unchanged = observedOf(coffee, 9);
    const unproven: readonly Settlement[] = [
      { verdict: 'verified', origin: 'COMMAND', observed: unchanged },
      { verdict: 'stale', observed: unchanged },
    ];
    for (const settlement of unproven) {
      const before = h.book;
      const step = settle(h, id, settlement);
      expect(reasonOf(step)).toBe('unproven');
      expectNoChange(step, before, `An unconfirmed ${settlement.verdict} result`);
    }

    expect(h.request(id).status).toBe('UNCERTAIN');
    expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: id });
  });

  const laneEndCases = LANE_ENDS.flatMap((reason) =>
    APPROVED.map((status) => ({ reason, status })),
  );

  test.each(laneEndCases)(
    '[F01] [T14] $reason while $status leaves the request named, with nothing listed in callEnded',
    ({ reason, status }) => {
      const h = new RequestHarness();
      const { id } = approvedCoffee(h);
      if (status === 'UNCERTAIN') h.advanceTo(UNCERTAIN_DUE);
      h.advanceBy(1_000);
      expect(h.request(id).status).toBe(status);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: id });

      h.terminate(reason);

      expect(h.book.open?.request).toMatchObject({ requestId: id, status, expiredReason: null });
      expect(h.book.callEnded).toEqual([]);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: id });

      h.advanceTo(APPROVED_AT + 60_000);
      expect(h.request(id).status).toBe('UNCERTAIN');
      expect(h.book.open?.request.requestId).toBe(id);
      expect(h.book.callEnded).toEqual([]);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: id });
    },
  );

  const laneEndResultCases = LANE_ENDS.flatMap((reason) =>
    OUTCOMES.map((outcome) => ({ reason, outcome })),
  );

  test.each(laneEndResultCases)(
    '[F01] [T14] after $reason an approved request is still named until it settles $outcome, while callEnded stays empty',
    ({ reason, outcome }) => {
      const h = new RequestHarness();
      const { coffee, id } = approvedCoffee(h);
      h.advanceTo(APPROVED_AT + 1_000);

      const step = h.terminate(reason);

      // The step says nothing about the approved request, which stays open and named.
      expect(announcementsIn(effectsOf(step))).toEqual([]);
      expect(publishedChanges(effectsOf(step))).toEqual([]);
      expect(h.book.open?.request).toMatchObject({ requestId: id, status: 'APPROVED_PENDING' });
      expect(h.book.callEnded).toEqual([]);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: id });

      h.advanceTo(UNCERTAIN_DUE);
      expect(h.request(id).status).toBe('UNCERTAIN');
      expect(h.book.callEnded).toEqual([]);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: id });
      h.advanceTo(UNCERTAIN_DUE + 20_000);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: id });

      expectApplied(settle(h, id, settlementFor(outcome, coffee)), `The ${outcome} result`);

      expect(h.request(id).status).toBe(outcome);
      expect(h.book.open).toBeNull();
      expect(h.book.callEnded).toEqual([]);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: null });
      h.advanceTo(LONG_AFTER);
      expect(h.book.callEnded).toEqual([]);
      expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: null });
    },
  );

  test('[F01] [T14] after a Reset, the new book of the next generation names none while the old book still names its request', () => {
    const h = new RequestHarness();
    const { coffee, id } = approvedCoffee(h);
    h.advanceTo(APPROVED_AT + 1_000);
    hangUpApproved(h, id);

    h.terminate('laneReset');

    expect(h.book.open?.request.requestId).toBe(id);
    expect(h.book.callEnded).toEqual([id]);
    expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: id });
    const nextScope: BasketScope = {
      basketId: h.scope.basketId,
      generation: h.scope.generation + 1,
    };
    const next = createRequestBook(nextScope);
    expect(next.callEnded).toEqual([]);
    expect(checkCodeIssue(next)).toEqual({ ...nextScope, settlingRequest: null });

    h.advanceTo(UNCERTAIN_DUE);
    expect(h.request(id).status).toBe('UNCERTAIN');
    expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: id });
    expect(checkCodeIssue(next)).toEqual({ ...nextScope, settlingRequest: null });

    expectApplied(settle(h, id, settlementFor('VERIFIED', coffee)), 'The verified result');
    expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: null });
  });
});

describe('[T14] later requests in the same generation', () => {
  test.each(OUTCOMES)(
    '[T14] once the request whose call ended settles %s, a later request in the same book is announced as usual',
    (outcome) => {
      const h = new RequestHarness();
      const { coffee, id } = approvedCoffee(h);
      h.advanceTo(APPROVED_AT + 1_000);
      hangUpApproved(h, id);
      h.advanceTo(APPROVED_AT + 6_000);
      expectApplied(settle(h, id, settlementFor(outcome, coffee)), `The ${outcome} result`);
      expect(checkCodeIssue(h.book).settlingRequest).toBeNull();

      // A new call is linked to the generation, and its shopper asks for a second tea.
      const sentAt = START_MS + 30_000;
      h.advanceTo(sentAt);
      const mark = h.mark();
      const tea = lineOf(h.ids, TEA, 1);
      const { requestId: later } = h.send(tea, { kind: 'setQuantity', quantity: 2 }, factsOf(TEA));
      h.advanceTo(sentAt + 5_000);
      expectApplied(h.receipt(later), 'The receipt');
      const laterApprovedAt = sentAt + 6_000;
      h.advanceTo(laterApprovedAt);
      expectApplied(h.approve(later, tea), 'Change to 2');
      h.advanceTo(laterApprovedAt + 10_000);
      expectApplied(
        settle(h, later, {
          verdict: 'verified',
          origin: 'COMMAND',
          observed: observedOf(edited(tea, 2), 12),
        }),
        'The verified result',
      );
      h.advanceTo(LONG_AFTER);

      const effects = h.effectsSince(mark);
      expect(announcedStatuses(effects, later)).toEqual([
        'QUEUED',
        'DELIVERED',
        'UNCERTAIN',
        'VERIFIED',
      ]);
      expect(receiptNotices(effects, later)).toBe(1);
      expect(approvedNotices(effects, later)).toBe(1);
      expect(announcementsAbout(effects, id)).toEqual([]);
      expect(h.book.callEnded).toEqual([id]);
      expect(checkCodeIssue(h.book).settlingRequest).toBeNull();
    },
  );

  test('[F01] [T14] a later request whose call also ended is listed after the first, and is the one named', () => {
    const h = new RequestHarness();
    const { coffee, id: first } = approvedCoffee(h);
    h.advanceTo(APPROVED_AT + 1_000);
    hangUpApproved(h, first);
    h.advanceTo(APPROVED_AT + 6_000);
    expectApplied(settle(h, first, settlementFor('VERIFIED', coffee)), 'The verified result');

    const sentAt = START_MS + 30_000;
    h.advanceTo(sentAt);
    const tea = lineOf(h.ids, TEA, 1);
    const { requestId: later } = h.send(tea, { kind: 'setQuantity', quantity: 2 }, factsOf(TEA));
    h.advanceTo(sentAt + 1_000);
    expectApplied(h.receipt(later), 'The receipt');
    const laterApprovedAt = sentAt + 3_000;
    h.advanceTo(laterApprovedAt);
    expectApplied(h.approve(later, tea), 'Change to 2');
    h.advanceTo(laterApprovedAt + 1_000);

    const mark = hangUpApproved(h, later);

    expect(h.book.callEnded).toEqual([first, later]);
    expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: later });
    h.advanceTo(laterApprovedAt + 10_000);
    expect(h.request(later).status).toBe('UNCERTAIN');
    expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: later });

    expectApplied(
      settle(h, later, { verdict: 'failed', reason: 'registerRejected' }),
      'The failed result',
    );

    expect(h.request(later).status).toBe('FAILED');
    expect(checkCodeIssue(h.book)).toEqual({ ...h.scope, settlingRequest: null });
    expect(h.book.callEnded).toEqual([first, later]);
    expect(announcementsIn(h.effectsSince(mark))).toEqual([]);
  });
});
