import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  BRISK_WORD_MS,
  CHECKOUT_COMPLETED,
  LANE_CANCELLED,
  LANE_RESET,
  NOTHING_SCANNED,
  ONE_COFFEE,
  READY_TOTAL_STALE,
  billNowShows,
  playingMs,
  reviewTotal,
} from './helpers/index.js';
import {
  Ear,
  ITEMS,
  audit,
  factsOf,
  justLinked,
  readOut,
  scanAll,
  tellingsOf,
  timeline,
  type ItemFacts,
  type Listening,
  type Utterance,
} from './reading-support.js';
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

/*
 * The cashier is quicker than the voice: items are scanned faster than they are read, the basket is
 * marked ready, and the checkout is completed before the reading has told all of it. Every item is to be
 * told all the same (docs/FEATURES.md, F03, criteria 17 and 18): what the call has not told yet comes in
 * the reading's own sentences, then the final bill where the line at Ready was not heard, then the
 * closing words. On the event tracker of the server itself, at the pace of a brisk voice. Each sentence is
 * reported as played when it ends.
 */
describe('[T11][F03] the checkout is completed before the reading has told every item', () => {
  const { coffee, rice, bread, tea, filterCoffee } = ITEMS;
  const FIVE = [coffee, rice, bread, tea, filterCoffee] as const;
  const COFFEE_LINE = 'Instant coffee, two hundred grams, two hundred forty rupees.';
  const FOUR_ITEMS =
    'Rice, four hundred rupees, and bread, one hundred rupees, and tea, one hundred sixty rupees, and filter coffee, two hundred sixty rupees.';
  const FIVE_ON_BILL =
    'Five different items are on your bill, one of each. Your current total is one thousand one hundred sixty rupees.';
  const ANY_READY_LINE = /^Your basket is marked ready for checkout\. /;
  /** How many changes one line of the reading tells at most. */
  const MOST_IN_A_LINE = 4;

  const onEventTracker = { app: 'failClosed', env: { PLAYBACK_TRACKER: 'event' } } as const;

  /** An empty bill on a linked call, with nothing playing and the reading set by these words, if any. */
  async function emptyBill(words: string | null = null): Promise<Listening> {
    const open = await justLinked('empty', onEventTracker);
    expect(open.world.config.playbackTracker).toBe('event');
    await open.ear.quiet(5_000);
    if (words !== null) {
      await open.ear.answer(words);
      await open.ear.quiet(5_000);
    }
    return open;
  }

  /** The sample bill, read out, and then one more tea, whose line is just beginning to play. */
  async function teaIsBeingRead(): Promise<Listening> {
    const open = await readOut('sample', onEventTracker);
    await scanAll(open, tea);
    await open.ear.until('Tea again. Two boxes now, three hundred twenty rupees.');
    return open;
  }

  /** Five items, one each half second. The line of the first one still plays after the last. */
  async function fiveQuickScans(open: Listening): Promise<void> {
    for (const item of FIVE) {
      await scanAll(open, item);
      await open.ear.pass(500);
    }
  }

  /** The basket is marked ready, and the line for it has begun to play. */
  async function readyBegins({ ear, cashier }: Listening): Promise<Utterance> {
    const from = ear.count;
    expect(await ear.during(cashier.ready())).toEqual(APPLIED);
    const line = await ear.until(ANY_READY_LINE, 30_000, from);
    await ear.pass(
      Math.max(0, line.endsAt - playingMs(line.text, BRISK_WORD_MS) - ear.world.now()),
    );
    await ear.pass(2_000);
    expect(ear.playing(), 'the line at Ready plays').toEqual([line]);
    return line;
  }

  /**
   * The cashier completes the checkout, and all that is said from then on is heard to its end. The
   * message that ends the call goes out after the last of it.
   */
  async function lastWords({ ear, cashier, caller }: Listening): Promise<string[]> {
    const from = ear.count;
    expect(cashier.bill().state).toBe('READY');
    expect(await ear.during(cashier.end())).toEqual(APPLIED);
    await ear.quiet();
    expect(caller.ended(), 'the call is over').toBe(true);
    const said = ear.since(from);
    expect(said.at(-1), timeline(ear)).toBe(CHECKOUT_COMPLETED);
    expect(caller.relay.messages().slice(-2), 'the last message ends the call').toMatchObject([
      { type: 'text', token: CHECKOUT_COMPLETED },
      { type: 'end' },
    ]);
    return said;
  }

  /** What these lines tell of the items, and that none of them tells more than it may. */
  function toldIn(lines: readonly string[]): Record<string, ItemFacts> {
    for (const line of lines) {
      expect(factsOf(line).items.size, line).toBeLessThanOrEqual(MOST_IN_A_LINE);
    }
    const told = lines.flatMap((line) => [...factsOf(line).items]);
    expect(new Set(told.map(([name]) => name)).size, 'each item once').toBe(told.length);
    return Object.fromEntries(told);
  }

  /** Over the whole call the reading has named each of the five items in one line and no other. */
  function expectEachNamedOnce({ ear, cashier }: Listening): void {
    for (const item of FIVE) {
      expect(tellingsOf(ear.since(0), item), timeline(ear)).toHaveLength(1);
    }
    // The line at Ready and the final bill may both give the total. No item and no price is repeated.
    audit(ear, cashier.bill(), { mayRepeat: ({ text }) => text === FIVE_ON_BILL });
  }

  describe('[T11][F03] what was not told comes before the closing words', () => {
    it('[T11][F03] five quick scans, and the line at Ready was not cut off: the four unread items, and the closing words', async () => {
      const open = await emptyBill();
      await fiveQuickScans(open);
      await readyBegins(open);
      expect(await lastWords(open), timeline(open.ear)).toEqual([FOUR_ITEMS, CHECKOUT_COMPLETED]);
      expectEachNamedOnce(open);
    });

    it('[T11][F03] five quick scans, and a sound cut the line at Ready off: the four unread items, the final bill, and the closing words', async () => {
      const open = await emptyBill();
      await fiveQuickScans(open);
      await readyBegins(open);
      await open.ear.noise();
      expect(await lastWords(open), timeline(open.ear)).toEqual([
        FOUR_ITEMS,
        FIVE_ON_BILL,
        CHECKOUT_COMPLETED,
      ]);
      expectEachNamedOnce(open);
    });

    it('[T11][F03] five scans at once, none of them told: four in one line and the fifth in the next, none left out', async () => {
      const open = await justLinked('empty', onEventTracker);
      await open.ear.until(NOTHING_SCANNED);
      await scanAll(open, ...FIVE);
      await readyBegins(open);
      expect(await lastWords(open), timeline(open.ear)).toEqual([
        'Instant coffee, two hundred forty rupees, and rice, four hundred rupees, and bread, one hundred rupees, and tea, one hundred sixty rupees.',
        'Filter coffee, two hundred grams, two hundred sixty rupees.',
        CHECKOUT_COMPLETED,
      ]);
      expectEachNamedOnce(open);
    });

    it('[T11][F03] a count, a discount, a removal, a new item and a count that changed again: five changes in two lines, each as the bill is when the checkout is completed', async () => {
      const open = await teaIsBeingRead();
      const { ear, cashier } = open;
      await ear.during(cashier.setQuantity(coffee, 1));
      await ear.during(cashier.applyRiceOffer());
      await ear.during(cashier.setQuantity(bread, 0));
      await scanAll(open, filterCoffee, tea);
      await readyBegins(open);
      await ear.noise();
      const said = await lastWords(open);
      const [finalBill = ''] = said.slice(-2);
      const untold = said.slice(0, -2);
      expect(untold.length, timeline(ear)).toBe(2);
      expect(toldIn(untold), timeline(ear)).toEqual({
        'Instant coffee': { quantity: 1, pricePaise: 24_000, discountPaise: 0 },
        Rice: { quantity: 1, pricePaise: 36_000, discountPaise: 4_000 },
        Bread: { quantity: 0, pricePaise: null, discountPaise: null },
        'Filter coffee': { quantity: 1, pricePaise: 26_000, discountPaise: 0 },
        Tea: { quantity: 3, pricePaise: 48_000, discountPaise: 0 },
      });
      expect(factsOf(finalBill).totals).toEqual([134_000]);
      expect(cashier.bill().totalPaise).toBe(134_000);
    });

    it('[T11][F03] an item that came and went before it was told is not among the last words, and the discount that was not told is', async () => {
      const open = await teaIsBeingRead();
      const { ear, cashier } = open;
      await ear.during(cashier.applyRiceOffer());
      await scanAll(open, filterCoffee);
      await ear.during(cashier.setQuantity(filterCoffee, 0));
      await readyBegins(open);
      expect(await lastWords(open), timeline(ear)).toEqual([
        'Rice now has a discount of forty rupees. It costs three hundred sixty rupees now.',
        CHECKOUT_COMPLETED,
      ]);
    });

    it('[T11][F03] a removal and a discount that were not told are told like an item', async () => {
      const open = await teaIsBeingRead();
      const { ear, cashier } = open;
      await ear.during(cashier.applyRiceOffer());
      await ear.during(cashier.setQuantity(bread, 0));
      await readyBegins(open);
      await ear.noise();
      const said = await lastWords(open);
      expect(toldIn(said.slice(0, -2)), timeline(ear)).toEqual({
        Rice: { quantity: 1, pricePaise: 36_000, discountPaise: 4_000 },
        Bread: { quantity: 0, pricePaise: null, discountPaise: null },
      });
      expect(factsOf(said.at(-2) ?? '').totals).toEqual([cashier.bill().totalPaise]);
    });
  });

  describe('[T11][F03] nothing is added to the closing words', () => {
    it('[T11][F03] every item was told: the closing words alone', async () => {
      const open = await emptyBill();
      await fiveQuickScans(open);
      await open.ear.quiet();
      await readyBegins(open);
      expect(await lastWords(open), timeline(open.ear)).toEqual([CHECKOUT_COMPLETED]);
    });

    it('[T11][F03] a clear no to "Shall I read every item?", with four items unread: the closing words alone', async () => {
      const open = await emptyBill();
      await fiveQuickScans(open);
      await open.ear.heardOut(await readyBegins(open));
      const from = open.ear.count;
      await open.ear.answer('No.');
      await open.ear.heardOut();
      expect(open.ear.since(from), timeline(open.ear)).toEqual(['All right.']);
      expect(await lastWords(open), timeline(open.ear)).toEqual([CHECKOUT_COMPLETED]);
    });

    it('[T11][F03] "stop" over the line of the first item leaves the unread ones out, and a sound there does not', async () => {
      for (const words of ['Stop.', null]) {
        const open = await emptyBill();
        const { ear } = open;
        await fiveQuickScans(open);
        expect(ear.playing().map(({ text }) => text)).toEqual([COFFEE_LINE]);
        await (words === null ? ear.noise() : ear.say(words));
        await readyBegins(open);
        const said = await lastWords(open);
        expect(Object.keys(toldIn(said.slice(0, -1))).sort(), timeline(ear)).toEqual(
          words === null ? FIVE.map(({ name }) => name).sort() : [],
        );
        if (words !== null) expect(said).toEqual([CHECKOUT_COMPLETED]);
      }
    });

    it.each(['Only totals.', 'Stop reading.'])(
      '[T11][F03] after "%s": the closing words alone',
      async (words) => {
        const open = await emptyBill(words);
        await fiveQuickScans(open);
        await readyBegins(open);
        expect(await lastWords(open), timeline(open.ear)).toEqual([CHECKOUT_COMPLETED]);
      },
    );

    it.each([
      ['cancelled', LANE_CANCELLED],
      ['reset', LANE_RESET],
    ] as const)(
      '[T11][F03] the checkout is %s with four items unread: its closing words alone',
      async (how, closing) => {
        const open = await emptyBill();
        const { ear, cashier, caller } = open;
        await fiveQuickScans(open);
        if (how === 'reset') await readyBegins(open);
        const from = ear.count;
        // End on a basket that is not marked ready cancels the checkout.
        const ends = how === 'reset' ? cashier.reset() : cashier.end();
        expect(await ear.during(ends)).toEqual(APPLIED);
        await ear.quiet();
        expect(caller.ended()).toBe(true);
        expect(ear.since(from), timeline(ear)).toEqual([closing]);
      },
    );
  });

  describe('[T11][F03][F06] the change that a request brought', () => {
    const ONE_PACKET = billNowShows('one packet', 90_000);

    /** One instant coffee was asked for and approved just now. Nothing was said of it yet. */
    async function approvedNow(): Promise<Listening & { readonly from: number }> {
      const open = await readOut('sample', onEventTracker);
      const { ear, cashier } = open;
      await ear.say(ONE_COFFEE.words);
      await ear.heardOut(await ear.until(QUESTIONS.draft));
      await ear.answer('Yes.', {}, 3_600);
      await ear.quiet(5_000);
      expect(cashier.card()).toMatchObject({ status: 'DELIVERED', requestedQuantity: 1 });
      const from = ear.count;
      expect(await ear.during(cashier.approve())).toEqual(APPLIED);
      expect(cashier.card().status).toBe('VERIFIED');
      expect(ear.since(from), 'not told yet').toEqual([]);
      return { ...open, from };
    }

    it('[T11][F03][F06] its outcome still waits as the checkout is completed: the new count is told once', async () => {
      const open = await approvedNow();
      const { ear, cashier, from } = open;
      expect(await ear.during(cashier.ready())).toEqual(APPLIED);
      await lastWords(open);
      const told = ear.since(from).filter((line) => /\bone packet\b/i.test(line));
      expect(told, timeline(ear)).toHaveLength(1);
    });

    it('[T11][F03][F06] its outcome was told: the change is not told again', async () => {
      const open = await approvedNow();
      const { ear, from } = open;
      await ear.heardOut(await ear.until(ONE_PACKET, 10_000, from));
      await readyBegins(open);
      expect(await lastWords(open), timeline(ear)).toEqual([CHECKOUT_COMPLETED]);
    });
  });
});
