import { describe, expect, it } from 'vitest';

import {
  INTERRUPT,
  SPEECH_OFF,
  SPEECH_ON,
  keyPress,
} from '../../../session/playback/test-support.js';
import { estimatedSpeakingMs } from '../../../session/speaking-time.js';
import { READ_EVERY_ITEM } from '../../../templates/reading/index.js';
import { BREAD, COFFEE, RICE, TEA } from '../../controller/key-lines-support.js';
import { ALL_RIGHT, SHALL_I_GO_ON } from '../../controller/open-answers.js';
import { SCANS_FIRST, SOLO_FINISHED } from '../../solo/words.js';
import { QUESTION_WAIT_MS } from '../index.js';
import { longCatalog, oneOfEach } from '../test-support.js';
import {
  callThatReads,
  callUnderWay,
  quietCall,
  type CallThatReads,
  type ReadingCallOptions,
} from './test-support.js';

/*
 * The checkout is marked ready on a call that reads its bill (docs/FEATURES.md, F03 and F06): how many
 * items, what was taken off, the total, and the offer to read every item, which a yes takes up. What
 * was not read by then is read afterwards, unless the shopper wants no more, and a solo demo ends only
 * once its caller has heard every item.
 */

const READY = 'Your basket is marked ready for checkout.';
const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
const READY_1140 = `${READY} Four different items are on your bill, five units in all. ${TOTAL_1140}`;
const WHOLE_BILL =
  'Instant coffee, two packets, four hundred eighty rupees. Rice, one bag, four hundred rupees. Bread, one loaf, one hundred rupees. Tea, one box, one hundred sixty rupees.';
const OFFER =
  'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.';

/** The cashier of a staffed lane marks the checkout ready. */
function markReady({ h }: CallThatReads): void {
  h.fakes.register.setState('READY');
  h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'basketReady' } });
}

/** A staffed call that was read its bill, and then was marked ready: what it says of that is next. */
async function readyCall(options: ReadingCallOptions = {}): Promise<CallThatReads> {
  const call = await callUnderWay(options);
  markReady(call);
  await call.h.settle();
  return call;
}

describe('[F03] a checkout that is marked ready', () => {
  it('[F03] how many items, the total, and the offer to read every item; then it is quiet', async () => {
    const call = await readyCall();
    expect(call.fresh()).toEqual([`${READY_1140} ${READ_EVERY_ITEM}`]);
    expect(await call.heardOut()).toEqual([]);
  });

  it('[F03] what was taken off is told with it', async () => {
    const call = await callUnderWay();
    call.h.fakes.register.setQuantity(BREAD, 0);
    await call.heardOut();
    markReady(call);
    const [words, ...rest] = await call.heardOut();
    expect(words).toMatch(/^Your basket is marked ready for checkout\..*[Bb]read.*total is/u);
    expect(words).toContain(READ_EVERY_ITEM);
    expect(rest).toEqual([]);
  });

  it.each(['Yes.', 'Go on.', 'Yes, please.'])(
    '[F03] %s reads the whole bill once, with its total',
    async (words) => {
      const call = await readyCall();
      call.fresh();
      await call.h.utter(words);
      expect(await call.heardOut()).toEqual([`${WHOLE_BILL} ${TOTAL_1140}`]);
    },
  );

  it.each(['No.', "That's enough."])(
    '[F03] %s is "All right.", and nothing more',
    async (words) => {
      const call = await readyCall();
      call.fresh();
      await call.h.utter(words);
      expect(await call.heardOut()).toEqual([ALL_RIGHT]);
    },
  );

  it('[F03] a long bill is read in parts, and each part asks whether to go on', async () => {
    const call = await readyCall({ lines: oneOfEach(8), catalog: longCatalog() });
    call.fresh();
    await call.h.utter('Yes.');
    const [first] = call.fresh();
    expect(first).toMatch(/^Instant coffee, .*Sugar, .* Shall I go on\?$/u);
    expect(first).toContain(SHALL_I_GO_ON);
    await call.h.utter('Yes.');
    expect(await call.heardOut()).toEqual([
      expect.stringMatching(/^Salt, .*Honey, .*Your current total is/u),
    ]);
  });

  it.each([
    ['7', (call: CallThatReads) => Promise.resolve(call.h.press('7'))],
    ['"Repeat."', (call: CallThatReads) => call.h.utter('Repeat.')],
  ] as const)('[F03] %s says it again, and a yes to that reads the bill', async (_, again) => {
    const call = await readyCall();
    const [ready] = call.fresh();
    await again(call);
    await call.h.settle();
    expect(call.fresh()).toEqual([ready]);
    await call.h.utter('Yes.');
    expect(await call.heardOut()).toEqual([`${WHOLE_BILL} ${TOTAL_1140}`]);
  });

  it('[F03] while speech is paused: the key that says it again, and no question', async () => {
    const call = await callUnderWay();
    call.h.press('*');
    await call.heardOut();
    markReady(call);
    expect(await call.heardOut()).toEqual([`${READY_1140} Press 7 to hear it again.`]);
    call.h.press('7');
    expect(await call.heardOut()).toEqual([`${READY_1140} Press 7 to hear it again.`]);
  });

  it('[F03] in the keypad menu: neither, since neither would do anything there', async () => {
    const call = await callUnderWay();
    call.h.press('#');
    await call.h.settle();
    call.fresh();
    markReady(call);
    await call.h.settle();
    expect(call.fresh()).toEqual([READY_1140]);
  });

  it('[F03] with nothing read at all, it is said and offered all the same', async () => {
    const call = await callUnderWay();
    call.reading.setLevel('nothing', call.h.view());
    await call.heardOut();
    markReady(call);
    await call.h.settle();
    expect(call.fresh()).toEqual([`${READY_1140} ${READ_EVERY_ITEM}`]);
    await call.h.utter('Yes.');
    expect(await call.heardOut()).toEqual([`${WHOLE_BILL} ${TOTAL_1140}`]);
  });

  it('[F03] a yes that comes after anything else was said is no answer to it any more', async () => {
    const { call, resolver } = await quietCall();
    markReady(call);
    await call.h.settle();
    call.fresh();
    resolver.next = { kind: 'query', question: { field: 'total' } };
    await call.h.utter('What is my total?');
    expect(call.fresh()).toEqual([TOTAL_1140]);
    resolver.next = { kind: 'refuse', reason: 'unsupported', item: null };
    await call.h.utter('Yes.');
    expect((await call.heardOut()).join(' ')).not.toContain('Bread, one loaf');
  });
});

describe('[F03] marked ready before every item was read', () => {
  /** Two items are scanned, and the cashier is done at once. */
  async function hastyCall(): Promise<CallThatReads> {
    const call = await callUnderWay({ lines: [{ sku: COFFEE, quantity: 2 }] });
    for (const sku of [RICE, TEA]) call.h.fakes.register.scan(sku);
    markReady(call);
    await call.h.settle();
    return call;
  }
  const READY_1040 = `${READY} Three different items are on your bill, four units in all. Your current total is one thousand forty rupees. ${READ_EVERY_ITEM}`;

  it('[F03] a shopper who says nothing hears the rest after the wait, and the call has said the total before', async () => {
    const call = await hastyCall();
    expect(call.timed()).toEqual([[0, READY_1040]]);
    await call.h.settle(60_000);
    const rest = 'Rice, four hundred rupees, and tea, one hundred sixty rupees.';
    const restAt = estimatedSpeakingMs(READY_1040) + QUESTION_WAIT_MS;
    expect(call.timed()).toEqual([
      [restAt, rest],
      [
        restAt + estimatedSpeakingMs(rest) + 2_000,
        `Your current total is one thousand forty rupees. ${OFFER}`,
      ],
    ]);
  });

  it('[F03] a yes: the whole bill, and nothing of it twice', async () => {
    const call = await hastyCall();
    call.fresh();
    await call.h.utter('Yes.');
    const [list, ...rest] = await call.heardOut();
    expect(list).toMatch(/^Instant coffee, two packets.*Rice, one bag.*Tea, one box.*total is/u);
    // Only the offer for the rice is left, which the list does not tell.
    expect(rest).toEqual([`Your current total is one thousand forty rupees. ${OFFER}`]);
  });

  it('[F03] a no: the rest counts as told', async () => {
    const call = await hastyCall();
    call.fresh();
    await call.h.utter('No.');
    expect(await call.heardOut()).toEqual([
      ALL_RIGHT,
      `Your current total is one thousand forty rupees. ${OFFER}`,
    ]);
  });

  it('[F03] the item that is just being read is said to its end before it: no more than one line', async () => {
    const call = await callUnderWay();
    call.h.fakes.register.scan(TEA);
    await call.h.settle(500);
    markReady(call);
    await call.h.settle();
    expect(call.fresh()).toEqual([
      'Tea again. Two boxes now, three hundred twenty rupees.',
      expect.stringMatching(/^Your basket is marked ready.*one thousand three hundred rupees/u),
    ]);
    expect(await call.heardOut()).toEqual([]);
  });
});

describe('[T13][F03] the bill changes while the line at Ready is being said', () => {
  const CHANGED =
    'Your basket changed after it was marked ready, so the earlier review total no longer stands.';
  type Register = CallThatReads['h']['fakes']['register'];
  const scanTea = (register: Register): unknown => register.scan(TEA);
  const takeBreadOff = (register: Register): unknown => register.setQuantity(BREAD, 0);
  const takeRiceOffer = (register: Register): unknown => register.setDiscount(RICE, 4_000);

  /** The cashier edits the ready bill, which takes the basket back to scanning. */
  function edit({ h }: CallThatReads, change: (register: Register) => unknown): void {
    change(h.fakes.register);
    h.fakes.register.setState('SCANNING');
    h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'reviewWithdrawn' } });
  }

  /**
   * All that is said after such an edit: first that the review does not stand, with the new total, and
   * then the rest, which is given.
   */
  async function saidAfter(
    call: CallThatReads,
    change: (register: Register) => unknown,
  ): Promise<string[]> {
    call.fresh();
    edit(call, change);
    const [withdrawn, ...rest] = await call.heardOut();
    expect(withdrawn?.startsWith(CHANGED), withdrawn).toBe(true);
    expect(withdrawn).toMatch(/total is/u);
    return rest;
  }

  const TWO_TEAS = 'The line price of tea is three hundred twenty rupees, for two boxes.';
  const NO_BREAD = 'Bread is no longer on the bill.';
  const RICE_LESS =
    'The line price of rice is three hundred sixty rupees, for one bag, after a discount of forty rupees.';

  it.each([
    ['an item scanned again', scanTea, TWO_TEAS],
    ['an item taken off', takeBreadOff, NO_BREAD],
    ['a discount put on', takeRiceOffer, RICE_LESS],
  ] as const)(
    '[T13][F03] %s: told once, with the price of a line that stays, and nothing of it is read after that',
    async (_, change, told) => {
      const call = await readyCall();
      await call.h.settle(3_000);
      expect(await saidAfter(call, change)).toEqual([told]);
    },
  );

  it.each([
    ['7', (call: CallThatReads) => Promise.resolve(call.h.press('7'))],
    ['"Repeat."', (call: CallThatReads) => call.h.utter('Repeat.')],
  ] as const)('[T13][F03] the line said again by %s: the same', async (_, again) => {
    for (const [change, told] of [
      [scanTea, TWO_TEAS],
      [takeBreadOff, NO_BREAD],
      [takeRiceOffer, RICE_LESS],
    ] as const) {
      const call = await readyCall();
      const [ready] = call.fresh();
      await call.heardOut();
      await again(call);
      await call.h.settle(3_000);
      expect(call.fresh()).toEqual([ready]);
      expect(await saidAfter(call, change)).toEqual([told]);
    }
  });

  it('[T13][F03] a bill with one single line, whose quantity the line says: its price is told too', async () => {
    const lines = [{ sku: TEA, quantity: 1 }];
    for (const [change, told] of [
      [scanTea, TWO_TEAS],
      [(register: Register) => register.setQuantity(TEA, 0), 'Tea is no longer on the bill.'],
    ] as const) {
      const call = await readyCall({ lines });
      expect(call.fresh()).toEqual([
        `${READY} One item is on your bill. Tea, one box. Your current total is one hundred sixty rupees. ${READ_EVERY_ITEM}`,
      ]);
      await call.h.settle(3_000);
      expect(await saidAfter(call, change)).toEqual([told]);
    }
    const call = await readyCall({ lines: [{ sku: RICE, quantity: 1 }] });
    await call.h.settle(3_000);
    expect(await saidAfter(call, takeRiceOffer)).toEqual([RICE_LESS]);
  });

  it.each(['totals', 'nothing'] as const)(
    '[T13][F03] with the setting "%s" the count alone is corrected, and of a discount nothing is told but the total',
    async (level) => {
      for (const [change, told] of [
        [scanTea, ['Tea. Two boxes are on the register.']],
        [takeBreadOff, [NO_BREAD]],
        [takeRiceOffer, []],
      ] as const) {
        const call = await callUnderWay();
        call.reading.setLevel(level, call.h.view());
        await call.heardOut();
        markReady(call);
        await call.h.settle(3_000);
        expect(call.fresh()).toEqual([`${READY_1140} ${READ_EVERY_ITEM}`]);
        expect(await saidAfter(call, change)).toEqual(told);
      }
    },
  );

  it('[T13][F03] back to every item between two such lines: the price is told after the second', async () => {
    const call = await callUnderWay();
    call.reading.setLevel('totals', call.h.view());
    await call.heardOut();
    markReady(call);
    await call.h.settle(3_000);
    expect(await saidAfter(call, scanTea)).toEqual(['Tea. Two boxes are on the register.']);
    call.reading.setLevel('items', call.h.view());
    await call.heardOut();
    markReady(call);
    await call.h.settle(3_000);
    expect(await saidAfter(call, scanTea)).toEqual([
      'The line price of tea is four hundred eighty rupees, for three boxes.',
    ]);
  });
});

describe('[F06] the end of a solo demo', () => {
  const SCANS = [COFFEE, RICE, COFFEE, BREAD, TEA] as const;

  /** How the call ended: what it said since `call.fresh`, and that it ended once. */
  async function endOf(call: CallThatReads): Promise<string[]> {
    const sent = await call.heardOut();
    expect(call.h.types().filter((type) => type === 'end')).toHaveLength(1);
    expect(call.h.scheduler.pendingCount()).toBe(0);
    return sent;
  }

  it('[F06] "I’m finished" once all is told: the review total, ten seconds of quiet, and the end', async () => {
    const call = await callUnderWay({ mode: 'solo', lines: [], toScan: SCANS });
    await call.h.utter("I'm finished.");
    const words = `${READY_1140} ${READ_EVERY_ITEM}`;
    expect(call.fresh()).toEqual([words]);
    expect(await endOf(call)).toEqual([SOLO_FINISHED]);
    const [ready, closing] = call.lines.slice(-2).map(({ at }) => at);
    expect((closing ?? 0) - (ready ?? 0)).toBe(
      estimatedSpeakingMs(words) + call.h.config.timing.soloEndQuietMs,
    );
  });

  it('[F06] "I’m finished" after the first scan: the rest is scanned at once, every item is read, and then the review total', async () => {
    const call = await callThatReads({ mode: 'solo', lines: [], toScan: SCANS });
    await call.h.settle(16_000);
    call.fresh();
    await call.h.utter("I'm finished.");
    const sent = await endOf(call);
    expect(sent[0]).toBe(SCANS_FIRST);
    expect(sent.at(-1)).toBe(SOLO_FINISHED);
    const ready = sent.indexOf(`${READY_1140} ${READ_EVERY_ITEM}`);
    expect(ready).toBeGreaterThan(1);
    const read = sent.slice(1, ready).join(' ');
    for (const item of [/rice/iu, /bread/iu, /tea/iu, /two packets now/iu]) {
      expect(read).toMatch(item);
    }
  });

  it('[F06] a yes to the offer reads the bill, and the call does not end by itself after it', async () => {
    const call = await callUnderWay({ mode: 'solo', lines: [], toScan: SCANS });
    call.h.press('8');
    await call.h.settle();
    call.fresh();
    await call.h.utter('Yes.');
    expect(await call.heardOut()).toEqual([`${WHOLE_BILL} ${TOTAL_1140}`]);
    expect(call.h.callSession.ended).toBe(false);
  });

  it('[F06] 8 as the last item is scanned: the review total comes first, and the call does not end before the item was read', async () => {
    const call = await callThatReads({ mode: 'solo', lines: [], toScan: SCANS });
    const { register } = call.h.fakes;
    while (register.line(TEA) === null) await call.h.settle(10);
    const tea = 'Tea, two hundred fifty grams, one hundred sixty rupees.';
    expect(call.fresh().at(-1)).toBe(tea);
    call.hear(SPEECH_ON, keyPress('8'), SPEECH_OFF, INTERRUPT);
    expect(await endOf(call)).toEqual([
      `${READY_1140} ${READ_EVERY_ITEM}`,
      tea,
      `${TOTAL_1140} ${OFFER}`,
      SOLO_FINISHED,
    ]);
  });
});
