import { afterEach, describe, expect, it } from 'vitest';

import { closeAllTestApps } from '../../../support/harness.js';
import { checkWatchedLogs, closeCallers, linesWith } from '../../voice/voice-call.js';
import {
  APPLIED,
  CODE_NOT_ACCEPTED,
  CODE_PROMPT,
  CODE_VALIDITY_MS,
  CONNECTED,
  DEFAULT_ACCEPTANCE_MS,
  NOT_CONNECTED,
  PAIRING_NOT_COMPLETED,
  SPEECH_AT_WELCOME,
  SPEECH_IN_CODE_ENTRY,
  SPEECH_IN_CODE_ENTRY_OR_TYPE,
  WAITING_FOR_CASHIER,
  WELCOME,
  WELCOME_CHOICES,
  accept,
  act,
  advance,
  basketOf,
  createStaffedWorld,
  dial,
  expectCleanCalls,
  expectNoProductText,
  expectRevealsNothing,
  heard,
  issueCode,
  linesAfterWelcome,
  linesBeforeLink,
  linkOf,
  loadSample,
  offerOf,
  offersDelivered,
  openLane,
  pairingOf,
  press,
  readbackOf,
  reject,
  say,
  scan,
  type StaffedCall,
  type StaffedWorld,
  type WatchedLane,
} from './staffed-call.js';

/*
 * The two confirmations in whole calls through the real app (docs/FEATURES.md F01 criteria 2, 6
 * to 8 and 18, section 8 "Before pairing" and "Pairing codes"; docs/EDGE_CASES.md EC-PAIR-01,
 * EC-PAIR-04, EC-PAIR-12 to EC-PAIR-15, EC-PAIR-18 and EC-PAIR-36; docs/TEST_PLAN.md T01): the
 * link is live only after the shopper's 1 and the cashier's accept, and every other ending
 * reveals nothing about the basket.
 */

const LANE = 'Lane 4821';
const CALLER = '+14155550121';
const OTHER_CALLER = '+14155550122';

afterEach(async () => {
  closeCallers();
  await closeAllTestApps();
  // The strict keypad check of every app this test created, after the apps have closed.
  checkWatchedLogs();
});

/** A lane with the sample loaded and a code issued, and a call at that code's readback. */
async function atReadback(
  world: StaffedWorld,
  number = CALLER,
): Promise<{ lane: WatchedLane; code: string; staffed: StaffedCall }> {
  const lane = openLane(world, LANE);
  await loadSample(world, lane);
  const code = await issueCode(world, lane);
  const staffed = await dial(world, number);
  expect(await press(world, staffed, '2')).toEqual([CODE_PROMPT]);
  expect(await press(world, staffed, code)).toEqual([readbackOf(lane)]);
  expect(pairingOf(world, lane).status).toBe('reserved');
  return { lane, code, staffed };
}

describe('[T01] the shopper’s 1 and the cashier’s accept, in whole calls through the real app', () => {
  it('[T01][F01] 2 at the readback links nothing and reveals nothing; the code is void and refused if entered again, and the cashier can issue a new code', async () => {
    const world = await createStaffedWorld();
    const { lane, code, staffed } = await atReadback(world);
    const cancelled = await press(world, staffed, '2');
    expect(cancelled).toEqual([NOT_CONNECTED, WELCOME_CHOICES]);
    expectRevealsNothing(world, cancelled);
    expect(linkOf(world, staffed)).toBeNull();
    expect(offerOf(world, lane)).toBeNull();
    expect(offersDelivered(lane)).toEqual([]);
    expect(pairingOf(world, lane)).toEqual({ status: 'void', voidReason: 'shopperRejected' });

    // The void code cannot be used again, by this call or another.
    expect(await press(world, staffed, '2')).toEqual([CODE_PROMPT]);
    expect(await press(world, staffed, code)).toEqual([CODE_NOT_ACCEPTED]);
    const other = await dial(world, OTHER_CALLER);
    expect(await press(world, other, '2')).toEqual([CODE_PROMPT]);
    expect(await press(world, other, code)).toEqual([CODE_NOT_ACCEPTED]);
    expectRevealsNothing(world, linesAfterWelcome(other));

    // The cashier issues a new code, and it pairs.
    const fresh = await issueCode(world, lane);
    expect(await press(world, other, fresh)).toEqual([readbackOf(lane)]);
    expect(staffed.call.utterances()).not.toContain(CONNECTED);
    expectCleanCalls(world);
  });

  it('[T01][F01] after the shopper’s 1 the call hears nothing about the basket until the cashier accepts, even while the cashier scans; then "Connected" and the basket as it stands', async () => {
    const world = await createStaffedWorld();
    const { lane, staffed } = await atReadback(world);
    expect(await press(world, staffed, '1')).toEqual([WAITING_FOR_CASHIER]);
    expect(linkOf(world, staffed)).toBeNull();
    // The pending caller is on the lane's register; the link is not live.
    expect(offerOf(world, lane)).not.toBeNull();
    expect(offersDelivered(lane)).toHaveLength(1);
    expect(pairingOf(world, lane).status).toBe('confirmed');

    // The cashier changes the basket during the wait: the waiting call hears nothing of it.
    await scan(world, lane, 'TEA');
    const { alertQuietMs, coalesceMs } = world.testApp.config.timing;
    await advance(world, alertQuietMs + coalesceMs);
    expect(heard(staffed)).toEqual([]);

    expect(await accept(world, lane)).toEqual(APPLIED);
    await advance(world, 0);
    expect(heard(staffed)).toEqual([CONNECTED]);
    expect(linkOf(world, staffed)?.lane).toBe(lane.lane);
    expect(pairingOf(world, lane).status).toBe('linked');
    // Only now is basket data available to the call: its total is the basket as it stands.
    const total = await press(world, staffed, '3');
    expect(total).toEqual(['Your current total is one thousand three hundred rupees.']);
    expect(basketOf(world, lane).totalPaise, 'the sample and one tea').toBe(130_000);
    expect(linesBeforeLink(staffed)).toEqual([
      WELCOME,
      CODE_PROMPT,
      readbackOf(lane),
      WAITING_FOR_CASHIER,
    ]);
    expectCleanCalls(world);
  });

  it('[T01][F01] the cashier’s reject leaves the caller with no product information, back at the welcome, and the register can issue a new code', async () => {
    const world = await createStaffedWorld();
    const { lane, staffed } = await atReadback(world);
    expect(await press(world, staffed, '1')).toEqual([WAITING_FOR_CASHIER]);
    expect(await reject(world, lane)).toEqual(APPLIED);
    await advance(world, 0);
    const ended = heard(staffed);
    expect(ended).toEqual([PAIRING_NOT_COMPLETED, WELCOME_CHOICES]);
    expectRevealsNothing(world, ended);
    expect(linkOf(world, staffed)).toBeNull();
    expect(offerOf(world, lane)).toBeNull();
    expect(pairingOf(world, lane)).toEqual({ status: 'void', voidReason: 'cashierRejected' });
    expect(staffed.call.utterances()).not.toContain(CONNECTED);
    await issueCode(world, lane);
    expectCleanCalls(world);
  });

  it('[T01][F01] with no accept, nothing is said 1 ms before the acceptance time; at that time the call hears that pairing did not complete, the register can issue a new code, and a late accept links nothing', async () => {
    const world = await createStaffedWorld();
    const { lane, staffed } = await atReadback(world);
    // The timing comes from the app's configuration; by default it is the documented 30 seconds.
    const { pairAcceptMs } = world.testApp.config.timing;
    expect(pairAcceptMs).toBe(DEFAULT_ACCEPTANCE_MS);
    expect(await press(world, staffed, '1')).toEqual([WAITING_FOR_CASHIER]);
    const [offerId] = offersDelivered(lane);
    if (offerId === undefined) throw new Error('expected a pending caller');

    await advance(world, pairAcceptMs - 1);
    expect(heard(staffed)).toEqual([]);
    expect(pairingOf(world, lane).status).toBe('confirmed');
    expect(offerOf(world, lane)).not.toBeNull();

    await advance(world, 1);
    const ended = heard(staffed);
    expect(ended).toEqual([PAIRING_NOT_COMPLETED, WELCOME_CHOICES]);
    expectRevealsNothing(world, ended);
    expect(pairingOf(world, lane)).toEqual({ status: 'void', voidReason: 'notAccepted' });
    expect(offerOf(world, lane)).toBeNull();

    // The cashier's accept after the acceptance time links nothing and the call hears nothing.
    const late = await act(world, lane, { type: 'AcceptPair', offerId });
    expect(late.outcome).toBe('rejected');
    await advance(world, 0);
    expect(heard(staffed)).toEqual([]);
    expect(linkOf(world, staffed)).toBeNull();
    expect(pairingOf(world, lane)).toEqual({ status: 'void', voidReason: 'notAccepted' });
    await issueCode(world, lane);
    expectCleanCalls(world);
  });

  it('[T01][F01] a code that lapses at its 90 seconds while its readback waits: nothing announces the lapse, and the 1 that follows gets "Pairing did not complete" and offers nothing to the cashier', async () => {
    const world = await createStaffedWorld();
    // The code is issued and read back at the same moment, so its 90 seconds start at the readback.
    const { lane, staffed } = await atReadback(world);
    await advance(world, CODE_VALIDITY_MS - 1);
    expect(heard(staffed), 'once, for the silence after the question').toEqual([
      'Please say yes or no.',
    ]);
    expect(pairingOf(world, lane).status).toBe('reserved');
    await advance(world, 1);
    expect(heard(staffed)).toEqual([]);
    expect(pairingOf(world, lane)).toEqual({ status: 'void', voidReason: 'expired' });

    const refused = await press(world, staffed, '1');
    expect(refused).toEqual([PAIRING_NOT_COMPLETED, WELCOME_CHOICES]);
    expectRevealsNothing(world, refused);
    expect(offerOf(world, lane)).toBeNull();
    expect(offersDelivered(lane)).toEqual([]);
    expect(linkOf(world, staffed)).toBeNull();
    expectCleanCalls(world);
  });

  it('[T01][F01] speech at the welcome, in the code entry, at the readback and in the wait gets each place’s fixed prompt, the code entry keeps its digits, and no speech before the link reaches the intent provider', async () => {
    const world = await createStaffedWorld();
    const lane = openLane(world, LANE);
    await loadSample(world, lane);
    const code = await issueCode(world, lane);
    const staffed = await dial(world, CALLER);

    expect(await say(world, staffed, 'how many pineapple marmalades are on my bill')).toEqual([
      SPEECH_AT_WELCOME,
    ]);
    expect(await press(world, staffed, '2')).toEqual([CODE_PROMPT]);
    expect(await say(world, staffed, 'it is lane four with the quince')).toEqual([
      SPEECH_IN_CODE_ENTRY,
    ]);
    // Speech in the middle of the code: the digits typed so far are kept (EC-PAIR-04).
    expect(await press(world, staffed, code.slice(0, 3))).toEqual([]);
    expect(await say(world, staffed, 'what is the total for the marmalade')).toEqual([
      SPEECH_IN_CODE_ENTRY_OR_TYPE,
    ]);
    expect(await press(world, staffed, code.slice(3))).toEqual([readbackOf(lane)]);
    expect(await say(world, staffed, 'yes connect me and read my pineapple total')).toEqual([
      readbackOf(lane),
    ]);
    expect(pairingOf(world, lane).status).toBe('reserved');
    expect(await press(world, staffed, '1')).toEqual([WAITING_FOR_CASHIER]);
    expect(await say(world, staffed, 'how much is the marmalade')).toEqual([WAITING_FOR_CASHIER]);
    expect(pairingOf(world, lane).status).toBe('confirmed');
    expect(linesWith(world.testApp.capture, 'intent proposal')).toBe(0);
    expectNoProductText(world, staffed.call.utterances());

    expect(await accept(world, lane)).toEqual(APPLIED);
    await advance(world, 0);
    expect(heard(staffed)).toEqual([CONNECTED]);
    expectCleanCalls(world, ['pineapple', 'marmalade', 'quince']);
  });
});
