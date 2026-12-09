import { err, ok } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import {
  CALL_1,
  CALL_2,
  CALL_3,
  CODE_VALIDITY_MS,
  LANE_A,
  LANE_B,
  PairingRig,
  SCOPE_A,
  SCOPE_A2,
  SCOPE_B,
  announcementsTo,
  comparable,
  expectOk,
  pairingChanged,
  plainScreen,
  wrongCode,
} from './test-support.js';

describe('[T01] code entry and reservation', () => {
  it('[T01] a matching code reserves the lane for that call only, and the code leaves the screen', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    rig.open(LANE_B, SCOPE_B);
    const code = rig.issue(LANE_A);
    const mark = rig.bus.mark();

    expect(rig.pairing.enterCode(CALL_1, code, null)).toEqual(ok(null));
    expect(rig.bus.since(mark).map(comparable)).toEqual([
      { method: 'publish', draft: pairingChanged(SCOPE_A, 'reserved') },
      { method: 'pairingScreen', lane: LANE_A, generation: 1, screen: plainScreen('reserved') },
    ]);
    expect(rig.pairing.laneView(LANE_A)).toEqual({
      generation: 1,
      state: plainScreen('reserved'),
      offer: null,
    });
    expect(rig.pairing.callPairing(CALL_1)).toEqual({
      callHandle: CALL_1,
      state: 'reserved',
      lane: LANE_A,
      failedAttempts: 0,
    });
    // Nothing is disclosed to the call: no link and no announcement.
    expect(rig.pairing.linkOf(CALL_1)).toBeNull();
    expect(announcementsTo(rig.bus.calls, CALL_1)).toEqual([]);
    expect(rig.pairing.laneView(LANE_B)?.state).toEqual(plainScreen('idle'));
  });

  it('[T01] another call entering a reserved code is refused just as for a wrong code, and the reservation stands (EC-PAIR-16)', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    const code = rig.issue(LANE_A);
    rig.reserve(LANE_A, CALL_1);
    const reserved = rig.pairing.laneView(LANE_A);

    const takenMark = rig.bus.mark();
    const taken = rig.pairing.enterCode(CALL_2, code, null);
    const takenCalls = rig.bus.since(takenMark);
    const wrongMark = rig.bus.mark();
    const wrong = rig.pairing.enterCode(CALL_3, wrongCode(code), null);
    const wrongCalls = rig.bus.since(wrongMark);

    // The two refusals look alike: same reason, nothing delivered, one attempt each.
    expect(taken).toEqual(err('codeNotAccepted'));
    expect(wrong).toEqual(err('codeNotAccepted'));
    expect(takenCalls).toEqual([]);
    expect(wrongCalls).toEqual([]);
    for (const handle of [CALL_2, CALL_3]) {
      expect(rig.pairing.callPairing(handle)).toEqual({
        callHandle: handle,
        state: 'unpaired',
        lane: null,
        failedAttempts: 1,
      });
    }
    expect(rig.pairing.laneView(LANE_A)).toEqual(reserved);
    expect(rig.pairing.callPairing(CALL_1)).toMatchObject({ state: 'reserved', lane: LANE_A });

    // The other call cannot confirm; only the holder completes, and only it is linked.
    expect(rig.pairing.shopperConfirm(CALL_2)).toEqual(err('notReserved'));
    const offerId = rig.confirm(CALL_1, LANE_A);
    expectOk(rig.pairing.cashierAccept(LANE_A, 1, offerId), 'cashierAccept');
    expect(rig.pairing.linkOf(CALL_1)).toEqual({ lane: LANE_A, ...SCOPE_A });
    expect(rig.pairing.linkOf(CALL_2)).toBeNull();
    expect(announcementsTo(rig.bus.calls, CALL_2)).toEqual([]);
  });

  it('[T01] each failed entry uses one of the call’s three attempts; then every entry is attemptsExhausted and checks no code (EC-PAIR-11)', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    const code = rig.issue(LANE_A);
    const failures = [wrongCode(code), '12345', 'abcdef'];
    failures.forEach((entry, index) => {
      expect(rig.pairing.enterCode(CALL_1, entry, null)).toEqual(err('codeNotAccepted'));
      expect(rig.pairing.callPairing(CALL_1).failedAttempts).toBe(index + 1);
    });

    const mark = rig.bus.mark();
    expect(rig.pairing.enterCode(CALL_1, code, null)).toEqual(err('attemptsExhausted'));
    expect(rig.bus.since(mark)).toEqual([]);
    expect(rig.pairing.callPairing(CALL_1)).toEqual({
      callHandle: CALL_1,
      state: 'unpaired',
      lane: null,
      failedAttempts: 3,
    });
    // The code was not checked: it is still open, and another call can use it.
    expect(rig.code(LANE_A)).toBe(code);
    rig.reserve(LANE_A, CALL_2);
    expect(rig.pairing.callPairing(CALL_2)).toMatchObject({ state: 'reserved', lane: LANE_A });
  });

  it('[T01] a call holding a reservation, a confirmation or a link cannot enter another code: callBusy, checking no code', () => {
    const rig = new PairingRig();
    rig.open(LANE_A, SCOPE_A);
    rig.open(LANE_B, SCOPE_B);
    rig.issue(LANE_A);
    const codeB = rig.issue(LANE_B);
    const busy = (): void => {
      const mark = rig.bus.mark();
      expect(rig.pairing.enterCode(CALL_1, codeB, null)).toEqual(err('callBusy'));
      expect(rig.bus.since(mark)).toEqual([]);
      expect(rig.code(LANE_B)).toBe(codeB);
      expect(rig.pairing.callPairing(CALL_1).failedAttempts).toBe(0);
    };

    rig.reserve(LANE_A, CALL_1);
    busy();
    const offerId = rig.confirm(CALL_1, LANE_A);
    busy();
    expectOk(rig.pairing.cashierAccept(LANE_A, 1, offerId), 'cashierAccept');
    busy();
    expect(rig.pairing.linkOf(CALL_1)).toEqual({ lane: LANE_A, ...SCOPE_A });
  });
});

/** Each code that must not be accepted, with how lane A came to it; returns the code. */
const REFUSED_CODES: readonly (readonly [string, (rig: PairingRig) => string])[] = [
  ['wrong (EC-PAIR-07)', (rig) => wrongCode(rig.issue(LANE_A))],
  [
    'expired (EC-PAIR-08)',
    (rig) => {
      const code = rig.issue(LANE_A);
      rig.scheduler.advanceBy(CODE_VALIDITY_MS);
      return code;
    },
  ],
  [
    'consumed (EC-PAIR-09)',
    (rig) => {
      rig.link(LANE_A, CALL_3);
      const consumed = rig.pairing.laneView(LANE_A);
      expect(consumed?.state.status).toBe('linked');
      return lastIssuedCode(rig);
    },
  ],
  [
    'abandoned (EC-PAIR-10)',
    (rig) => {
      const code = rig.issue(LANE_A);
      rig.reserve(LANE_A, CALL_3);
      expectOk(rig.pairing.callEnded(CALL_3), 'callEnded');
      return code;
    },
  ],
  [
    'rejected by the shopper (EC-PAIR-12)',
    (rig) => {
      const code = rig.issue(LANE_A);
      rig.reserve(LANE_A, CALL_3);
      expectOk(rig.pairing.shopperReject(CALL_3), 'shopperReject');
      return code;
    },
  ],
  [
    'from the generation before Reset (EC-PAIR-24)',
    (rig) => {
      const code = rig.issue(LANE_A);
      rig.reset(LANE_A, SCOPE_A2);
      return code;
    },
  ],
];

/** The last code lane A's register was shown. */
function lastIssuedCode(rig: PairingRig): string {
  const shown = rig.bus.calls.flatMap((call) =>
    call.method === 'pairingScreen' && call.screen.kind === 'state' && call.screen.code !== null
      ? [call.screen.code]
      : [],
  );
  const code = shown.at(-1);
  if (code === undefined) throw new Error('Expected a code to have been shown.');
  return code;
}

describe('[T01] codes that link nothing and reveal nothing', () => {
  for (const [name, prepare] of REFUSED_CODES) {
    it(`[T01] a ${name} code is refused as a failed attempt, with nothing delivered`, () => {
      const rig = new PairingRig();
      rig.open(LANE_A, SCOPE_A);
      const code = prepare(rig);
      const view = rig.pairing.laneView(LANE_A);
      const mark = rig.bus.mark();

      expect(rig.pairing.enterCode(CALL_1, code, null)).toEqual(err('codeNotAccepted'));
      expect(rig.bus.since(mark)).toEqual([]);
      expect(rig.pairing.callPairing(CALL_1)).toEqual({
        callHandle: CALL_1,
        state: 'unpaired',
        lane: null,
        failedAttempts: 1,
      });
      expect(rig.pairing.linkOf(CALL_1)).toBeNull();
      expect(rig.pairing.laneView(LANE_A)).toEqual(view);
    });
  }
});
