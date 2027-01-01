import { describe, expect, it } from 'vitest';

import type { Question } from '../../../../services/facade.js';
import {
  READING_ITEMS,
  READING_NOTHING,
  READING_TOTALS,
} from '../../../templates/reading/index.js';
import {
  BREAD,
  COFFEE,
  RICE,
  TEA,
  lineOf,
  sendRemoval,
} from '../../controller/key-lines-support.js';
import { approveAndVerify, quietCall, type AskingCall } from './test-support.js';

/*
 * One announcement for one change of the bill, in a whole call (docs/TEST_PLAN.md, T05;
 * docs/FEATURES.md, F03, F04 and F08): what the outcome of a request, an answer or a correction has
 * told is not read as well, whatever else could tell it, and what the shopper has turned off is not
 * told, but for the outcome of a request and the correction of a value already said.
 */

/** A call that was read its bill, whose tracker can say that a line was heard. */
const quiet = (): Promise<AskingCall> => quietCall({ tracker: 'scripted' });

/** The caller asks one thing about the bill, and the answer to it is being said. */
async function ask(
  { call, resolver }: AskingCall,
  question: Question,
): Promise<string | undefined> {
  resolver.next = { kind: 'query', question };
  call.fresh();
  await call.h.utter('A question.');
  await call.h.settle();
  resolver.next = { kind: 'abandoned' };
  return call.fresh().at(-1);
}

describe('[T05] a change that the caller asked for', () => {
  it('[T05] is told by the outcome of the request alone, with its total', async () => {
    const { call } = await quiet();
    await sendRemoval(call.h);
    await call.heardOut();
    approveAndVerify(call);
    expect(await call.heardOut()).toEqual([
      'Instant coffee is no longer on your bill. Your current total is six hundred sixty rupees.',
    ]);
  });

  it('[T05] with another item scanned in the same step: the outcome first, whose total holds for both, then that item', async () => {
    const { call } = await quiet();
    await sendRemoval(call.h);
    await call.heardOut();
    call.h.fakes.register.scan(TEA);
    approveAndVerify(call);
    expect(await call.heardOut()).toEqual([
      'Instant coffee is no longer on your bill. Your current total is eight hundred twenty rupees.',
      'Tea again. Two boxes now, three hundred twenty rupees.',
    ]);
  });
});

describe('[T13] a value that was said and has changed since', () => {
  const linePrice = ({ call }: AskingCall): Question => ({
    field: 'linePrice',
    lineId: lineOf(call.h, TEA).lineId,
  });

  it('[T13][T05] while its line is still being said it is corrected, and not read as well', async () => {
    const c = await quiet();
    const { h } = c.call;
    expect(await ask(c, linePrice(c))).toMatch(/one hundred sixty rupees/u);
    h.fakes.register.scan(TEA);
    const sent = await c.call.heardOut();
    const aboutTea = sent.filter((text) => /tea|three hundred twenty/iu.test(text));
    expect(aboutTea).toHaveLength(1);
    expect(c.call.lines.find(({ text }) => text === aboutTea[0])?.priority).not.toBe('reading');
  });

  it('[T13][T05] once its line was heard to its end, the reading tells the new value, and nothing corrects the old one', async () => {
    const c = await quiet();
    const { h } = c.call;
    await ask(c, linePrice(c));
    h.tracker.finish();
    h.fakes.register.scan(TEA);
    const [first, ...rest] = await c.call.heardOut();
    expect(first).toBe('Tea again. Two boxes now, three hundred twenty rupees.');
    expect(rest).toEqual([expect.stringMatching(/^Your current total/u)]);
  });

  it.each([
    ['totals', READING_TOTALS],
    ['nothing', READING_NOTHING],
  ] as const)(
    '[T13] with %s read it is corrected in both cases, since nothing else would tell it',
    async (level, words) => {
      for (const finished of [false, true]) {
        const c = await quiet();
        const { h } = c.call;
        c.call.reading.setLevel(level, h.view());
        expect(await c.call.heardOut()).toEqual([words]);
        await ask(c, linePrice(c));
        if (finished) h.tracker.finish();
        h.fakes.register.scan(TEA);
        const sent = await c.call.heardOut();
        const aboutTea = sent.filter((text) => /tea|three hundred twenty/iu.test(text));
        expect(aboutTea, String(finished)).toHaveLength(1);
        expect(c.call.lines.find(({ text }) => text === aboutTea[0])?.priority).toBe('alert');
      }
    },
  );
});

describe('[F03] how much is read, in a whole call', () => {
  const changes = async ({ call }: AskingCall): Promise<string[]> => {
    const { register } = call.h.fakes;
    register.scan(BREAD);
    await call.h.settle(20_000);
    register.setDiscount(RICE, 4_000);
    await call.h.settle(20_000);
    register.setQuantity(COFFEE, 1);
    return call.heardOut();
  };

  it('[F03] following an item, with alerts on for everything: every change is read once, and no alert', async () => {
    const c = await quiet();
    const { h } = c.call;
    c.resolver.next = { kind: 'watch', lineId: lineOf(h, COFFEE).lineId };
    await h.utter('Follow the coffee.');
    c.resolver.next = { kind: 'alerts', repeats: true, discounts: true };
    await h.utter('Tell me about repeats and discounts.');
    await c.call.heardOut();
    const from = c.call.lines.length;
    const sent = await changes(c);
    expect(sent.filter((text) => !text.startsWith('Your current total'))).toEqual([
      'Bread again. Two loaves now, two hundred rupees.',
      expect.stringMatching(/^Rice.*forty rupees/u),
      'Instant coffee. One packet left on your bill, two hundred forty rupees.',
    ]);
    expect(c.call.lines.slice(from).map(({ priority }) => priority)).not.toContain('alert');
  });

  it('[F03] only totals: what is followed and the alerts are told as they are without a reading, and the total after them', async () => {
    const c = await quiet();
    const { h } = c.call;
    c.resolver.next = { kind: 'watch', lineId: lineOf(h, COFFEE).lineId };
    await h.utter('Follow the coffee.');
    c.resolver.next = { kind: 'alerts', repeats: true, discounts: true };
    await h.utter('Tell me about repeats and discounts.');
    c.call.reading.setLevel('totals', h.view());
    await c.call.heardOut();
    const from = c.call.lines.length;
    await changes(c);
    expect(c.call.lines.slice(from).map(({ priority, text }) => [priority, text])).toEqual([
      ['alert', 'Two loaves of bread are on the register.'],
      ['reading', 'Your current total is one thousand two hundred forty rupees.'],
      ['alert', 'Rice now has a discount of forty rupees.'],
      ['reading', 'Your current total is one thousand two hundred rupees.'],
      ['alert', 'One packet of instant coffee is on the register.'],
      ['reading', 'Your current total is nine hundred sixty rupees.'],
    ]);
  });

  it('[F03] nothing: nothing is told but the outcome of a request; back to every item: the difference in one go', async () => {
    const c = await quiet();
    const { call } = c;
    call.reading.setLevel('nothing', call.h.view());
    expect(await call.heardOut()).toEqual([READING_NOTHING]);
    call.h.fresh();
    call.h.fakes.register.scan(TEA);
    expect(await call.heardOut()).toEqual([]);
    await sendRemoval(call.h);
    await call.heardOut();
    approveAndVerify(call);
    expect(await call.heardOut()).toEqual([
      'Instant coffee is no longer on your bill. Your current total is eight hundred twenty rupees.',
    ]);
    call.reading.setLevel('items', call.h.view());
    expect(await call.heardOut()).toEqual([
      READING_ITEMS,
      'Tea again. Two boxes now, three hundred twenty rupees.',
    ]);
  });
});
