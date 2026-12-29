import { describe, expect, it } from 'vitest';

import { expectNoKey, speak } from '../staffed/spoken-support.js';
import { SAY_YES_OR_NO } from '../staffed/t06-spoken-support.js';
import {
  BREAD_PRICE,
  BREAD_PRICE_REVIEWED,
  ITEMS,
  NUMBER_A,
  NUMBER_B,
  SAMPLE,
  TWO_PACKETS_SHOWN,
  billNowShows,
  openShop,
  plainAnswer,
  withdrawOffer,
  withdrawn,
  type Caller,
} from './helpers/index.js';
import {
  RECEIPT,
  STEP_MS,
  demoBySpeech,
  demoWithRequest,
  reviewsOf,
  sendRequest,
  type SentRequest,
} from './spoken-support.js';

/*
 * The simulated cashier begins its review by itself (docs/TEST_PLAN.md, T02; docs/FEATURES.md, F06
 * "Solo mode"). A caller who has no key to press must not wait for ever, one who wants the request
 * back must have the time to say so, and no request is reviewed twice.
 *
 * A request is sent with a fresh 1 here: no spoken word consents to it. The times count from the
 * moment the line that the request was received is sent.
 */

/** The review waits for the line to be over and then about 5 seconds: never within this time. */
const NOT_BEFORE_MS = 5_000;
/** 30 seconds after the receipt it begins, whatever the caller does; with room for a step or two. */
const LATEST_MS = 31_000;
const LONG_MS = 60_000;
/** The time in which the simulated cashier acts once 9 was pressed. */
const AT_ONCE_MS = 2_000;

const ONE_PACKET = billNowShows('one packet', 90_000);
const STATUS_QUESTION = 'What about my request?';
const COFFEE = 'instant coffee';

const statusesOf = ({ demo }: SentRequest): string[] => demo.cards.map(({ status }) => status);

/** One review, one outcome said once, and a bill that shows one coffee at 90000 paise. */
function expectReviewedOnce(sent: SentRequest): void {
  const { demo, ear } = sent;
  expect(demo.actions, 'one receipt, one approval').toEqual(['CardRendered', 'ApplyRequest']);
  expect(statusesOf(sent)).toEqual(['QUEUED', 'DELIVERED', 'APPROVED_PENDING', 'VERIFIED']);
  expect(demo.bill()?.totalPaise).toBe(90_000);
  expect(demo.bill()?.lines.find(({ sku }) => sku === ITEMS.coffee.sku)?.quantity).toBe(1);
  const outcomes = ear.text().filter((line) => line.includes(ONE_PACKET));
  expect(outcomes, 'the outcome, once').toHaveLength(1);
}

/** Listens until the review begins. Gives how long after the receipt line that was. */
async function reviewBegins(sent: SentRequest, mostMs = LATEST_MS): Promise<number> {
  const { demo, ear } = sent;
  await ear.until(() => reviewsOf(demo) > 0, mostMs, 'a review that begins by itself');
  return ear.passed;
}

/**
 * Hears the receipt line out and asks for the status in words: it is given, and then the offer to
 * withdraw is heard to its end, with its guard.
 */
async function askForOffer({ shop, caller, ear }: SentRequest): Promise<void> {
  shop.world.model.whenAsked(STATUS_QUESTION, plainAnswer({ kind: 'query', field: 'status' }));
  await caller.hearOut();
  const lines = await speak(shop.world, caller, STATUS_QUESTION);
  expect(lines.at(-1)).toBe(withdrawOffer(COFFEE));
  expect(lines[0]).toMatch(RECEIPT);
  expectNoKey(lines.slice(0, -1), 'the status names no key');
  ear.note(lines);
  await caller.hearReadbackOut();
}

describe('[T02] a review that begins by itself', () => {
  it('[T02][F06] with a caller who does nothing: not in the first 5 seconds of the receipt line, at the latest about 30 seconds after it, once; the caller hears the outcome once, and no line names a key', async () => {
    const sent = await demoWithRequest(await openShop(), NUMBER_A);
    const { demo, ear } = sent;
    await ear.pass(NOT_BEFORE_MS);
    expect(reviewsOf(demo), 'not at once').toBe(0);
    await reviewBegins(sent, LATEST_MS - NOT_BEFORE_MS);
    await ear.pass(LONG_MS);
    expectReviewedOnce(sent);
    expectNoKey(ear.text());
  });

  it('[T02][F06] a price review is closed in the same way, and nothing on the bill changes', async () => {
    const sent = await demoWithRequest(await openShop(), NUMBER_A, BREAD_PRICE);
    const { demo, ear } = sent;
    await ear.pass(NOT_BEFORE_MS);
    expect(reviewsOf(demo)).toBe(0);
    await reviewBegins(sent, LATEST_MS - NOT_BEFORE_MS);
    await ear.pass(LONG_MS);
    expect(reviewsOf(demo)).toBe(1);
    expect(demo.bill()?.totalPaise).toBe(SAMPLE);
    expect(ear.text().filter((line) => line.includes(BREAD_PRICE_REVIEWED))).toHaveLength(1);
    expectNoKey(ear.text());
  });

  it('[T02][F06] the receipt line said again names no key either, and the request is still reviewed once', async () => {
    const sent = await demoWithRequest(await openShop(), NUMBER_A);
    const { caller, ear } = sent;
    await ear.pass(3_000);
    const again = await caller.press('7');
    expect(again.join(' ')).toMatch(RECEIPT);
    expectNoKey(again);
    ear.note(again);
    await reviewBegins(sent);
    await ear.pass(LONG_MS);
    expectReviewedOnce(sent);
  });

  it('[T02][F06] what the caller does starts the wait again, but noise does not hold the review for ever: about 30 seconds after the receipt it begins', async () => {
    const sent = await demoWithRequest(await openShop(), NUMBER_A);
    const { caller, demo, ear } = sent;
    /** The caller is heard to speak, and no words ever come. */
    const noise = async (caller_: Caller, quietMs: number): Promise<void> => {
      caller_.relay.sendInfo({ name: 'clientSpeaking', value: 'on' });
      await ear.pass(500);
      caller_.relay.sendInfo({ name: 'clientSpeaking', value: 'off' });
      await ear.pass(quietMs);
    };
    await ear.pass(4_000);
    while (ear.passed < 24_000) {
      await noise(caller, 1_500);
      expect(reviewsOf(demo), `no review at ${String(ear.passed)} ms`).toBe(0);
    }
    while (reviewsOf(demo) === 0 && ear.passed < LATEST_MS) await noise(caller, 500);
    expect(reviewsOf(demo), 'it has begun').toBe(1);
    await ear.pass(LONG_MS);
    expectReviewedOnce(sent);
  });

  it('[T02][F06] a review that begins by itself in one demo does nothing in another', async () => {
    const shop = await openShop();
    const other = await demoBySpeech(shop, NUMBER_B);
    const quiet = shop.demoOf(other);
    const bill = JSON.stringify(quiet.bill());
    const sent = await demoWithRequest(shop, NUMBER_A);
    await reviewBegins(sent);
    await sent.ear.pass(LONG_MS);
    expectReviewedOnce(sent);
    expect(quiet.actions).toEqual([]);
    expect(quiet.cards).toEqual([]);
    expect(JSON.stringify(quiet.bill())).toBe(bill);
    expect(other.heard(), 'nothing is said to the other caller').toEqual([]);
  });

  it('[T02][F06] a second request after the first was reviewed is reviewed by itself too, once', async () => {
    const shop = await openShop();
    const first = await demoWithRequest(shop, NUMBER_A);
    await reviewBegins(first);
    await first.ear.pass(LONG_MS);
    expectReviewedOnce(first);
    const second = await sendRequest(shop, first.caller, BREAD_PRICE);
    await second.ear.pass(NOT_BEFORE_MS);
    expect(reviewsOf(second.demo), 'only the first so far').toBe(1);
    await second.ear.until(() => reviewsOf(second.demo) > 1, LATEST_MS, 'the second review');
    await second.ear.pass(LONG_MS);
    expect(reviewsOf(second.demo)).toBe(2);
  });
});

describe('[T02] a caller who wants the request back', () => {
  it('[T02][F06] asks for the status in words, is offered the withdrawal and thinks about it until long after the review was due: nothing was reviewed, a fresh 1 withdraws, and nothing is ever reviewed after it', async () => {
    const sent = await demoWithRequest(await openShop(), NUMBER_A);
    const { shop, caller, demo, ear } = sent;
    const receivedAt = shop.world.scheduler.now();
    await askForOffer(sent);
    // An offer nobody answers times out after 45 seconds: this is within them.
    await shop.world.pass(15_000);
    expect(shop.world.scheduler.now() - receivedAt, 'the 30 seconds are over').toBeGreaterThan(
      LATEST_MS,
    );
    expect(caller.heard(), 'the offer waits').toEqual([SAY_YES_OR_NO]);
    expect(reviewsOf(demo), 'not while the offer waits').toBe(0);
    expect(statusesOf(sent)).toEqual(['QUEUED', 'DELIVERED']);

    ear.note(await caller.press('1'));
    await ear.pass(LONG_MS);
    expect(ear.text().join(' ')).toContain(withdrawn(COFFEE, TWO_PACKETS_SHOWN));
    expect(statusesOf(sent)).toEqual(['QUEUED', 'DELIVERED', 'WITHDRAWN']);
    expect(reviewsOf(demo), 'never reviewed').toBe(0);
    expect(demo.bill()?.totalPaise).toBe(SAMPLE);
  });

  it('[T02][F06] keeps it with 2: the line for it does not name 9, and the review then begins by itself, once', async () => {
    const sent = await demoWithRequest(await openShop(), NUMBER_A);
    const { caller, ear } = sent;
    await askForOffer(sent);
    const kept = await caller.press('2');
    expect(kept.join(' ')).toMatch(/not withdrawn/i);
    expect(kept.join(' ')).not.toMatch(/\b9\b|\bnine\b/i);
    ear.note(kept);
    await reviewBegins(sent);
    await ear.pass(LONG_MS);
    expectReviewedOnce(sent);
  });
});

describe('[T02] 9 and the review that begins by itself', () => {
  it('[T02][F06] 9 begins the review at once, and none begins by itself after it', async () => {
    const sent = await demoWithRequest(await openShop(), NUMBER_A);
    const { caller, demo, ear } = sent;
    ear.note(await caller.press('9'));
    await ear.pass(AT_ONCE_MS);
    expect(reviewsOf(demo), 'at once').toBe(1);
    await ear.pass(LONG_MS);
    expectReviewedOnce(sent);
    expectNoKey(ear.text());
  });

  it('[T02][F06] 9 at and around the very moment at which the review begins by itself: it is reviewed once, and the outcome is said once', async () => {
    // Every shop has the same clock and the same random source: the moment is the same in each.
    const probe = await demoWithRequest(await openShop(), NUMBER_A);
    const within = await reviewBegins(probe);
    const exact = await demoWithRequest(await openShop(), NUMBER_A);
    await exact.ear.pass(within - STEP_MS);
    while (reviewsOf(exact.demo) === 0 && exact.ear.passed < within) await exact.ear.pass(1);
    expect(reviewsOf(exact.demo), 'the moment is found').toBe(1);
    const moment = exact.ear.passed;
    for (const { ear } of [probe, exact]) await ear.pass(LONG_MS);

    for (const offset of [-1_000, -STEP_MS, -2, -1, 0, 1, STEP_MS, 1_000]) {
      const sent = await demoWithRequest(await openShop(), NUMBER_A);
      const { caller, demo, ear } = sent;
      await ear.pass(moment + offset);
      expect(reviewsOf(demo), `before the 9 at ${String(offset)} ms`).toBe(offset < 0 ? 0 : 1);
      ear.note(await caller.press('9'));
      await ear.pass(LONG_MS);
      expectReviewedOnce(sent);
    }
  });
});
