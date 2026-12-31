import { describe, expect, it } from 'vitest';

import { ASK_ANOTHER, RECEIVED, TWO_COFFEES } from '../solo/helpers/words.js';
import {
  COFFEE_READBACK,
  RICE_READBACK,
  SENDING,
  billNowShows,
  reviewTotal,
  riceDiscountApplied,
  totalLine,
} from '../staffed/helpers/words.js';
import {
  AGENT_ENDED,
  CHECK_RICE,
  END_OF_INPUT,
  HOW_MANY,
  MAKE_IT_ONE,
  SOLO_FINISHED,
  agent,
  pressed,
  said,
} from './helpers/screen-words.js';
import { GUARD_MS, SAMPLE_TOTAL, expectNothingSent, openShop, startDemo } from './helpers/shop.js';

/*
 * The solo path of docs/DEMO_PLAN.md, section 2, typed at a terminal in both orders. A cashier has a
 * lane open all the while, which the simulated cashier of a solo demo must never reach.
 */

interface Request {
  readonly words: string;
  readonly readback: string;
  readonly outcome: string;
  /** The total of the bill after it, in paise. */
  readonly total: number;
}

const coffee = (total: number): Request => ({
  words: MAKE_IT_ONE,
  readback: COFFEE_READBACK,
  outcome: billNowShows('one packet', total),
  total,
});
const rice = (total: number): Request => ({
  words: CHECK_RICE,
  readback: RICE_READBACK,
  outcome: riceDiscountApplied(total),
  total,
});

const ORDERS = [
  {
    order: 'the coffee first',
    totals: '1,140, 900 and 860',
    requests: [coffee(90_000), rice(86_000)],
  },
  {
    order: 'the rice first',
    totals: '1,140, 1,100 and 860',
    requests: [rice(110_000), coffee(86_000)],
  },
] as const;

/** The quiet after the review total, by default. */
const QUIET_MS = 10_000;

describe('[T03] [F06] the solo path, typed at a terminal', () => {
  it.each(ORDERS)(
    '[T03] [F06] [F10] $order: 1, the question, each request with 1 and 9, then 8 and the quiet end; each change is told with its total, the review total is 860 rupees, and no card is on any lane',
    async ({ requests }) => {
      const shop = await openShop();
      await shop.openLane();
      const person = await shop.dial();
      await startDemo(person);
      for (const { words, readback, outcome } of requests) {
        // "Make it one" is about the coffee that was asked about just before.
        if (words === MAKE_IT_ONE) await person.says(HOW_MANY, TWO_COFFEES);
        await person.says(words, readback);
        await person.seesNothingFor(GUARD_MS);
        await person.presses('1', SENDING, RECEIVED);
        // A review begins by itself only 5 seconds after the receipt line.
        await person.seesNothingFor(4_500);
        await person.presses('9', outcome, ASK_ANOTHER);
      }

      // The quiet is never shorter than 10 seconds. How long it may be has a test of its own below.
      await person.presses('8', reviewTotal(86_000));
      await person.seesNothingFor(QUIET_MS - 1);
      expect(person.terminal.code()).toBeNull();
      await person.sees(...agent(SOLO_FINISHED), AGENT_ENDED);
      await person.isOver();
      expectNothingSent(shop);
    },
  );

  it.each(ORDERS)(
    '[T03] [F06] [F10] $order, over lines from a pipe that all come at once after the last scan, with 3 at each checkpoint: the totals are $totals rupees, a request that waits changes none of them, and no card is on any lane',
    async ({ requests }) => {
      const shop = await openShop();
      await shop.openLane();
      const person = await shop.dial('pipe');
      const typed: string[] = [];
      /** What is printed for each typed line, with the line itself first. */
      const printed: string[][] = [];
      const key = (keys: string, ...lines: readonly string[]): void => {
        typed.push(`/${keys}`);
        printed.push([pressed(keys), ...agent(...lines)]);
      };
      const sentence = (words: string, line: string): void => {
        typed.push(words);
        printed.push([said(words), ...agent(line)]);
      };

      await startDemo(person);
      let total = SAMPLE_TOTAL;
      key('3', totalLine(total));
      for (const request of requests) {
        if (request.words === MAKE_IT_ONE) sentence(HOW_MANY, TWO_COFFEES);
        sentence(request.words, request.readback);
        key('1', SENDING, RECEIVED);
        key('3', totalLine(total));
        key('9', request.outcome, ASK_ANOTHER);
        ({ total } = request);
        key('3', totalLine(total));
      }
      expect(total).toBe(86_000);

      for (const line of typed) await person.types(line);
      person.endInput();
      for (const lines of printed) await person.sees(...lines);
      await person.sees(...END_OF_INPUT);
      await person.isOver();
      expectNothingSent(shop);
    },
  );
});

describe('[T02] [F06] the quiet end of the solo path, typed at a terminal', () => {
  it('[T02] [F06] [F10] for a person who types each line two seconds after the last one was shown, the rice first, the closing words come 10 seconds after the review total was shown, to the millisecond', async () => {
    const shop = await openShop();
    const person = await shop.dial();
    await person.seesNothingFor(2_000);
    await startDemo(person);
    for (const { words, readback, outcome } of ORDERS[1].requests) {
      if (words === MAKE_IT_ONE) {
        await person.seesNothingFor(2_000);
        await person.says(HOW_MANY, TWO_COFFEES);
      }
      await person.seesNothingFor(2_000);
      await person.says(words, readback);
      await person.seesNothingFor(2_000);
      await person.presses('1', SENDING, RECEIVED);
      await person.seesNothingFor(2_000);
      await person.presses('9', outcome, ASK_ANOTHER);
    }
    await person.seesNothingFor(2_000);
    await person.presses('8', reviewTotal(86_000));
    const shownAt = shop.now();
    await person.seesNothingFor(QUIET_MS - 1);
    // The terminal has a timer from the moment a line comes until it is shown, and else none.
    expect(person.terminal.timers(), 'no line has come one millisecond before').toBe(0);
    expect(person.terminal.code()).toBeNull();
    await shop.pass(1);
    expect(person.terminal.timers(), 'a line has come after 10 seconds').toBe(1);
    await person.sees(...agent(SOLO_FINISHED), AGENT_ENDED);
    await person.isOver();
    // The closing words have been shown by then too, and the call is over.
    expect(shop.now() - shownAt).toBeLessThanOrEqual(2 * QUIET_MS);
  });
});
