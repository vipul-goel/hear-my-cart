import { afterEach, describe, expect, it } from 'vitest';

import { closeAllTestApps } from '../../../support/harness.js';
import { checkWatchedLogs, closeCallers } from '../../voice/voice-call.js';
import {
  APPLIED,
  ATTEMPTS_PER_CALL,
  CODE_ATTEMPTS_USED,
  CODE_NOT_ACCEPTED,
  CODE_NOT_ACCEPTED_OR_TYPE,
  CODE_PROMPT,
  CODE_VALIDITY_MS,
  CONNECTED,
  NOT_CONNECTED,
  PAIRING_UNAVAILABLE,
  SPEECH_AT_WELCOME,
  WAITING_FOR_CASHIER,
  WELCOME_CHOICES,
  accept,
  act,
  advance,
  basketOf,
  callPairingOf,
  createStaffedWorld,
  dial,
  expectCleanCalls,
  expectRevealsNothing,
  codesDelivered,
  hangUp,
  heard,
  issueCode,
  lastScreen,
  linesAfterWelcome,
  linkOf,
  loadSample,
  offerOf,
  offersDelivered,
  openLane,
  otherCode,
  pairingOf,
  press,
  readbackOf,
  say,
  type StaffedCall,
  type StaffedWorld,
  type WatchedLane,
} from './staffed-call.js';

/*
 * Each case of a code that must not pair, in whole calls through the real app (docs/FEATURES.md
 * F01 criteria 3 to 5 and 10, section 8 "Pairing codes"; docs/EDGE_CASES.md EC-PAIR-07 to
 * EC-PAIR-11, EC-PAIR-16 and EC-PAIR-19; docs/TEST_PLAN.md T01). A refused code gets the same words
 * whatever made it fail, and reveals no store, lane or basket.
 */

const LANE = 'Lane 4821';
const OTHER_LANE = 'Lane 7356';
const FIRST_CALLER = '+14155550111';
const SECOND_CALLER = '+14155550112';
/** Caller speech at the welcome: recognisable words, so a transcript in the log would show. */
const SPOKEN = 'the quince code is four eight one five';
const SPOKEN_WORDS = ['quince', 'four eight one five'] as const;

afterEach(async () => {
  closeCallers();
  await closeAllTestApps();
  // The strict keypad check of every app this test created, after the apps have closed.
  checkWatchedLogs();
});

/** A lane with the sample loaded and a code issued. */
async function laneWithCode(
  world: StaffedWorld,
  label = LANE,
): Promise<{ lane: WatchedLane; code: string }> {
  const lane = openLane(world, label);
  await loadSample(world, lane);
  return { lane, code: await issueCode(world, lane) };
}

/** The call presses 2 at the welcome and enters `code`; resolves with what it heard for the code. */
async function enterCode(
  world: StaffedWorld,
  staffed: StaffedCall,
  code: string,
): Promise<string[]> {
  expect(await press(world, staffed, '2')).toEqual([CODE_PROMPT]);
  return press(world, staffed, code);
}

/** The call pairs with the lane: the code, the readback, 1, the cashier's accept, "Connected". */
async function pairFully(
  world: StaffedWorld,
  staffed: StaffedCall,
  lane: WatchedLane,
  code: string,
): Promise<void> {
  expect(await enterCode(world, staffed, code)).toEqual([readbackOf(lane)]);
  expect(await press(world, staffed, '1')).toEqual([WAITING_FOR_CASHIER]);
  expect(await accept(world, lane)).toEqual(APPLIED);
  await advance(world, 0);
  expect(heard(staffed)).toEqual([CONNECTED]);
  expect(linkOf(world, staffed)?.lane).toBe(lane.lane);
}

describe('[T01] codes that must not pair, in whole calls through the real app', () => {
  it('[T01][F01] a wrong code is checked only on its sixth digit, refused with one attempt used, and reveals nothing; the issued code is untouched and still pairs', async () => {
    const world = await createStaffedWorld();
    const { lane, code } = await laneWithCode(world);
    const wrong = otherCode(code);
    const staffed = await dial(world, FIRST_CALLER);
    expect(await press(world, staffed, '2')).toEqual([CODE_PROMPT]);
    // Nothing is said, and nothing is checked, before the sixth digit.
    expect(await press(world, staffed, wrong.slice(0, 5))).toEqual([]);
    expect(callPairingOf(world, staffed).failedAttempts).toBe(0);
    const refused = await press(world, staffed, wrong.slice(5));
    expect(refused).toEqual([CODE_NOT_ACCEPTED]);
    expectRevealsNothing(world, refused);
    expect(callPairingOf(world, staffed)).toMatchObject({
      state: 'unpaired',
      lane: null,
      failedAttempts: 1,
    });
    expect(pairingOf(world, lane)).toEqual({ status: 'issued', voidReason: null });
    expect(linkOf(world, staffed)).toBeNull();

    // The issued code still pairs the same call.
    expect(await press(world, staffed, code)).toEqual([readbackOf(lane)]);
    expectCleanCalls(world);
  });

  it('[T01][F01] a code is accepted 1 ms before its 90 seconds from Issue code and refused after them, revealing nothing; the register shows that code void as expired', async () => {
    const world = await createStaffedWorld();
    // Two lanes issue their codes at the same moment.
    const { lane: early, code: earlyCode } = await laneWithCode(world, LANE);
    const { lane: late, code: lateCode } = await laneWithCode(world, OTHER_LANE);

    // Just before the 90 seconds, a code pairs: the readback of its lane. 2 cancels it.
    await advance(world, CODE_VALIDITY_MS - 1);
    expect(pairingOf(world, late)).toEqual({ status: 'issued', voidReason: null });
    const first = await dial(world, FIRST_CALLER);
    expect(await enterCode(world, first, earlyCode)).toEqual([readbackOf(early)]);
    expect(await press(world, first, '2')).toEqual([NOT_CONNECTED, WELCOME_CHOICES]);

    // After the 90 seconds, the other lane's code is refused and reveals nothing.
    await advance(world, 2);
    expect(pairingOf(world, late)).toEqual({ status: 'void', voidReason: 'expired' });
    const second = await dial(world, SECOND_CALLER);
    const refused = await enterCode(world, second, lateCode);
    expect(refused).toEqual([CODE_NOT_ACCEPTED]);
    expectRevealsNothing(world, linesAfterWelcome(second));
    expect(callPairingOf(world, second).failedAttempts).toBe(1);
    expect(linkOf(world, second)).toBeNull();
    expect(pairingOf(world, late)).toEqual({ status: 'void', voidReason: 'expired' });
    expect(offerOf(world, late)).toBeNull();
    expectCleanCalls(world);
  });

  it('[T01][F01] a consumed code, entered by a second caller once it linked the first, is refused and reveals nothing; the link stands and no new code can be issued while it does', async () => {
    const world = await createStaffedWorld();
    const { lane, code } = await laneWithCode(world);
    const first = await dial(world, FIRST_CALLER);
    await pairFully(world, first, lane, code);

    const second = await dial(world, SECOND_CALLER);
    const refused = await enterCode(world, second, code);
    expect(refused).toEqual([CODE_NOT_ACCEPTED]);
    expectRevealsNothing(world, linesAfterWelcome(second));
    expect(linkOf(world, second)).toBeNull();
    expect(callPairingOf(world, second).failedAttempts).toBe(1);

    // The existing link is unaffected: the first call heard nothing and still hears its basket.
    expect(heard(first)).toEqual([]);
    expect(pairingOf(world, lane).status).toBe('linked');
    expect(linkOf(world, first)?.lane).toBe(lane.lane);
    const issued = await act(world, lane, { type: 'IssueCode' });
    expect(issued.outcome).toBe('rejected');
    expect(pairingOf(world, lane).status).toBe('linked');
    const total = await press(world, first, '3');
    expect(total).toEqual(['Your current total is one thousand one hundred forty rupees.']);
    expect(basketOf(world, lane).totalPaise, 'the sample').toBe(114_000);
    expectCleanCalls(world);
  });

  it('[T01][F01] an abandoned code, whose caller hung up at the readback, is void: a second caller is refused and hears nothing of the lane, and Issue code works again on that lane', async () => {
    const world = await createStaffedWorld();
    const { lane, code } = await laneWithCode(world);
    const first = await dial(world, FIRST_CALLER);
    expect(await enterCode(world, first, code)).toEqual([readbackOf(lane)]);
    await hangUp(world, first);
    expect(pairingOf(world, lane)).toEqual({ status: 'void', voidReason: 'abandoned' });

    const second = await dial(world, SECOND_CALLER);
    const refused = await enterCode(world, second, code);
    expect(refused).toEqual([CODE_NOT_ACCEPTED]);
    expectRevealsNothing(world, linesAfterWelcome(second));
    expect(linkOf(world, second)).toBeNull();
    expect(pairingOf(world, lane)).toEqual({ status: 'void', voidReason: 'abandoned' });

    // No code is issued again until the cashier asks; then the new code pairs.
    const fresh = await issueCode(world, lane);
    expect(await press(world, second, fresh)).toEqual([readbackOf(lane)]);
    expectCleanCalls(world);
  });

  it('[T01][F01] an abandoned code, whose caller hung up while it waited for the cashier after its 1: the pending caller leaves the register, the code is void, a late accept links nothing, no code is issued by itself, the register can issue a new one, and the other call hears nothing', async () => {
    const world = await createStaffedWorld();
    const { lane, code } = await laneWithCode(world);
    // Another call is in the code entry throughout.
    const other = await dial(world, SECOND_CALLER);
    expect(await press(world, other, '2')).toEqual([CODE_PROMPT]);
    const first = await dial(world, FIRST_CALLER);
    expect(await enterCode(world, first, code)).toEqual([readbackOf(lane)]);
    expect(await press(world, first, '1')).toEqual([WAITING_FOR_CASHIER]);
    const offer = offerOf(world, lane);
    if (offer === null) throw new Error('expected a pending caller on the register');
    expect(offersDelivered(lane)).toEqual([offer.offerId]);
    expect(lastScreen(lane)).toEqual(offer);
    const codesShown = codesDelivered(lane);

    await hangUp(world, first);
    // The pending caller leaves the register: no offer stands, and the register's last pairing
    // screen is the void state, which withdraws the offer it showed.
    expect(offerOf(world, lane)).toBeNull();
    expect(lastScreen(lane)).toEqual({
      kind: 'state',
      status: 'void',
      code: null,
      codeExpiresAt: null,
      voidReason: 'abandoned',
    });
    expect(pairingOf(world, lane)).toEqual({ status: 'void', voidReason: 'abandoned' });
    expect(heard(other)).toEqual([]);

    // A late accept of that offer is refused and links nothing.
    const late = await act(world, lane, { type: 'AcceptPair', offerId: offer.offerId });
    expect(late.outcome).toBe('rejected');
    await advance(world, 0);
    expect(linkOf(world, first)).toBeNull();
    expect(pairingOf(world, lane)).toEqual({ status: 'void', voidReason: 'abandoned' });
    expect(offerOf(world, lane)).toBeNull();

    // No code is issued by itself, even once the acceptance time and the code's 90 seconds
    // have passed.
    await advance(world, CODE_VALIDITY_MS);
    expect(pairingOf(world, lane)).toEqual({ status: 'void', voidReason: 'abandoned' });
    expect(codesDelivered(lane)).toEqual(codesShown);
    expect(heard(other)).toEqual([]);

    // The void code is refused to the other call; the register issues a new code, and it pairs.
    expect(await press(world, other, code)).toEqual([CODE_NOT_ACCEPTED]);
    expectRevealsNothing(world, linesAfterWelcome(other));
    const fresh = await issueCode(world, lane);
    expect(codesDelivered(lane)).toEqual([...codesShown, fresh]);
    expect(await press(world, other, fresh)).toEqual([readbackOf(lane)]);
    expectCleanCalls(world);
  });

  it.each([
    ['at the store and lane readback', false],
    ['waiting for the cashier after its 1', true],
  ] as const)(
    '[T01][F01] a code held by a first call %s and entered by a second call is refused and reveals nothing; the first call’s reservation stands, and it connects once the cashier accepts',
    async (_where, confirmed) => {
      const world = await createStaffedWorld();
      const { lane, code } = await laneWithCode(world);
      const first = await dial(world, FIRST_CALLER);
      expect(await enterCode(world, first, code)).toEqual([readbackOf(lane)]);
      if (confirmed) expect(await press(world, first, '1')).toEqual([WAITING_FOR_CASHIER]);
      const held = confirmed ? 'confirmed' : 'reserved';
      expect(pairingOf(world, lane).status).toBe(held);

      const second = await dial(world, SECOND_CALLER);
      const refused = await enterCode(world, second, code);
      expect(refused).toEqual([CODE_NOT_ACCEPTED]);
      expectRevealsNothing(world, linesAfterWelcome(second));
      expect(linkOf(world, second)).toBeNull();
      expect(callPairingOf(world, second)).toMatchObject({ lane: null, failedAttempts: 1 });

      // The first call's reservation is unaffected.
      expect(heard(first)).toEqual([]);
      expect(pairingOf(world, lane).status).toBe(held);
      expect(callPairingOf(world, first)).toMatchObject({ state: held, lane: lane.lane });
      if (!confirmed) expect(await press(world, first, '1')).toEqual([WAITING_FOR_CASHIER]);
      expect(await accept(world, lane)).toEqual(APPLIED);
      await advance(world, 0);
      expect(heard(first)).toEqual([CONNECTED]);
      expect(linkOf(world, first)?.lane).toBe(lane.lane);
      expect(heard(second)).toEqual([]);
      expectCleanCalls(world);
    },
  );

  it('[T01][F01] three failed codes return the call to the welcome; after that 2 offers no code entry, and no fourth code is looked up on that call', async () => {
    const world = await createStaffedWorld();
    const { lane, code } = await laneWithCode(world);
    const staffed = await dial(world, FIRST_CALLER);
    expect(await press(world, staffed, '2')).toEqual([CODE_PROMPT]);
    for (let attempt = 1; attempt < ATTEMPTS_PER_CALL; attempt += 1) {
      expect(await press(world, staffed, otherCode(code, attempt))).toEqual([
        attempt === 1 ? CODE_NOT_ACCEPTED : CODE_NOT_ACCEPTED_OR_TYPE,
      ]);
    }
    expect(await press(world, staffed, otherCode(code, ATTEMPTS_PER_CALL))).toEqual([
      CODE_ATTEMPTS_USED,
      WELCOME_CHOICES,
    ]);
    expect(callPairingOf(world, staffed)).toMatchObject({
      state: 'unpaired',
      lane: null,
      failedAttempts: ATTEMPTS_PER_CALL,
    });

    // Back at the welcome: 2 says pairing is unavailable and opens no code entry; speech gets the
    // welcome's prompt, not the code entry's.
    expect(await press(world, staffed, '2')).toEqual([PAIRING_UNAVAILABLE, WELCOME_CHOICES]);
    expect(await say(world, staffed, SPOKEN)).toEqual([SPEECH_AT_WELCOME]);
    expectRevealsNothing(world, linesAfterWelcome(staffed));

    // No fourth code was looked up: the call's count is unchanged, the lane's code was never
    // reserved, and that code still pairs another call.
    expect(callPairingOf(world, staffed)).toMatchObject({ failedAttempts: ATTEMPTS_PER_CALL });
    expect(pairingOf(world, lane)).toEqual({ status: 'issued', voidReason: null });
    const other = await dial(world, SECOND_CALLER);
    expect(await enterCode(world, other, code)).toEqual([readbackOf(lane)]);
    expectCleanCalls(world, SPOKEN_WORDS);
  });

  it('[T01][F01] failed codes count per call across a void: two failures, a correct code cancelled with 2 at the readback, then one failure on the new code ends pairing on that call; 2 then offers no code entry and no code is looked up', async () => {
    const world = await createStaffedWorld();
    const { lane, code } = await laneWithCode(world);
    const staffed = await dial(world, FIRST_CALLER);
    expect(await press(world, staffed, '2')).toEqual([CODE_PROMPT]);
    expect(await press(world, staffed, otherCode(code, 1))).toEqual([CODE_NOT_ACCEPTED]);
    expect(await press(world, staffed, otherCode(code, 2))).toEqual([CODE_NOT_ACCEPTED_OR_TYPE]);
    expect(callPairingOf(world, staffed).failedAttempts).toBe(ATTEMPTS_PER_CALL - 1);

    // The correct code, then 2 at its readback: the code is void, and 2 there is not an attempt.
    expect(await press(world, staffed, code)).toEqual([readbackOf(lane)]);
    expect(await press(world, staffed, '2')).toEqual([NOT_CONNECTED, WELCOME_CHOICES]);
    expect(pairingOf(world, lane)).toEqual({ status: 'void', voidReason: 'shopperRejected' });
    expect(callPairingOf(world, staffed)).toMatchObject({
      state: 'unpaired',
      lane: null,
      failedAttempts: ATTEMPTS_PER_CALL - 1,
    });

    // A new code is issued; one more failure on the same call is its third.
    const fresh = await issueCode(world, lane);
    expect(await press(world, staffed, '2')).toEqual([CODE_PROMPT]);
    const wrong = [1, 2, 3]
      .map((step) => otherCode(fresh, step))
      .find((candidate) => candidate !== code);
    if (wrong === undefined) throw new Error('expected a wrong code');
    const ended = await press(world, staffed, wrong);
    expect(ended).toEqual([CODE_ATTEMPTS_USED, WELCOME_CHOICES]);
    expect(callPairingOf(world, staffed)).toMatchObject({
      state: 'unpaired',
      lane: null,
      failedAttempts: ATTEMPTS_PER_CALL,
    });

    // 2 offers no code entry, and no code is looked up: the new code stays issued and still
    // pairs another call.
    const unavailable = await press(world, staffed, '2');
    expect(unavailable).toEqual([PAIRING_UNAVAILABLE, WELCOME_CHOICES]);
    expectRevealsNothing(world, [...ended, ...unavailable]);
    expect(callPairingOf(world, staffed)).toMatchObject({ failedAttempts: ATTEMPTS_PER_CALL });
    expect(pairingOf(world, lane)).toEqual({ status: 'issued', voidReason: null });
    const other = await dial(world, SECOND_CALLER);
    expect(await enterCode(world, other, fresh)).toEqual([readbackOf(lane)]);
    expectCleanCalls(world);
  });
});
