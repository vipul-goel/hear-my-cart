import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  CHECKOUT_COMPLETED,
  LANE_CANCELLED,
  LANE_RESET,
  ONE_COFFEE,
  READY_TOTAL_STALE,
  reviewTotal,
} from './helpers/index.js';
import { Ear, ITEMS, readOut, timeline, type Listening } from './reading-support.js';
import { QUESTIONS } from './t06-spoken-support.js';

/*
 * The cashier completes the checkout before the shopper has heard the line at Ready
 * (docs/FEATURES.md, F03 and section 6.6; docs/EDGE_CASES.md, EC-READY-07 and EC-READY-16;
 * docs/TEST_PLAN.md, T11). Whole calls through the relay, with the actions of the register page: the
 * link of the call ends in the same step as the checkout, and the final bill has to come all the same.
 *
 * The register refuses Ready while a request is open, and an edit takes READY back. So the line can
 * only wait for the answer to a readback.
 */

const SAMPLE = 114_000;
const READY_LINE = reviewTotal(SAMPLE);
/** What of the line at Ready is the bill: neither that it is ready, nor an offer. */
const FINAL_BILL =
  'Four different items are on your bill, five units in all. Your current total is one thousand one hundred forty rupees.';

const READING = [
  { reading: 'every item', words: null },
  { reading: 'only the total', words: 'Only totals.' },
  { reading: 'nothing', words: 'Stop reading.' },
] as const;

/** The sample bill was read out, and so much is read from now on. */
async function listening(words: string | null = null): Promise<Listening> {
  const open = await readOut('sample');
  if (words !== null) {
    await open.ear.answer(words);
    await open.ear.quiet();
  }
  return open;
}

/** The cashier marks the basket ready, and the line for it plays for so long. */
async function readyFor({ ear, cashier }: Listening, ms: number): Promise<void> {
  const from = ear.count;
  expect(await ear.during(cashier.ready())).toEqual(APPLIED);
  expect(ear.since(from)).toEqual([READY_LINE]);
  await ear.pass(ms);
}

/** The cashier completes the checkout. Gives all that was said from then until well after the end. */
async function completed({ ear, cashier, caller }: Listening): Promise<string[]> {
  const from = ear.count;
  expect(cashier.bill().state).toBe('READY');
  expect(await ear.during(cashier.end())).toEqual(APPLIED);
  expect(caller.ended(), 'the call is over').toBe(true);
  // A yes while the last words are said. It has nothing to answer.
  await ear.pass(1_000);
  await ear.say('Yes.');
  await ear.pass(20_000);
  expect(cashier.cards(), 'nothing is sent').toEqual([]);
  return ear.since(from);
}

describe('[T11][F03] the checkout is completed while the line at Ready waits for the answer to a readback', () => {
  it.each(READING)(
    '[T11][T06][F03] with $reading read: the final bill in one line, the closing words, and nothing after them; a yes then sends nothing (EC-READY-16)',
    async ({ words }) => {
      const open = await listening(words);
      const { ear, cashier, world } = open;
      world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
      const from = ear.count;
      await ear.say(ONE_COFFEE.words);
      const question = await ear.until(QUESTIONS.draft, 6_000, from);
      await ear.heardOut(question);
      expect(await ear.during(cashier.ready())).toEqual(APPLIED);
      await ear.pass(1_000);
      expect(ear.since(from), 'nothing while the question waits').toEqual([QUESTIONS.draft]);
      expect(await completed(open), timeline(ear)).toEqual([FINAL_BILL, CHECKOUT_COMPLETED]);
    },
  );
});

describe('[T11][F03] the checkout is completed after the line at Ready was said', () => {
  it.each(READING)(
    '[T11][F03] a sound cut it off, with $reading read: the final bill and the closing words (EC-READY-07)',
    async ({ words }) => {
      const open = await listening(words);
      await readyFor(open, 4_000);
      await open.ear.noise();
      expect(await completed(open), timeline(open.ear)).toEqual([FINAL_BILL, CHECKOUT_COMPLETED]);
    },
  );

  it('[T11][F03] it was heard to its end: the closing words alone', async () => {
    const open = await listening();
    await readyFor(open, 0);
    await open.ear.heardOut();
    await open.ear.pass(1_000);
    expect(await completed(open), timeline(open.ear)).toEqual([CHECKOUT_COMPLETED]);
  });

  it('[T11][F03] it was cut off, said again and heard: the closing words alone', async () => {
    const open = await listening();
    const { ear } = open;
    await readyFor(open, 4_000);
    await ear.noise();
    const again = await ear.until(READY_LINE, 10_000, ear.count);
    await ear.heardOut(again);
    await ear.pass(1_000);
    expect(await completed(open), timeline(ear)).toEqual([CHECKOUT_COMPLETED]);
  });

  it.each(['No.', 'Stop.'])(
    '[T11][F03] "%s" cut it off before the words up to its offer can have been said: the final bill; and after that time the closing words alone',
    async (words) => {
      for (const [ms, closing] of [
        [9_000, [FINAL_BILL, CHECKOUT_COMPLETED]],
        [13_800, [CHECKOUT_COMPLETED]],
      ] as const) {
        const { world, caller, cashier } = await listening();
        expect(await cashier.ready()).toEqual(APPLIED);
        // The voice is slow enough from here on for the line to play on at that time.
        const held = () => world.services.store.current(cashier.lane)?.basket ?? cashier.bill();
        const ear = new Ear(world, caller, held, { wordMs: 500 });
        const open: Listening = { world, caller, cashier, ear };
        expect(ear.since(0)).toEqual([READY_LINE]);
        await ear.pass(ms);
        expect(open.ear.playing(), 'the line still plays').toHaveLength(1);
        await open.ear.say(words);
        await open.ear.heardOut();
        expect(await completed(open), timeline(open.ear)).toEqual(closing);
      }
    },
  );

  /** The register sends no updates, the basket is marked ready, and the line without a total is heard. */
  async function readyWhileStale(open: Listening): Promise<void> {
    const { ear, world, cashier } = open;
    cashier.stopHeartbeats();
    await ear.pass(world.config.timing.staleAfterMs);
    await ear.quiet();
    const from = ear.count;
    expect(await ear.during(cashier.ready())).toEqual(APPLIED);
    await ear.quiet();
    expect(ear.since(from), timeline(ear)).toEqual([READY_TOTAL_STALE]);
  }

  it.each(READING)(
    '[T11][T13][F03] the register sent no updates at Ready and does again, with $reading read: nothing comes by itself, and the final bill before the closing words (EC-FRESH-13)',
    async ({ words }) => {
      const open = await listening(words);
      const { ear, cashier } = open;
      await readyWhileStale(open);
      const from = ear.count;
      await ear.during(cashier.startHeartbeats());
      await ear.quiet();
      expect(ear.since(from), timeline(ear)).toEqual([]);
      expect(await completed(open), timeline(ear)).toEqual([FINAL_BILL, CHECKOUT_COMPLETED]);
    },
  );

  it('[T11][T13][F03] the same, and 7 then gives the line with the total, which is heard: the closing words alone (EC-FRESH-13)', async () => {
    const open = await listening();
    const { ear, cashier } = open;
    await readyWhileStale(open);
    await ear.during(cashier.startHeartbeats());
    expect(await ear.press('7')).toEqual([READY_LINE]);
    await ear.quiet();
    expect(await completed(open), timeline(ear)).toEqual([CHECKOUT_COMPLETED]);
  });

  it.each([
    ['cancelled', LANE_CANCELLED],
    ['reset', LANE_RESET],
  ] as const)(
    '[T11][F03] it was cut off, and the checkout is %s instead: no final bill',
    async (how, closing) => {
      const open = await listening();
      const { ear, cashier } = open;
      await readyFor(open, 4_000);
      await ear.noise();
      const from = ear.count;
      if (how === 'reset') expect(await ear.during(cashier.reset())).toEqual(APPLIED);
      else {
        // End cancels a basket that is not ready any more.
        expect(await ear.during(cashier.scan(ITEMS.tea))).toEqual(APPLIED);
        expect(await ear.during(cashier.end())).toEqual(APPLIED);
      }
      await ear.pass(20_000);
      const said = ear.since(from);
      expect(said.at(-1), timeline(ear)).toBe(closing);
      expect(said.join(' ')).not.toContain('different items are on your bill');
    },
  );
});
