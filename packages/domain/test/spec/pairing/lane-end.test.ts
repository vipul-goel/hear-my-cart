/*
 * End across the lane, the request book and pairing, written from the cashier action rules, the
 * recovery rules and the pairing rules of the specification. End from READY completes the
 * simulated checkout and End from SCANNING cancels the lane: either way the linked call hears it
 * once, then its link ends without a word, and the call is free to pair again. A basket End closed
 * takes no new code until Reset, and a Reset after End says nothing more to anyone. Words about a
 * request that End or Reset expired reach the call before its link ends; nothing said later about
 * an approved request that is still being reconciled reaches any call.
 */
import { describe, expect, test } from 'vitest';

import type { Announcement } from '../../../src/effects.js';
import { CALL_ONE, CALL_TWO, LANE_A, LANE_B } from './pairing-harness.js';
import {
  CheckoutRouter,
  expectIssueRefused,
  expectStepApplied,
  requestNamedIn,
} from './router-harness.js';

interface EndCase {
  readonly from: 'SCANNING' | 'READY';
  readonly words: Announcement;
}

const ENDS: readonly EndCase[] = [
  { from: 'SCANNING', words: { kind: 'laneEnded', reason: 'laneCancelled' } },
  { from: 'READY', words: { kind: 'checkoutCompleted' } },
];

describe('[T01] [T14] End with a linked call', () => {
  test.each(ENDS)(
    '[T01] [T14] End from $from: the call hears it once, its link then ends without a word, no code is issued on the closed basket until Reset, and the call can pair with another lane',
    ({ from, words }) => {
      const r = new CheckoutRouter();
      r.openLane(LANE_A);
      r.openLane(LANE_B);
      r.loadSample(LANE_A);
      // A failed entry first: an unlinked call keeps its failed attempts.
      expect(r.pair({ type: 'enterCode', callHandle: CALL_ONE, code: '000000' })).toMatchObject({
        outcome: 'rejected',
        reason: 'codeNotAccepted',
      });
      r.link(LANE_A, CALL_ONE);
      if (from === 'READY') expectStepApplied(r.ready(LANE_A), 'Ready');
      const closed = r.scope(LANE_A);
      const mark = r.mark();

      expectStepApplied(r.end(LANE_A), `End from ${from}`);

      expect(r.steps(mark)).toEqual(
        from === 'SCANNING'
          ? [
              ['lane', 'end'],
              ['requests', 'terminate'],
              ['pairing', 'basketClosed'],
            ]
          : [
              ['lane', 'end'],
              ['pairing', 'basketClosed'],
            ],
      );
      // The lane's words reached the call while it was linked, once; pairing's basketClosed then
      // ended the link and said nothing.
      expect(r.callEntries(CALL_ONE, mark)).toEqual([
        {
          kind: 'heard',
          callHandle: CALL_ONE,
          announcement: words,
          to: { kind: 'basket', ...closed },
          by: 'lane',
          action: 'end',
        },
        { kind: 'link', callHandle: CALL_ONE, link: null, by: 'pairing', action: 'basketClosed' },
      ]);
      expect(r.said(mark)).toHaveLength(1);
      expect(r.linkOf(CALL_ONE)).toBeNull();
      expect(r.callPairing(CALL_ONE)).toMatchObject({
        state: 'unpaired',
        lane: null,
        failedAttempts: 1,
      });
      expect(r.lanePairing(LANE_A)).toMatchObject({
        ...closed,
        status: 'idle',
        code: null,
        call: null,
        basketClosed: true,
      });

      // No code on the generation End closed: not now, and not ten minutes later.
      expectIssueRefused(r, LANE_A, 'basketClosed');
      r.scheduler.advanceBy(10 * 60_000);
      expectIssueRefused(r, LANE_A, 'basketClosed');

      // The call is free: it reserves lane B's code and is linked there.
      r.link(LANE_B, CALL_ONE);

      // Reset after End says nothing to anyone; then the lane takes codes again.
      const resetMark = r.mark();
      expectStepApplied(r.reset(LANE_A), 'Reset after End');
      expect(r.said(resetMark)).toEqual([]);
      expect(r.lanePairing(LANE_A)).toMatchObject({
        ...r.scope(LANE_A),
        status: 'idle',
        basketClosed: false,
      });
      r.loadSample(LANE_A);
      r.link(LANE_A, CALL_TWO);
      const readyMark = r.mark();
      expectStepApplied(r.ready(LANE_A), 'Ready on the new generation');
      expect(r.heard(readyMark).map((entry) => [entry.callHandle, entry.announcement])).toEqual([
        [CALL_TWO, { kind: 'basketReady' }],
      ]);

      // After its link ended, the first call heard only that it was linked to lane B: nothing
      // more about lane A's baskets.
      const afterEnd = r.callEntries(CALL_ONE, mark).slice(2);
      expect(
        afterEnd.flatMap((entry) => (entry.kind === 'heard' ? [entry.announcement] : [])),
      ).toEqual([{ kind: 'pairingLinked' }]);
      expect(r.linkOf(CALL_ONE)).toEqual({ lane: LANE_B, ...r.scope(LANE_B) });
    },
  );
});

interface CloseCase {
  readonly close: string;
  readonly action: 'end' | 'reset';
  readonly ready: boolean;
  readonly words: Announcement;
  readonly reason: 'laneCancelled' | 'laneReset';
  readonly unlinkedBy: 'basketClosed' | 'laneReset';
}

const END_FROM_SCANNING: CloseCase = {
  close: 'End from SCANNING',
  action: 'end',
  ready: false,
  words: { kind: 'laneEnded', reason: 'laneCancelled' },
  reason: 'laneCancelled',
  unlinkedBy: 'basketClosed',
};
const RESET_FROM_SCANNING: CloseCase = {
  close: 'Reset from SCANNING',
  action: 'reset',
  ready: false,
  words: { kind: 'laneEnded', reason: 'laneReset' },
  reason: 'laneReset',
  unlinkedBy: 'laneReset',
};
const RESET_FROM_READY: CloseCase = {
  ...RESET_FROM_SCANNING,
  close: 'Reset from READY',
  ready: true,
};

function close(r: CheckoutRouter, action: 'end' | 'reset'): void {
  expectStepApplied(action === 'end' ? r.end(LANE_A) : r.reset(LANE_A), action);
}

describe('[T14] an open request when the lane ends', () => {
  test.each([END_FROM_SCANNING, RESET_FROM_SCANNING, RESET_FROM_READY])(
    '[T14] $close with a QUEUED request: the linked call hears the lane, then the request EXPIRED, once each, before its link ends',
    ({ action, ready, words, reason, unlinkedBy }) => {
      const r = new CheckoutRouter();
      r.openLane(LANE_A);
      r.loadSample(LANE_A);
      r.link(LANE_A, CALL_ONE);
      if (ready) expectStepApplied(r.ready(LANE_A), 'Ready');
      const { requestId } = r.requestCoffee(LANE_A, 1);
      const old = r.scope(LANE_A);
      expect(r.requestIn(old, requestId).status).toBe('QUEUED');
      const mark = r.mark();

      close(r, action);

      expect(r.callEntries(CALL_ONE, mark)).toMatchObject([
        { kind: 'heard', by: 'lane', action, announcement: words },
        {
          kind: 'heard',
          by: 'requests',
          action: 'terminate',
          announcement: {
            kind: 'requestStatus',
            request: { requestId, status: 'EXPIRED', expiredReason: reason },
          },
        },
        { kind: 'link', by: 'pairing', action: unlinkedBy, link: null },
      ]);
      // Nothing else was said, by any module, to any call.
      expect(r.said(mark)).toHaveLength(2);
      expect(r.requestIn(old, requestId)).toMatchObject({
        status: 'EXPIRED',
        expiredReason: reason,
      });
    },
  );

  test.each([END_FROM_SCANNING, RESET_FROM_SCANNING])(
    '[T14] $close with an APPROVED_PENDING request: the request is not expired, and nothing about it reaches any call once the link has ended',
    ({ action, words, unlinkedBy }) => {
      const r = new CheckoutRouter();
      r.openLane(LANE_A);
      r.openLane(LANE_B);
      r.loadSample(LANE_A);
      r.link(LANE_A, CALL_ONE);
      const { requestId, lineId } = r.requestCoffee(LANE_A, 1);
      r.receipt(LANE_A);
      const command = r.approve(LANE_A);
      // The register applies the approved write before the lane closes; its result has not been
      // reconciled yet.
      r.command(LANE_A, command, 'The approved write');
      const old = r.scope(LANE_A);
      expect(r.requestIn(old, requestId).status).toBe('APPROVED_PENDING');
      const mark = r.mark();

      close(r, action);

      // The call heard the lane's words and nothing about the approved request; then its link
      // ended.
      expect(r.callEntries(CALL_ONE, mark)).toMatchObject([
        { kind: 'heard', by: 'lane', action, announcement: words },
        { kind: 'link', by: 'pairing', action: unlinkedBy, link: null },
      ]);
      expect(r.requestIn(old, requestId).status).toBe('APPROVED_PENDING');
      const unlinked = r.mark();

      // Calls that are linked while the request is reconciled: the first call, on lane B, and
      // after Reset a new call on lane A's new generation. After End no call can be linked to
      // the generation End closed.
      r.link(LANE_B, CALL_ONE);
      if (action === 'reset') r.link(LANE_A, CALL_TWO);
      else expectIssueRefused(r, LANE_A, 'basketClosed');

      // The approved notice and the uncertain deadline pass; then a fresh snapshot of the kept
      // basket shows the write.
      r.scheduler.advanceBy(10_000);
      expect(r.requestIn(old, requestId).status).toBe('UNCERTAIN');
      r.settle(old, requestId, {
        verdict: 'verified',
        origin: 'COMMAND',
        observed: r.observed(old, lineId),
      });
      expect(r.requestIn(old, requestId).status).toBe('VERIFIED');

      // The request book went on speaking about the request to its own generation, where no call
      // was linked any more, so none of it reached a call.
      const about = r
        .said(unlinked)
        .filter((entry) => requestNamedIn(entry.announcement) === requestId);
      expect(about.length).toBeGreaterThan(0);
      for (const entry of about) {
        expect(entry).toMatchObject({ kind: 'dropped', to: { kind: 'basket', ...old } });
      }
      expect(r.linkOf(CALL_ONE)).toEqual({ lane: LANE_B, ...r.scope(LANE_B) });
    },
  );
});
