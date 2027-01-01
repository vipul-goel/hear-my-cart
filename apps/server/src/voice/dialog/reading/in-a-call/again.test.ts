import { describe, expect, it } from 'vitest';

import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  SPEECH_OFF,
  SPEECH_ON,
  keyPress,
  prompt,
} from '../../../session/playback/test-support.js';
import { estimatedSpeakingMs } from '../../../session/speaking-time.js';
import { HOW_TO_CHANGE } from '../../../templates/reading/index.js';
import {
  COFFEE,
  RICE,
  TEA,
  lineOf,
  sendRemoval,
  statusForSix,
} from '../../controller/key-lines-support.js';
import { SHALL_I_GO_ON } from '../../controller/open-answers.js';
import { longCatalog, oneOfEach } from '../test-support.js';
import { callThatReads, callUnderWay, quietCall, type CallThatReads } from './test-support.js';

/*
 * 7, and a repeat asked for in speech, when the last thing said was a line of the reading
 * (docs/FEATURES.md, F03 and section 6): that line again, about the same items, worded from the bill
 * as it is then. After anything else a repeat is what it is on a call that reads nothing by itself.
 */

const TEA_AGAIN = 'Tea again. Two boxes now, three hundred twenty rupees.';

const BY: readonly (readonly [string, (call: CallThatReads) => Promise<void>])[] = [
  [
    '7',
    async ({ h }) => {
      h.press('7');
      await h.settle();
    },
  ],
  [
    '"Repeat."',
    async ({ h }) => {
      await h.utter('Repeat.');
    },
  ],
];

describe.each(BY)('[F03] %s after a line of the reading', (_, again) => {
  it('[F03] an item that was scanned: the same line again, and nothing else twice', async () => {
    // While it is being said, and once it was heard to its end.
    for (const afterMs of [1_000, estimatedSpeakingMs(TEA_AGAIN) + 100]) {
      const call = await callUnderWay();
      call.h.fakes.register.scan(TEA);
      await call.h.settle(afterMs);
      expect(call.fresh()).toEqual([TEA_AGAIN]);
      await again(call);
      expect(call.fresh()).toEqual([TEA_AGAIN]);
      expect(await call.heardOut()).toEqual([
        'Your current total is one thousand three hundred rupees.',
      ]);
    }
  });

  it('[F03] the total: the total again, as it is then', async () => {
    const call = await callUnderWay();
    await again(call);
    expect(call.fresh()).toEqual([
      expect.stringMatching(/^Your current total is one thousand one hundred forty rupees/u),
    ]);
    expect(await call.heardOut()).toEqual([]);
  });

  it('[F03] the item changed after it was read: as it is now, told with that', async () => {
    const call = await callUnderWay();
    const { register } = call.h.fakes;
    register.scan(TEA);
    await call.h.settle();
    call.fresh();
    register.scan(TEA);
    await again(call);
    expect(call.fresh()).toEqual(['Tea. Three boxes now, four hundred eighty rupees.']);
    expect(await call.heardOut()).toEqual([
      'Your current total is one thousand four hundred sixty rupees.',
    ]);
  });

  it('[F03] the item was taken off after it was read: that it was', async () => {
    const call = await callUnderWay();
    const { register } = call.h.fakes;
    register.scan(TEA);
    await call.h.settle();
    call.fresh();
    register.setQuantity(TEA, 0);
    await again(call);
    expect(call.fresh()).toEqual([expect.stringMatching(/tea was taken off your bill/iu)]);
  });

  it('[F03] the items with the question: the same items with the question, and a yes goes on behind them', async () => {
    const call = await callThatReads({ lines: oneOfEach(8), catalog: longCatalog() });
    await call.h.settle(25_000);
    const asked = call.fresh().at(-1);
    expect(asked).toContain(SHALL_I_GO_ON);
    await again(call);
    expect(call.fresh()).toEqual([asked]);
    await call.h.utter('Yes.');
    expect(call.fresh()).toEqual([expect.stringMatching(/^Salt, .*Honey, /u)]);
  });

  it('[F03] the bill cannot be checked: that is said, and no old value', async () => {
    const call = await callUnderWay();
    call.h.fakes.register.scan(TEA);
    await call.h.settle();
    // The feed is lost and the call has not said so yet, or has: neither line holds an old value.
    call.h.fakes.register.setAvailability('stale');
    await again(call);
    await call.h.settle(5_000);
    expect(call.fresh().slice(1).join(' ')).not.toMatch(/tea|rupees/iu);
  });
});

describe('[F03] a repeat that cuts off the total with an offer of the store', () => {
  const WITH_OFFER =
    'Your current total is one thousand one hundred forty rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.';

  it.each([
    ['7', [SPEECH_ON, keyPress('7'), SPEECH_OFF, INTERRUPT]],
    ['"Repeat."', [CALLER_ON, INTERRUPT, CALLER_OFF, prompt('Repeat.')]],
  ] as const)(
    '[F03] %s, with the offer on the bill by then: it is told once it is off the bill again',
    async (_, messages) => {
      const call = await callThatReads();
      const { register } = call.h.fakes;
      await call.h.settle(17_000);
      expect(call.fresh().at(-1)).toBe(WITH_OFFER);
      register.setDiscount(RICE, 4_000);
      call.hear(...messages);
      await call.h.settle();
      expect(call.fresh()).toEqual(['Your current total is one thousand one hundred rupees.']);
      expect(await call.heardOut()).toEqual([
        'Rice now has a discount of forty rupees. It costs three hundred sixty rupees now.',
      ]);
      register.setDiscount(RICE, 0);
      expect((await call.heardOut()).slice(-2)).toEqual([WITH_OFFER, HOW_TO_CHANGE]);
    },
  );
});

describe('[F03] a repeat after anything else is what it was', () => {
  it('[F03] after an answer: the answer', async () => {
    const { call, resolver } = await quietCall();
    const { h } = call;
    resolver.next = {
      kind: 'query',
      question: { field: 'unitPrice', lineId: lineOf(h, RICE).lineId },
    };
    await h.utter('How much is the rice?');
    const [answer] = call.fresh();
    expect(answer).toMatch(/unit price of rice/u);
    h.press('7');
    await h.settle();
    expect(call.fresh()).toEqual([answer]);
  });

  it('[F03] after the outcome of a request: the status of the request', async () => {
    const call = await callUnderWay({ tracker: 'scripted' });
    const { h } = call;
    h.fresh();
    await sendRemoval(h);
    const status = statusForSix(h);
    await call.heardOut();
    h.press('7');
    await h.settle();
    expect(call.fresh()).toEqual([status]);
  });

  it('[F03] after an answer to the line before it was read: the answer again, then the rest', async () => {
    const call = await callUnderWay();
    const { h } = call;
    h.press('3');
    h.fakes.register.setQuantity(COFFEE, 1);
    await h.settle();
    const [total] = call.fresh();
    expect(total).toMatch(/^Your current total is nine hundred rupees/u);
    h.press('7');
    expect((await call.heardOut()).slice(0, 2)).toEqual([
      total,
      'Instant coffee. One packet left on your bill, two hundred forty rupees.',
    ]);
  });
});
