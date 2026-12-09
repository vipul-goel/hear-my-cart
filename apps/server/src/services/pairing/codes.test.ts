import type { PairingVoidReason } from '@hear-my-cart/contracts';
import { err, ok } from '@hear-my-cart/domain/kernel';
import type { CodeIssueCheck } from '@hear-my-cart/domain/requests';
import { describe, expect, it } from 'vitest';

import {
  CALL_1,
  CODE_VALIDITY_MS,
  LANE_A,
  LANE_B,
  PairingRig,
  SCOPE_A,
  SCOPE_A2,
  SCOPE_B,
  SETTLING_REQUEST,
  START_MS,
  basketScope,
  clearCheck,
  comparable,
  expectOk,
  expectUnchanged,
  heldCheck,
  issuedScreen,
  laneLabel,
  pairingChanged,
  scriptedRandom,
  stateScreensOf,
  stringsIn,
  voidScreen,
} from './test-support.js';

describe('[T01] Issue code', () => {
  it('[T01] issues a six-digit code, valid 90 seconds, shown only in its own lane’s screen and view', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    rig.open(LANE_B, SCOPE_B);
    const mark = rig.bus.mark();

    expect(rig.pairing.issueCode(LANE_A, 1, clearCheck(SCOPE_A))).toEqual(ok(null));
    const code = rig.code(LANE_A);
    expect(code).toMatch(/^[0-9]{6}$/);
    const shown = issuedScreen(code, START_MS + CODE_VALIDITY_MS);
    expect(rig.bus.since(mark).map(comparable)).toEqual([
      { method: 'publish', draft: pairingChanged(SCOPE_A, 'issued') },
      { method: 'pairingScreen', lane: LANE_A, generation: 1, screen: shown },
    ]);
    expect(rig.pairing.laneView(LANE_A)).toEqual({ generation: 1, state: shown, offer: null });

    // Nowhere else: not in the event, not on lane B's register, not in lane B's view.
    const elsewhere = rig.bus.calls.filter(
      (call) => !(call.method === 'pairingScreen' && call.lane === LANE_A),
    );
    expect(stringsIn(elsewhere).filter((text) => text.includes(code))).toEqual([]);
    expect(stringsIn(rig.pairing.laneView(LANE_B)).filter((text) => text.includes(code))).toEqual(
      [],
    );
    // Its 90 seconds run on the scheduler.
    expect(rig.scheduler.pendingCount()).toBe(1);
    expect(rig.scheduler.nextDeadline()).toBe(START_MS + CODE_VALIDITY_MS);
  });

  it('[T01] open codes stay unique across lanes even when the random source repeats one value (EC-PAIR-17)', () => {
    const rig = new PairingRig({ random: scriptedRandom([424_242]) });
    const lanes = [LANE_A, LANE_B, laneLabel('Lane 9X')];
    const scopes = [SCOPE_A, SCOPE_B, basketScope('basket-charlie', 1)];
    lanes.forEach((lane, index) => {
      const scope = scopes[index];
      if (scope === undefined) throw new Error('Expected a scope for every lane.');
      rig.open(lane, scope);
    });

    const codes = lanes.map((lane) => rig.issue(lane));
    expect(codes[0]).toBe('424242');
    expect(new Set(codes).size).toBe(lanes.length);
    // Each register shows its own code and no other.
    lanes.forEach((lane, index) => {
      const shownCodes = stateScreensOf(rig.bus.calls, lane).flatMap((screen) =>
        screen.code === null ? [] : [screen.code],
      );
      expect(shownCodes).toEqual([codes[index]]);
    });
  });

  it('[T01] no code is issued while a call is linked to the lane, and the refusal changes nothing (EC-PAIR-37)', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    rig.link(LANE_A, CALL_1);
    expectUnchanged(
      rig,
      () => rig.pairing.issueCode(LANE_A, 1, clearCheck(SCOPE_A)),
      err('callLinked'),
    );
    expect(rig.pairing.linkOf(CALL_1)).toEqual({ lane: LANE_A, ...SCOPE_A });
  });

  it('[T01] no code is issued on a generation End closed; Reset opens the next generation for codes', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    expectOk(rig.pairing.basketClosed(LANE_A, SCOPE_A), 'basketClosed');
    expectUnchanged(
      rig,
      () => rig.pairing.issueCode(LANE_A, 1, clearCheck(SCOPE_A)),
      err('basketClosed'),
    );

    rig.reset(LANE_A, SCOPE_A2);
    expect(rig.pairing.issueCode(LANE_A, 2, clearCheck(SCOPE_A2))).toEqual(ok(null));
    expect(rig.pairing.laneView(LANE_A)?.state.status).toBe('issued');
  });

  it('[T01] no code is issued while the request book’s check names a settling request, or leaves that out', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    expectUnchanged(
      rig,
      () => rig.pairing.issueCode(LANE_A, 1, heldCheck(SCOPE_A, SETTLING_REQUEST)),
      err('requestSettling'),
    );
    const withoutField = { basketId: SCOPE_A.basketId, generation: 1 } as unknown as CodeIssueCheck;
    expectUnchanged(
      rig,
      () => rig.pairing.issueCode(LANE_A, 1, withoutField),
      err('requestSettling'),
    );
    // Once the request settles, the check is clear and a code is issued.
    expect(rig.pairing.issueCode(LANE_A, 1, clearCheck(SCOPE_A))).toEqual(ok(null));
  });

  it('[T01] no code is issued with a stale, missing or malformed check, or for a stale generation', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    rig.open(LANE_B, SCOPE_B);
    const checks: readonly unknown[] = [
      clearCheck(SCOPE_B),
      clearCheck(basketScope('basket-alpha', 2)),
      clearCheck(SCOPE_A2),
      { generation: 1, settlingRequest: null },
      { basketId: SCOPE_A.basketId, settlingRequest: null },
      undefined,
      null,
      {},
      'check',
      1,
    ];
    for (const check of checks) {
      expectUnchanged(
        rig,
        () => rig.pairing.issueCode(LANE_A, 1, check as CodeIssueCheck),
        err('staleGeneration'),
      );
    }
    expectUnchanged(
      rig,
      () => rig.pairing.issueCode(LANE_A, 2, clearCheck(SCOPE_A)),
      err('staleGeneration'),
    );
  });

  it('[T01] a second code is refused while one is open, and the open code stays', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    const code = rig.issue(LANE_A);
    expectUnchanged(
      rig,
      () => rig.pairing.issueCode(LANE_A, 1, clearCheck(SCOPE_A)),
      err('codeOpen'),
    );
    expect(rig.code(LANE_A)).toBe(code);
  });
});

/** Each way a lane's code becomes void, from a freshly opened lane A. */
const VOIDS: readonly (readonly [PairingVoidReason, (rig: PairingRig) => void])[] = [
  [
    'expired',
    (rig) => {
      rig.issue(LANE_A);
      rig.scheduler.advanceBy(CODE_VALIDITY_MS);
    },
  ],
  [
    'shopperRejected',
    (rig) => {
      rig.issue(LANE_A);
      rig.reserve(LANE_A, CALL_1);
      expectOk(rig.pairing.shopperReject(CALL_1), 'shopperReject');
    },
  ],
  [
    'cashierRejected',
    (rig) => {
      rig.issue(LANE_A);
      rig.reserve(LANE_A, CALL_1);
      const offerId = rig.confirm(CALL_1, LANE_A);
      expectOk(rig.pairing.cashierReject(LANE_A, 1, offerId), 'cashierReject');
    },
  ],
  [
    'notAccepted',
    (rig) => {
      rig.issue(LANE_A);
      rig.reserve(LANE_A, CALL_1);
      rig.confirm(CALL_1, LANE_A);
      rig.scheduler.advanceBy(30_000);
    },
  ],
  [
    'abandoned',
    (rig) => {
      rig.issue(LANE_A);
      rig.reserve(LANE_A, CALL_1);
      expectOk(rig.pairing.callEnded(CALL_1), 'callEnded');
    },
  ],
];

describe('[T01] no code after a void until the cashier asks (EC-PAIR-19)', () => {
  for (const [reason, makeVoid] of VOIDS) {
    it(`[T01] after a void (${reason}) no code is issued automatically; only Issue code gives a new one`, () => {
      const rig = new PairingRig();
      rig.open(LANE_A, SCOPE_A);
      makeVoid(rig);
      const shown = rig.pairing.laneView(LANE_A)?.state;
      expect(shown).toEqual(voidScreen(reason));

      const mark = rig.bus.mark();
      const draws = rig.random.draws();
      rig.scheduler.advanceBy(3_600_000);
      expect(rig.bus.since(mark)).toEqual([]);
      expect(rig.random.draws()).toBe(draws);
      expect(rig.pairing.laneView(LANE_A)?.state).toEqual(shown);

      const code = rig.issue(LANE_A);
      expect(rig.pairing.laneView(LANE_A)?.state).toEqual(
        issuedScreen(code, rig.scheduler.now() + CODE_VALIDITY_MS),
      );
    });
  }
});
