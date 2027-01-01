import { SkuSchema } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { estimatedSpeakingMs } from '../../../session/speaking-time.js';
import { HOW_TO_CHANGE, NOTHING_SCANNED } from '../../../templates/reading/index.js';
import { ALL_RIGHT, SHALL_I_GO_ON } from '../../controller/open-answers.js';
import { CONNECTED_ALONE, SOLO_STARTED } from '../../controller/words.js';
import { longCatalog, oneOfEach } from '../test-support.js';
import { callThatReads, callUnderWay, type CallThatReads } from './test-support.js';

/*
 * What a caller hears who says nothing after the link (docs/FEATURES.md, F03 and F06;
 * docs/TEST_PLAN.md, T05): the bill as it is, every item as it is scanned, every change of it, and
 * the total each time scanning pauses, on a staffed call and in a solo demo. The words themselves are
 * tested with their templates, and the parts of the reading in the folder above.
 */

const sku = (value: string) => SkuSchema.parse(value);
const COFFEE = sku('COF-I');
const RICE = sku('RIC');
const BREAD = sku('BRD');
const TEA = sku('TEA');

const FIRST_THREE =
  'Instant coffee, two packets, four hundred eighty rupees. Rice, one bag, four hundred rupees. Bread, one loaf, one hundred rupees.';
const THE_TEA = 'Tea, one box, one hundred sixty rupees.';
const OFFER =
  'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.';
const TOTAL_1140 = `Your current total is one thousand one hundred forty rupees. ${OFFER}`;
/** The end of a bill of eight items, one of each, and its total. */
const SALT_AND_HONEY = 'Salt, one packet, twenty rupees. Honey, one packet, thirty rupees.';
const TOTAL_1220 = 'Your current total is one thousand two hundred twenty rupees.';

/**
 * What is left of the quiet window once "Connected." was said: the caller chose with a key, which cut
 * the welcome off, and the reading waits that long after it.
 */
const AFTER_CONNECTED = 1_500 - estimatedSpeakingMs(CONNECTED_ALONE);

/** The lines, each with the time from the end of the line before it: 0 when it follows at once. */
function waits(call: CallThatReads): (readonly [afterMs: number, text: string])[] {
  let over = 0;
  return call.timed().map(([at, text]) => {
    const wait = at - over;
    over = at + estimatedSpeakingMs(text);
    return [wait, text] as const;
  });
}

describe('[F03] the bill as the call reaches it', () => {
  it('[F03] staffed: "Connected.", every item, the total with the offer, and how to hear less, one line right after the other', async () => {
    const call = await callThatReads();
    await call.h.settle(60_000);
    expect(waits(call)).toEqual([
      [0, CONNECTED_ALONE],
      [AFTER_CONNECTED, FIRST_THREE],
      [0, THE_TEA],
      [0, TOTAL_1140],
      [0, HOW_TO_CHANGE],
    ]);
    expect(await call.heardOut(), 'and then it is quiet').toEqual([]);
    expect(call.h.scheduler.pendingCount()).toBe(0);
  });

  it('[F03] staffed, with nothing on the bill yet: that nothing is scanned', async () => {
    const call = await callThatReads({ lines: [] });
    await call.h.settle(60_000);
    expect(waits(call)).toEqual([
      [0, CONNECTED_ALONE],
      [AFTER_CONNECTED, NOTHING_SCANNED],
    ]);
  });

  it('[F03] after six items it asks whether to go on; a caller who says nothing hears the rest after eight seconds', async () => {
    const call = await callThatReads({ lines: oneOfEach(8), catalog: longCatalog() });
    await call.h.settle(120_000);
    expect(waits(call)).toEqual([
      [0, CONNECTED_ALONE],
      [
        AFTER_CONNECTED,
        'Instant coffee, one packet, two hundred forty rupees. Rice, one bag, four hundred rupees. Bread, one loaf, one hundred rupees.',
      ],
      [
        0,
        `Tea, one box, one hundred sixty rupees. Filter coffee, one packet, two hundred sixty rupees. Sugar, one packet, ten rupees. ${SHALL_I_GO_ON}`,
      ],
      [8_000, SALT_AND_HONEY],
      [0, `${TOTAL_1220} ${OFFER}`],
      [0, HOW_TO_CHANGE],
    ]);
  });

  it('[F03] "Yes." to that: the rest at once, with the total, and then the offer that was not told', async () => {
    const call = await callThatReads({ lines: oneOfEach(8), catalog: longCatalog() });
    await call.h.settle(25_000);
    expect(call.fresh().at(-1)).toContain(SHALL_I_GO_ON);
    await call.h.utter('Yes.');
    expect(await call.heardOut()).toEqual([
      `${SALT_AND_HONEY} ${TOTAL_1220}`,
      `${TOTAL_1220} ${OFFER}`,
      HOW_TO_CHANGE,
    ]);
  });

  it('[F03] "No." to that: "All right.", and the rest is not read, but the total is', async () => {
    const call = await callThatReads({ lines: oneOfEach(8), catalog: longCatalog() });
    await call.h.settle(25_000);
    call.fresh();
    await call.h.utter('No.');
    expect(await call.heardOut()).toEqual([ALL_RIGHT, `${TOTAL_1220} ${OFFER}`, HOW_TO_CHANGE]);
  });
});

describe('[F03] what comes onto the bill, and what changes on it', () => {
  it('[F03] one item after the other: each with its size and price, and the total when scanning pauses', async () => {
    const call = await callUnderWay({ lines: [] });
    for (const item of [COFFEE, RICE]) {
      call.h.fakes.register.scan(item);
      await call.h.settle(5_000);
    }
    await call.h.settle(60_000);
    expect(call.fresh()).toEqual([
      expect.stringMatching(/^Instant coffee, .* grams, two hundred forty rupees\.$/u),
      'Rice, five kilos, four hundred rupees.',
      `Your current total is six hundred forty rupees. ${OFFER}`,
      HOW_TO_CHANGE,
    ]);
  });

  it('[T05] faster than it can be said: put together from the bill as it is then, and nothing left out', async () => {
    const call = await callUnderWay({ lines: [] });
    for (const item of [COFFEE, RICE, COFFEE, BREAD, TEA]) {
      call.h.fakes.register.scan(item);
      await call.h.settle(300);
    }
    const [first, second, ...rest] = await call.heardOut();
    expect(first).toMatch(/^Instant coffee, /u);
    expect(second).toBe(
      'Instant coffee, two packets now, four hundred eighty rupees, and rice, four hundred rupees, and bread, one hundred rupees, and tea, one hundred sixty rupees.',
    );
    expect(rest).toEqual([TOTAL_1140, HOW_TO_CHANGE]);
  });

  it('[F03] a changed quantity, a discount and a removal are read, each once', async () => {
    const call = await callUnderWay();
    const { register } = call.h.fakes;
    for (const change of [
      () => register.setQuantity(COFFEE, 1),
      () => register.setDiscount(RICE, 4_000),
      () => register.setQuantity(BREAD, 0),
    ]) {
      change();
      await call.h.settle(20_000);
    }
    const sent = call.fresh();
    expect(sent).toHaveLength(6);
    expect(sent[0]).toBe('Instant coffee. One packet left on your bill, two hundred forty rupees.');
    expect(sent[2]).toMatch(/^Rice.*discount of forty rupees/u);
    expect(sent[4]).toMatch(/bread was taken off|Bread was taken off/u);
    expect(sent.filter((_, at) => at % 2 === 1)).toEqual([
      expect.stringMatching(/^Your current total is nine hundred rupees/u),
      expect.stringMatching(/^Your current total is eight hundred sixty rupees/u),
      expect.stringMatching(/^Your current total is seven hundred sixty rupees/u),
    ]);
  });
});

const SCANS = [COFFEE, RICE, COFFEE, BREAD, TEA] as const;

describe('[F03] no reading uses the language model', () => {
  it('[F03] staffed: the bill, changes of it in every way, and a checkout marked ready', async () => {
    const call = await callUnderWay();
    const { register, pairing } = call.h.fakes;
    register.scan(TEA);
    register.setDiscount(RICE, 4_000);
    register.setQuantity(COFFEE, 0);
    await call.heardOut();
    register.setState('READY');
    pairing.deliver({ kind: 'announcement', announcement: { kind: 'basketReady' } });
    await call.heardOut();
    const read = call.lines.filter(({ priority }) => priority === 'reading');
    expect(read.length, 'lines of the reading').toBeGreaterThanOrEqual(5);
    expect(call.h.intents.calls, 'requests to the language model').toBe(0);
  });

  it('[F06] solo: every scan, the total, and how to hear less', async () => {
    const call = await callThatReads({ mode: 'solo', lines: [], toScan: SCANS });
    await call.heardOut();
    const read = call.lines.filter(({ priority }) => priority === 'reading');
    expect(read.length, 'lines of the reading').toBe(8);
    expect(call.h.intents.calls, 'requests to the language model').toBe(0);
  });
});

describe('[F06] a solo demo in which the caller says nothing', () => {
  it('[F06] nothing is scanned at the start; then each of the five scans, and the total at the end alone', async () => {
    const call = await callThatReads({ mode: 'solo', lines: [], toScan: SCANS });
    expect(call.fresh()).toEqual([SOLO_STARTED]);
    const sent = await call.heardOut();
    expect(sent.slice(0, 7)).toEqual([
      NOTHING_SCANNED,
      expect.stringMatching(/^Instant coffee, .* grams, two hundred forty rupees\.$/u),
      'Rice, five kilos, four hundred rupees.',
      expect.stringMatching(/^Instant coffee again\. Two packets now, /u),
      expect.stringMatching(/^Bread, .* one hundred rupees\.$/u),
      expect.stringMatching(/^Tea, .* one hundred sixty rupees\.$/u),
      TOTAL_1140,
    ]);
  });

  it('[F06] each next item is scanned a second after the last one was told', async () => {
    const call = await callThatReads({ mode: 'solo', lines: [], toScan: SCANS });
    await call.h.settle(45_000);
    const lines = waits(call);
    const scanned = lines.slice(2, 7);
    expect(scanned).toHaveLength(5);
    // It looks every quarter of a second whether the call is quiet.
    for (const [wait, text] of scanned) {
      expect(wait, text).toBeGreaterThanOrEqual(1_000);
      expect(wait, text).toBeLessThanOrEqual(1_250);
    }
  });
});
