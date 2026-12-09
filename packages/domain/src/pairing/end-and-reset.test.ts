/*
 * End and Reset across the lane, the request book and pairing, joined as `effects.ts` says the
 * server joins them (`Wiring` in the test support). Every effect of a step is performed in list
 * order: first the lane step's effects; then, for End from SCANNING or Reset, the `terminate` of
 * that generation's request book; then pairing's `basketClosed` naming the generation End closed,
 * or `laneReset` naming the generation Reset started. A basket announcement goes to the call
 * linked to that generation at that moment, and a call announcement to that call.
 */
import type { Basket, Line } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { AnnounceEffect, Announcement } from '../effects.js';
import {
  LANE,
  effectsOf as laneEffectsOf,
  requestId,
  type LaneStep,
} from '../lane/test-support.js';
import { PRE_APPROVAL_EXPIRY_MS, UNCERTAIN_AFTER_MS } from '../requests/index.js';
import { observe, settlementOf } from '../requests/test-support.js';
import {
  PairingRig,
  SHOPPER_REQUEST,
  Wiring,
  callHandle,
  expectApplied,
  expectRejected,
  laneLabel,
} from './test-support.js';

const LANE_A = LANE;
const LANE_B = laneLabel('Lane 7');
const CALL_1 = callHandle('call-one');
const CALL_2 = callHandle('call-two');
const CALL_3 = callHandle('call-three');
const COFFEE = requestId('coffee');

/** An announcement to the call of a basket generation, as the request book queues one. */
function toBasket(basket: Basket, announcement: Announcement): AnnounceEffect {
  return {
    type: 'announce',
    to: { kind: 'basket', basketId: basket.id, generation: basket.generation },
    announcement,
  };
}

/** A six-digit code that no lane holds open. */
function unusedCode(pairing: PairingRig): string {
  const open = new Set<string>();
  for (const lane of pairing.book.lanes.values()) if (lane.code !== null) open.add(lane.code);
  for (let value = 0; value < 1_000_000; value += 1) {
    const code = String(value).padStart(6, '0');
    if (!open.has(code)) return code;
  }
  throw new Error('Every code is open.');
}

function laneEndedCount(heard: readonly Announcement[]): number {
  return heard.filter((announcement) => announcement.kind === 'laneEnded').length;
}

/** An announcement in a few words: its kind, and for a request status the status. */
function said(announcement: Announcement): string {
  return announcement.kind === 'requestStatus'
    ? `requestStatus ${announcement.request.status}`
    : announcement.kind;
}

/** The bound line after the register's update that meets the shopper's request. */
function meetingLine(): Line {
  if (SHOPPER_REQUEST.meeting === null) throw new Error('No line change meets the request.');
  return SHOPPER_REQUEST.meeting;
}

/** The two ways End closes a basket, and the words the linked call hears for each. */
const ENDS = [
  {
    name: '[T01] [T11] [T14] End from SCANNING',
    from: 'SCANNING',
    words: { kind: 'laneEnded', reason: 'laneCancelled' },
  },
  {
    name: '[T01] [T11] [T14] End from READY',
    from: 'READY',
    words: { kind: 'checkoutCompleted' },
  },
] as const;

/**
 * The two ways the cashier stops a scanning basket with a request open: the lane's words for each,
 * and the reason the request book records for a request it expires.
 */
const CANCELLATIONS = [
  {
    name: 'End from SCANNING',
    kind: 'end',
    run: (wiring: Wiring): LaneStep => wiring.end(LANE_A),
    words: { kind: 'laneEnded', reason: 'laneCancelled' },
    reason: 'laneCancelled',
  },
  {
    name: 'Reset from SCANNING',
    kind: 'reset',
    run: (wiring: Wiring): LaneStep => wiring.reset(LANE_A),
    words: { kind: 'laneEnded', reason: 'laneReset' },
    reason: 'laneReset',
  },
] as const;

describe('End, then Reset, with a linked call', () => {
  for (const { name, from, words } of ENDS) {
    it(`${name}: the linked call hears the End words once, its link then ends, it can pair with another lane, no code is issued on the closed generation, and the Reset after it tells no one`, () => {
      const wiring = new Wiring();
      const laneA = wiring.openLane(LANE_A, 1);
      wiring.openLane(LANE_B, 2);
      wiring.link(LANE_A, CALL_1);
      laneA.loadSample();
      if (from === 'READY') expect(wiring.ready(LANE_A).outcome).toBe('applied');
      // No request is open here; the tests further down open one.
      const closing = laneA.basket;
      const before = wiring.router.heard(CALL_1).length;

      expect(wiring.end(LANE_A).outcome).toBe('applied');

      // The End words reached the call before its link ended, once.
      expect(wiring.router.heard(CALL_1).slice(before)).toEqual([words]);
      expect(wiring.router.linkOf(CALL_1)).toBeNull();
      expect(wiring.pairing.call(CALL_1)).toEqual({
        callHandle: CALL_1,
        state: 'unpaired',
        lane: null,
        failedAttempts: 0,
      });

      // Nothing more about the closed basket reaches the call: the lane refuses Ready and End on
      // it, and an announcement queued for it afterwards finds no call.
      for (const step of [wiring.ready(LANE_A), wiring.end(LANE_A)]) {
        expect(step).toMatchObject({ outcome: 'rejected', reason: 'basketClosed', effects: [] });
      }
      const late = toBasket(closing, { kind: 'approvedWaiting', requestId: COFFEE });
      wiring.router.perform([late]);
      expect(wiring.router.dropped.at(-1)).toEqual(late.announcement);

      // No code is issued on the closed generation, so no later call can reach that basket.
      expectRejected(wiring.issueOn(LANE_A, closing.generation), 'basketClosed');

      // The call is free: it enters and reserves a code another lane issued, and pairs there.
      const other = wiring.issue(LANE_B);
      expectApplied(wiring.pair((pairing) => pairing.enter(CALL_1, other.code)));
      expect(wiring.pairing.call(CALL_1)).toMatchObject({ state: 'reserved', lane: LANE_B });
      expectApplied(wiring.pair((pairing) => pairing.confirm(CALL_1)));
      expectApplied(wiring.pair((pairing) => pairing.accept(LANE_B)));
      expect(wiring.router.linkOf(CALL_1)).toMatchObject({ lane: LANE_B });

      // Reset after End announces nothing to anyone.
      const announced = wiring.router.announced.length;
      const reset = wiring.reset(LANE_A);
      expect(reset.outcome).toBe('applied');
      expect(laneEffectsOf(reset).filter((effect) => effect.type === 'announce')).toEqual([]);
      expect(wiring.router.announced).toHaveLength(announced);

      // The next generation takes a code again, and what is said about it reaches no old call.
      const fresh = wiring.issue(LANE_A);
      expect(fresh.generation).toBe(closing.generation + 1);
      expect(wiring.ready(LANE_A).outcome).toBe('applied');
      expect(wiring.router.dropped.at(-1)).toEqual({ kind: 'basketReady' });

      // Over the whole run the call heard the End words once and never a second end.
      const heard = wiring.router.heard(CALL_1);
      expect(heard.filter((announcement) => announcement.kind === words.kind)).toEqual([words]);
      expect(laneEndedCount(heard)).toBe(from === 'SCANNING' ? 1 : 0);
      expect(heard.at(-1)).toEqual({ kind: 'pairingLinked' });
    });
  }
});

describe('Reset of an open basket', () => {
  for (const from of ['SCANNING', 'READY'] as const) {
    it(`[T01] [T14] Reset from ${from} gives a linked call exactly one laneEnded, and only then ends its link`, () => {
      const wiring = new Wiring();
      const laneA = wiring.openLane(LANE_A, 1);
      wiring.link(LANE_A, CALL_1);
      laneA.loadSample();
      if (from === 'READY') expect(wiring.ready(LANE_A).outcome).toBe('applied');
      const old = laneA.basket;
      const mark = wiring.pairing.steps.length;
      const before = wiring.router.heard(CALL_1).length;

      expect(wiring.reset(LANE_A).outcome).toBe('applied');

      expect(wiring.router.heard(CALL_1).slice(before)).toEqual([
        { kind: 'laneEnded', reason: 'laneReset' },
      ]);
      expect(wiring.router.linkOf(CALL_1)).toBeNull();
      // Pairing ended the link in silence: the lane's Reset step was the one announcement.
      expect(
        wiring.pairing.effectsFrom(mark).filter((effect) => effect.type === 'announce'),
      ).toEqual([]);
      expect(wiring.pairing.effectsFrom(mark)).toContainEqual({
        type: 'link',
        callHandle: CALL_1,
        link: null,
      });
      expect(laneA.generation).toBe(old.generation + 1);
      expect(laneEndedCount(wiring.router.heard(CALL_1))).toBe(1);
    });

    it(`[T01] [T14] Reset from ${from} with no call linked to the lane gives no call a laneEnded`, () => {
      const wiring = new Wiring();
      const laneA = wiring.openLane(LANE_A, 1);
      wiring.openLane(LANE_B, 2);
      // One call linked to the other lane, one holding a reservation on this lane, one unpaired.
      wiring.link(LANE_B, CALL_2);
      const reserved = wiring.pair((pairing) => pairing.reserve(LANE_A, CALL_1));
      expectRejected(
        wiring.pair((pairing) => pairing.enter(CALL_3, unusedCode(pairing))),
        'codeNotAccepted',
      );
      laneA.loadSample();
      if (from === 'READY') expect(wiring.ready(LANE_A).outcome).toBe('applied');
      const announced = wiring.router.announced.length;
      const dropped = wiring.router.dropped.length;

      expect(wiring.reset(LANE_A).outcome).toBe('applied');

      // The lane's laneEnded found no call linked to the old generation; pairing told no one.
      expect(wiring.router.announced.slice(announced).map((effect) => effect.announcement)).toEqual(
        [{ kind: 'laneEnded', reason: 'laneReset' }],
      );
      expect(wiring.router.dropped.slice(dropped)).toEqual([
        { kind: 'laneEnded', reason: 'laneReset' },
      ]);
      for (const call of [CALL_1, CALL_2, CALL_3]) {
        expect(laneEndedCount(wiring.router.heard(call)), call).toBe(0);
      }
      expect(wiring.pairing.call(CALL_1)).toMatchObject({ state: 'unpaired', lane: null });
      expectRejected(
        wiring.pair((pairing) => pairing.enter(CALL_3, reserved.code)),
        'codeNotAccepted',
      );
      expect(wiring.router.linkOf(CALL_2)).toMatchObject({ lane: LANE_B });
    });
  }
});

describe('End with an open code', () => {
  it('[T01] End with an issued, reserved or confirmed code leaves no usable code, and a confirmed holder hears pairing did not complete', () => {
    for (const held of ['issued', 'reserved', 'confirmed'] as const) {
      const wiring = new Wiring();
      const laneA = wiring.openLane(LANE_A, 1);
      const issued = wiring.pair((pairing) =>
        held === 'issued'
          ? pairing.issue(LANE_A)
          : held === 'reserved'
            ? pairing.reserve(LANE_A, CALL_1)
            : pairing.pending(LANE_A, CALL_1),
      );
      const closing = laneA.basket;
      const dropped = wiring.router.dropped.length;

      expect(wiring.end(LANE_A).outcome, held).toBe('applied');

      // No call was linked, so the lane's End words reached no one.
      expect(wiring.router.dropped.slice(dropped), held).toEqual([
        { kind: 'laneEnded', reason: 'laneCancelled' },
      ]);
      expect(wiring.router.heard(CALL_1), held).toEqual(
        held === 'confirmed' ? [{ kind: 'pairingNotCompleted' }] : [],
      );
      expect(wiring.pairing.call(CALL_1), held).toMatchObject({ state: 'unpaired', lane: null });
      expect(wiring.pairing.runningTimers(), held).toEqual([]);

      // Nothing can use the code, its reservation or its offer, and no new code is issued.
      expectRejected(
        wiring.pair((pairing) => pairing.enter(CALL_2, issued.code)),
        'codeNotAccepted',
      );
      expectRejected(
        wiring.pair((pairing) => pairing.confirm(CALL_1)),
        'notReserved',
      );
      expectRejected(
        wiring.pair((pairing) =>
          pairing.accept(LANE_A, { offerId: issued.offerId, generation: closing.generation }),
        ),
        'staleOffer',
      );
      expectRejected(wiring.issueOn(LANE_A, closing.generation), 'basketClosed');
      expect(wiring.router.linkOf(CALL_1), held).toBeNull();
      expect(wiring.router.linkOf(CALL_2), held).toBeNull();

      // Reset starts a generation that takes a code, and tells no one about the old one.
      const announced = wiring.router.announced.length;
      expect(wiring.reset(LANE_A).outcome).toBe('applied');
      expect(wiring.router.announced, held).toHaveLength(announced);
      expectApplied(wiring.issueOn(LANE_A, closing.generation + 1));
      expect(wiring.pairing.lane(LANE_A), held).toMatchObject({
        generation: closing.generation + 1,
        status: 'issued',
        basketClosed: false,
      });
    }
  });
});

describe('End or Reset with a request the cashier has not approved', () => {
  for (const route of CANCELLATIONS) {
    it(`[T14] ${route.name} with a QUEUED, DELIVERED or DISCUSS request: the linked call hears the lane's words and then the request's EXPIRED status, each once, and only then loses its link`, () => {
      for (const status of ['QUEUED', 'DELIVERED', 'DISCUSS'] as const) {
        const wiring = new Wiring();
        const laneA = wiring.openLane(LANE_A, 1);
        wiring.openLane(LANE_B, 2);
        wiring.link(LANE_A, CALL_1);
        laneA.loadSample();
        const book = wiring.requests(LANE_A);
        const { request } = wiring.openRequest(LANE_A, status);
        const before = wiring.router.heard(CALL_1).length;

        expect(route.run(wiring).outcome, status).toBe('applied');

        const expired = book.request.request;
        expect(expired, status).toMatchObject({
          requestId: request.requestId,
          status: 'EXPIRED',
          expiredReason: route.reason,
        });
        expect(wiring.router.heard(CALL_1).slice(before), status).toEqual([
          route.words,
          { kind: 'requestStatus', request: expired },
        ]);
        expect(wiring.router.linkOf(CALL_1), status).toBeNull();

        // Nothing more about that generation reaches the call: the request's deadlines ended with
        // it, and once the call pairs with another lane it hears only that pairing.
        const steps = book.records.length;
        book.advance(PRE_APPROVAL_EXPIRY_MS);
        expect(book.records, status).toHaveLength(steps);
        wiring.link(LANE_B, CALL_1);
        expect(wiring.router.heard(CALL_1).slice(before), status).toEqual([
          route.words,
          { kind: 'requestStatus', request: expired },
          { kind: 'pairingLinked' },
        ]);
      }
    });
  }
});

describe('End or Reset with an approved request', () => {
  for (const route of CANCELLATIONS) {
    it(`[T14] ${route.name} with an APPROVED_PENDING request: the call hears only the lane's words, and the request's later notice and outcome reach no call`, () => {
      const wiring = new Wiring();
      const laneA = wiring.openLane(LANE_A, 1);
      wiring.openLane(LANE_B, 2);
      wiring.link(LANE_A, CALL_1);
      laneA.loadSample();
      const old = laneA.basket;
      const book = wiring.requests(LANE_A);
      const { request } = wiring.openRequest(LANE_A, 'APPROVED_PENDING');
      const before = wiring.router.heard(CALL_1).length;

      expect(route.run(wiring).outcome).toBe('applied');

      // The approved request is not expired, and its book's `terminate` said nothing.
      expect(book.open.request).toMatchObject({
        requestId: request.requestId,
        status: 'APPROVED_PENDING',
      });
      expect(wiring.router.heard(CALL_1).slice(before)).toEqual([route.words]);
      expect(wiring.router.linkOf(CALL_1)).toBeNull();

      // No call can be linked to the old generation again: after End no code is issued on it,
      // and after Reset a new code links a call to the new generation only.
      if (route.kind === 'end') {
        expectRejected(wiring.issueOn(LANE_A, old.generation), 'basketClosed');
      } else {
        wiring.link(LANE_A, CALL_2);
        expect(wiring.router.linkOf(CALL_2)).toMatchObject({ generation: old.generation + 1 });
      }
      wiring.link(LANE_B, CALL_1);
      const heardByOne = wiring.router.heard(CALL_1).length;
      const heardByTwo = wiring.router.heard(CALL_2).length;
      const dropped = wiring.router.dropped.length;

      // After the link ended: the 2-second notice and the 10-second deadline fire, and the
      // register's update settles the request.
      book.advance(UNCERTAIN_AFTER_MS);
      book.apply(
        settlementOf(book, {
          verdict: 'verified',
          origin: 'COMMAND',
          observed: observe(meetingLine()),
        }),
      );
      expect(book.request.request.status).toBe('VERIFIED');

      expect(wiring.router.dropped.slice(dropped).map(said)).toEqual([
        'approvedWaiting',
        'requestStatus UNCERTAIN',
        'requestStatus VERIFIED',
      ]);
      expect(wiring.router.heard(CALL_1).slice(heardByOne)).toEqual([]);
      expect(wiring.router.heard(CALL_2).slice(heardByTwo)).toEqual([]);
      expect(wiring.router.heard(CALL_1).slice(before)).toEqual([
        route.words,
        { kind: 'pairingLinked' },
      ]);
    });
  }
});
