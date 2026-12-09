/*
 * An approved request that outlives its call, across the lane, the request book and pairing,
 * joined as `effects.ts` says the server joins them (`Wiring` in the test support). Every Issue
 * code carries `checkCodeIssue` of the lane's current request book, which names the book's open
 * request while it is APPROVED_PENDING or UNCERTAIN. Pairing refuses the code `callLinked` while a
 * call is linked and otherwise `requestSettling`. Every test here starts from a request the cashier
 * approved while its call was linked, when the lane held no code. So after the hang-up no code is
 * issued on that generation until the request settles or Reset starts a new one, whatever the
 * order in which the hang-up reached the request book and pairing, and no later call is linked to
 * that generation to hear anything about the request.
 *
 * For a request the cashier has not approved when pairing frees the lane, a later call hears
 * nothing about it only because of the order `effects.ts` requires: the request book's `terminate`
 * (`callEnded`) comes before pairing's `callEnded` and has already expired the request, so it can
 * no longer be approved. Neither `approve` nor `cashierAccept` reads the other book, so if pairing
 * heard the hang-up first, a code could be issued while the request was still unapproved, and the
 * call it links could hear about the request once the cashier approved it.
 */
import type { Line, RequestId, RequestStatus } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { Announcement } from '../effects.js';
import { LANE } from '../lane/test-support.js';
import type { Settlement } from '../reconcile/api.js';
import { APPROVED_NOTICE_MS, UNCERTAIN_AFTER_MS, checkCodeIssue } from '../requests/index.js';
import { observe, settlementOf } from '../requests/test-support.js';
import {
  SHOPPER_REQUEST,
  Wiring,
  callHandle,
  expectApplied,
  expectRejected,
} from './test-support.js';

const LANE_A = LANE;
const CALL_1 = callHandle('call-one');
const CALL_2 = callHandle('call-two');

/** The bound line after the register's update that meets the shopper's request. */
function meetingLine(): Line {
  if (SHOPPER_REQUEST.meeting === null) throw new Error('No line change meets the request.');
  return SHOPPER_REQUEST.meeting;
}

/** An announcement in a few words: its kind, and for a request status the status. */
function said(announcement: Announcement): string {
  return announcement.kind === 'requestStatus'
    ? `requestStatus ${announcement.request.status}`
    : announcement.kind;
}

/** A lane whose linked call has a request the cashier approved, still APPROVED_PENDING. */
function approvedOnLinkedCall(): { readonly wiring: Wiring; readonly requestId: RequestId } {
  const wiring = new Wiring();
  const lane = wiring.openLane(LANE_A, 1);
  wiring.link(LANE_A, CALL_1);
  lane.loadSample();
  const { request } = wiring.openRequest(LANE_A, 'APPROVED_PENDING');
  return { wiring, requestId: request.requestId };
}

/** The same lane after its call hung up: the request book first, then pairing. */
function approvedThenHungUp(): { readonly wiring: Wiring; readonly requestId: RequestId } {
  const approved = approvedOnLinkedCall();
  expectApplied(approved.wiring.hangUp(CALL_1));
  return approved;
}

/** The ways the register's update settles the request, one case each. */
const SETTLEMENTS: readonly {
  readonly status: RequestStatus;
  readonly settlement: () => Settlement;
}[] = [
  {
    status: 'VERIFIED',
    settlement: () => ({
      verdict: 'verified',
      origin: 'COMMAND',
      observed: observe(meetingLine()),
    }),
  },
  {
    status: 'STALE',
    settlement: () => ({ verdict: 'stale', observed: observe(SHOPPER_REQUEST.conflicting) }),
  },
  {
    status: 'FAILED',
    settlement: () => ({ verdict: 'failed', reason: 'registerRejected' }),
  },
];

describe('an approved request that outlives its call', () => {
  it('[T14] Issue code is refused with callLinked while the call is on, and with requestSettling after it hangs up, also once the request is UNCERTAIN', () => {
    const { wiring, requestId } = approvedOnLinkedCall();
    const book = wiring.requests(LANE_A);
    // The request book's check names the approved request while its call is still on; the code
    // is refused for the link.
    expect(checkCodeIssue(book.book).settlingRequest).toBe(requestId);
    expectRejected(wiring.issueOn(LANE_A, 1), 'callLinked');

    expectApplied(wiring.hangUp(CALL_1));

    expect(book.book.callEnded).toEqual([requestId]);
    expect(wiring.router.linkOf(CALL_1)).toBeNull();
    expect(wiring.pairing.lane(LANE_A)).toMatchObject({ status: 'idle', call: null, code: null });
    expectRejected(wiring.issueOn(LANE_A, 1), 'requestSettling');
    book.advance(UNCERTAIN_AFTER_MS);
    expect(book.open.request).toMatchObject({ requestId, status: 'UNCERTAIN' });
    expectRejected(wiring.issueOn(LANE_A, 1), 'requestSettling');
    expect(wiring.pairing.lane(LANE_A)).toMatchObject({ status: 'idle', code: null });
  });

  it('[T14] Issue code between the two steps of a hang-up, after the request book has it and before pairing has, is refused with callLinked', () => {
    const { wiring, requestId } = approvedOnLinkedCall();
    const book = wiring.requests(LANE_A);

    book.run({ type: 'terminate', reason: 'callEnded' });

    expect(book.book.callEnded).toEqual([requestId]);
    expect(wiring.router.linkOf(CALL_1)).toMatchObject({ lane: LANE_A, generation: 1 });
    expectRejected(wiring.issueOn(LANE_A, 1), 'callLinked');
    expectApplied(wiring.pair((pairing) => pairing.hangUp(CALL_1)));
    expectRejected(wiring.issueOn(LANE_A, 1), 'requestSettling');
  });

  it('[T14] a hang-up that reaches pairing before the request book still leaves Issue code refused with requestSettling', () => {
    const { wiring, requestId } = approvedOnLinkedCall();
    const book = wiring.requests(LANE_A);
    const heard = wiring.router.heard(CALL_1).length;

    expectApplied(wiring.pair((pairing) => pairing.hangUp(CALL_1)));

    expect(wiring.pairing.lane(LANE_A)).toMatchObject({ status: 'idle', call: null, code: null });
    expect(book.book.callEnded).toEqual([]);
    expectRejected(wiring.issueOn(LANE_A, 1), 'requestSettling');
    // The 2-second notice fires before the request book hears the hang-up, and reaches no call.
    const dropped = wiring.router.dropped.length;
    book.advance(APPROVED_NOTICE_MS);
    expect(wiring.router.dropped.slice(dropped).map(said)).toEqual(['approvedWaiting']);
    expectRejected(wiring.issueOn(LANE_A, 1), 'requestSettling');

    book.run({ type: 'terminate', reason: 'callEnded' });
    expect(book.book.callEnded).toEqual([requestId]);
    expectRejected(wiring.issueOn(LANE_A, 1), 'requestSettling');
    book.advance(UNCERTAIN_AFTER_MS);
    expect(book.open.request).toMatchObject({ requestId, status: 'UNCERTAIN' });
    expectRejected(wiring.issueOn(LANE_A, 1), 'requestSettling');
    expect(wiring.router.heard(CALL_1).slice(heard)).toEqual([]);
  });

  it('[T14] when the request book never hears the hang-up, Issue code is still refused with requestSettling, and nothing about the request reaches any call', () => {
    const { wiring, requestId } = approvedOnLinkedCall();
    const book = wiring.requests(LANE_A);
    const heardByOne = wiring.router.heard(CALL_1).length;

    expectApplied(wiring.pair((pairing) => pairing.hangUp(CALL_1)));
    const dropped = wiring.router.dropped.length;
    expectRejected(wiring.issueOn(LANE_A, 1), 'requestSettling');

    // The request book still speaks about the request, to a generation no call is linked to, and
    // the lane's blocked Ready does too.
    book.advance(UNCERTAIN_AFTER_MS);
    expect(book.open.request).toMatchObject({ requestId, status: 'UNCERTAIN' });
    expectRejected(wiring.issueOn(LANE_A, 1), 'requestSettling');
    expect(wiring.ready(LANE_A)).toMatchObject({ outcome: 'rejected', reason: 'requestOpen' });
    expectRejected(wiring.issueOn(LANE_A, 1), 'requestSettling');
    book.apply(
      settlementOf(book, {
        verdict: 'verified',
        origin: 'COMMAND',
        observed: observe(meetingLine()),
      }),
    );
    expect(book.request.request.status).toBe('VERIFIED');
    expect(book.book.callEnded).toEqual([]);
    expect(wiring.router.dropped.slice(dropped).map(said)).toEqual([
      'approvedWaiting',
      'requestStatus UNCERTAIN',
      'closeBlocked',
      'requestStatus VERIFIED',
    ]);

    // Once the request settled a code is issued, and the next call hears only its own pairing.
    wiring.link(LANE_A, CALL_2);
    expect(wiring.router.heard(CALL_2)).toEqual([{ kind: 'pairingLinked' }]);
    expect(wiring.router.heard(CALL_1).slice(heardByOne)).toEqual([]);
  });

  for (const { status, settlement } of SETTLEMENTS) {
    it(`[T14] once the request settles to ${status}, Issue code on its generation is applied`, () => {
      const { wiring } = approvedThenHungUp();
      const book = wiring.requests(LANE_A);
      expectRejected(wiring.issueOn(LANE_A, 1), 'requestSettling');
      book.advance(UNCERTAIN_AFTER_MS);
      expectRejected(wiring.issueOn(LANE_A, 1), 'requestSettling');

      book.apply(settlementOf(book, settlement()));

      expect(book.request.request.status).toBe(status);
      expect(book.book.open).toBeNull();
      expectApplied(wiring.issueOn(LANE_A, 1));
      expect(wiring.pairing.lane(LANE_A)).toMatchObject({ status: 'issued', generation: 1 });
    });
  }

  it('[T14] after a Reset while the request is still UNCERTAIN, Issue code on the new generation, with its own request book, is applied at once', () => {
    const { wiring } = approvedThenHungUp();
    const old = wiring.requests(LANE_A);
    old.advance(UNCERTAIN_AFTER_MS);
    expect(old.open.request.status).toBe('UNCERTAIN');
    expectRejected(wiring.issueOn(LANE_A, 1), 'requestSettling');

    expect(wiring.reset(LANE_A).outcome).toBe('applied');

    // The old request still waits for the register on its own generation.
    expect(old.open.request.status).toBe('UNCERTAIN');
    expect(wiring.requests(LANE_A)).not.toBe(old);
    expectApplied(wiring.issueOn(LANE_A, 2));
    const { code } = wiring.pairing.lane(LANE_A);
    if (code === null) throw new Error('No code was issued.');

    // A new caller links to the new generation and hears nothing when the old request settles.
    wiring.pair((pairing) => {
      expectApplied(pairing.enter(CALL_2, code));
      expectApplied(pairing.confirm(CALL_2));
      expectApplied(pairing.accept(LANE_A));
    });
    expect(wiring.router.linkOf(CALL_2)).toMatchObject({ lane: LANE_A, generation: 2 });
    const heard = wiring.router.heard(CALL_2).length;
    old.apply(settlementOf(old, { verdict: 'failed', reason: 'registerRejected' }));
    expect(old.request.request.status).toBe('FAILED');
    expect(wiring.router.heard(CALL_2).slice(heard)).toEqual([]);
  });

  it('[T14] while the request is held, the cashier’s Ready is refused with closeBlocked naming it, and that announcement reaches no call', () => {
    const { wiring, requestId } = approvedThenHungUp();
    const announced = wiring.router.announced.length;
    const dropped = wiring.router.dropped.length;
    const heardByOne = wiring.router.heard(CALL_1).length;

    const step = wiring.ready(LANE_A);

    expect(step).toMatchObject({ outcome: 'rejected', reason: 'requestOpen' });
    const blocked = { kind: 'closeBlocked', requestId, action: 'ready' };
    expect(wiring.router.announced.slice(announced).map((effect) => effect.announcement)).toEqual([
      blocked,
    ]);
    expect(wiring.router.dropped.slice(dropped)).toEqual([blocked]);
    expect(wiring.router.heard(CALL_1).slice(heardByOne)).toEqual([]);
    // And no code is issued, so no call can be linked to that generation to hear it later.
    expectRejected(wiring.issueOn(LANE_A, 1), 'requestSettling');
  });
});
