import type { CallMessage } from '@hear-my-cart/server/services';
import { afterEach, describe, expect, it } from 'vitest';

import { closeAllTestApps } from '../../../support/harness.js';
import { checkWatchedLogs, closeCallers } from '../../voice/voice-call.js';
import {
  APPLIED,
  CODE_PROMPT,
  CONNECTED,
  WAITING_FOR_CASHIER,
  WELCOME,
  accept,
  act,
  advance,
  basketOf,
  codesDelivered,
  createStaffedWorld,
  dial,
  expectCleanCalls,
  heard,
  isDigitsOnly,
  issueCode,
  linesBeforeLink,
  linkOf,
  loadSample,
  newDeliveries,
  offerOf,
  offersDelivered,
  openLane,
  pairingOf,
  press,
  readbackOf,
  scan,
  settle,
  stringsIn,
  type StaffedCall,
  type StaffedWorld,
  type WatchedLane,
} from './staffed-call.js';

/*
 * Two lanes and two staffed calls at once through the real app (docs/FEATURES.md F01 criterion 9;
 * docs/EDGE_CASES.md EC-PAIR-13 and EC-PAIR-21; docs/TEST_PLAN.md T01): each call pairs with its
 * own lane's code, and neither call hears or receives through the bus, nor either register
 * receives, anything of the other.
 */

const LANE_A = 'Lane 4821';
const LANE_B = 'Lane 7356';
// The totals the calls must hear, written out by hand: lane A holds the sample basket, lane B two
// scanned items and then a second tea. They are not read from the store being tested.
const WORDS_A = 'one thousand one hundred forty rupees';
const WORDS_B = 'two hundred sixty rupees';
const WORDS_B2 = 'four hundred twenty rupees';
/** What is said of lane B's items as it is marked ready: a loaf of bread and two teas. */
const ITEMS_B2 = 'Two different items are on your bill, three units in all.';
const CALLER_A = '+14155550101';
const CALLER_B = '+14155550102';

afterEach(async () => {
  closeCallers();
  await closeAllTestApps();
  // The strict keypad check of every app this test created, after the apps have closed.
  checkWatchedLogs();
});

/**
 * Fails when anything delivered to `own`'s register concerns the other lane or the other lane's
 * call: its label, its basket, its codes, its pending caller's offers, the call's handle, number or
 * call identifier. Every event delivered to `own` is of `own`'s basket.
 * A value of digits alone (a code, the number without its plus sign) is looked for in the string
 * values of each message only, because a number in a message (an expiry time, a sequence number)
 * could hold it by chance; every other value is looked for in the whole message.
 */
function expectNothingOfTheOther(
  world: StaffedWorld,
  own: WatchedLane,
  other: WatchedLane,
  otherCall: StaffedCall,
): void {
  const ownBasket = basketOf(world, own).id;
  const foreign = [
    other.lane,
    basketOf(world, other).id,
    ...codesDelivered(other),
    ...offersDelivered(other),
    otherCall.handle,
    otherCall.callSid,
    otherCall.number,
    otherCall.number.slice(1),
  ];
  // The other lane's register did receive these, so their absence here means something.
  expect(codesDelivered(other).length).toBeGreaterThan(0);
  expect(offersDelivered(other).length).toBeGreaterThan(0);
  expect(own.messages.length).toBeGreaterThan(0);
  for (const message of own.messages) {
    const text = JSON.stringify(message);
    const strings = stringsIn(message);
    for (const value of foreign) {
      if (isDigitsOnly(value)) {
        for (const string of strings) expect(string).not.toContain(value);
      } else {
        expect(text).not.toContain(value);
      }
    }
    if (message.kind === 'event') expect(message.event.basketId).toBe(ownBasket);
  }
}

/**
 * What the bus delivers to a call when the cashier of `lane` accepts it: its link to the lane's
 * current basket generation, then the announcement that it is linked.
 */
function linkedTo(world: StaffedWorld, lane: WatchedLane): CallMessage[] {
  const { id, generation } = basketOf(world, lane);
  return [
    { kind: 'link', link: { lane: lane.lane, basketId: id, generation } },
    { kind: 'announcement', announcement: { kind: 'pairingLinked' } },
  ];
}

describe('[T01] two lanes and two staffed calls at once through the real app', () => {
  it('[T01][F01] each call pairs with its own lane by its own code, hears and receives nothing while the other lane’s cashier accepts or acts, and hears only its own lane’s total, before and after the other lane changes; neither register receives anything of the other lane’s call', async () => {
    const world = await createStaffedWorld();
    const laneA = openLane(world, LANE_A);
    const laneB = openLane(world, LANE_B);
    // Two different baskets: the sample on lane A, two scanned items on lane B.
    await loadSample(world, laneA);
    await scan(world, laneB, 'TEA');
    await scan(world, laneB, 'BRD');
    const wordsA = WORDS_A;
    const wordsB = WORDS_B;
    expect(wordsA).not.toContain(wordsB);
    expect(wordsB).not.toContain(wordsA);

    const codeA = await issueCode(world, laneA);
    const codeB = await issueCode(world, laneB);
    expect(codeA).not.toBe(codeB);
    // Each code is shown only on the register that issued it.
    expect(codesDelivered(laneA)).toEqual([codeA]);
    expect(codesDelivered(laneB)).toEqual([codeB]);

    const callA = await dial(world, CALLER_A);
    const callB = await dial(world, CALLER_B);
    expect(await press(world, callA, '2')).toEqual([CODE_PROMPT]);
    expect(await press(world, callB, '2')).toEqual([CODE_PROMPT]);
    expect(await press(world, callA, codeA)).toEqual([readbackOf(laneA)]);
    expect(await press(world, callB, codeB)).toEqual([readbackOf(laneB)]);
    expect(pairingOf(world, laneA).status).toBe('reserved');
    expect(pairingOf(world, laneB).status).toBe('reserved');

    // Call A confirms first: its pending caller appears on lane A's register only.
    expect(await press(world, callA, '1')).toEqual([WAITING_FOR_CASHIER]);
    expect(offerOf(world, laneA)).not.toBeNull();
    expect(offerOf(world, laneB)).toBeNull();
    expect(offersDelivered(laneA)).toHaveLength(1);
    expect(offersDelivered(laneB)).toHaveLength(0);
    expect(await press(world, callB, '1')).toEqual([WAITING_FOR_CASHIER]);
    expect(offersDelivered(laneB)).toHaveLength(1);
    expect(offersDelivered(laneA)).toHaveLength(1);
    expect(offersDelivered(laneB)[0]).not.toBe(offersDelivered(laneA)[0]);

    // Nothing reached either call through the bus before a link.
    expect(newDeliveries(callA)).toEqual([]);
    expect(newDeliveries(callB)).toEqual([]);

    // Lane B's cashier cannot accept lane A's pending caller: refused, and nothing changes.
    const [offerOfA] = offersDelivered(laneA);
    if (offerOfA === undefined) throw new Error('expected lane A’s offer');
    const crossed = await act(world, laneB, { type: 'AcceptPair', offerId: offerOfA });
    expect(crossed.outcome).toBe('rejected');
    await settle(world);
    expect(pairingOf(world, laneA).status).toBe('confirmed');
    expect(pairingOf(world, laneB).status).toBe('confirmed');
    expect(heard(callA)).toEqual([]);
    expect(heard(callB)).toEqual([]);
    expect(newDeliveries(callA)).toEqual([]);
    expect(newDeliveries(callB)).toEqual([]);

    // Lane B's cashier accepts its own caller while call A waits: call A hears and receives
    // nothing.
    expect(await accept(world, laneB)).toEqual(APPLIED);
    await settle(world);
    expect(heard(callB)).toEqual([CONNECTED]);
    expect(heard(callA)).toEqual([]);
    expect(newDeliveries(callB)).toEqual(linkedTo(world, laneB));
    expect(newDeliveries(callA)).toEqual([]);
    expect(linkOf(world, callB)?.lane).toBe(laneB.lane);
    expect(linkOf(world, callA)).toBeNull();
    expect(pairingOf(world, laneA).status).toBe('confirmed');

    expect(await accept(world, laneA)).toEqual(APPLIED);
    await settle(world);
    expect(heard(callA)).toEqual([CONNECTED]);
    expect(heard(callB)).toEqual([]);
    expect(newDeliveries(callA)).toEqual(linkedTo(world, laneA));
    expect(newDeliveries(callB)).toEqual([]);
    expect(linkOf(world, callA)?.lane).toBe(laneA.lane);
    expect(linkOf(world, callB)?.lane).toBe(laneB.lane);

    // Each asks for its total and hears its own lane's basket only.
    const totalA = await press(world, callA, '3');
    expect(totalA).toEqual([`Your current total is ${wordsA}.`]);
    expect(totalA[0]).not.toContain(wordsB);
    const totalB = await press(world, callB, '3');
    expect(totalB).toEqual([`Your current total is ${wordsB}.`]);
    expect(totalB[0]).not.toContain(wordsA);
    expect(heard(callA)).toEqual([]);

    // Caller A asks for the total while lane B's cashier scans tea (EC-PAIR-21), and the bus
    // delivers it to neither call. Call B was told its total a moment ago and may still be hearing
    // it, so the total that the scan made stale is corrected, once, for call B alone (EC-FRESH-07).
    // That call B also reads the tea by itself is left out here, as `heard` does.
    callA.call.press('3');
    await scan(world, laneB, 'TEA');
    const { alertQuietMs, coalesceMs } = world.testApp.config.timing;
    await advance(world, alertQuietMs + coalesceMs);
    const wordsB2 = WORDS_B2;
    expect(wordsB2).not.toBe(wordsB);
    expect(wordsA).not.toContain(wordsB2);
    expect(wordsB2).not.toContain(wordsA);
    const answerA = heard(callA);
    expect(answerA).toEqual([`Your current total is ${wordsA}.`]);
    expect(answerA[0]).not.toContain(wordsB2);
    const correctedB = heard(callB);
    expect(correctedB).toEqual([`Your current total is ${wordsB2}.`]);
    expect(correctedB[0]).not.toContain(wordsA);
    expect(correctedB[0]).not.toContain(laneA.lane);
    expect(newDeliveries(callA)).toEqual([]);
    expect(newDeliveries(callB)).toEqual([]);

    // A change on lane B that its call does hear: the cashier marks lane B ready, and lane B's
    // call reads its review total (docs/FEATURES.md, section 3.1, step 15). Call A hears and
    // receives nothing of it.
    expect(await act(world, laneB, { type: 'Ready' })).toEqual(APPLIED);
    await advance(world, alertQuietMs + coalesceMs);
    expect(newDeliveries(callB)).toEqual([
      { kind: 'announcement', announcement: { kind: 'basketReady' } },
    ]);
    const heardB = heard(callB);
    expect(heardB).toEqual([
      `Your basket is marked ready for checkout. ${ITEMS_B2} Your current total is ${wordsB2}. Shall I read every item?`,
    ]);
    expect(heardB[0]).not.toContain(wordsA);
    expect(heardB[0]).not.toContain(laneA.lane);
    expect(heard(callA)).toEqual([]);
    expect(newDeliveries(callA)).toEqual([]);

    // Once lane B's changes have settled, call A asks again: its own total, unchanged.
    expect(basketOf(world, laneA).totalPaise).toBe(114_000);
    const againA = await press(world, callA, '3');
    expect(againA).toEqual([`Your current total is ${wordsA}.`]);
    expect(againA[0]).not.toContain(wordsB);
    expect(againA[0]).not.toContain(wordsB2);
    // Lane B's caller hears its own lane's new total.
    const totalB2 = await press(world, callB, '3');
    expect(totalB2).toEqual([`Your current total is ${wordsB2}.`]);
    expect(heard(callA)).toEqual([]);
    expect(newDeliveries(callA)).toEqual([]);
    expect(newDeliveries(callB)).toEqual([]);

    // No speech of one lane reached the other lane's call.
    for (const line of callA.call.utterances()) {
      expect(line).not.toContain(laneB.lane);
      expect(line).not.toContain(wordsB);
      expect(line).not.toContain(wordsB2);
    }
    for (const line of callB.call.utterances()) {
      expect(line).not.toContain(laneA.lane);
      expect(line).not.toContain(wordsA);
    }
    // Before "Connected", each call heard the welcome and its own pairing path, nothing more.
    expect(linesBeforeLink(callA)).toEqual([
      WELCOME,
      CODE_PROMPT,
      readbackOf(laneA),
      WAITING_FOR_CASHIER,
    ]);
    expect(linesBeforeLink(callB)).toEqual([
      WELCOME,
      CODE_PROMPT,
      readbackOf(laneB),
      WAITING_FOR_CASHIER,
    ]);

    // Nothing delivered to either register concerns the other lane or its call.
    expectNothingOfTheOther(world, laneA, laneB, callB);
    expectNothingOfTheOther(world, laneB, laneA, callA);
    expectCleanCalls(world);
  });
});
