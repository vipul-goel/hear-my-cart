import { describe, expect, it } from 'vitest';

import { SAMPLE_LINES } from '../../../../../../tests/support/fake-facade/index.js';
import type { OpenQuestion, Question } from '../../../services/facade.js';
import { statedByOpen } from '../../session/facts/stated.js';
import { INTERRUPT, prompt } from '../../session/playback/test-support.js';
import { estimatedSpeakingMs } from '../../session/speaking-time.js';
import { BILL_UNAVAILABLE } from '../../templates/query/index.js';
import {
  NOTHING_SCANNED,
  READING_ITEMS,
  READING_NOTHING,
  READING_TOTALS,
} from '../../templates/reading/index.js';
import { SHALL_I_GO_ON } from '../controller/open-answers.js';
import { READING_LEVELS, type ReadingLevel } from './index.js';
import {
  BREAD,
  COFFEE,
  RICE,
  TEA,
  longCatalog,
  oneOfEach,
  readingHarness,
  readingUnderWay,
  type ReadingHarness,
} from './test-support.js';

/*
 * How much of the bill is read, what other lines of the call count for, and what the conversation
 * asks of the reading (docs/FEATURES.md, F03 and F04; docs/TEST_PLAN.md, T05): the three settings,
 * one announcement for one change, the last line said again, whether anything is left to say, and
 * what may follow the first total.
 */

const TEA_SCANNED = 'Tea, two hundred fifty grams, one hundred sixty rupees.';
const takes = (text: string): number => estimatedSpeakingMs(text);

const lineIdOf = (h: ReadingHarness, sku = COFFEE) => {
  const line = h.facades.register.line(sku);
  if (line === null) throw new Error('that item is not on the bill');
  return line.lineId;
};

describe('[F03] how much is read', () => {
  it('[F03] every item is the default', () => {
    expect(readingHarness().reading.level()).toBe('items');
  });

  it.each([
    ['items', READING_ITEMS],
    ['totals', READING_TOTALS],
    ['nothing', READING_NOTHING],
  ] as const)('[F03] %s: it is set and said as an answer', (level, words) => {
    const h = readingUnderWay();
    const heard: ReadingLevel[] = [];
    h.reading.onLevel((next) => heard.push(next));
    h.reading.setLevel(level, h.session);
    h.advance(0);
    expect(h.reading.level()).toBe(level);
    expect(heard).toEqual([level]);
    expect(h.lines().at(-1)).toMatchObject({ priority: 'answer', text: words });
  });

  it('[T05] every change is told here from the start until the stop, while every item is read', () => {
    const h = readingHarness({ lines: SAMPLE_LINES });
    expect(h.reading.readsItems(), 'the call has no bill yet').toBe(false);
    h.start();
    expect(h.reading.readsItems()).toBe(true);
    for (const level of READING_LEVELS) {
      h.reading.setLevel(level, h.session);
      expect(h.reading.readsItems(), level).toBe(level === 'items');
    }
    h.reading.setLevel('items', h.session);
    h.reading.stop();
    expect(h.reading.readsItems(), 'the bill is gone').toBe(false);
  });

  it('[F03] only totals: no item, and the total each time it has changed and scanning pauses', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.reading.setLevel('totals', h.session);
    h.heardOut();
    h.facades.register.setQuantity(COFFEE, 1);
    h.advance(1_000);
    h.facades.register.scan(TEA);
    h.advance(60_000);
    expect(h.timed()).toEqual([[3_000, 'Your current total is one thousand sixty rupees.']]);
    h.facades.register.setQuantity(TEA, 1);
    h.advance(500);
    h.facades.register.setQuantity(TEA, 2);
    expect(h.heardOut(), 'the total is what it was').toEqual([]);
  });

  it('[F03] only totals: no offer of the store, until items are read again', () => {
    const h = readingUnderWay();
    h.reading.setLevel('totals', h.session);
    h.heardOut();
    h.facades.register.scan(RICE);
    expect(h.heardOut()).toEqual(['Your current total is four hundred rupees.']);
    h.reading.setLevel('items', h.session);
    expect(h.heardOut()).toEqual([
      READING_ITEMS,
      'Rice, five kilos, four hundred rupees.',
      'Your current total is four hundred rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
    ]);
  });

  it('[F03] nothing: nothing at all, and nothing is left to say', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.reading.setLevel('nothing', h.session);
    h.heardOut();
    h.facades.register.setQuantity(COFFEE, 1);
    h.facades.register.setQuantity(BREAD, 0);
    expect(h.heardOut()).toEqual([]);
    expect(h.reading.over()).toBe(true);
    expect(h.scheduler.pendingCount()).toBe(0);
  });

  it('[T05] back to every item: what differs, in one go, and nothing twice', () => {
    for (const level of ['totals', 'nothing'] as const) {
      const h = readingUnderWay({ lines: SAMPLE_LINES });
      h.reading.setLevel(level, h.session);
      h.heardOut();
      h.facades.register.setQuantity(COFFEE, 1);
      h.facades.register.scan(COFFEE);
      h.facades.register.setQuantity(BREAD, 0);
      h.facades.register.scan(TEA);
      h.advance(30_000);
      h.fresh();
      h.reading.setLevel('items', h.session);
      const [answer, difference, ...rest] = h.heardOut();
      expect(answer).toBe(READING_ITEMS);
      // The coffee is on the bill twice again, as it was told: nothing to tell of it.
      expect(difference).toBe(
        'Tea, two boxes now, three hundred twenty rupees, but bread was taken off your bill.',
      );
      expect(rest).toHaveLength(level === 'totals' ? 0 : 1);
    }
  });

  it('[F03] a line that waits as less is asked for is not said', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.scheduler.schedule(0, () => {
      expect(h.session.speech.waiting()).toBe(1);
      h.reading.setLevel('nothing', h.session);
    });
    expect(h.heardOut()).toEqual([READING_NOTHING]);
  });

  it('[F03] turned down before the bill was read out: the rest of it is not', () => {
    const h = readingHarness({ lines: oneOfEach(8), catalog: longCatalog() });
    h.start();
    h.advance(100);
    h.hear(INTERRUPT, prompt('only the total'));
    h.reading.setLevel('totals', h.session);
    expect(h.heardOut().slice(1)).toEqual([
      READING_TOTALS,
      expect.stringMatching(/^Your current total/u),
    ]);
  });
});

describe('[T05] one announcement for one change', () => {
  const quantityOf = (h: ReadingHarness): Question[] => [
    { field: 'quantity', lineId: lineIdOf(h) },
  ];

  it.each(['outcome', 'alert', 'safety'] as const)(
    '[T05] a line of the priority %s that tells the write in the same moment is the only one',
    (priority) => {
      const h = readingUnderWay({ lines: SAMPLE_LINES });
      h.facades.register.setQuantity(COFFEE, 1);
      const words = 'Your bill now shows one packet, and the total is nine hundred rupees.';
      h.say(priority, words, [...quantityOf(h), { field: 'total' }]);
      expect(h.heardOut()).toEqual([words]);
    },
  );

  it('[T05] one without the total leaves the total', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.facades.register.setQuantity(COFFEE, 1);
    h.say('outcome', 'Your bill now shows one packet.', quantityOf(h));
    expect(h.heardOut()).toEqual([
      'Your bill now shows one packet.',
      'Your current total is nine hundred rupees.',
    ]);
  });

  it('[T05] one that was cut off told nothing', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.facades.register.setQuantity(COFFEE, 1);
    h.say('alert', 'Your bill now shows one packet.', quantityOf(h));
    h.advance(300);
    h.hear(INTERRUPT);
    expect(h.heardOut()).toEqual([
      'Your bill now shows one packet.',
      'Instant coffee. One packet left on your bill, two hundred forty rupees.',
      'Your current total is nine hundred rupees.',
    ]);
  });

  it('[T05] an answer that gives the quantity alone leaves the price to tell', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.facades.register.setQuantity(COFFEE, 1);
    h.say('answer', 'One packet.', quantityOf(h));
    expect(h.heardOut()[1]).toBe('Instant coffee. One packet now, two hundred forty rupees.');
  });

  it('[F03] after the whole bill was read out on request nothing but the offer is left', () => {
    const h = readingHarness({ lines: SAMPLE_LINES });
    const everyLine: OpenQuestion = { ask: 'line', of: 'all', items: [], number: 0 };
    h.start();
    h.say('answer', 'The whole bill.');
    h.session.speech.say({
      priority: 'answer',
      render: () => 'Every line of it, and the total.',
      states: () => statedByOpen(h.facades.query.view(), everyLine, 0),
    });
    const sent = h.heardOut();
    expect(sent.slice(0, 2)).toEqual(['The whole bill.', 'Every line of it, and the total.']);
    expect(sent.slice(2)).toEqual([expect.stringContaining('Rice has an offer of forty rupees')]);
  });

  it('[F03] what was said before the call had a bill counts for nothing', () => {
    const h = readingHarness({ lines: [{ sku: TEA, quantity: 1 }] });
    h.say('answer', 'A line that names a fact.', [{ field: 'total' }]);
    h.advance(0);
    h.start();
    expect(h.heardOut().slice(1)).toEqual([
      'Tea, one box, one hundred sixty rupees.',
      'Your current total is one hundred sixty rupees.',
    ]);
  });
});

describe('[F04] the last line of the reading said again', () => {
  /** Asks for the last line said again, as 7 and "repeat" do. */
  const again = (h: ReadingHarness): boolean => h.reading.again(h.lastSaid(), h.session);

  it('[F04] an item: from the bill as it is then, and as an answer', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.facades.register.scan(TEA);
    h.advance(1_000);
    h.fresh();
    expect(again(h)).toBe(true);
    h.advance(0);
    expect(h.lines().at(-1)).toMatchObject({
      priority: 'answer',
      text: 'Tea again. Two boxes now, three hundred twenty rupees.',
    });
    h.facades.register.scan(TEA);
    expect(again(h)).toBe(true);
    expect(h.heardOut()).toContain('Tea. Three boxes now, four hundred eighty rupees.');
  });

  it('[F04] the total: as it is then', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    expect(again(h)).toBe(true);
    expect(h.heardOut()).toEqual([expect.stringMatching(/one thousand one hundred forty rupees/u)]);
    h.facades.register.setQuantity(COFFEE, 1);
    expect(again(h)).toBe(true);
    expect(h.heardOut()[0]).toMatch(/^Your current total is nine hundred rupees/u);
  });

  it('[F04] "Nothing is scanned yet." while that is so', () => {
    const h = readingUnderWay();
    expect(again(h)).toBe(true);
    expect(h.heardOut()).toEqual([NOTHING_SCANNED]);
  });

  it('[F04] twice in a row: the same line both times', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    expect(again(h)).toBe(true);
    const [first] = h.heardOut();
    expect(again(h)).toBe(true);
    expect(h.heardOut()).toEqual([first]);
  });

  it('[F04] with the question of the opening: it is asked again, and a yes goes on from there', () => {
    const h = readingHarness({ lines: oneOfEach(8), catalog: longCatalog() });
    h.start();
    h.advance(22_000);
    const asked = h.fresh().at(-1);
    expect(asked).toContain(SHALL_I_GO_ON);
    expect(again(h)).toBe(true);
    h.advance(0);
    expect(h.fresh()).toEqual([asked]);
    expect(h.places.at(-1)).toBe(6);
    expect(h.session.speech.askedBackLast?.()).toBe(true);
  });

  it('[F04] the same question is left out where a yes would not be taken up', () => {
    const h = readingHarness({ lines: oneOfEach(8), catalog: longCatalog() });
    h.start();
    h.advance(22_000);
    h.fresh();
    h.state.mayAsk = false;
    expect(again(h)).toBe(true);
    h.advance(0);
    expect(h.fresh().join(' ')).not.toContain(SHALL_I_GO_ON);
  });

  it('[F04] a line that is none of the reading is left to the conversation', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.say('answer', 'An answer.');
    h.heardOut();
    expect(again(h)).toBe(false);
    expect(h.reading.again(null, h.session)).toBe(false);
    expect(h.heardOut()).toEqual([]);
  });

  it('[F04] with the bill lost by then: that its details are not available', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.facades.register.setAvailability('stale');
    expect(again(h)).toBe(true);
    expect(h.heardOut()).toEqual([BILL_UNAVAILABLE]);
  });

  it('[F05][T06] a question that comes up before it is said keeps it back', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    const [last = ''] = h.lines().slice(-1);
    expect(again(h)).toBe(true);
    h.ask();
    h.advance(40_000);
    expect(h.fresh()).not.toContain(last.valueOf());
    expect(h.lines().filter(({ priority }) => priority === 'answer').length).toBeGreaterThan(0);
    expect(h.fresh().join(' ')).not.toMatch(/current total/u);
  });

  it('[F03] the quiet window follows it, as it follows every answer', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.advance(1_000);
    h.facades.register.scan(RICE);
    h.hear(INTERRUPT, prompt('repeat'));
    expect(again(h)).toBe(true);
    h.advance(60_000);
    const [, [saidAt] = [0], [nextAt, next] = [0, '']] = h.timed();
    expect(next).toBe('Rice, five kilos, four hundred rupees.');
    expect(nextAt - saidAt).toBe(takes(TEA_SCANNED) + 1_500);
  });
});

describe('[F06] whether anything is left to say', () => {
  it('[F06] not before it began, and not once it was stopped', () => {
    const h = readingHarness({ lines: SAMPLE_LINES });
    expect(h.reading.over()).toBe(true);
    h.start();
    expect(h.reading.over()).toBe(false);
    h.reading.stop();
    expect(h.reading.over()).toBe(true);
  });

  it('[F06] an item is left until its line is over; the total only once its pause has passed', () => {
    const h = readingUnderWay();
    expect(h.reading.over()).toBe(true);
    h.facades.register.scan(TEA);
    expect(h.reading.over(), 'the scan is not told').toBe(false);
    h.advance(takes(TEA_SCANNED) - 1);
    expect(h.reading.over(), 'its line is being said').toBe(false);
    h.advance(1);
    expect(h.reading.over(), 'the next scan may come before the total').toBe(true);
    h.advance(1_999);
    expect(h.reading.over()).toBe(true);
    h.advance(1);
    expect(h.reading.over(), 'the total is being said').toBe(false);
    h.heardOut();
    expect(h.reading.over()).toBe(true);
  });

  it('[F06] it is over in the end, however the bill came to be', () => {
    for (const level of READING_LEVELS) {
      const h = readingUnderWay({ lines: SAMPLE_LINES });
      h.reading.setLevel(level, h.session);
      h.facades.register.setCompleteness({ prices: false, discounts: false });
      h.facades.register.scan(TEA);
      h.facades.register.setQuantity(BREAD, 0);
      h.heardOut();
      expect(h.reading.over(), level).toBe(true);
      expect(h.scheduler.pendingCount(), level).toBe(0);
    }
  });
});

describe('[F03] what follows the first total', () => {
  const HINT = 'You can ask me about it.';
  const options = { reading: { afterFirstTotal: HINT } } as const;

  it('[F03] once in a call, right after the first total that was heard', () => {
    const h = readingHarness({ lines: SAMPLE_LINES, ...options });
    h.start();
    h.advance(120_000);
    const sent = h.timed();
    const [totalAt, total] = sent.at(-2) ?? [0, ''];
    expect(total).toMatch(/^Your current total/u);
    expect(sent.at(-1)).toEqual([totalAt + takes(total), HINT]);
    h.facades.register.scan(TEA);
    expect(h.heardOut()).toHaveLength(2);
  });

  it('[F03] not after "Nothing is scanned yet.": there is nothing to ask about', () => {
    const h = readingUnderWay(options);
    expect(h.lines().map(({ text }) => text)).toEqual([NOTHING_SCANNED]);
    h.facades.register.scan(TEA);
    expect(h.heardOut().at(-1)).toBe(HINT);
  });

  it('[F03] after a later total, when the caller could not say anything at the first', () => {
    const h = readingHarness({ lines: SAMPLE_LINES, ...options });
    h.state.mayAsk = false;
    h.start();
    expect(h.heardOut()).not.toContain(HINT);
    h.state.mayAsk = true;
    h.reading.changed();
    expect(h.heardOut()).toEqual([]);
    h.facades.register.scan(TEA);
    expect(h.heardOut().at(-1)).toBe(HINT);
  });

  it('[F03] while it is left to say the reading is not over', () => {
    const h = readingHarness({ lines: [{ sku: TEA, quantity: 1 }], ...options });
    h.start();
    h.advance(takes('Tea, one box, one hundred sixty rupees.'));
    const total = 'Your current total is one hundred sixty rupees.';
    expect(h.fresh().at(-1)).toBe(total);
    h.advance(takes(total) - 1);
    expect(h.reading.over()).toBe(false);
    h.advance(1);
    expect(h.reading.over()).toBe(false);
    h.advance(takes(HINT));
    expect(h.fresh()).toEqual([HINT]);
    expect(h.reading.over()).toBe(true);
  });

  it('[F03] not once the shopper has set how much is read, and not while the basket is marked ready', () => {
    for (const level of READING_LEVELS) {
      const h = readingHarness({ lines: SAMPLE_LINES, ...options });
      h.start();
      h.reading.setLevel(level, h.session);
      expect(h.heardOut(), level).not.toContain(HINT);
    }
    const h = readingHarness({ lines: SAMPLE_LINES, ...options });
    h.facades.register.setState('READY');
    h.start();
    expect(h.heardOut()).not.toContain(HINT);
    h.facades.register.setState('SCANNING');
    h.facades.register.scan(TEA);
    expect(h.heardOut().at(-1)).toBe(HINT);
  });

  it('[F03] an item scanned while that total is said goes first, and it follows the next total', () => {
    const h = readingHarness({ lines: SAMPLE_LINES, ...options });
    h.start();
    while (!(h.lines().at(-1)?.text ?? '').startsWith('Your current total')) h.advance(100);
    h.fresh();
    h.facades.register.scan(TEA);
    expect(h.heardOut()).toEqual([
      'Tea again. Two boxes now, three hundred twenty rupees.',
      'Your current total is one thousand three hundred rupees.',
      HINT,
    ]);
  });

  it('[F03] a repeat asked for after it gets the total again, and not this line', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES, ...options });
    expect(h.lines().at(-1)?.text).toBe(HINT);
    expect(h.reading.again(h.lastSaid(), h.session)).toBe(true);
    expect(h.heardOut()).toEqual([
      expect.stringMatching(/^Your current total is one thousand one hundred forty rupees\. Rice/u),
    ]);
  });

  it('[F03] left out, or empty, nothing follows', () => {
    for (const reading of [{}, { afterFirstTotal: '' }]) {
      const h = readingHarness({ lines: SAMPLE_LINES, reading });
      h.start();
      expect(h.heardOut().at(-1)).toMatch(/^Your current total/u);
      expect(h.scheduler.pendingCount()).toBe(0);
    }
  });
});

describe('[F03] logs', () => {
  it('[F03] one line with the kind for each line read, and one for how much is read', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.facades.register.setQuantity(COFFEE, 1);
    h.heardOut();
    h.reading.setLevel('totals', h.session);
    h.heardOut();
    const own = h.capture
      .records()
      .filter(({ event }) => event === 'billRead' || event === 'readingLevel')
      .map(({ event, kind, reads }) => ({ event, kind, reads }));
    expect(own).toEqual([
      { event: 'billRead', kind: 'opening' },
      { event: 'billRead', kind: 'opening' },
      { event: 'billRead', kind: 'total' },
      { event: 'billRead', kind: 'items' },
      { event: 'billRead', kind: 'total' },
      { event: 'readingLevel', reads: 'totals' },
    ]);
  });
});
