import {
  BasketIdSchema,
  EventIdSchema,
  PairingChangedEventSchema,
  PairingOfferIdSchema,
  RequestIdSchema,
  ServerPairingOfferSchema,
  ServerPairingStateSchema,
  type BasketId,
  type CallHandle,
  type LaneLabel,
  type LanePairingStatus,
  type PairingOfferId,
  type PairingVoidReason,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  PAIRING_DEADLINES,
  timerKey,
  type Announcement,
  type Effect,
  type PairingTimer,
} from '../effects.js';
import { createIdSource, createSeededRandom } from '../kernel/index.js';
import {
  MAX_PAIRING_ATTEMPTS,
  PAIRING_CODE_VALIDITY_MS,
  createPairingBook,
  reducePairing,
  type CallPairing,
  type LanePairing,
  type PairingAction,
  type PairingBook,
} from './index.js';
import {
  DEFAULT_ACCEPTANCE_WINDOW_MS,
  PairingRig,
  callHandle,
  clearCheck,
  effectsOf,
  expectApplied,
  expectRejected,
  heldCheck,
  laneLabel,
  registerMessageOf,
  scriptedRandom,
  type PairingStep,
} from './test-support.js';

const LANE_A = laneLabel('Lane A');
const LANE_B = laneLabel('Lane B');
const CALL_1 = callHandle('call-one');
const CALL_2 = callHandle('call-two');
const CONFIG = { acceptanceWindowMs: DEFAULT_ACCEPTANCE_WINDOW_MS };
const TEN_MINUTES = 600_000;

function validityTimer(lane: LaneLabel, offerId: PairingOfferId): PairingTimer {
  return { kind: 'pairing', deadline: 'codeValidity', lane, offerId };
}

function acceptanceTimer(lane: LaneLabel, offerId: PairingOfferId): PairingTimer {
  return { kind: 'pairing', deadline: 'acceptance', lane, offerId };
}

function published(
  basketId: BasketId,
  generation: number,
  status: LanePairingStatus,
  voidReason: PairingVoidReason | null = null,
): Effect {
  return {
    type: 'publish',
    event: { kind: 'pairingChanged', basketId, generation, payload: { status, voidReason } },
  };
}

function shown(
  lane: LaneLabel,
  generation: number,
  status: LanePairingStatus,
  fields: { code?: string; codeExpiresAt?: number; voidReason?: PairingVoidReason } = {},
): Effect {
  return {
    type: 'pairingScreen',
    lane,
    generation,
    screen: {
      kind: 'state',
      status,
      code: fields.code ?? null,
      codeExpiresAt: fields.codeExpiresAt ?? null,
      voidReason: fields.voidReason ?? null,
    },
  };
}

function told(call: CallHandle, announcement: Announcement): Effect {
  return { type: 'announce', to: { kind: 'call', callHandle: call }, announcement };
}

function unpaired(call: CallHandle, failedAttempts = 0): CallPairing {
  return { callHandle: call, state: 'unpaired', lane: null, failedAttempts };
}

/** A six-digit code that no lane in the book has open. */
function unusedCode(book: PairingBook): string {
  const open = new Set<string>();
  for (const lane of book.lanes.values()) if (lane.code !== null) open.add(lane.code);
  for (let value = 0; value < 1_000_000; value += 1) {
    const code = String(value).padStart(6, '0');
    if (!open.has(code)) return code;
  }
  throw new Error('Every code is open.');
}

/** An open approved request, as a request book's check names it. */
const SETTLING = RequestIdSchema.parse('req-settling');

/** Issue code carrying whatever request book check a test gives, well formed or not. */
function issueCodeAction(
  lane: LaneLabel,
  generation: number,
  requests: unknown,
): Extract<PairingAction, { type: 'issueCode' }> {
  const action = { type: 'issueCode', lane, generation, requests };
  return action as Extract<PairingAction, { type: 'issueCode' }>;
}

/** Expects a refusal that leaves the book as it was and has no effects. */
function expectRefusedUnchanged(
  rig: PairingRig,
  run: () => PairingStep,
  reason: Parameters<typeof expectRejected>[1],
): void {
  const before = rig.book;
  const step = run();
  expectRejected(step, reason);
  expect(step.state).toBe(before);
  expect(step.effects).toEqual([]);
}

describe('issuing a code', () => {
  it('[T01] issuing shows a six-digit code from the random source, valid for 90 seconds, on its own lane only', () => {
    const rig = new PairingRig({ random: scriptedRandom([4_207]), startMs: 1_000 });
    const opened = rig.open(LANE_A);
    const step = rig.dispatch({
      type: 'issueCode',
      lane: LANE_A,
      generation: 1,
      requests: clearCheck(opened),
    });
    expectApplied(step);
    const lane = rig.lane(LANE_A);
    const offerId = lane.offerId;
    if (offerId === null) throw new Error('No offer ID was minted.');
    expect(PAIRING_CODE_VALIDITY_MS).toBe(90_000);
    expect(lane).toEqual({
      ...opened,
      status: 'issued',
      code: '004207',
      codeExpiresAt: 91_000,
      offerId,
    });
    expect(step.effects).toEqual([
      { type: 'startTimer', timer: validityTimer(LANE_A, offerId), delayMs: 90_000 },
      published(opened.basketId, 1, 'issued'),
      shown(LANE_A, 1, 'issued', { code: '004207', codeExpiresAt: 91_000 }),
    ]);
    expect(rig.runningTimers()).toEqual([timerKey(validityTimer(LANE_A, offerId))]);
  });

  it('[T01] the code comes from ctx.random and the offer ID from ctx.ids', () => {
    const basketId = BasketIdSchema.parse('basket-fixed');
    const offerId = PairingOfferIdSchema.parse('offer-fixed');
    const ids = { ...createIdSource(createSeededRandom(3)), pairingOfferId: () => offerId };
    const ctx = { now: 0, ids, random: scriptedRandom([271_828]) };
    const opened = reducePairing(
      createPairingBook(),
      { type: 'laneOpened', lane: LANE_A, basketId, generation: 1 },
      CONFIG,
      ctx,
    );
    const issued = reducePairing(
      opened.state,
      {
        type: 'issueCode',
        lane: LANE_A,
        generation: 1,
        requests: clearCheck({ basketId, generation: 1 }),
      },
      CONFIG,
      ctx,
    );
    expectApplied(issued);
    expect(issued.state.lanes.get(LANE_A)).toMatchObject({ code: '271828', offerId });
  });

  it('[T01] a code is issued on an idle or a void lane, never while a code is open or a call is linked', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    const issue = (): PairingStep =>
      rig.dispatch({
        type: 'issueCode',
        lane: LANE_A,
        generation: 1,
        requests: clearCheck(rig.lane(LANE_A)),
      });
    const first = rig.issue(LANE_A);
    expectRefusedUnchanged(rig, issue, 'codeOpen');
    expectApplied(rig.enter(CALL_1, first.code));
    expectRefusedUnchanged(rig, issue, 'codeOpen');
    expectApplied(rig.confirm(CALL_1));
    expectRefusedUnchanged(rig, issue, 'codeOpen');
    expectApplied(rig.accept(LANE_A));
    expectRefusedUnchanged(rig, issue, 'callLinked');

    expectApplied(rig.hangUp(CALL_1));
    expect(rig.lane(LANE_A).status).toBe('idle');
    const second = rig.issue(LANE_A);
    expectApplied(rig.enter(CALL_2, second.code));
    expectApplied(rig.shopperReject(CALL_2));
    expect(rig.lane(LANE_A).status).toBe('void');
    const third = rig.issue(LANE_A);
    expect(third.offerId).not.toBe(second.offerId);
    expect(rig.lane(LANE_A)).toMatchObject({
      status: 'issued',
      code: third.code,
      offerId: third.offerId,
      voidReason: null,
    });
  });

  it('[T01] issuing for another generation or an unknown lane is refused and changes nothing', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    // Each check is clear and names lane A's current generation: only the action is wrong.
    const issue = (lane: LaneLabel, generation: number) => (): PairingStep =>
      rig.dispatch({
        type: 'issueCode',
        lane,
        generation,
        requests: clearCheck(rig.lane(LANE_A)),
      });
    for (const generation of [0, 2]) {
      expectRefusedUnchanged(rig, issue(LANE_A, generation), 'staleGeneration');
    }
    expectRefusedUnchanged(rig, issue(LANE_B, 1), 'unknownLane');
    expectApplied(rig.reset(LANE_A));
    expectRefusedUnchanged(rig, issue(LANE_A, 1), 'staleGeneration');
  });

  it('[T01] open codes of every lane differ, also with a random source that repeats one value', () => {
    const rig = new PairingRig({ random: scriptedRandom([314_159]) });
    const labels = ['Lane A', 'Lane B', 'Lane C', 'Lane D', 'Lane E'].map(laneLabel);
    for (const label of labels) rig.open(label);
    const first = rig.pending(LANE_A, CALL_1);
    expect(first.code).toBe('314159');
    const codes = [first.code, ...labels.slice(1).map((label) => rig.issue(label).code)];
    expect(new Set(codes).size).toBe(labels.length);
    expect(codes.every((code) => /^[0-9]{6}$/.test(code))).toBe(true);
  });

  it('[T01] no void issues a new code by itself', () => {
    const routes: { reason: PairingVoidReason; run: (rig: PairingRig) => void }[] = [
      {
        reason: 'expired',
        run: (rig) => {
          rig.issue(LANE_A);
          rig.advanceBy(90_000);
        },
      },
      {
        reason: 'shopperRejected',
        run: (rig) => {
          rig.reserve(LANE_A, CALL_1);
          expectApplied(rig.shopperReject(CALL_1));
        },
      },
      {
        reason: 'cashierRejected',
        run: (rig) => {
          rig.pending(LANE_A, CALL_1);
          expectApplied(rig.cashierReject(LANE_A));
        },
      },
      {
        reason: 'notAccepted',
        run: (rig) => {
          rig.pending(LANE_A, CALL_1);
          rig.advanceBy(30_000);
        },
      },
      {
        reason: 'abandoned',
        run: (rig) => {
          rig.reserve(LANE_A, CALL_1);
          expectApplied(rig.hangUp(CALL_1));
        },
      },
    ];
    for (const route of routes) {
      const rig = new PairingRig();
      rig.open(LANE_A);
      route.run(rig);
      const voided = rig.lane(LANE_A);
      expect(voided).toMatchObject({ status: 'void', voidReason: route.reason, code: null });
      expect(rig.runningTimers()).toEqual([]);
      const mark = rig.steps.length;
      rig.advanceBy(TEN_MINUTES);
      expect(rig.steps.length).toBe(mark);
      expect(rig.lane(LANE_A)).toBe(voided);
    }

    const rig = new PairingRig();
    rig.open(LANE_A);
    rig.pending(LANE_A, CALL_1);
    expectApplied(rig.reset(LANE_A));
    expect(rig.lane(LANE_A)).toMatchObject({ generation: 2, status: 'idle', code: null });
    expect(rig.runningTimers()).toEqual([]);
    rig.advanceBy(TEN_MINUTES);
    expect(rig.lane(LANE_A).status).toBe('idle');
  });

  it('[T14] Issue code while the request book holds an approved request whose call ended is refused with requestSettling and changes nothing, also later; with a clear check it is issued', () => {
    const rig = new PairingRig();
    const opened = rig.open(LANE_A);
    const issueWith = (requests: unknown) => (): PairingStep =>
      rig.dispatch(issueCodeAction(LANE_A, 1, requests));
    expectRefusedUnchanged(rig, issueWith(heldCheck(opened, SETTLING)), 'requestSettling');
    rig.advanceBy(TEN_MINUTES);
    expectRefusedUnchanged(rig, issueWith(heldCheck(opened, SETTLING)), 'requestSettling');
    // A check for this generation whose settling request is anything but null is held too.
    for (const settlingRequest of [undefined, '', 0, false]) {
      expectRefusedUnchanged(
        rig,
        issueWith({ basketId: opened.basketId, generation: 1, settlingRequest }),
        'requestSettling',
      );
    }
    expectRefusedUnchanged(
      rig,
      issueWith({ basketId: opened.basketId, generation: 1 }),
      'requestSettling',
    );
    expect(rig.lane(LANE_A)).toBe(opened);

    // The request settled: the book's check is clear, and the code is issued.
    expectApplied(rig.dispatch(issueCodeAction(LANE_A, 1, clearCheck(opened))));
    expect(rig.lane(LANE_A)).toMatchObject({ status: 'issued', generation: 1 });
  });

  it('[T14] Issue code with a request book check for another basket or generation, or a missing or malformed one, is refused with staleGeneration and changes nothing', () => {
    const rig = new PairingRig();
    const opened = rig.open(LANE_A);
    const otherBasket = BasketIdSchema.parse('basket-other');
    const checks: unknown[] = [
      clearCheck({ basketId: otherBasket, generation: 1 }),
      clearCheck({ basketId: opened.basketId, generation: 0 }),
      clearCheck({ basketId: opened.basketId, generation: 2 }),
      heldCheck({ basketId: otherBasket, generation: 1 }, SETTLING),
      undefined,
      null,
      'clear',
      {},
      { basketId: opened.basketId, settlingRequest: null },
      { generation: 1, settlingRequest: null },
      { basketId: opened.basketId, generation: '1', settlingRequest: null },
    ];
    for (const requests of checks) {
      expectRefusedUnchanged(
        rig,
        () => rig.dispatch(issueCodeAction(LANE_A, 1, requests)),
        'staleGeneration',
      );
    }
    const missing = { type: 'issueCode', lane: LANE_A, generation: 1 };
    expectRefusedUnchanged(
      rig,
      () => rig.dispatch(missing as unknown as PairingAction),
      'staleGeneration',
    );

    // After Reset the old generation's check is stale, and the new generation's is accepted.
    expectApplied(rig.reset(LANE_A));
    expectRefusedUnchanged(
      rig,
      () => rig.dispatch(issueCodeAction(LANE_A, 2, clearCheck(opened))),
      'staleGeneration',
    );
    expectApplied(rig.dispatch(issueCodeAction(LANE_A, 2, clearCheck(rig.lane(LANE_A)))));
  });

  it('[T14] Issue code checks basketClosed, then the request book’s check, then callLinked, then requestSettling, then codeOpen', () => {
    const closed = new PairingRig();
    const closedLane = closed.open(LANE_A);
    expectApplied(closed.closeBasket(LANE_A));
    const staleFor = (lane: LanePairing): unknown =>
      clearCheck({ basketId: lane.basketId, generation: lane.generation + 1 });
    for (const requests of [heldCheck(closedLane, SETTLING), staleFor(closedLane)]) {
      expectRefusedUnchanged(
        closed,
        () => closed.dispatch(issueCodeAction(LANE_A, 1, requests)),
        'basketClosed',
      );
    }

    // With a call linked, a check for another generation is still stale, and a held one is
    // refused for the link: the request is the linked call's own.
    const linked = new PairingRig();
    const linkedLane = linked.open(LANE_A);
    linked.link(LANE_A, CALL_1);
    expectRefusedUnchanged(
      linked,
      () => linked.dispatch(issueCodeAction(LANE_A, 1, staleFor(linkedLane))),
      'staleGeneration',
    );
    for (const requests of [heldCheck(linkedLane, SETTLING), clearCheck(linkedLane)]) {
      expectRefusedUnchanged(
        linked,
        () => linked.dispatch(issueCodeAction(LANE_A, 1, requests)),
        'callLinked',
      );
    }

    for (const held of ['issued', 'reserved', 'confirmed'] as const) {
      const open = new PairingRig();
      const openLane = open.open(LANE_A);
      if (held === 'issued') open.issue(LANE_A);
      if (held === 'reserved') open.reserve(LANE_A, CALL_1);
      if (held === 'confirmed') open.pending(LANE_A, CALL_1);
      expectRefusedUnchanged(
        open,
        () => open.dispatch(issueCodeAction(LANE_A, 1, heldCheck(openLane, SETTLING))),
        'requestSettling',
      );
      expectRefusedUnchanged(
        open,
        () => open.dispatch(issueCodeAction(LANE_A, 1, clearCheck(openLane))),
        'codeOpen',
      );
    }

    // The lane and the action's generation are checked before the request book's check.
    expectRefusedUnchanged(
      linked,
      () => linked.dispatch(issueCodeAction(LANE_B, 1, heldCheck(linkedLane, SETTLING))),
      'unknownLane',
    );
    expectRefusedUnchanged(
      linked,
      () => linked.dispatch(issueCodeAction(LANE_A, 2, heldCheck(linkedLane, SETTLING))),
      'staleGeneration',
    );
  });
});

describe('entering a code', () => {
  it('[T01] a matching issued code reserves the lane for that call only, and the call learns only the lane', () => {
    const rig = new PairingRig({ startMs: 5_000 });
    const opened = rig.open(LANE_A);
    const issued = rig.issue(LANE_A);
    rig.advanceBy(10_000);
    const step = rig.enter(CALL_1, issued.code);
    expectApplied(step);
    expect(rig.lane(LANE_A)).toEqual({
      ...opened,
      status: 'reserved',
      code: issued.code,
      codeExpiresAt: 95_000,
      offerId: issued.offerId,
      call: CALL_1,
    });
    expect(step.effects).toEqual([
      published(opened.basketId, 1, 'reserved'),
      shown(LANE_A, 1, 'reserved'),
    ]);
    expect(rig.call(CALL_1)).toEqual({
      callHandle: CALL_1,
      state: 'reserved',
      lane: LANE_A,
      failedAttempts: 0,
    });
    expect(rig.call(CALL_2)).toEqual(unpaired(CALL_2));
    expect(rig.runningTimers()).toEqual([timerKey(validityTimer(LANE_A, issued.offerId))]);
  });

  it('[T01] every entry that reserves nothing gets the same refusal, reveals nothing and uses one attempt', () => {
    const cases: { name: string; setUp: (rig: PairingRig) => { code: string; at?: number } }[] = [
      { name: 'wrong', setUp: (rig) => ({ code: unusedCode(rig.book) }) },
      {
        name: 'expired',
        setUp: (rig) => {
          const { code } = rig.issue(LANE_A);
          rig.advanceBy(90_000);
          return { code };
        },
      },
      {
        name: 'expired, deadline not yet delivered',
        setUp: (rig) => {
          const { code } = rig.issue(LANE_A);
          rig.advanceBy(89_999);
          return { code, at: 90_000 };
        },
      },
      { name: 'consumed', setUp: (rig) => ({ code: rig.link(LANE_A, CALL_2).code }) },
      {
        name: 'void',
        setUp: (rig) => {
          const { code } = rig.reserve(LANE_A, CALL_2);
          expectApplied(rig.shopperReject(CALL_2));
          return { code };
        },
      },
      {
        name: 'abandoned',
        setUp: (rig) => {
          const { code } = rig.pending(LANE_A, CALL_2);
          expectApplied(rig.hangUp(CALL_2));
          return { code };
        },
      },
      {
        name: 'reserved by another call',
        setUp: (rig) => ({ code: rig.reserve(LANE_A, CALL_2).code }),
      },
      {
        name: 'confirmed by another call',
        setUp: (rig) => ({ code: rig.pending(LANE_A, CALL_2).code }),
      },
      {
        name: 'from an old generation',
        setUp: (rig) => {
          const { code } = rig.issue(LANE_A);
          expectApplied(rig.reset(LANE_A));
          return { code };
        },
      },
      {
        name: 'from a closed lane',
        setUp: (rig) => {
          const { code } = rig.issue(LANE_A);
          expectApplied(rig.close(LANE_A));
          return { code };
        },
      },
      { name: 'five digits', setUp: (rig) => ({ code: rig.issue(LANE_A).code.slice(0, 5) }) },
      { name: 'seven digits', setUp: (rig) => ({ code: `${rig.issue(LANE_A).code}0` }) },
      { name: 'not digits', setUp: (rig) => ({ code: `${rig.issue(LANE_A).code.slice(0, 5)}#` }) },
      { name: 'empty', setUp: () => ({ code: '' }) },
    ];
    const seen = new Set<string>();
    for (const entry of cases) {
      const rig = new PairingRig();
      rig.open(LANE_A);
      rig.open(LANE_B);
      rig.issue(LANE_B);
      const { code, at } = entry.setUp(rig);
      const before = rig.book;
      const step = rig.enter(CALL_1, code, at);
      expectRejected(step, 'codeNotAccepted');
      expect(step.effects, entry.name).toEqual([]);
      expect(step.state.lanes.size, entry.name).toBe(before.lanes.size);
      for (const [label, lane] of before.lanes) expect(step.state.lanes.get(label)).toBe(lane);
      expect(rig.call(CALL_1), entry.name).toEqual(unpaired(CALL_1, 1));
      seen.add(
        JSON.stringify({
          outcome: step.outcome,
          reason: step.reason,
          effects: step.effects,
          call: rig.call(CALL_1),
        }),
      );
    }
    expect(seen.size).toBe(1);
  });

  it('[T01] after the third failed entry every entry is attemptsExhausted and changes nothing', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    const issued = rig.issue(LANE_A);
    const wrong = unusedCode(rig.book);
    expect(MAX_PAIRING_ATTEMPTS).toBe(3);
    for (let attempt = 1; attempt <= MAX_PAIRING_ATTEMPTS; attempt += 1) {
      expectRejected(rig.enter(CALL_1, wrong), 'codeNotAccepted');
      expect(rig.call(CALL_1).failedAttempts).toBe(attempt);
    }
    for (const entry of [issued.code, wrong, '12']) {
      expectRefusedUnchanged(rig, () => rig.enter(CALL_1, entry), 'attemptsExhausted');
    }
    expect(rig.lane(LANE_A).status).toBe('issued');
    expect(rig.call(CALL_1)).toEqual(unpaired(CALL_1, 3));
    expectApplied(rig.enter(CALL_2, issued.code));
  });

  it('[T01] an exhausted or busy call is answered without any code being looked up', () => {
    const unreadable = (calls: CallPairing[]): PairingBook => ({
      lanes: new Proxy(new Map<LaneLabel, LanePairing>(), {
        get(): never {
          throw new Error('A lane was read.');
        },
      }),
      calls: new Map(calls.map((call) => [call.callHandle, call])),
    });
    const ctx = {
      now: 0,
      ids: createIdSource(createSeededRandom(1)),
      random: createSeededRandom(2),
    };
    const entry = { type: 'enterCode', callHandle: CALL_1, code: '123456' } as const;

    const exhausted = unreadable([unpaired(CALL_1, MAX_PAIRING_ATTEMPTS)]);
    const step = reducePairing(exhausted, entry, CONFIG, ctx);
    expectRejected(step, 'attemptsExhausted');
    expect(step.state).toBe(exhausted);
    expect(step.effects).toEqual([]);

    for (const state of ['reserved', 'confirmed', 'linked'] as const) {
      const busy = unreadable([{ callHandle: CALL_1, state, lane: LANE_A, failedAttempts: 1 }]);
      const busyStep = reducePairing(busy, entry, CONFIG, ctx);
      expectRejected(busyStep, 'callBusy');
      expect(busyStep.state).toBe(busy);
      expect(busyStep.effects).toEqual([]);
    }
  });

  it('[T01] an entry from a call holding a reservation, a confirmation or a link is callBusy and uses no attempt', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    rig.open(LANE_B);
    const own = rig.reserve(LANE_A, CALL_1);
    const other = rig.issue(LANE_B);
    const tryEntries = (state: CallPairing['state']): void => {
      for (const entry of [other.code, own.code, unusedCode(rig.book), 'x']) {
        expectRefusedUnchanged(rig, () => rig.enter(CALL_1, entry), 'callBusy');
      }
      expect(rig.call(CALL_1)).toEqual({
        callHandle: CALL_1,
        state,
        lane: LANE_A,
        failedAttempts: 0,
      });
      expect(rig.lane(LANE_B).status).toBe('issued');
    };
    tryEntries('reserved');
    expectApplied(rig.confirm(CALL_1));
    tryEntries('confirmed');
    expectApplied(rig.accept(LANE_A));
    tryEntries('linked');
  });

  it('[T01] pressing 2 at the readback is not an attempt, and a reservation keeps the attempts already used', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    const wrong = unusedCode(rig.book);
    expectRejected(rig.enter(CALL_1, wrong), 'codeNotAccepted');
    expectRejected(rig.enter(CALL_1, wrong), 'codeNotAccepted');
    const issued = rig.issue(LANE_A);
    expectApplied(rig.enter(CALL_1, issued.code));
    expect(rig.call(CALL_1).failedAttempts).toBe(2);
    expectApplied(rig.shopperReject(CALL_1));
    expect(rig.call(CALL_1)).toEqual(unpaired(CALL_1, 2));
    expectRejected(rig.enter(CALL_1, issued.code), 'codeNotAccepted');
    expect(rig.call(CALL_1).failedAttempts).toBe(3);
    const next = rig.issue(LANE_A);
    expectRejected(rig.enter(CALL_1, next.code), 'attemptsExhausted');
  });
});

describe('dual confirmation', () => {
  it('[T01] the shopper’s 1 confirms the lane and offers the caller to the cashier for the configured window', () => {
    const rig = new PairingRig({ startMs: 1_000 });
    const opened = rig.open(LANE_A);
    const issued = rig.reserve(LANE_A, CALL_1);
    rig.advanceBy(4_000);
    const step = rig.confirm(CALL_1);
    expectApplied(step);
    expect(step.effects).toEqual([
      { type: 'cancelTimer', timer: validityTimer(LANE_A, issued.offerId) },
      { type: 'startTimer', timer: acceptanceTimer(LANE_A, issued.offerId), delayMs: 30_000 },
      published(opened.basketId, 1, 'confirmed'),
      shown(LANE_A, 1, 'confirmed'),
      {
        type: 'pairingScreen',
        lane: LANE_A,
        generation: 1,
        screen: { kind: 'offer', offerId: issued.offerId, expiresAt: 35_000 },
      },
    ]);
    expect(rig.lane(LANE_A)).toEqual({
      ...opened,
      status: 'confirmed',
      code: issued.code,
      offerId: issued.offerId,
      offerExpiresAt: 35_000,
      call: CALL_1,
    });
    expect(rig.call(CALL_1)).toEqual({
      callHandle: CALL_1,
      state: 'confirmed',
      lane: LANE_A,
      failedAttempts: 0,
    });
    expect(rig.runningTimers()).toEqual([timerKey(acceptanceTimer(LANE_A, issued.offerId))]);
  });

  it('[T01] the cashier’s accept of the current offer links the call and the lane in the same step', () => {
    const rig = new PairingRig();
    const opened = rig.open(LANE_A);
    const issued = rig.pending(LANE_A, CALL_1);
    rig.advanceBy(10_000);
    const step = rig.accept(LANE_A);
    expectApplied(step);
    expect(step.effects).toEqual([
      { type: 'cancelTimer', timer: acceptanceTimer(LANE_A, issued.offerId) },
      {
        type: 'link',
        callHandle: CALL_1,
        link: { lane: LANE_A, basketId: opened.basketId, generation: 1 },
      },
      published(opened.basketId, 1, 'linked'),
      shown(LANE_A, 1, 'linked'),
      told(CALL_1, { kind: 'pairingLinked' }),
    ]);
    expect(rig.lane(LANE_A)).toEqual({ ...opened, status: 'linked', call: CALL_1 });
    expect(rig.call(CALL_1)).toEqual({
      callHandle: CALL_1,
      state: 'linked',
      lane: LANE_A,
      failedAttempts: 0,
    });
    expect(rig.runningTimers()).toEqual([]);
  });

  it('[T01] nothing links the call and nothing is announced to it before the cashier accepts', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    rig.pending(LANE_A, CALL_1);
    rig.advanceBy(29_999);
    const early = rig.effectsFrom(0).filter((e) => e.type === 'link' || e.type === 'announce');
    expect(early).toEqual([]);
    expect(rig.call(CALL_1).state).toBe('confirmed');
    const mark = rig.steps.length;
    expectApplied(rig.accept(LANE_A));
    expect(rig.effectsFrom(mark).filter((e) => e.type === 'link')).toHaveLength(1);
  });

  it('[F01] a second 1 from the shopper is ignored', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    rig.pending(LANE_A, CALL_1);
    const before = rig.book;
    const step = rig.confirm(CALL_1);
    expect(step.outcome).toBe('ignored');
    expect(step.state).toBe(before);
  });

  it('[T01] the shopper’s 2 voids the code (shopperRejected), before or after confirming', () => {
    for (const confirmed of [false, true]) {
      const rig = new PairingRig();
      const opened = rig.open(LANE_A);
      const issued = confirmed ? rig.pending(LANE_A, CALL_1) : rig.reserve(LANE_A, CALL_1);
      const step = rig.shopperReject(CALL_1);
      expectApplied(step);
      expect(step.effects).toEqual([
        {
          type: 'cancelTimer',
          timer: confirmed
            ? acceptanceTimer(LANE_A, issued.offerId)
            : validityTimer(LANE_A, issued.offerId),
        },
        published(opened.basketId, 1, 'void', 'shopperRejected'),
        shown(LANE_A, 1, 'void', { voidReason: 'shopperRejected' }),
        ...(confirmed ? [told(CALL_1, { kind: 'pairingNotCompleted' })] : []),
      ]);
      expect(rig.lane(LANE_A)).toEqual({
        ...opened,
        status: 'void',
        voidReason: 'shopperRejected',
      });
      expect(rig.call(CALL_1)).toEqual(unpaired(CALL_1));
      expect(rig.runningTimers()).toEqual([]);
    }
  });

  it('[T01] the cashier’s reject voids the code (cashierRejected) and tells the call pairing did not complete', () => {
    const rig = new PairingRig();
    const opened = rig.open(LANE_A);
    const issued = rig.pending(LANE_A, CALL_1);
    const step = rig.cashierReject(LANE_A);
    expectApplied(step);
    expect(step.effects).toEqual([
      { type: 'cancelTimer', timer: acceptanceTimer(LANE_A, issued.offerId) },
      published(opened.basketId, 1, 'void', 'cashierRejected'),
      shown(LANE_A, 1, 'void', { voidReason: 'cashierRejected' }),
      told(CALL_1, { kind: 'pairingNotCompleted' }),
    ]);
    expect(rig.lane(LANE_A)).toEqual({ ...opened, status: 'void', voidReason: 'cashierRejected' });
    expect(rig.call(CALL_1)).toEqual(unpaired(CALL_1));
  });

  it('[T01] without the cashier’s accept the acceptance deadline voids the code (notAccepted) and tells the call', () => {
    const rig = new PairingRig();
    const opened = rig.open(LANE_A);
    const issued = rig.pending(LANE_A, CALL_1);
    const mark = rig.steps.length;
    rig.advanceBy(30_000);
    const fired = rig.stepsFrom(mark);
    expect(fired.map((record) => record.action)).toEqual([
      { type: 'deadline', timer: acceptanceTimer(LANE_A, issued.offerId) },
    ]);
    const [deadlineStep] = fired;
    expect(deadlineStep && effectsOf(deadlineStep.step)).toEqual([
      published(opened.basketId, 1, 'void', 'notAccepted'),
      shown(LANE_A, 1, 'void', { voidReason: 'notAccepted' }),
      told(CALL_1, { kind: 'pairingNotCompleted' }),
    ]);
    expect(rig.lane(LANE_A)).toEqual({ ...opened, status: 'void', voidReason: 'notAccepted' });
    expect(rig.call(CALL_1)).toEqual(unpaired(CALL_1));
    expectRefusedUnchanged(
      rig,
      () => rig.accept(LANE_A, { offerId: issued.offerId, generation: 1 }),
      'staleOffer',
    );
  });

  it('[T01] the validity deadline voids an issued or a reserved code (expired) and tells no one', () => {
    for (const reserved of [false, true]) {
      const rig = new PairingRig();
      const opened = rig.open(LANE_A);
      const issued = reserved ? rig.reserve(LANE_A, CALL_1) : rig.issue(LANE_A);
      const mark = rig.steps.length;
      rig.advanceBy(90_000);
      const fired = rig.stepsFrom(mark);
      expect(fired.map((record) => record.action)).toEqual([
        { type: 'deadline', timer: validityTimer(LANE_A, issued.offerId) },
      ]);
      const [deadlineStep] = fired;
      expect(deadlineStep && effectsOf(deadlineStep.step)).toEqual([
        published(opened.basketId, 1, 'void', 'expired'),
        shown(LANE_A, 1, 'void', { voidReason: 'expired' }),
      ]);
      expect(rig.lane(LANE_A)).toEqual({ ...opened, status: 'void', voidReason: 'expired' });
      expect(rig.call(CALL_1)).toEqual(unpaired(CALL_1));
    }
  });

  it('[T01] once the shopper has confirmed, every way the pairing ends without a link tells the call', () => {
    const routes: { name: string; run: (rig: PairingRig) => void }[] = [
      { name: 'shopper rejects', run: (rig) => void rig.shopperReject(CALL_1) },
      { name: 'cashier rejects', run: (rig) => void rig.cashierReject(LANE_A) },
      { name: 'no acceptance', run: (rig) => rig.advanceBy(30_000) },
      { name: 'accept too late', run: (rig) => void rig.accept(LANE_A, {}, rig.now() + 30_000) },
      { name: 'lane reset', run: (rig) => void rig.reset(LANE_A) },
      { name: 'lane closed', run: (rig) => void rig.close(LANE_A) },
      { name: 'basket closed by End', run: (rig) => void rig.closeBasket(LANE_A) },
    ];
    for (const route of routes) {
      const rig = new PairingRig();
      rig.open(LANE_A);
      rig.pending(LANE_A, CALL_1);
      const mark = rig.steps.length;
      route.run(rig);
      const effects = rig.effectsFrom(mark);
      expect(
        effects.filter((e) => e.type === 'announce'),
        route.name,
      ).toEqual([told(CALL_1, { kind: 'pairingNotCompleted' })]);
      expect(
        effects.filter((e) => e.type === 'link'),
        route.name,
      ).toEqual([]);
      expect(rig.call(CALL_1), route.name).toEqual(unpaired(CALL_1));
    }
  });

  it('[T01] the cashier’s accept or reject naming another offer or generation is refused and changes nothing', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    rig.open(LANE_B);
    const own = rig.pending(LANE_A, CALL_1);
    const other = rig.issue(LANE_B);
    const madeUp = PairingOfferIdSchema.parse('offer-madeup');
    const wrongOffers = [
      { offerId: other.offerId, generation: 1, reason: 'staleOffer' },
      { offerId: madeUp, generation: 1, reason: 'staleOffer' },
      { offerId: own.offerId, generation: 2, reason: 'staleGeneration' },
      { offerId: own.offerId, generation: 0, reason: 'staleGeneration' },
    ] as const;
    for (const type of ['cashierAccept', 'cashierReject'] as const) {
      for (const { offerId, generation, reason } of wrongOffers) {
        expectRefusedUnchanged(
          rig,
          () => rig.dispatch({ type, lane: LANE_A, generation, offerId }),
          reason,
        );
      }
      expectRefusedUnchanged(
        rig,
        () =>
          rig.dispatch({ type, lane: laneLabel('Lane Z'), generation: 1, offerId: own.offerId }),
        'unknownLane',
      );
    }
    expect(rig.lane(LANE_A).status).toBe('confirmed');

    expectApplied(rig.cashierReject(LANE_A));
    rig.pending(LANE_A, CALL_2);
    expectRefusedUnchanged(
      rig,
      () => rig.accept(LANE_A, { offerId: own.offerId, generation: 1 }),
      'staleOffer',
    );
    expect(rig.lane(LANE_A)).toMatchObject({ status: 'confirmed', call: CALL_2 });
  });

  it('[F01] confirming, rejecting and deciding out of turn are refused and change nothing', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    expectRefusedUnchanged(rig, () => rig.confirm(CALL_1), 'notReserved');
    expectRefusedUnchanged(rig, () => rig.shopperReject(CALL_1), 'notReserved');
    const issued = rig.issue(LANE_A);
    expectRefusedUnchanged(rig, () => rig.accept(LANE_A), 'notConfirmed');
    expectRefusedUnchanged(rig, () => rig.cashierReject(LANE_A), 'notConfirmed');
    expectApplied(rig.enter(CALL_1, issued.code));
    expectRefusedUnchanged(rig, () => rig.accept(LANE_A), 'notConfirmed');
    expectRefusedUnchanged(rig, () => rig.cashierReject(LANE_A), 'notConfirmed');
    expectRefusedUnchanged(rig, () => rig.confirm(CALL_2), 'notReserved');
    expectApplied(rig.confirm(CALL_1));
    expectApplied(rig.accept(LANE_A));
    expectRefusedUnchanged(rig, () => rig.confirm(CALL_1), 'notReserved');
    expectRefusedUnchanged(rig, () => rig.shopperReject(CALL_1), 'notReserved');
    expectRefusedUnchanged(
      rig,
      () => rig.accept(LANE_A, { offerId: issued.offerId, generation: 1 }),
      'staleOffer',
    );
  });
});

describe('hanging up', () => {
  it('[T01] a call that hangs up holding a reservation or a confirmation abandons the code, and nothing is reissued', () => {
    for (const confirmed of [false, true]) {
      const rig = new PairingRig();
      const opened = rig.open(LANE_A);
      const issued = confirmed ? rig.pending(LANE_A, CALL_1) : rig.reserve(LANE_A, CALL_1);
      const step = rig.hangUp(CALL_1);
      expectApplied(step);
      expect(step.effects).toEqual([
        {
          type: 'cancelTimer',
          timer: confirmed
            ? acceptanceTimer(LANE_A, issued.offerId)
            : validityTimer(LANE_A, issued.offerId),
        },
        published(opened.basketId, 1, 'void', 'abandoned'),
        shown(LANE_A, 1, 'void', { voidReason: 'abandoned' }),
      ]);
      expect(rig.lane(LANE_A)).toEqual({ ...opened, status: 'void', voidReason: 'abandoned' });
      expect(rig.book.calls.has(CALL_1)).toBe(false);
      expect(rig.runningTimers()).toEqual([]);
      rig.advanceBy(TEN_MINUTES);
      expect(rig.lane(LANE_A).status).toBe('void');
      expectRejected(rig.enter(CALL_2, issued.code), 'codeNotAccepted');
    }
  });

  it('[T01] a linked call that hangs up loses its link and the lane returns to idle', () => {
    const rig = new PairingRig();
    const opened = rig.open(LANE_A);
    rig.link(LANE_A, CALL_1);
    const step = rig.hangUp(CALL_1);
    expectApplied(step);
    expect(step.effects).toEqual([
      { type: 'link', callHandle: CALL_1, link: null },
      published(opened.basketId, 1, 'idle'),
      shown(LANE_A, 1, 'idle'),
    ]);
    expect(rig.lane(LANE_A)).toEqual(opened);
    expect(rig.book.calls.has(CALL_1)).toBe(false);
    rig.issue(LANE_A);
  });

  it('[F01] an unpaired call that hangs up is forgotten, and an unknown call’s hang-up is ignored', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    expectRejected(rig.enter(CALL_1, '000000'), 'codeNotAccepted');
    const step = rig.hangUp(CALL_1);
    expectApplied(step);
    expect(step.effects).toEqual([]);
    expect(rig.book.calls.has(CALL_1)).toBe(false);
    const before = rig.book;
    const unknown = rig.hangUp(CALL_2);
    expect(unknown.outcome).toBe('ignored');
    expect(unknown.state).toBe(before);
  });
});

describe('reset and close', () => {
  it('[T01] reset voids an open code of the old generation and starts the new generation idle', () => {
    for (const held of ['issued', 'reserved', 'confirmed'] as const) {
      const rig = new PairingRig();
      const opened = rig.open(LANE_A);
      const issued =
        held === 'issued'
          ? rig.issue(LANE_A)
          : held === 'reserved'
            ? rig.reserve(LANE_A, CALL_1)
            : rig.pending(LANE_A, CALL_1);
      const step = rig.reset(LANE_A);
      expectApplied(step);
      const fresh = rig.lane(LANE_A);
      expect(fresh).toEqual({ ...opened, basketId: fresh.basketId, generation: 2 });
      expect(fresh.basketId).not.toBe(opened.basketId);
      expect(step.effects, held).toEqual([
        {
          type: 'cancelTimer',
          timer:
            held === 'confirmed'
              ? acceptanceTimer(LANE_A, issued.offerId)
              : validityTimer(LANE_A, issued.offerId),
        },
        published(opened.basketId, 1, 'void', 'laneReset'),
        shown(LANE_A, 1, 'void', { voidReason: 'laneReset' }),
        ...(held === 'confirmed' ? [told(CALL_1, { kind: 'pairingNotCompleted' })] : []),
        published(fresh.basketId, 2, 'idle'),
        shown(LANE_A, 2, 'idle'),
      ]);
      expect(rig.call(CALL_1)).toEqual(unpaired(CALL_1));
      expect(rig.runningTimers()).toEqual([]);
    }
  });

  it('[T01] reset of a linked lane removes the link and tells the call nothing: the lane’s Reset step is its one announcement', () => {
    const rig = new PairingRig();
    const opened = rig.open(LANE_A);
    rig.link(LANE_A, CALL_1);
    const step = rig.reset(LANE_A);
    expectApplied(step);
    const fresh = rig.lane(LANE_A);
    expect(step.effects).toEqual([
      { type: 'link', callHandle: CALL_1, link: null },
      published(opened.basketId, 1, 'void', 'laneReset'),
      shown(LANE_A, 1, 'void', { voidReason: 'laneReset' }),
      published(fresh.basketId, 2, 'idle'),
      shown(LANE_A, 2, 'idle'),
    ]);
    expect(step.effects.filter((effect) => effect.type === 'announce')).toEqual([]);
    expect(rig.call(CALL_1)).toEqual(unpaired(CALL_1));
    expect(fresh).toMatchObject({ generation: 2, status: 'idle', call: null, basketClosed: false });
  });

  it('[T01] after reset every code, cashier action and deadline of the old generation fails and changes nothing', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    const old = rig.pending(LANE_A, CALL_1);
    expectApplied(rig.reset(LANE_A));
    expect(rig.runningTimers()).toEqual([]);
    for (const type of ['cashierAccept', 'cashierReject'] as const) {
      expectRefusedUnchanged(
        rig,
        () => rig.dispatch({ type, lane: LANE_A, generation: 1, offerId: old.offerId }),
        'staleGeneration',
      );
    }
    expectRefusedUnchanged(
      rig,
      () =>
        rig.dispatch({
          type: 'issueCode',
          lane: LANE_A,
          generation: 1,
          requests: clearCheck(rig.lane(LANE_A)),
        }),
      'staleGeneration',
    );
    const oldDeadlines = PAIRING_DEADLINES.map((deadline) => ({
      type: 'deadline' as const,
      timer: { kind: 'pairing' as const, deadline, lane: LANE_A, offerId: old.offerId },
    }));
    for (const action of oldDeadlines) {
      const before = rig.book;
      const step = rig.dispatch(action);
      expect(step.outcome).toBe('ignored');
      expect(step.state).toBe(before);
    }
    expectRefusedUnchanged(rig, () => rig.confirm(CALL_1), 'notReserved');
    expectRefusedUnchanged(rig, () => rig.shopperReject(CALL_1), 'notReserved');
    const lanesBefore = rig.book.lanes;
    expectRejected(rig.enter(CALL_2, old.code), 'codeNotAccepted');
    expect(rig.book.lanes.get(LANE_A)).toBe(lanesBefore.get(LANE_A));

    const fresh = rig.issue(LANE_A);
    expect(fresh.generation).toBe(2);
    expectRefusedUnchanged(
      rig,
      () => rig.accept(LANE_A, { offerId: old.offerId, generation: 2 }),
      'staleOffer',
    );
    for (const action of oldDeadlines) expect(rig.dispatch(action).outcome).toBe('ignored');
    expect(rig.lane(LANE_A)).toMatchObject({ status: 'issued', offerId: fresh.offerId });
  });

  it('[T01] closing a lane voids what its generation held, as a reset does, and forgets the lane', () => {
    const rig = new PairingRig();
    const opened = rig.open(LANE_A);
    const linked = rig.link(LANE_A, CALL_1);
    const step = rig.close(LANE_A);
    expectApplied(step);
    expect(step.effects).toEqual([
      { type: 'link', callHandle: CALL_1, link: null },
      published(opened.basketId, 1, 'void', 'laneReset'),
      shown(LANE_A, 1, 'void', { voidReason: 'laneReset' }),
      told(CALL_1, { kind: 'laneEnded', reason: 'sessionEnded' }),
    ]);
    expect(rig.book.lanes.has(LANE_A)).toBe(false);
    expect(rig.call(CALL_1)).toEqual(unpaired(CALL_1));
    expectRefusedUnchanged(
      rig,
      () =>
        rig.dispatch({
          type: 'issueCode',
          lane: LANE_A,
          generation: 1,
          requests: clearCheck(opened),
        }),
      'unknownLane',
    );
    expectRefusedUnchanged(
      rig,
      () => rig.accept(LANE_A, { offerId: linked.offerId, generation: 1 }),
      'unknownLane',
    );
    expect(
      rig.dispatch({ type: 'deadline', timer: acceptanceTimer(LANE_A, linked.offerId) }).outcome,
    ).toBe('ignored');

    const second = new PairingRig();
    const other = second.open(LANE_B);
    const open = second.issue(LANE_B);
    const closeOpen = second.close(LANE_B);
    expectApplied(closeOpen);
    expect(closeOpen.effects).toEqual([
      { type: 'cancelTimer', timer: validityTimer(LANE_B, open.offerId) },
      published(other.basketId, 1, 'void', 'laneReset'),
      shown(LANE_B, 1, 'void', { voidReason: 'laneReset' }),
    ]);
    expectRejected(second.enter(CALL_2, open.code), 'codeNotAccepted');

    const third = new PairingRig();
    third.open(LANE_A);
    const closeIdle = third.close(LANE_A);
    expectApplied(closeIdle);
    expect(closeIdle.effects).toEqual([]);
    expect(third.book.lanes.size).toBe(0);
  });

  it('[F01] a lane opens idle; a repeated open or reset is ignored and a stale one is refused', () => {
    const rig = new PairingRig();
    const basketId = BasketIdSchema.parse('basket-first');
    const open = { type: 'laneOpened', lane: LANE_A, basketId, generation: 1 } as const;
    const first = rig.dispatch(open);
    expectApplied(first);
    expect(first.effects).toEqual([published(basketId, 1, 'idle'), shown(LANE_A, 1, 'idle')]);
    expect(rig.lane(LANE_A)).toEqual({
      lane: LANE_A,
      basketId,
      generation: 1,
      status: 'idle',
      code: null,
      codeExpiresAt: null,
      offerId: null,
      offerExpiresAt: null,
      call: null,
      voidReason: null,
      basketClosed: false,
    });
    const before = rig.book;
    const repeat = rig.dispatch(open);
    expect(repeat.outcome).toBe('ignored');
    expect(repeat.state).toBe(before);
    const otherBasket = BasketIdSchema.parse('basket-other');
    expectRefusedUnchanged(
      rig,
      () => rig.dispatch({ ...open, basketId: otherBasket }),
      'staleGeneration',
    );

    const secondBasket = BasketIdSchema.parse('basket-second');
    const reset = {
      type: 'laneReset',
      lane: LANE_A,
      basketId: secondBasket,
      generation: 2,
    } as const;
    expectApplied(rig.dispatch(reset));
    const afterReset = rig.book;
    const repeatReset = rig.dispatch(reset);
    expect(repeatReset.outcome).toBe('ignored');
    expect(repeatReset.state).toBe(afterReset);
    expectRefusedUnchanged(
      rig,
      () => rig.dispatch({ ...reset, basketId: otherBasket }),
      'staleGeneration',
    );
    expectRefusedUnchanged(
      rig,
      () => rig.dispatch({ ...reset, basketId: otherBasket, generation: 1 }),
      'staleGeneration',
    );
    expectRefusedUnchanged(rig, () => rig.dispatch({ ...reset, lane: LANE_B }), 'unknownLane');
    expectRefusedUnchanged(rig, () => rig.close(LANE_B), 'unknownLane');
  });
});

describe('End closing the basket', () => {
  it('[T01] End with a linked call removes the link without a word and leaves the lane idle and closed on its generation', () => {
    const rig = new PairingRig();
    const opened = rig.open(LANE_A);
    expectRejected(rig.enter(CALL_1, unusedCode(rig.book)), 'codeNotAccepted');
    rig.link(LANE_A, CALL_1);
    const step = rig.closeBasket(LANE_A);
    expectApplied(step);
    expect(step.effects).toEqual([
      { type: 'link', callHandle: CALL_1, link: null },
      published(opened.basketId, 1, 'idle'),
      shown(LANE_A, 1, 'idle'),
    ]);
    expect(rig.lane(LANE_A)).toEqual({ ...opened, basketClosed: true });
    expect(rig.call(CALL_1)).toEqual(unpaired(CALL_1, 1));
    expect(rig.runningTimers()).toEqual([]);
  });

  it('[T01] End withdraws an open code: its timer stops, its holder is freed, and a holder that had confirmed hears pairing did not complete', () => {
    for (const held of ['issued', 'reserved', 'confirmed'] as const) {
      const rig = new PairingRig();
      const opened = rig.open(LANE_A);
      const issued =
        held === 'issued'
          ? rig.issue(LANE_A)
          : held === 'reserved'
            ? rig.reserve(LANE_A, CALL_1)
            : rig.pending(LANE_A, CALL_1);
      const step = rig.closeBasket(LANE_A);
      expectApplied(step);
      expect(step.effects, held).toEqual([
        {
          type: 'cancelTimer',
          timer:
            held === 'confirmed'
              ? acceptanceTimer(LANE_A, issued.offerId)
              : validityTimer(LANE_A, issued.offerId),
        },
        published(opened.basketId, 1, 'idle'),
        shown(LANE_A, 1, 'idle'),
        ...(held === 'confirmed' ? [told(CALL_1, { kind: 'pairingNotCompleted' })] : []),
      ]);
      expect(rig.lane(LANE_A), held).toEqual({ ...opened, basketClosed: true });
      expect(rig.call(CALL_1), held).toEqual(unpaired(CALL_1));
      expect(rig.runningTimers(), held).toEqual([]);

      // Nothing can use the withdrawn code or its offer, and no deadline is left to fire.
      expectRejected(rig.enter(CALL_2, issued.code), 'codeNotAccepted');
      expectRefusedUnchanged(rig, () => rig.confirm(CALL_1), 'notReserved');
      for (const type of ['cashierAccept', 'cashierReject'] as const) {
        expectRefusedUnchanged(
          rig,
          () => rig.dispatch({ type, lane: LANE_A, generation: 1, offerId: issued.offerId }),
          'staleOffer',
        );
      }
      const mark = rig.steps.length;
      rig.advanceBy(TEN_MINUTES);
      expect(rig.steps.length, held).toBe(mark);
    }
  });

  it('[T01] End after a code’s time limit has passed first voids the code as its deadline would', () => {
    const rig = new PairingRig();
    const opened = rig.open(LANE_A);
    const issued = rig.issue(LANE_A);
    rig.advanceBy(89_999);
    const step = rig.closeBasket(LANE_A, 90_000);
    expectApplied(step);
    expect(step.effects).toEqual([
      { type: 'cancelTimer', timer: validityTimer(LANE_A, issued.offerId) },
      published(opened.basketId, 1, 'void', 'expired'),
      shown(LANE_A, 1, 'void', { voidReason: 'expired' }),
      published(opened.basketId, 1, 'idle'),
      shown(LANE_A, 1, 'idle'),
    ]);
    expect(rig.lane(LANE_A)).toEqual({ ...opened, basketClosed: true });

    const late = new PairingRig();
    const lateOpened = late.open(LANE_A);
    const pending = late.pending(LANE_A, CALL_1);
    late.advanceBy(29_999);
    const closing = late.closeBasket(LANE_A, 30_000);
    expectApplied(closing);
    expect(closing.effects).toEqual([
      { type: 'cancelTimer', timer: acceptanceTimer(LANE_A, pending.offerId) },
      published(lateOpened.basketId, 1, 'void', 'notAccepted'),
      shown(LANE_A, 1, 'void', { voidReason: 'notAccepted' }),
      told(CALL_1, { kind: 'pairingNotCompleted' }),
      published(lateOpened.basketId, 1, 'idle'),
      shown(LANE_A, 1, 'idle'),
    ]);
    expect(late.call(CALL_1)).toEqual(unpaired(CALL_1));
    expect(late.runningTimers()).toEqual([]);
  });

  it('[T01] End on a void lane closes it idle, and on an idle lane only marks the generation closed and publishes nothing', () => {
    const voided = new PairingRig();
    const voidOpened = voided.open(LANE_A);
    voided.reserve(LANE_A, CALL_1);
    expectApplied(voided.shopperReject(CALL_1));
    const fromVoid = voided.closeBasket(LANE_A);
    expectApplied(fromVoid);
    expect(fromVoid.effects).toEqual([
      published(voidOpened.basketId, 1, 'idle'),
      shown(LANE_A, 1, 'idle'),
    ]);
    expect(voided.lane(LANE_A)).toEqual({ ...voidOpened, basketClosed: true });

    // A linked call that hung up left the lane idle on its generation.
    const idle = new PairingRig();
    const idleOpened = idle.open(LANE_A);
    idle.link(LANE_A, CALL_1);
    expectApplied(idle.hangUp(CALL_1));
    const fromIdle = idle.closeBasket(LANE_A);
    expectApplied(fromIdle);
    expect(fromIdle.effects).toEqual([]);
    expect(idle.lane(LANE_A)).toEqual({ ...idleOpened, basketClosed: true });
  });

  it('[T01] Issue code on a generation End closed is refused with basketClosed and changes nothing, until Reset starts the next generation', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    rig.link(LANE_A, CALL_1);
    expectApplied(rig.closeBasket(LANE_A));
    const issue = (generation: number) => (): PairingStep =>
      rig.dispatch({
        type: 'issueCode',
        lane: LANE_A,
        generation,
        requests: clearCheck(rig.lane(LANE_A)),
      });
    expectRefusedUnchanged(rig, issue(1), 'basketClosed');
    // Another generation is refused for that first.
    expectRefusedUnchanged(rig, issue(2), 'staleGeneration');
    rig.advanceBy(TEN_MINUTES);
    expectRefusedUnchanged(rig, issue(1), 'basketClosed');

    expectApplied(rig.reset(LANE_A));
    expect(rig.lane(LANE_A)).toMatchObject({ generation: 2, status: 'idle', basketClosed: false });
    const fresh = rig.issue(LANE_A);
    expect(fresh.generation).toBe(2);
    expectApplied(rig.enter(CALL_2, fresh.code));
  });

  it('[F01] End naming an unknown lane, another basket or another generation is refused and changes nothing; a repeated End is ignored', () => {
    const rig = new PairingRig();
    const opened = rig.open(LANE_A);
    rig.link(LANE_A, CALL_1);
    const otherBasket = BasketIdSchema.parse('basket-other');
    const end =
      (fields: { lane?: LaneLabel; basketId?: BasketId; generation?: number } = {}) =>
      (): PairingStep =>
        rig.dispatch({
          type: 'basketClosed',
          lane: LANE_A,
          basketId: opened.basketId,
          generation: 1,
          ...fields,
        });
    expectRefusedUnchanged(rig, end({ lane: LANE_B }), 'unknownLane');
    expectRefusedUnchanged(rig, end({ basketId: otherBasket }), 'staleGeneration');
    expectRefusedUnchanged(rig, end({ generation: 0 }), 'staleGeneration');
    expectRefusedUnchanged(rig, end({ generation: 2 }), 'staleGeneration');
    expect(rig.call(CALL_1)).toMatchObject({ state: 'linked', lane: LANE_A });

    expectApplied(end()());
    const closed = rig.book;
    const repeat = end()();
    expect(repeat.outcome).toBe('ignored');
    expect(repeat.state).toBe(closed);

    expectApplied(rig.reset(LANE_A));
    expectRefusedUnchanged(rig, end(), 'staleGeneration');
    expect(rig.lane(LANE_A)).toMatchObject({ generation: 2, basketClosed: false });
  });

  it('[T01] after End the unlinked call can enter, reserve and pair with a code another lane issued', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    rig.open(LANE_B);
    rig.link(LANE_A, CALL_1);
    const b = rig.issue(LANE_B);
    expectRefusedUnchanged(rig, () => rig.enter(CALL_1, b.code), 'callBusy');
    expectApplied(rig.closeBasket(LANE_A));
    expectApplied(rig.enter(CALL_1, b.code));
    expect(rig.call(CALL_1)).toEqual({
      callHandle: CALL_1,
      state: 'reserved',
      lane: LANE_B,
      failedAttempts: 0,
    });
    expectApplied(rig.confirm(CALL_1));
    expectApplied(rig.accept(LANE_B));
    expect(rig.call(CALL_1)).toMatchObject({ state: 'linked', lane: LANE_B });
    expect(rig.lane(LANE_A)).toMatchObject({ status: 'idle', call: null, basketClosed: true });
  });

  it('[T14] Reset after End removes nothing more and tells no one, and the next generation starts open for codes', () => {
    const rig = new PairingRig();
    const opened = rig.open(LANE_A);
    rig.link(LANE_A, CALL_1);
    expectApplied(rig.closeBasket(LANE_A));
    const step = rig.reset(LANE_A);
    expectApplied(step);
    const fresh = rig.lane(LANE_A);
    expect(step.effects).toEqual([published(fresh.basketId, 2, 'idle'), shown(LANE_A, 2, 'idle')]);
    expect(fresh).toEqual({ ...opened, basketId: fresh.basketId, generation: 2 });
    expect(rig.call(CALL_1)).toEqual(unpaired(CALL_1));
  });

  it('[T01] ending the lane’s session after End forgets the lane and tells no one', () => {
    const rig = new PairingRig();
    rig.open(LANE_A);
    rig.link(LANE_A, CALL_1);
    expectApplied(rig.closeBasket(LANE_A));
    const step = rig.close(LANE_A);
    expectApplied(step);
    expect(step.effects).toEqual([]);
    expect(rig.book.lanes.has(LANE_A)).toBe(false);
    expect(rig.call(CALL_1)).toEqual(unpaired(CALL_1));
  });
});

describe('events and screens', () => {
  /** Drives one lane through every status, and returns the rig. */
  function everyStatus(): PairingRig {
    const rig = new PairingRig({ seed: 5 });
    rig.open(LANE_A);
    rig.link(LANE_A, CALL_1);
    expectApplied(rig.hangUp(CALL_1));
    rig.issue(LANE_A);
    rig.advanceBy(90_000);
    expectApplied(rig.reset(LANE_A));
    rig.reserve(LANE_A, CALL_2);
    expectApplied(rig.reset(LANE_A));
    return rig;
  }

  it('[T01] every status change is published on its own generation as an event the schema accepts', () => {
    const rig = everyStatus();
    const changes: string[] = [];
    let sequence = 0;
    for (const record of rig.steps) {
      for (const effect of effectsOf(record.step)) {
        if (effect.type !== 'publish') continue;
        const { event } = effect;
        if (event.kind !== 'pairingChanged') throw new Error(`Published ${event.kind}.`);
        sequence += 1;
        const numbered = {
          ...event,
          eventId: EventIdSchema.parse('evt-numbered'),
          sequence,
          emittedAt: record.at,
        };
        expect(PairingChangedEventSchema.safeParse(numbered).success).toBe(true);
        const { status, voidReason } = event.payload;
        changes.push(
          `${String(event.generation)} ${status}${voidReason === null ? '' : ` ${voidReason}`}`,
        );
      }
    }
    expect(changes).toEqual([
      '1 idle',
      '1 issued',
      '1 reserved',
      '1 confirmed',
      '1 linked',
      '1 idle',
      '1 issued',
      '1 void expired',
      '2 idle',
      '2 issued',
      '2 reserved',
      '2 void laneReset',
      '3 idle',
    ]);
  });

  it('[T01] the register screen shows the code and its expiry exactly while the code is issued', () => {
    const rig = everyStatus();
    let checked = 0;
    for (const record of rig.steps) {
      const codeNow = (generation: number): string | null => {
        const lane = record.step.state.lanes.get(LANE_A);
        return lane?.generation === generation ? lane.code : null;
      };
      const expiryNow = (generation: number): number | null => {
        const lane = record.step.state.lanes.get(LANE_A);
        return lane?.generation === generation ? lane.codeExpiresAt : null;
      };
      for (const effect of effectsOf(record.step)) {
        if (effect.type !== 'pairingScreen' || effect.screen.kind !== 'state') continue;
        checked += 1;
        if (effect.screen.status === 'issued') {
          expect(effect.screen.code).toMatch(/^[0-9]{6}$/);
          expect(effect.screen.code).toBe(codeNow(effect.generation));
          expect(effect.screen.codeExpiresAt).toBe(record.at + PAIRING_CODE_VALIDITY_MS);
          expect(effect.screen.codeExpiresAt).toBe(expiryNow(effect.generation));
        } else {
          expect(effect.screen.code).toBeNull();
          expect(effect.screen.codeExpiresAt).toBeNull();
        }
      }
    }
    expect(checked).toBe(13);
  });

  it('[T01] every pairing screen is a message the register accepts', () => {
    const rig = everyStatus();
    const shownKinds = new Set<string>();
    for (const record of rig.steps) {
      for (const effect of effectsOf(record.step)) {
        if (effect.type !== 'pairingScreen') continue;
        const message = registerMessageOf(effect);
        const result =
          effect.screen.kind === 'offer'
            ? ServerPairingOfferSchema.safeParse(message)
            : ServerPairingStateSchema.safeParse(message);
        expect(result.error?.issues ?? []).toEqual([]);
        shownKinds.add(effect.screen.kind === 'offer' ? 'offer' : effect.screen.status);
      }
    }
    expect(shownKinds).toEqual(
      new Set(['idle', 'issued', 'reserved', 'confirmed', 'offer', 'linked', 'void']),
    );
  });

  it('[T01] no effect other than the lane’s own screen, and no refusal, carries a code’s digits', () => {
    const rig = new PairingRig({ seed: 23 });
    const codesOf = new Map<LaneLabel, string[]>([
      [LANE_A, []],
      [LANE_B, []],
    ]);
    const issue = (label: LaneLabel): ReturnType<PairingRig['issue']> => {
      const issued = rig.issue(label);
      codesOf.get(label)?.push(issued.code);
      return issued;
    };
    rig.open(LANE_A);
    rig.open(LANE_B);
    const a1 = issue(LANE_A);
    const b1 = issue(LANE_B);
    expectRejected(rig.enter(CALL_1, unusedCode(rig.book)), 'codeNotAccepted');
    expectApplied(rig.enter(CALL_1, b1.code));
    expectRejected(rig.enter(CALL_2, b1.code), 'codeNotAccepted');
    expectRejected(rig.enter(CALL_1, a1.code), 'callBusy');
    expectApplied(rig.enter(CALL_2, a1.code));
    expectApplied(rig.confirm(CALL_1));
    expectApplied(rig.shopperReject(CALL_2));
    expectRejected(rig.accept(LANE_A, { offerId: b1.offerId, generation: 1 }), 'staleOffer');
    expectRejected(rig.accept(LANE_B, { generation: 2 }), 'staleGeneration');
    expectApplied(rig.accept(LANE_B));
    const issueAgain = (label: LaneLabel): PairingStep =>
      rig.dispatch({
        type: 'issueCode',
        lane: label,
        generation: 1,
        requests: clearCheck(rig.lane(label)),
      });
    expectRejected(issueAgain(LANE_B), 'callLinked');
    const a2 = issue(LANE_A);
    expectRejected(issueAgain(LANE_A), 'codeOpen');
    expectApplied(rig.enter(CALL_2, a2.code));
    expectApplied(rig.confirm(CALL_2));
    expectRejected(rig.accept(LANE_A, {}, rig.now() + 30_000), 'staleOffer');
    expectApplied(rig.reset(LANE_B));
    issue(LANE_B);
    const a3 = issue(LANE_A);
    expectApplied(rig.enter(CALL_2, a3.code));
    rig.advanceBy(90_000);
    expectApplied(rig.close(LANE_A));

    const refusals = rig.steps.flatMap((record) =>
      record.step.outcome === 'rejected' ? [record.step.reason] : [],
    );
    const calls = rig.steps.flatMap((record) => [...record.step.state.calls.values()]);
    for (const [label, codes] of codesOf) {
      const elsewhere = rig.steps.flatMap((record) =>
        effectsOf(record.step).filter((e) => !(e.type === 'pairingScreen' && e.lane === label)),
      );
      const text = JSON.stringify({ elsewhere, refusals, calls });
      expect(codes.length).toBeGreaterThan(1);
      for (const code of codes) expect(text).not.toContain(code);
    }
  });
});
