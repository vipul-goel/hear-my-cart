import { describe, expect, it } from 'vitest';

import { SAMPLE_LINES } from '../../../../../../tests/support/fake-facade/index.js';
import { estimatedSpeakingMs } from '../../session/speaking-time.js';
import { SHALL_I_GO_ON } from '../controller/open-answers.js';
import { QUESTION_WAIT_MS } from './index.js';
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
 * What the call reads out by itself to a shopper who says nothing (docs/FEATURES.md, F03;
 * docs/TEST_PLAN.md, T05): the bill as the call gets it, each scan and change, and the total once
 * scanning pauses. What holds the reading back is in holding.test.ts, lines that are cut off in
 * cuts.test.ts, and how much is read in levels.test.ts.
 */

const NOTHING_YET = 'Nothing is scanned yet. I will read each item as it is scanned.';
const OPENING_ONE =
  'Instant coffee, two packets, four hundred eighty rupees. Rice, one bag, four hundred rupees. Bread, one loaf, one hundred rupees.';
const OPENING_TWO = 'Tea, one box, one hundred sixty rupees.';
const TOTAL_WITH_OFFER =
  'Your current total is one thousand one hundred forty rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.';
const PAUSE_MS = 2_000;

const takes = (text: string): number => estimatedSpeakingMs(text);

/** A line is sent, and the time moves on until it is over by the estimate. */
function saidThrough(h: ReadingHarness): string[] {
  h.advance(0);
  const sent = h.fresh();
  for (const text of sent) h.advance(takes(text));
  return sent;
}

describe('[F03] the opening: the bill as the call gets it', () => {
  it('[F03] three items in a line, then the rest, then the total with the offer, one after the other', () => {
    const h = readingHarness({ lines: SAMPLE_LINES });
    h.start();
    h.advance(120_000);
    expect(h.timed()).toEqual([
      [0, OPENING_ONE],
      [takes(OPENING_ONE), OPENING_TWO],
      [takes(OPENING_ONE) + takes(OPENING_TWO), TOTAL_WITH_OFFER],
    ]);
  });

  it('[F03] behind what the call says as it begins', () => {
    const h = readingHarness({ lines: [{ sku: TEA, quantity: 1 }] });
    h.say('answer', 'Connected.');
    h.start();
    h.advance(60_000);
    expect(h.timed().slice(0, 2)).toEqual([
      [0, 'Connected.'],
      [takes('Connected.'), OPENING_TWO],
    ]);
  });

  it('[F03] nothing on the bill: that nothing is scanned yet, once, and no total', () => {
    const h = readingHarness();
    h.start();
    expect(h.heardOut()).toEqual([NOTHING_YET]);
  });

  it('[F03] a scan while "Nothing is scanned yet." waits: the item takes its place', () => {
    const h = readingHarness();
    h.say('answer', 'Connected.');
    h.start();
    h.advance(100);
    h.facades.register.scan(RICE);
    expect(h.heardOut().slice(0, 2)).toEqual([
      'Connected.',
      'Rice, five kilos, four hundred rupees.',
    ]);
  });

  it('[F03] seven items: after six it asks whether to go on, and goes on by itself in time', () => {
    const h = readingHarness({ lines: oneOfEach(7), catalog: longCatalog() });
    h.start();
    h.advance(120_000);
    const sent = h.timed();
    expect(sent.map(([, text]) => text)).toEqual([
      'Instant coffee, one packet, two hundred forty rupees. Rice, one bag, four hundred rupees. Bread, one loaf, one hundred rupees.',
      `Tea, one box, one hundred sixty rupees. Filter coffee, one packet, two hundred sixty rupees. Sugar, one packet, ten rupees. ${SHALL_I_GO_ON}`,
      'Salt, one packet, twenty rupees.',
      expect.stringMatching(/^Your current total is /u),
    ]);
    const [, [askedAt, asking] = [0, ''], [wentOnAt] = [0]] = sent;
    expect(wentOnAt - askedAt).toBe(takes(asking) + QUESTION_WAIT_MS);
    // A yes goes on with the seventh line, and with nothing once that was said.
    expect(h.places).toEqual([6, null]);
  });

  it('[F03] six items are read without a question, and eleven with one alone', () => {
    const asked = (count: number): number => {
      const h = readingHarness({ lines: oneOfEach(count), catalog: longCatalog() });
      h.start();
      return h.heardOut().filter((text) => text.includes(SHALL_I_GO_ON)).length;
    };
    expect([5, 6, 7, 9, 11].map(asked)).toEqual([0, 0, 1, 1, 1]);
  });

  it('[F03] nothing is asked, and nothing waited for, where a yes would not be taken up', () => {
    const h = readingHarness({ lines: oneOfEach(8), catalog: longCatalog() });
    h.state.mayAsk = false;
    h.start();
    h.advance(120_000);
    const sent = h.timed();
    expect(sent).toHaveLength(4);
    expect(sent.some(([, text]) => text.includes(SHALL_I_GO_ON))).toBe(false);
    const [, [at, text] = [0, ''], [next] = [0]] = sent;
    expect(next - at).toBe(takes(text));
    expect(h.places).toEqual([]);
  });

  it('[F03] a shopper who wants no more of it: the total follows, and the rest counts as told', () => {
    const h = readingHarness({ lines: oneOfEach(9), catalog: longCatalog() });
    h.start();
    h.advance(22_000);
    expect(h.fresh().at(-1)).toContain(SHALL_I_GO_ON);
    h.hear({ type: 'prompt', voicePrompt: 'no', last: true });
    h.reading.restDeclined();
    h.say('answer', 'All right.');
    expect(h.heardOut()).toEqual(['All right.', expect.stringMatching(/^Your current total is /u)]);
    h.facades.register.setQuantity(COFFEE, 2);
    expect(h.heardOut()).toEqual([
      'Instant coffee again. Two packets now, four hundred eighty rupees.',
      expect.stringMatching(/^Your current total is /u),
    ]);
  });
});

describe('[F03] what is scanned and changed after that', () => {
  it('[F03] each scan with its size and price, then the total once scanning pauses', () => {
    const h = readingUnderWay();
    h.facades.register.scan(COFFEE);
    h.advance(60_000);
    const coffee = 'Instant coffee, two hundred grams, two hundred forty rupees.';
    expect(h.timed()).toEqual([
      [0, coffee],
      [takes(coffee) + PAUSE_MS, 'Your current total is two hundred forty rupees.'],
    ]);
  });

  it('[F03] goods scanned slowly: a line for each, and the total only after the last', () => {
    const h = readingUnderWay();
    const sent: string[] = [];
    for (const sku of [COFFEE, RICE, COFFEE, BREAD, TEA]) {
      h.facades.register.scan(sku);
      sent.push(...saidThrough(h));
      h.advance(1_000);
      sent.push(...h.fresh());
    }
    sent.push(...h.heardOut());
    expect(sent).toEqual([
      'Instant coffee, two hundred grams, two hundred forty rupees.',
      'Rice, five kilos, four hundred rupees.',
      'Instant coffee again. Two packets now, four hundred eighty rupees.',
      'Bread, four hundred grams, one hundred rupees.',
      'Tea, two hundred fifty grams, one hundred sixty rupees.',
      TOTAL_WITH_OFFER,
    ]);
  });

  it('[F03] goods scanned faster than they can be said are put together, as the bill stands then', () => {
    const h = readingUnderWay();
    h.facades.register.scan(COFFEE);
    h.advance(300);
    for (const sku of [RICE, COFFEE, BREAD, TEA]) {
      h.facades.register.scan(sku);
      h.advance(300);
    }
    expect(h.heardOut()).toEqual([
      'Instant coffee, two hundred grams, two hundred forty rupees.',
      'Instant coffee, two packets now, four hundred eighty rupees, and rice, four hundred rupees, and bread, one hundred rupees, and tea, one hundred sixty rupees.',
      TOTAL_WITH_OFFER,
    ]);
  });

  it('[F03] more than four at once: the next sentence takes the rest', () => {
    const h = readingUnderWay({ catalog: longCatalog() });
    for (const { sku } of oneOfEach(6)) h.facades.register.scan(sku);
    const sent = h.heardOut();
    expect(sent).toHaveLength(3);
    expect(sent[0]).toBe(
      'Instant coffee, two hundred forty rupees, and rice, four hundred rupees, and bread, one hundred rupees, and tea, one hundred sixty rupees.',
    );
    expect(sent[1]).toBe('Filter coffee, two hundred sixty rupees, and sugar, ten rupees.');
  });

  it('[F03] a changed quantity, a removal and a discount, each told once', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    const { register } = h.facades;
    register.setQuantity(COFFEE, 1);
    expect(h.heardOut()).toEqual([
      'Instant coffee. One packet left on your bill, two hundred forty rupees.',
      'Your current total is nine hundred rupees.',
    ]);
    register.setDiscount(RICE, 4_000);
    expect(h.heardOut()).toEqual([
      'Rice now has a discount of forty rupees. It costs three hundred sixty rupees now.',
      'Your current total is eight hundred sixty rupees.',
    ]);
    register.setQuantity(BREAD, 0);
    expect(h.heardOut()).toEqual([
      'Bread was taken off your bill.',
      'Your current total is seven hundred sixty rupees.',
    ]);
  });

  it('[T05] nothing for an event that comes twice, or that changes nothing on the bill', () => {
    const h = readingHarness({ lines: SAMPLE_LINES });
    const notices: Parameters<typeof h.reading.noticed>[0][] = [];
    h.facades.query.onNotice((notice) => notices.push(notice));
    h.start();
    h.heardOut();
    h.facades.register.scan(TEA);
    expect(h.heardOut()).toHaveLength(2);
    for (const notice of notices) {
      h.reading.noticed(notice);
      h.reading.noticed(notice);
    }
    h.facades.register.setState('READY');
    h.facades.register.setState('SCANNING');
    expect(h.heardOut()).toEqual([]);
  });

  it('[T05] nothing for a change that is undone before it could be told', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.say('answer', 'One moment please, I am looking that up for you.');
    h.advance(0);
    h.facades.register.setQuantity(COFFEE, 3);
    h.advance(500);
    h.facades.register.setQuantity(COFFEE, 2);
    expect(h.heardOut()).toEqual(['One moment please, I am looking that up for you.']);
  });

  it('[F03] a change while its own line is being said: the item again, as it is by then', () => {
    const h = readingUnderWay();
    h.facades.register.scan(COFFEE);
    h.advance(1_000);
    h.facades.register.scan(COFFEE);
    expect(h.heardOut()).toEqual([
      'Instant coffee, two hundred grams, two hundred forty rupees.',
      'Instant coffee again. Two packets now, four hundred eighty rupees.',
      'Your current total is four hundred eighty rupees.',
    ]);
  });
});

describe('[F03] the total', () => {
  it('[F03] its pause counts from the last scan, when that is later than the end of the last line', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    const [tea = ''] = saidThrough(h);
    h.advance(1_900);
    h.facades.register.scan(TEA);
    h.advance(60_000);
    const two = 'Tea again. Two boxes now, three hundred twenty rupees.';
    expect(tea).toBe('Tea, two hundred fifty grams, one hundred sixty rupees.');
    expect(h.timed()).toEqual([
      [takes(tea) + 1_900, two],
      [takes(tea) + 1_900 + takes(two) + PAUSE_MS, expect.stringMatching(/^Your current total/u)],
    ]);
  });

  it('[F03] is not said again while it stays the same', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.facades.register.setQuantity(COFFEE, 1);
    h.advance(1_000);
    h.facades.register.setQuantity(COFFEE, 2);
    // The first change was told, and so is the second; the total is what it was.
    expect(h.heardOut()).toEqual([
      'Instant coffee. One packet left on your bill, two hundred forty rupees.',
      'Instant coffee again. Two packets now, four hundred eighty rupees.',
    ]);
  });

  it('[F03] an offer is told once, with the total after the item came on the bill', () => {
    const h = readingUnderWay({ lines: [{ sku: TEA, quantity: 1 }] });
    h.facades.register.scan(RICE);
    const [, total] = h.heardOut();
    expect(total).toBe(
      'Your current total is five hundred sixty rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
    );
    h.facades.register.scan(RICE);
    expect(h.heardOut()[1]).toBe('Your current total is nine hundred sixty rupees.');
  });

  it('[F03] an offer does not say that the cashier can be asked while no request would be taken', () => {
    const h = readingHarness({ lines: [{ sku: RICE, quantity: 1 }] });
    h.state.mayOffer = false;
    h.start();
    expect(h.heardOut()[1]).toBe(
      'Your current total is four hundred rupees. Rice has an offer of forty rupees off, which is not on your bill yet.',
    );
  });

  it('[F03] of a bill that was emptied', () => {
    const h = readingUnderWay({ lines: [{ sku: TEA, quantity: 1 }] });
    h.facades.register.setQuantity(TEA, 0);
    expect(h.heardOut()).toEqual(['Tea was taken off your bill.', expect.any(String)]);
    expect(h.heardOut()).toEqual([]);
  });

  it('[F03] that cannot be given is told as that, once, and as an amount once it can be', () => {
    const h = readingHarness({ lines: [{ sku: TEA, quantity: 1 }] });
    h.facades.register.setCompleteness({ prices: false, discounts: true });
    h.start();
    const sent = h.heardOut();
    expect(sent).toHaveLength(2);
    expect(sent.join(' ')).not.toMatch(/rupees/u);
    h.facades.register.setCompleteness({ prices: true, discounts: true });
    h.reading.changed();
    expect(h.heardOut()).toEqual([
      expect.stringMatching(/^Tea, one box, one hundred sixty rupees\.$/u),
      'Your current total is one hundred sixty rupees.',
    ]);
  });
});

describe('[F03] one line at a time', () => {
  it('[F03] where nothing reports the end of a line, the next waits for the estimate', () => {
    const h = readingHarness({ lines: SAMPLE_LINES });
    h.start();
    h.advance(takes(OPENING_ONE) - 1);
    expect(h.fresh()).toEqual([OPENING_ONE]);
    h.advance(1);
    expect(h.fresh()).toEqual([OPENING_TWO]);
  });

  it('[F03] a report that the line has finished lets the next one go at once', () => {
    const h = readingHarness({ lines: SAMPLE_LINES, tracker: 'scripted' });
    h.start();
    h.advance(3_000);
    expect(h.fresh()).toEqual([OPENING_ONE]);
    h.played.finish();
    h.advance(0);
    expect(h.fresh()).toEqual([OPENING_TWO]);
  });

  it('[F03] a report that comes after the estimate counts for the pause before the total', () => {
    const h = readingUnderWay({ tracker: 'scripted' });
    h.facades.register.scan(TEA);
    const [tea = ''] = saidThrough(h);
    h.advance(1_500);
    h.played.finish();
    h.advance(1_999);
    expect(h.fresh()).toEqual([]);
    h.advance(1);
    expect(h.fresh()).toEqual(['Your current total is one hundred sixty rupees.']);
    expect(tea).not.toBe('');
  });

  it('[F03] a line is worded as it is sent: what was written since it was queued is in it', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    // The line for the tea is queued in one step of the scheduler, and sent in the next.
    h.scheduler.schedule(0, () => {
      h.facades.register.scan(TEA);
    });
    h.advance(0);
    expect(h.fresh()).toEqual([
      'Tea, two boxes of two hundred fifty grams, three hundred twenty rupees.',
    ]);
  });
});
