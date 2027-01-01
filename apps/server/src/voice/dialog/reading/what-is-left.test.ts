import { describe, expect, it } from 'vitest';

import { SAMPLE_LINES } from '../../../../../../tests/support/fake-facade/index.js';
import { INTERRUPT, prompt } from '../../session/playback/test-support.js';
import { BILL_UNAVAILABLE } from '../../templates/query/index.js';
import { NOTHING_NEW } from '../../templates/reading/index.js';
import { READING_LEVELS, STOP_WITHIN_MS } from './index.js';
import {
  BREAD,
  COFFEE,
  TEA,
  longCatalog,
  oneOfEach,
  readingHarness,
  readingUnderWay,
  type ReadingHarness,
} from './test-support.js';

/*
 * What the shopper was not told yet, asked for (docs/FEATURES.md, F03), and "stop" said to a line of
 * the reading: what is not said again after it, and what still is.
 */

const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
const TEA_AGAIN = 'Tea again. Two boxes now, three hundred twenty rupees.';
const TOTAL_1300 = 'Your current total is one thousand three hundred rupees.';

const ask = (h: ReadingHarness): void => {
  expect(h.reading.sayWhatIsLeft(h.session)).toBe(true);
};
const stop = (h: ReadingHarness): void => {
  h.reading.stopped(h.lastSaid());
};
/** Moves on until a line with these words is sent. */
function until(h: ReadingHarness, words: string): void {
  for (let looks = 0; looks < 2_000; looks += 1) {
    if (h.lines().at(-1)?.text.includes(words) === true) return;
    h.advance(50);
  }
  throw new Error('the line was not said');
}

describe('[F03] what the shopper was not told yet', () => {
  it.each(READING_LEVELS)('[F03] with %s read, and nothing new: that, and the total', (level) => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.reading.setLevel(level, h.session);
    h.heardOut();
    ask(h);
    expect(h.heardOut()).toEqual([`${NOTHING_NEW} ${TOTAL_1140}`]);
    expect(h.scheduler.pendingCount()).toBe(0);
  });

  it.each(['totals', 'nothing'] as const)(
    '[F03][T05] with %s read: what changed, in one answer with the total, and it counts as told',
    (level) => {
      const h = readingUnderWay({ lines: SAMPLE_LINES });
      h.reading.setLevel(level, h.session);
      h.heardOut();
      h.facades.register.scan(TEA);
      h.facades.register.setQuantity(BREAD, 0);
      h.heardOut();
      ask(h);
      expect(h.heardOut()).toEqual([
        'Tea, two boxes now, three hundred twenty rupees, but bread was taken off your bill. Your current total is one thousand two hundred rupees.',
      ]);
      expect(h.lines().at(-1)?.priority).toBe('answer');
      ask(h);
      expect(h.heardOut()).toEqual([
        `${NOTHING_NEW} Your current total is one thousand two hundred rupees.`,
      ]);
      h.reading.setLevel('items', h.session);
      expect(h.heardOut(), 'nothing of it is told twice').toHaveLength(1);
      expect(h.reading.level()).toBe('items');
    },
  );

  it('[F03] with nothing read, more than four items: all of them, a few in a line, and then the total; after that nothing again', () => {
    const h = readingHarness({ lines: oneOfEach(8), catalog: longCatalog() });
    h.start();
    h.reading.setLevel('nothing', h.session);
    h.heardOut();
    ask(h);
    const said = h.heardOut();
    expect(said).toHaveLength(2);
    expect(said[0]).toMatch(/coffee.*rice.*bread.*tea/iu);
    expect(said[0]).not.toContain('total');
    expect(said[1]).toMatch(
      /honey.*Your current total is one thousand two hundred twenty rupees/iu,
    );
    h.facades.register.scan(TEA);
    expect(h.heardOut()).toEqual([]);
    expect(h.scheduler.pendingCount()).toBe(0);
  });

  it('[F03] the rest is given up when the shopper says how much they want read', () => {
    const h = readingHarness({ lines: oneOfEach(8), catalog: longCatalog() });
    h.start();
    h.reading.setLevel('nothing', h.session);
    h.heardOut();
    ask(h);
    h.advance(0);
    h.reading.setLevel('nothing', h.session);
    expect(h.heardOut()).toHaveLength(2);
  });

  it('[F03] the bill cannot be checked: that alone, and nothing follows once it can', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.reading.setLevel('nothing', h.session);
    h.heardOut();
    h.facades.register.scan(TEA);
    h.facades.register.setAvailability('stale');
    ask(h);
    expect(h.heardOut()).toEqual([BILL_UNAVAILABLE]);
    h.facades.register.setAvailability(null);
    expect(h.heardOut()).toEqual([]);
    ask(h);
    expect(h.heardOut()).toEqual([`${TEA_AGAIN} ${TOTAL_1300}`]);
  });

  it('[F03] said again, it is the same answer; after "nothing is new", what is new by then', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.reading.setLevel('nothing', h.session);
    h.heardOut();
    ask(h);
    h.heardOut();
    h.facades.register.scan(TEA);
    for (let times = 0; times < 2; times += 1) {
      expect(h.reading.again(h.lastSaid(), h.session)).toBe(true);
      expect(h.heardOut()).toEqual([`${TEA_AGAIN} ${TOTAL_1300}`]);
    }
  });

  it('[F03] a rest that the shopper declined is still part of it', () => {
    const h = readingHarness({ lines: oneOfEach(8), catalog: longCatalog() });
    h.start();
    until(h, 'Shall I go on?');
    // The line is over by then, and its question still waits.
    h.advance(14_000);
    expect(h.fresh().join(' ')).toMatch(/Sugar.*Shall I go on\?$/u);
    h.reading.restDeclined();
    const said = h.heardOut();
    expect(said.join(' ')).not.toMatch(/salt|honey/iu);
    ask(h);
    expect(h.heardOut().join(' ')).toMatch(
      /^(?!Nothing is new).*salt.*honey.*Your current total/iu,
    );
  });

  it('[F03] the answer is cut off and another line tells the total: what was missed follows without it', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.reading.setLevel('nothing', h.session);
    h.heardOut();
    h.facades.register.scan(TEA);
    h.heardOut();
    ask(h);
    h.advance(1_000);
    h.hear(INTERRUPT);
    h.say('answer', TOTAL_1300, [{ field: 'total' }]);
    expect(h.heardOut()).toEqual([`${TEA_AGAIN} ${TOTAL_1300}`, TOTAL_1300, TEA_AGAIN]);
    expect(h.scheduler.pendingCount()).toBe(0);
  });

  it('[F03] an empty bill: that there are no items', () => {
    const h = readingUnderWay();
    ask(h);
    expect(h.heardOut()).toEqual([expect.stringMatching(/^No items are on the bill\./u)]);
  });

  it('[F03] before the call has its bill there is nothing to answer from', () => {
    const h = readingHarness();
    expect(h.reading.sayWhatIsLeft(h.session)).toBe(false);
    expect(h.heardOut()).toEqual([]);
  });
});

describe('[F03] "stop" to a line of the reading', () => {
  /** The caller's voice cuts the line off, and they say "stop". */
  const cutAndStop = (h: ReadingHarness): void => {
    h.onSpeech = () => {
      stop(h);
    };
    h.hear(INTERRUPT, prompt('Stop.'));
  };

  it('[F03] the opening: no item that is on the bill by then is read, the total is, and a later scan as ever', () => {
    const h = readingHarness({ lines: oneOfEach(8), catalog: longCatalog() });
    h.start();
    until(h, 'Instant coffee');
    h.advance(1_000);
    h.fresh();
    cutAndStop(h);
    expect(h.heardOut()).toEqual([
      expect.stringMatching(/^Your current total is one thousand two hundred twenty rupees/u),
    ]);
    expect(h.reading.level(), 'it sets nothing').toBe('items');
    h.facades.register.scan(TEA);
    expect(h.heardOut()[0]).toBe(TEA_AGAIN);
  });

  it('[F03] an item: it is not read again, though the line was cut off', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.facades.register.scan(TEA);
    until(h, TEA_AGAIN);
    h.advance(1_000);
    h.fresh();
    cutAndStop(h);
    expect(h.heardOut()).toEqual([TOTAL_1300]);
    ask(h);
    expect(h.heardOut(), 'asked for, it is told').toEqual([`${TEA_AGAIN} ${TOTAL_1300}`]);
  });

  it('[F03] the total: it is not said again, and an item scanned meanwhile is read', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.facades.register.setQuantity(COFFEE, 1);
    until(h, 'Your current total is nine hundred rupees.');
    h.advance(500);
    h.fresh();
    h.facades.register.scan(TEA);
    cutAndStop(h);
    expect(h.heardOut()).toEqual([TEA_AGAIN, 'Your current total is one thousand sixty rupees.']);
  });

  it('[F03] long after the last line, or after another line of the call: nothing is left out', () => {
    const late = readingUnderWay({ lines: SAMPLE_LINES });
    late.facades.register.scan(TEA);
    late.advance(STOP_WITHIN_MS + 60_000);
    late.fresh();
    late.facades.register.scan(TEA);
    stop(late);
    expect(late.heardOut()[0]).toMatch(/^Tea again\. Three boxes now/u);

    const other = readingUnderWay({ lines: SAMPLE_LINES });
    other.say('answer', 'The size of rice is five kilos.');
    other.facades.register.scan(TEA);
    other.advance(100);
    other.fresh();
    stop(other);
    expect(other.heardOut()[0]).toBe(TEA_AGAIN);
  });
});
