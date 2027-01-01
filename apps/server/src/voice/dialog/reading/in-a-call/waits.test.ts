import { describe, expect, it } from 'vitest';

import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  SPEECH_OFF,
  SPEECH_ON,
  keyPress,
  prompt,
} from '../../../session/playback/test-support.js';
import { sessionPrompts } from '../../../templates/session-prompts.js';
import { BREAD, COFFEE, RICE, TEA, lineOf } from '../../controller/key-lines-support.js';
import { SHALL_I_GO_ON } from '../../controller/open-answers.js';
import { didNotCatch } from '../../controller/words.js';
import type { Resolution, Resolver } from '../../types.js';
import { longCatalog, oneOfEach } from '../test-support.js';
import {
  callThatReads,
  callUnderWay,
  quietCall,
  readSince,
  type CallThatReads,
} from './test-support.js';

/*
 * What the reading of the bill waits for in a whole call (docs/FEATURES.md, F03; docs/TEST_PLAN.md,
 * T05): the shopper comes first, so speech or a key stops it, it goes on once what they asked is
 * answered, and what was missed is said then. A confirmation has its own tests (consent.test.ts).
 */

const QUIET_MS = 1_500;
const TEA_AGAIN = 'Tea again. Two boxes now, three hundred twenty rupees.';
const TOTAL_1300 = 'Your current total is one thousand three hundred rupees.';
const ONE_MOMENT = 'One moment.';

/** How long from now until the next line of the reading is sent. */
async function untilRead(call: CallThatReads, withinMs = 60_000): Promise<number> {
  const from = call.lines.length;
  for (let passed = 0; passed <= withinMs; passed += 10) {
    await call.h.settle(passed === 0 ? 0 : 10);
    if (readSince(call, from).length > 0) return passed;
  }
  throw new Error('nothing was read');
}

/** A resolver whose answer comes when the test says so. */
function slowResolver(): Resolver & { answer(resolution: Resolution): void } {
  let give: (resolution: Resolution) => void = () => undefined;
  return {
    resolve: () =>
      new Promise((resolve) => {
        give = resolve;
      }),
    reset: () => undefined,
    answer: (resolution) => {
      give(resolution);
    },
  };
}

describe('[F03] the caller speaks or presses a key', () => {
  it('[F03] a question while an item is read: the answer, and then the item again', async () => {
    const { call, resolver } = await quietCall();
    const { h } = call;
    h.fakes.register.scan(TEA);
    await h.settle(1_000);
    expect(call.fresh()).toEqual([TEA_AGAIN]);
    resolver.next = {
      kind: 'query',
      question: { field: 'unitPrice', lineId: lineOf(h, RICE).lineId },
    };
    call.hear(CALLER_ON, INTERRUPT, CALLER_OFF, prompt('How much is the rice?'));
    expect(await call.heardOut()).toEqual([
      'The unit price of rice is four hundred rupees, for one bag.',
      TEA_AGAIN,
      TOTAL_1300,
    ]);
  });

  it('[F03] a question about the very item: the answer tells it, and only the total is left', async () => {
    const { call, resolver } = await quietCall();
    const { h } = call;
    h.fakes.register.scan(TEA);
    await h.settle(1_000);
    call.fresh();
    resolver.next = {
      kind: 'query',
      question: { field: 'linePrice', lineId: lineOf(h, TEA).lineId },
    };
    call.hear(CALLER_ON, INTERRUPT, CALLER_OFF, prompt('What did the tea come to?'));
    expect(await call.heardOut()).toEqual([
      'The line price of tea is three hundred twenty rupees, for two boxes.',
      TOTAL_1300,
    ]);
  });

  it('[F03] a key while an item is read: what the key gives, and then the item again', async () => {
    const call = await callUnderWay();
    const { h } = call;
    h.fakes.register.scan(TEA);
    await h.settle(1_000);
    call.fresh();
    call.hear(SPEECH_ON, keyPress('5'), SPEECH_OFF, INTERRUPT);
    const sent = await call.heardOut();
    expect(sent[0], 'the discounts').toMatch(/discount|offer/u);
    expect(sent.slice(1)).toEqual([TEA_AGAIN, TOTAL_1300]);
  });

  it('[F03] 3 while an item is read: the total was given with it, and is not said twice', async () => {
    const call = await callUnderWay();
    const { h } = call;
    h.fakes.register.scan(TEA);
    await h.settle(1_000);
    call.fresh();
    call.hear(SPEECH_ON, keyPress('3'), SPEECH_OFF, INTERRUPT);
    expect(await call.heardOut()).toEqual([TOTAL_1300, TEA_AGAIN]);
  });

  it('[F03] while the call works out what was said nothing is read, however long it takes', async () => {
    const resolver = slowResolver();
    const call = await callUnderWay({ parts: (real) => ({ ...real, resolver }) });
    const { h } = call;
    const from = call.lines.length;
    call.hear(CALLER_ON, CALLER_OFF, prompt('Tell me about the rice.'));
    h.fakes.register.scan(TEA);
    await h.settle(30_000);
    expect(call.fresh()).toEqual([ONE_MOMENT]);
    expect(readSince(call, from)).toEqual([]);
    resolver.answer({ kind: 'query', question: { field: 'total' } });
    expect(await call.heardOut()).toEqual([TOTAL_1300, TEA_AGAIN]);
  });

  it('[F03] a caller who speaks for long is not spoken over', async () => {
    const call = await callUnderWay();
    const { h } = call;
    h.fakes.register.scan(TEA);
    call.hear(CALLER_ON);
    for (let second = 0; second < 25; second += 1) {
      await h.settle(1_000);
      call.hear(prompt('and then I thought', false));
    }
    expect(call.fresh()).toEqual([]);
    call.hear(CALLER_OFF);
    expect(await untilRead(call)).toBe(QUIET_MS);
    expect(call.fresh()).toEqual([TEA_AGAIN]);
  });

  it('[F03] a sound without words that ended a question: the line for it comes first', async () => {
    const resolver = slowResolver();
    const call = await callUnderWay({ parts: (real) => ({ ...real, resolver }) });
    const { h } = call;
    call.hear(CALLER_ON, CALLER_OFF, prompt('Tell me about the rice.'));
    await h.settle(500);
    call.hear(CALLER_ON, INTERRUPT, CALLER_OFF);
    h.fakes.register.scan(TEA);
    expect(await call.heardOut()).toEqual([didNotCatch(false), TEA_AGAIN, TOTAL_1300]);
  });

  it('[F03] a question back is waited for, and a caller who does not answer hears the bill after it', async () => {
    const { call, resolver } = await quietCall();
    const { h } = call;
    resolver.next = {
      kind: 'clarify',
      question: { kind: 'howManyRemain', item: lineOf(h, COFFEE).item },
    };
    await h.utter('Take some coffee off.');
    const [question] = call.fresh();
    expect(question).toMatch(/\?$/u);
    h.fakes.register.scan(TEA);
    await h.settle(8_000);
    expect(call.fresh(), 'while the caller may still answer').toEqual([]);
    expect(await call.heardOut()).toEqual([TEA_AGAIN, TOTAL_1300]);
  });
});

describe('[F03] a part of the call that is the caller’s own', () => {
  it('[F03] the keypad menu: nothing is read in it, and what was missed is read once it is left', async () => {
    const call = await callUnderWay();
    const { h } = call;
    h.press('#');
    await h.settle();
    call.fresh();
    const from = call.lines.length;
    h.fakes.register.scan(TEA);
    await h.settle(60_000);
    expect(readSince(call, from)).toEqual([]);
    h.press('0');
    await h.settle();
    const left = call.fresh();
    expect(left).toHaveLength(1);
    expect(await call.heardOut()).toEqual([TEA_AGAIN, TOTAL_1300]);
  });

  it('[F03] star pauses only the caller’s own words: the reading goes on, and asks nothing', async () => {
    const call = await callThatReads({ lines: oneOfEach(8), catalog: longCatalog() });
    const { h } = call;
    await h.settle(1_000);
    h.press('*');
    await h.settle();
    expect(h.callSession.paused()).toBe(true);
    const sent = await call.heardOut();
    expect(sent.join(' ')).toMatch(/coffee.*Rice.*Honey.*Your current total/u);
    expect(sent.join(' ')).not.toContain(SHALL_I_GO_ON);
    // Speech near the phone stops nothing now.
    h.fakes.register.scan(TEA);
    call.hear(CALLER_ON, CALLER_OFF, prompt('and how was your day'));
    await h.settle(20_000);
    expect(call.fresh()).toEqual([TEA_AGAIN, expect.stringMatching(/^Your current total/u)]);
  });
});

describe('[F03] the feed of the register is lost', () => {
  it('[F03] that is said first, nothing is read from an old bill, and the difference is told once it is back', async () => {
    const call = await callUnderWay();
    const { h } = call;
    const { register } = h.fakes;
    register.scan(TEA);
    await h.settle(1_000);
    expect(call.fresh()).toEqual([TEA_AGAIN]);
    register.setAvailability('stale');
    register.setQuantity(COFFEE, 1);
    await h.settle(60_000);
    const lost = call.fresh();
    expect(lost[0]).toBe(sessionPrompts.feedLoss());
    expect(lost.join(' ')).not.toMatch(/coffee|total is/iu);
    register.setAvailability(null);
    const back = await call.heardOut();
    expect(back.join(' ')).toMatch(/coffee/iu);
    expect(back.filter((text) => /coffee/iu.test(text))).toHaveLength(1);
    expect(back.at(-1)).toMatch(/^Your current total is one thousand sixty rupees/u);
  });

  it('[F03] a change that was undone while the feed was lost is never told', async () => {
    const call = await callUnderWay();
    const { h } = call;
    const { register } = h.fakes;
    register.setAvailability('stale');
    register.setQuantity(BREAD, 3);
    register.setQuantity(BREAD, 1);
    await h.settle(60_000);
    call.fresh();
    register.setAvailability(null);
    expect((await call.heardOut()).join(' ')).not.toMatch(/bread|total/iu);
  });
});

describe('[F03] what cuts a line off, or refuses it', () => {
  it('[F03] a sound of the shop: the item again after the quiet window', async () => {
    const call = await callUnderWay();
    const { h } = call;
    h.fakes.register.scan(TEA);
    await h.settle(1_000);
    call.fresh();
    call.hear(CALLER_ON, INTERRUPT, CALLER_OFF);
    expect(await untilRead(call)).toBe(QUIET_MS);
    expect(await call.heardOut()).toEqual([TEA_AGAIN, TOTAL_1300]);
  });

  it('[F03] a platform error: the item again, worded from the bill as it is then', async () => {
    const call = await callUnderWay();
    const { h } = call;
    h.fakes.register.scan(TEA);
    await h.settle(100);
    call.fresh();
    call.hear(PLATFORM_ERROR);
    h.fakes.register.scan(TEA);
    expect(await call.heardOut()).toEqual([
      'Tea. Three boxes now, four hundred eighty rupees.',
      'Your current total is one thousand four hundred sixty rupees.',
    ]);
  });
});

describe('[F03] nothing of the reading is left behind', () => {
  it.each([
    [
      'the caller hangs up',
      ({ h }: CallThatReads) => {
        h.hangUp();
        h.fakes.register.scan(TEA);
      },
    ],
    [
      'the lane is reset',
      ({ h }: CallThatReads) => {
        h.fakes.register.scan(TEA);
        h.fakes.pairing.endLink('laneReset');
      },
    ],
  ] as const)('[F03] %s in the middle of it: no line and no timer', async (_, ends) => {
    const call = await callThatReads();
    const { h } = call;
    await h.settle(2_000);
    expect(readSince(call, 0), 'the opening has begun').toHaveLength(1);
    const from = call.lines.length;
    ends(call);
    await h.settle(120_000);
    expect(readSince(call, from)).toEqual([]);
    expect(h.scheduler.pendingCount()).toBe(0);
  });

  it('[F03] a bill that was told has nothing more to say: the call is quiet, and has no timer', async () => {
    const call = await callUnderWay();
    await call.h.settle(600_000);
    expect(call.fresh()).toEqual([]);
    expect(call.h.scheduler.pendingCount()).toBe(0);
  });
});
