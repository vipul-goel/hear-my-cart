import { afterEach, describe, expect, it } from 'vitest';

import { closeAllTestApps } from '../../../support/harness.js';
import { checkWatchedLogs, closeCallers, linesOf, linesWith } from '../../voice/voice-call.js';
import {
  APPLIED,
  ATTEMPTS_PER_CALL,
  CODE_ATTEMPTS_USED,
  CODE_NOT_ACCEPTED,
  CODE_NOT_ACCEPTED_OR_TYPE,
  CODE_PROMPT,
  CONNECTED,
  DEFAULT_ENTRIES_PER_CALLER,
  DEFAULT_ENTRY_WINDOW_MS,
  TOO_MANY_CODES,
  WAITING_FOR_CASHIER,
  WELCOME_CHOICES,
  accept,
  advance,
  callPairingOf,
  createStaffedWorld,
  dial,
  expectCleanCalls,
  expectRevealsNothing,
  hangUp,
  heard,
  issueCode,
  linkOf,
  loadSample,
  openLane,
  otherCode,
  pairingOf,
  press,
  readbackOf,
  type StaffedCall,
  type StaffedWorld,
  type WatchedLane,
} from './staffed-call.js';

/*
 * The per-caller limit on code entries, through whole calls (docs/FEATURES.md section 8 "Pairing
 * codes"; docs/EDGE_CASES.md EC-PAIR-26; docs/TEST_PLAN.md T01). Code entries are limited per
 * caller, keyed by a keyed hash of the caller's number, across that number's calls; the limit and
 * its window are configuration, read here from the app's own configuration. Every test builds its
 * own app and dials numbers of its own, so no other call shares the limit.
 */

const LANE = 'Lane 4821';
const LATER_LANE = 'Lane 7356';
const LIMITED_CALLER = '+14155550131';
const OTHER_CALLER = '+14155550132';

/** The fixed words the pairing service logs for an entry over the limit. */
const LIMITED_ENTRY_LINE = 'pairing code entry refused';

afterEach(async () => {
  closeCallers();
  await closeAllTestApps();
  // The strict keypad check of every app this test created, after the apps have closed.
  checkWatchedLogs();
});

/** A call from `number` that pressed 2 at the welcome and is in the code entry. */
async function inCodeEntry(world: StaffedWorld, number: string): Promise<StaffedCall> {
  const staffed = await dial(world, number);
  expect(await press(world, staffed, '2')).toEqual([CODE_PROMPT]);
  return staffed;
}

/** The call confirms the readback it just heard, and the lane's cashier accepts it. */
async function confirmAndAccept(
  world: StaffedWorld,
  staffed: StaffedCall,
  lane: WatchedLane,
): Promise<void> {
  expect(await press(world, staffed, '1')).toEqual([WAITING_FOR_CASHIER]);
  expect(await accept(world, lane)).toEqual(APPLIED);
  await advance(world, 0);
  expect(heard(staffed)).toEqual([CONNECTED]);
  expect(linkOf(world, staffed)?.lane).toBe(lane.lane);
}

describe('[T01] the per-caller limit on code entries, through whole calls', () => {
  it('[T01][F01] one number’s calls use up its limit of code entries; the next entry, a correct code, gets the too-many-codes words and links nothing; another number pairs with that code; once the window has passed the first number pairs again', async () => {
    const world = await createStaffedWorld();
    const { capture } = world.testApp;
    // The limit and its window come from the app's configuration; by default they are the
    // documented 5 code entries in 10 minutes.
    const { windowMs, pairAttemptsPerWindow: limit } = world.testApp.config.rateLimit;
    expect(limit).toBe(DEFAULT_ENTRIES_PER_CALLER);
    expect(windowMs).toBe(DEFAULT_ENTRY_WINDOW_MS);
    const lane = openLane(world, LANE);
    await loadSample(world, lane);
    const code = await issueCode(world, lane);

    // The limited number's calls enter wrong codes until its limit is used up: each call has
    // three attempts, so the entries run across calls.
    let entries = 0;
    let step = 0;
    let current: StaffedCall | null = null;
    while (entries < limit) {
      current ??= await inCodeEntry(world, LIMITED_CALLER);
      const { failedAttempts } = callPairingOf(world, current);
      const lastAttempt = failedAttempts === ATTEMPTS_PER_CALL - 1;
      step = (step % 9) + 1;
      const heard = await press(world, current, otherCode(code, step));
      entries += 1;
      if (lastAttempt) {
        expect(heard).toEqual([CODE_ATTEMPTS_USED, WELCOME_CHOICES]);
        await hangUp(world, current);
        current = null;
      } else {
        expect(heard).toEqual([
          failedAttempts === 0 ? CODE_NOT_ACCEPTED : CODE_NOT_ACCEPTED_OR_TYPE,
        ]);
      }
    }
    expect(world.calls.length).toBeGreaterThan(Math.floor((limit - 1) / ATTEMPTS_PER_CALL));
    expect(linesWith(capture, LIMITED_ENTRY_LINE)).toBe(0);

    // The next entry is over the limit: even the correct code is not checked and links nothing,
    // and it uses none of the call's attempts.
    current ??= await inCodeEntry(world, LIMITED_CALLER);
    const attemptsBefore = callPairingOf(world, current).failedAttempts;
    expect(attemptsBefore).toBeLessThan(ATTEMPTS_PER_CALL);
    const limited = await press(world, current, code);
    expect(limited).toEqual([TOO_MANY_CODES, WELCOME_CHOICES]);
    expectRevealsNothing(world, limited);
    expect(callPairingOf(world, current)).toMatchObject({
      state: 'unpaired',
      lane: null,
      failedAttempts: attemptsBefore,
    });
    expect(linkOf(world, current)).toBeNull();
    expect(pairingOf(world, lane)).toEqual({ status: 'issued', voidReason: null });
    // The refusal is logged once, in fixed words, with no number, key or code (checked below).
    expect(linesOf(capture, LIMITED_ENTRY_LINE)).toHaveLength(1);

    // A call from another number pairs with that same code.
    const other = await inCodeEntry(world, OTHER_CALLER);
    expect(await press(world, other, code)).toEqual([readbackOf(lane)]);
    await confirmAndAccept(world, other, lane);
    await hangUp(world, current);
    await hangUp(world, other);

    // 1 ms before the window has passed since those entries, the limited number is still refused.
    const later = openLane(world, LATER_LANE);
    await loadSample(world, later);
    await advance(world, windowMs - 1);
    const laterCode = await issueCode(world, later);
    const again = await inCodeEntry(world, LIMITED_CALLER);
    const stillLimited = await press(world, again, laterCode);
    expect(stillLimited).toEqual([TOO_MANY_CODES, WELCOME_CHOICES]);
    expectRevealsNothing(world, stillLimited);
    expect(pairingOf(world, later)).toEqual({ status: 'issued', voidReason: null });
    expect(linesOf(capture, LIMITED_ENTRY_LINE)).toHaveLength(2);

    // Once the window has passed, the first number enters a code again, and it pairs.
    await advance(world, 1);
    expect(await press(world, again, '2')).toEqual([CODE_PROMPT]);
    expect(await press(world, again, laterCode)).toEqual([readbackOf(later)]);
    await confirmAndAccept(world, again, later);
    expect(linesOf(capture, LIMITED_ENTRY_LINE)).toHaveLength(2);
    expectCleanCalls(world);
  });
});
