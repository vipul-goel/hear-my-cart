/*
 * Issue code and the request book, written from the pairing rules (docs/TRD.md section 6.7) and
 * the recovery rules of the specification. After a call hangs up while its approved request is
 * APPROVED_PENDING or UNCERTAIN, the request is reconciled without new disclosures, so no later
 * call may pair to that basket: no code is issued there until the request settles (VERIFIED,
 * STALE or FAILED) or a Reset starts a new generation, and the cashier is told why. Issue code
 * carries the request book's check, taken with that Issue code; a check that is missing, or names
 * another basket or generation, is refused. The check names the open request while it is
 * APPROVED_PENDING or UNCERTAIN, whether or not its call has ended, and a lane with a call still
 * linked is refused for that call first. So whether a code is issued does not depend on the order
 * in which a hang-up reaches the request book and pairing, nor on the book hearing of it at all.
 */
import {
  ActionIdSchema,
  COMMAND_REJECT_REASONS,
  ServerAckSchema,
  type LineId,
  type RequestId,
} from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import type { RegisterCommand } from '../../../src/commands/api.js';
import type { BasketScope } from '../../../src/effects.js';
import { PAIRING_REFUSALS, type PairingAction } from '../../../src/pairing/index.js';
import type { CodeIssueCheck } from '../../../src/requests/api.js';
import { checkCodeIssue } from '../../../src/requests/index.js';
import {
  BASKET_A,
  BASKET_B,
  CALL_ONE,
  CALL_TWO,
  LANE_A,
  LANE_B,
  PairingHarness,
  expectNoChange,
  must,
  reasonOf,
} from './pairing-harness.js';
import {
  COFFEE,
  CheckoutRouter,
  expectIssueRefused,
  expectStepApplied,
  requestNamedIn,
  stepEffects,
} from './router-harness.js';

const HANG_UP_STATES = ['APPROVED_PENDING', 'UNCERTAIN'] as const;
type HangUpState = (typeof HANG_UP_STATES)[number];

const SETTLED = ['VERIFIED', 'STALE', 'FAILED'] as const;
type Settled = (typeof SETTLED)[number];

interface Approved {
  readonly r: CheckoutRouter;
  readonly scope: BasketScope;
  readonly requestId: RequestId;
  readonly lineId: LineId;
  readonly command: RegisterCommand;
}

/**
 * Lanes A and B open, the sample on lane A and call one linked to it. The cashier approved the
 * shopper's change of coffee to one, and the request is now `state`: one second after the approval
 * it is still APPROVED_PENDING, ten seconds after it is UNCERTAIN.
 */
function approvedOnLaneA(state: HangUpState): Approved {
  const r = new CheckoutRouter();
  r.openLane(LANE_A);
  r.openLane(LANE_B);
  r.loadSample(LANE_A);
  r.link(LANE_A, CALL_ONE);
  const { requestId, lineId } = r.requestCoffee(LANE_A, 1);
  r.receipt(LANE_A);
  const command = r.approve(LANE_A);
  r.scheduler.advanceBy(state === 'APPROVED_PENDING' ? 1_000 : 10_000);
  const scope = r.scope(LANE_A);
  expect(r.requestIn(scope, requestId).status).toBe(state);
  return { r, scope, requestId, lineId, command };
}

/** Settles the approved request as `outcome`, with the evidence each verdict needs. */
function settle(approved: Approved, outcome: Settled): void {
  const { r, scope, requestId, lineId, command } = approved;
  switch (outcome) {
    case 'VERIFIED':
      // The register applies the approved write, and a fresh snapshot shows it.
      r.command(LANE_A, command, 'The approved write');
      r.settle(scope, requestId, {
        verdict: 'verified',
        origin: 'COMMAND',
        observed: r.observed(scope, lineId),
      });
      return;
    case 'STALE':
      // The cashier set coffee to three by hand, so the approved write is refused because the line
      // changed, and the line does not show what the shopper asked for.
      r.setQuantity(LANE_A, COFFEE, 3);
      r.settle(scope, requestId, { verdict: 'stale', observed: r.observed(scope, lineId) });
      return;
    case 'FAILED':
      r.settle(scope, requestId, { verdict: 'failed', reason: 'registerRejected' });
      return;
  }
}

/** What calls heard since `mark` about the request. */
function heardAbout(r: CheckoutRouter, mark: number, requestId: RequestId): unknown[] {
  return r.heard(mark).filter((entry) => requestNamedIn(entry.announcement) === requestId);
}

describe('[T14] no code while an approved request outlives its call', () => {
  test.each(HANG_UP_STATES)(
    '[T14] a hang-up while %s: the request book records it before pairing frees the lane, and Issue code is refused requestSettling while the request stays open',
    (state) => {
      const { r, scope, requestId } = approvedOnLaneA(state);
      const mark = r.mark();

      r.hangUp(CALL_ONE);

      expect(r.steps(mark)).toEqual([
        ['requests', 'terminate'],
        ['pairing', 'callEnded'],
      ]);
      expect(r.bookOf(scope).callEnded).toEqual([requestId]);
      expect(r.requestIn(scope, requestId).status).toBe(state);
      expect(r.linkOf(CALL_ONE)).toBeNull();
      expect(r.lanePairing(LANE_A)).toMatchObject({ ...scope, status: 'idle', call: null });
      expect(r.check(LANE_A)).toEqual({ ...scope, settlingRequest: requestId });

      expectIssueRefused(r, LANE_A, 'requestSettling');

      // Still refused once the request is UNCERTAIN, and for as long as it stays UNCERTAIN.
      r.scheduler.advanceBy(9_000);
      expect(r.requestIn(scope, requestId).status).toBe('UNCERTAIN');
      expectIssueRefused(r, LANE_A, 'requestSettling');
      r.scheduler.advanceBy(10 * 60_000);
      expect(r.requestIn(scope, requestId).status).toBe('UNCERTAIN');
      expectIssueRefused(r, LANE_A, 'requestSettling');

      expect(heardAbout(r, mark, requestId)).toEqual([]);
    },
  );

  test.each(HANG_UP_STATES.flatMap((state) => SETTLED.map((outcome) => ({ state, outcome }))))(
    '[T14] a hang-up while $state, then $outcome: once the request settles a code can be issued, and the next call hears nothing about that request',
    ({ state, outcome }) => {
      const approved = approvedOnLaneA(state);
      const { r, scope, requestId } = approved;
      const mark = r.mark();
      r.hangUp(CALL_ONE);
      expectIssueRefused(r, LANE_A, 'requestSettling');

      settle(approved, outcome);

      expect(r.requestIn(scope, requestId).status).toBe(outcome);
      expect(r.check(LANE_A)).toEqual({ ...scope, settlingRequest: null });
      const code = r.code(LANE_A);
      r.join(LANE_A, CALL_TWO, code);
      expectStepApplied(r.ready(LANE_A), 'Ready');
      expect(
        r
          .heard(mark)
          .filter((entry) => entry.callHandle === CALL_TWO)
          .map((entry) => entry.announcement),
      ).toEqual([{ kind: 'pairingLinked' }, { kind: 'basketReady' }]);
      expect(heardAbout(r, mark, requestId)).toEqual([]);
    },
  );

  test.each(HANG_UP_STATES)(
    '[T14] a hang-up while %s, then Reset: a code can be issued at once on the new generation, with its own request book',
    (state) => {
      const { r, scope, requestId } = approvedOnLaneA(state);
      const mark = r.mark();
      r.hangUp(CALL_ONE);
      expectIssueRefused(r, LANE_A, 'requestSettling');
      const oldCheck = r.check(LANE_A);

      expectStepApplied(r.reset(LANE_A), 'Reset');

      // The approved request is still open on the old generation, whose book still names it.
      expect(r.requestIn(scope, requestId).status).toBe(state);
      expect(checkCodeIssue(r.bookOf(scope))).toEqual({ ...scope, settlingRequest: requestId });
      // The old generation's check is no check for the new generation.
      expectIssueRefused(r, LANE_A, 'staleGeneration', oldCheck);
      // The new generation's book has nothing to settle, so the code is issued at once.
      const next = r.scope(LANE_A);
      expect(next.generation).toBe(scope.generation + 1);
      expect(r.check(LANE_A)).toEqual({ ...next, settlingRequest: null });
      const code = r.code(LANE_A);
      r.join(LANE_A, CALL_TWO, code);

      // The old request is still reconciled while the next call is linked to the new generation:
      // its deadlines pass, and its write is refused because its basket was closed.
      r.scheduler.advanceBy(10 * 60_000);
      expect(r.requestIn(scope, requestId).status).toBe('UNCERTAIN');
      r.settle(scope, requestId, { verdict: 'failed', reason: 'basketClosed' });
      expect(r.requestIn(scope, requestId).status).toBe('FAILED');
      expect(heardAbout(r, mark, requestId)).toEqual([]);
      expect(r.linkOf(CALL_TWO)).toEqual({ lane: LANE_A, ...next });
    },
  );

  test.each(HANG_UP_STATES)(
    '[T14] a hang-up while %s: a check that names another basket or generation, or no check at all, is refused staleGeneration',
    (state) => {
      const { r, scope } = approvedOnLaneA(state);
      r.hangUp(CALL_ONE);
      const { generation } = scope;

      // Lane B's request book, which is clear; a clear check naming lane B's basket; and a clear
      // check naming the next generation of lane A's basket.
      const wrong: readonly CodeIssueCheck[] = [
        r.check(LANE_B),
        { ...scope, basketId: r.scope(LANE_B).basketId, settlingRequest: null },
        { ...scope, generation: generation + 1, settlingRequest: null },
      ];
      for (const check of wrong) expectIssueRefused(r, LANE_A, 'staleGeneration', check);

      // No check, and a check that is not one.
      const unchecked: readonly unknown[] = [
        { type: 'issueCode', lane: LANE_A, generation },
        { type: 'issueCode', lane: LANE_A, generation, requests: null },
      ];
      for (const action of unchecked) {
        const before = r.pairing;
        const step = r.pair(action as PairingAction);
        expect(step).toMatchObject({ outcome: 'rejected', reason: 'staleGeneration' });
        expect(step.state).toEqual(before);
        expect(stepEffects(step)).toEqual([]);
      }

      // The lane's own check is still refused for the request that must settle first.
      expectIssueRefused(r, LANE_A, 'requestSettling');
    },
  );

  test("[T01] [T14] with nothing to settle, Issue code still needs the check of the lane's own basket and generation", () => {
    const h = new PairingHarness();
    h.openLane(LANE_A, BASKET_A);
    h.openLane(LANE_B, BASKET_B);
    const before = h.book;

    // The check of another basket, and of another generation of this basket.
    for (const check of [
      { basketId: BASKET_B, generation: 1, settlingRequest: null },
      { basketId: BASKET_A, generation: 2, settlingRequest: null },
    ]) {
      const step = h.tryIssue(LANE_A, check);
      expect(reasonOf(step)).toBe('staleGeneration');
      expectNoChange(step, before, 'Issue code with the check of another basket or generation');
    }
    // No check, and a check that is not one.
    const unchecked: readonly unknown[] = [
      { type: 'issueCode', lane: LANE_A, generation: 1 },
      { type: 'issueCode', lane: LANE_A, generation: 1, requests: null },
    ];
    for (const action of unchecked) {
      const step = h.dispatch(action as PairingAction);
      expect(reasonOf(step)).toBe('staleGeneration');
      expectNoChange(step, before, 'Issue code without a check');
    }

    const code = h.issue(LANE_A, { basketId: BASKET_A, generation: 1, settlingRequest: null });
    expect(h.lane(LANE_A)).toMatchObject({ status: 'issued', code });
  });
});

describe('[T14] the order in which a hang-up arrives does not decide whether a code is issued', () => {
  test.each(HANG_UP_STATES)(
    '[T14] with the call still linked and its request %s, the check names the request and Issue code is refused callLinked',
    (state) => {
      const { r, scope, requestId } = approvedOnLaneA(state);

      expect(r.bookOf(scope).callEnded).toEqual([]);
      expect(r.check(LANE_A)).toEqual({ ...scope, settlingRequest: requestId });

      expectIssueRefused(r, LANE_A, 'callLinked');

      expect(r.lanePairing(LANE_A)).toMatchObject({ ...scope, status: 'linked', call: CALL_ONE });
      expect(r.linkOf(CALL_ONE)).toEqual({ lane: LANE_A, ...scope });
    },
  );

  test.each(HANG_UP_STATES)(
    '[T14] a hang-up while %s that the request book has heard and pairing not yet: Issue code in between is refused callLinked, then requestSettling once pairing hears it',
    (state) => {
      const { r, scope, requestId } = approvedOnLaneA(state);
      const mark = r.mark();

      const link = must(r.callDrops(CALL_ONE), 'the link of call one');
      r.bookHearsHangUp(link);
      expect(r.bookOf(scope).callEnded).toEqual([requestId]);
      expect(r.lanePairing(LANE_A)).toMatchObject({ ...scope, status: 'linked', call: CALL_ONE });
      expect(r.check(LANE_A)).toEqual({ ...scope, settlingRequest: requestId });

      expectIssueRefused(r, LANE_A, 'callLinked');

      expectStepApplied(r.pairingHearsHangUp(CALL_ONE), 'Pairing hearing of the hang-up');
      expectIssueRefused(r, LANE_A, 'requestSettling');

      expect(r.steps(mark)).toEqual([
        ['requests', 'terminate'],
        ['pairing', 'issueCode'],
        ['pairing', 'callEnded'],
        ['pairing', 'issueCode'],
      ]);
      expect(heardAbout(r, mark, requestId)).toEqual([]);
    },
  );

  test.each(HANG_UP_STATES)(
    '[T14] a hang-up while %s that reaches pairing before the request book: Issue code is refused requestSettling before the book hears it, after, and while the request stays UNCERTAIN',
    (state) => {
      const { r, scope, requestId } = approvedOnLaneA(state);
      const mark = r.mark();

      const link = must(r.callDrops(CALL_ONE), 'the link of call one');
      expectStepApplied(r.pairingHearsHangUp(CALL_ONE), 'Pairing hearing of the hang-up');
      expect(r.linkOf(CALL_ONE)).toBeNull();
      expect(r.lanePairing(LANE_A)).toMatchObject({ ...scope, status: 'idle', call: null });
      expect(r.bookOf(scope).callEnded).toEqual([]);
      expect(r.check(LANE_A)).toEqual({ ...scope, settlingRequest: requestId });

      expectIssueRefused(r, LANE_A, 'requestSettling');

      r.bookHearsHangUp(link);
      expect(r.steps(mark)).toEqual([
        ['pairing', 'callEnded'],
        ['pairing', 'issueCode'],
        ['requests', 'terminate'],
      ]);
      expect(r.bookOf(scope).callEnded).toEqual([requestId]);
      expect(r.requestIn(scope, requestId).status).toBe(state);
      expectIssueRefused(r, LANE_A, 'requestSettling');

      r.scheduler.advanceBy(9_000);
      expect(r.requestIn(scope, requestId).status).toBe('UNCERTAIN');
      expectIssueRefused(r, LANE_A, 'requestSettling');
      r.scheduler.advanceBy(10 * 60_000);
      expect(r.requestIn(scope, requestId).status).toBe('UNCERTAIN');
      expectIssueRefused(r, LANE_A, 'requestSettling');

      expect(heardAbout(r, mark, requestId)).toEqual([]);
    },
  );

  test.each(SETTLED)(
    '[T14] a hang-up the request book never hears, then %s: Issue code is refused requestSettling until the request settles, then a code is issued, and nothing the book says about the request reaches a call',
    (outcome) => {
      const approved = approvedOnLaneA('APPROVED_PENDING');
      const { r, scope, requestId } = approved;
      const mark = r.mark();

      expect(r.callDrops(CALL_ONE)).toEqual({ lane: LANE_A, ...scope });
      expectStepApplied(r.pairingHearsHangUp(CALL_ONE), 'Pairing hearing of the hang-up');
      expect(r.check(LANE_A)).toEqual({ ...scope, settlingRequest: requestId });
      expectIssueRefused(r, LANE_A, 'requestSettling');

      // The approved notice falls due two seconds after the approval and the request is UNCERTAIN
      // at ten; it stays open for as long as no verdict comes.
      r.scheduler.advanceBy(1_000);
      expect(r.requestIn(scope, requestId).status).toBe('APPROVED_PENDING');
      expectIssueRefused(r, LANE_A, 'requestSettling');
      r.scheduler.advanceBy(8_000);
      expect(r.requestIn(scope, requestId).status).toBe('UNCERTAIN');
      expectIssueRefused(r, LANE_A, 'requestSettling');
      r.scheduler.advanceBy(10 * 60_000);
      expect(r.requestIn(scope, requestId).status).toBe('UNCERTAIN');
      expectIssueRefused(r, LANE_A, 'requestSettling');

      settle(approved, outcome);

      expect(r.requestIn(scope, requestId).status).toBe(outcome);
      expect(r.bookOf(scope).callEnded).toEqual([]);
      expect(r.check(LANE_A)).toEqual({ ...scope, settlingRequest: null });
      const code = r.code(LANE_A);
      r.join(LANE_A, CALL_TWO, code);
      expectStepApplied(r.ready(LANE_A), 'Ready');

      // The book was never told that the call ended, so it spoke of the request to its generation:
      // the approved notice, UNCERTAIN and the outcome. No call was linked there, so each was
      // dropped.
      const toBasket = { kind: 'basket', ...scope };
      expect(
        r.said(mark).filter((entry) => requestNamedIn(entry.announcement) === requestId),
      ).toMatchObject([
        {
          kind: 'dropped',
          to: toBasket,
          by: 'requests',
          action: 'deadline',
          announcement: { kind: 'approvedWaiting', requestId },
        },
        {
          kind: 'dropped',
          to: toBasket,
          by: 'requests',
          action: 'deadline',
          announcement: { kind: 'requestStatus', request: { requestId, status: 'UNCERTAIN' } },
        },
        {
          kind: 'dropped',
          to: toBasket,
          by: 'requests',
          action: 'settle',
          announcement: { kind: 'requestStatus', request: { requestId, status: outcome } },
        },
      ]);
      expect(heardAbout(r, mark, requestId)).toEqual([]);
      expect(
        r
          .heard(mark)
          .filter((entry) => entry.callHandle === CALL_TWO)
          .map((entry) => entry.announcement),
      ).toEqual([{ kind: 'pairingLinked' }, { kind: 'basketReady' }]);
    },
  );
});

describe('[T14] the cashier is told why no code was issued', () => {
  test('[T14] basketClosed and requestSettling are their own pairing refusals, and an Ack to the register can carry each', () => {
    const { r } = approvedOnLaneA('APPROVED_PENDING');
    r.hangUp(CALL_ONE);
    expectStepApplied(r.end(LANE_B), 'End from SCANNING on lane B');

    const steps = [r.issue(LANE_A), r.issue(LANE_B)];

    const reasons = steps.map((step) => (step.outcome === 'rejected' ? step.reason : step.outcome));
    expect(reasons).toEqual(['requestSettling', 'basketClosed']);
    expect(PAIRING_REFUSALS).toEqual(
      expect.arrayContaining(['requestSettling', 'basketClosed', 'callLinked']),
    );
    const actionId = ActionIdSchema.parse('action-issue-code');
    for (const reason of reasons) {
      expect(COMMAND_REJECT_REASONS).toContain(reason);
      const ack = { type: 'Ack', actionId, result: { outcome: 'rejected', reason } };
      expect(ServerAckSchema.parse(ack)).toEqual(ack);
    }
  });
});
