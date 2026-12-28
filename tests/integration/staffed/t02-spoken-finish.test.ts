import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  NUMBER_A,
  ONE_COFFEE,
  TOTAL_A,
  WAITING_FOR_CASHIER,
  askAndSend,
  plainAnswer,
  reviewTotal,
  totalLine,
} from './helpers/index.js';
import { atLaneQuestion, linkedBySpeech, speak, type AtLane } from './spoken-support.js';

/*
 * A caller at a staffed checkout who says that they are finished (docs/TEST_PLAN.md, T02;
 * docs/FEATURES.md, F06 and section 6.2). There the cashier finishes the checkout: the words change
 * nothing on the register, no simulated cashier comes into being, and no request is ever reviewed by
 * itself. The shop is one in which a demo could be started, so that a simulated cashier could exist.
 */

/**
 * The last two are no fixed command. The model is made to read each of them as the caller being
 * done, also the question to the cashier: the worst it could do.
 */
const SENTENCES = [
  "I'm finished",
  "I'm finished.",
  'nothing else, thank you',
  'are you finished scanning',
] as const;

/** What the register, its screen and the pairing hold, and all that was sent to and by them. */
function registerOf({ world, cashier, caller }: AtLane): unknown {
  return {
    // The answers to the page's own heartbeats go on all the while.
    frames: cashier.received().filter(({ frame }) => frame.type !== 'Ack').length,
    writes: cashier.writes().length,
    page: structuredClone([cashier.bill(), cashier.cards(), cashier.pairing()]),
    basket: structuredClone(world.services.store.current(cashier.lane)?.basket),
    requests: structuredClone(world.services.requests.openCards(cashier.lane)),
    link: world.services.pairing.linkOf(caller.handle)?.lane,
  };
}

function expectNoSimulatedCashier({ shop }: AtLane): void {
  expect(shop.demos(), 'demos').toEqual([]);
  expect(shop.simulatedCashiers(), 'simulated cashiers').toBe(0);
}

/** The caller says it: they hear who finishes the checkout, and nothing at all has changed. */
async function expectCashierFinishes(at: AtLane, words: string): Promise<void> {
  const { world, caller } = at;
  world.model.whenAsked(words, plainAnswer({ kind: 'finish' }));
  const before = registerOf(at);
  const lines = await speak(world, caller, words);
  const text = lines.join(' ');
  expect(text, 'who finishes the checkout').toMatch(/\bcashier\b/i);
  expect(text).toMatch(/\bfinish(?:es|ed)?\b/i);
  expect(text, 'no review total').not.toMatch(/marked ready/i);
  await caller.hearEverythingOut();
  await world.pass(30_000);
  expect(caller.heard(), 'nothing follows by itself').toEqual([]);
  expect(registerOf(at), 'the register').toEqual(before);
  expect(caller.ended(), 'the call goes on').toBe(false);
  expectNoSimulatedCashier(at);
}

describe('[T02] "I\'m finished" on a staffed call', () => {
  it.each(SENTENCES)(
    '[T02][F06] "%s" with no request open: the call says that the cashier finishes the checkout, and nothing changes on the register',
    async (words) => {
      const at = await linkedBySpeech(NUMBER_A);
      await expectCashierFinishes(at, words);
      expect(at.cashier.bill().state).toBe('SCANNING');
      expect(await at.caller.press('3'), 'the call is alive').toEqual([totalLine(TOTAL_A)]);
      expect(await at.cashier.ready(), 'the cashier can').toEqual(APPLIED);
      expect(at.caller.heard()).toEqual([reviewTotal(TOTAL_A)]);
    },
  );

  it.each(SENTENCES)(
    '[T02][F06] "%s" with a request on the cashier’s screen: nothing changes, and the request still waits for its cashier',
    async (words) => {
      const at = await linkedBySpeech(NUMBER_A);
      const { world, cashier, caller } = at;
      await askAndSend(world, at, ONE_COFFEE);
      await caller.hearEverythingOut();
      await expectCashierFinishes(at, words);
      expect(cashier.card().status).toBe('DELIVERED');
    },
  );

  it.each(SENTENCES)(
    '[T02][F06] "%s" while the caller waits for the cashier’s accept finishes nothing and links nothing',
    async (words) => {
      const at = await linkedBySpeechUpToWait();
      const { world, cashier, caller } = at;
      const before = registerOf(at);
      expect(await speak(world, caller, words)).toEqual([WAITING_FOR_CASHIER]);
      expect(registerOf(at)).toEqual(before);
      expect(world.model.asked()).toEqual([]);
      expectNoSimulatedCashier(at);
      expect(await cashier.acceptPair()).toEqual(APPLIED);
      expect(caller.heard()).toHaveLength(1);
    },
  );

  it('[T02][F06] no request on a staffed call is ever reviewed by itself: it waits, unchanged, until just before it expires, and then its own cashier can still approve it', async () => {
    const at = await linkedBySpeech(NUMBER_A);
    const { world, cashier, caller } = at;
    await askAndSend(world, at, ONE_COFFEE);
    await caller.hearEverythingOut();
    const before = registerOf(at);
    for (let passed = 0; passed < 100_000; passed += 10_000) {
      await world.pass(10_000);
      expect(caller.heard(), 'nothing is said by itself').toEqual([]);
      expect(registerOf(at)).toEqual(before);
    }
    expect(cashier.card().status).toBe('DELIVERED');
    expectNoSimulatedCashier(at);
    expect(await cashier.approve()).toEqual(APPLIED);
    await world.pass(world.config.timing.coalesceMs);
    expect(caller.heard().length, 'the outcome').toBeGreaterThan(0);
    expect(cashier.bill().totalPaise).toBe(90_000);
  });
});

/** A caller who said the code and yes, and waits for the cashier. */
async function linkedBySpeechUpToWait(): Promise<AtLane> {
  const at = await atLaneQuestion(NUMBER_A);
  expect(await speak(at.world, at.caller, 'yes')).toEqual([WAITING_FOR_CASHIER]);
  await at.caller.hearEverythingOut();
  return at;
}
