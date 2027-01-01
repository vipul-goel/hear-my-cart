import { describe, expect, it } from 'vitest';

import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  prompt,
} from '../../../session/playback/test-support.js';
import {
  HEARD_ANYWAY,
  HOW_TO_CHANGE,
  NOTHING_NEW,
  READING_ITEMS,
  READING_NOTHING,
  READING_TOTALS,
} from '../../../templates/reading/index.js';
import {
  BREAD,
  COFFEE,
  RICE,
  TEA,
  hearToTheEnd,
  lineOf,
  offerWithdrawal,
  sendRemoval,
  wordsResolver,
} from '../../controller/key-lines-support.js';
import { ALL_RIGHT, SHALL_I_GO_ON } from '../../controller/open-answers.js';
import { staffedCall } from '../../controller/test-support.js';
import type { Resolution } from '../../types.js';
import type { ReadingLevel } from '../index.js';
import { longCatalog, oneOfEach } from '../test-support.js';
import { callThatReads, callUnderWay, quietCall, type CallThatReads } from './test-support.js';

/*
 * The shopper says how much of the bill is read aloud, in a whole call (docs/FEATURES.md, F03 and F05;
 * docs/TEST_PLAN.md, T05 and T06): every item, only the totals, or nothing, at any time, without the
 * language model; what they were not told yet; and "stop". None of it sends, withdraws or cancels a
 * request that waits for its yes.
 */

const SETTINGS = [
  ['Keep reading every item.', 'items', READING_ITEMS],
  ['Only totals.', 'totals', READING_TOTALS],
  ['Can you stop reading?', 'nothing', READING_NOTHING],
] as const satisfies readonly (readonly [string, ReadingLevel, string])[];

const SCANS = [COFFEE, RICE, COFFEE, BREAD, TEA] as const;
const TEA_AGAIN = 'Tea again. Two boxes now, three hundred twenty rupees.';
const TOTAL_1300 = 'Your current total is one thousand three hundred rupees.';

const modelCalls = ({ h }: CallThatReads): number => h.intents.calls;

describe('[F03] how much is read, by voice and without the model', () => {
  it('[F03][T05] staffed: totals only, nothing, and back to every item with the difference once', async () => {
    const call = await callUnderWay();
    const { h } = call;
    const { register } = h.fakes;
    await h.utter('Only totals, please.');
    expect(await call.heardOut()).toEqual([READING_TOTALS]);
    register.scan(TEA);
    expect(await call.heardOut()).toEqual([TOTAL_1300]);

    await h.utter('Stop reading.');
    expect(await call.heardOut()).toEqual([READING_NOTHING]);
    register.setQuantity(BREAD, 0);
    expect(await call.heardOut()).toEqual([]);

    await h.utter('Read every item again.');
    expect(await call.heardOut()).toEqual([
      READING_ITEMS,
      'Tea, two boxes now, three hundred twenty rupees, but bread was taken off your bill.',
      'Your current total is one thousand two hundred rupees.',
    ]);
    expect(modelCalls(call), 'requests to the language model').toBe(0);
  });

  it.each(SETTINGS)(
    '[F03][F06] solo, "%s" as the first item is read: %s',
    async (words, level, answer) => {
      const call = await callThatReads({ mode: 'solo', lines: [], toScan: SCANS });
      const { h } = call;
      while (!(call.lines.at(-1)?.text ?? '').startsWith('Instant coffee')) await h.settle(100);
      call.fresh();
      await h.utter(words);
      expect(call.reading.level()).toBe(level);
      const [first, ...rest] = await call.heardOut();
      expect(first).toBe(answer);
      const said = rest.join(' ');
      expect(/bread|tea,/iu.test(said), 'items are read').toBe(level === 'items');
      expect(said.includes('one thousand one hundred forty rupees'), 'the total is read').toBe(
        level !== 'nothing',
      );
      expect(said, 'whoever has set it knows how').not.toContain(HOW_TO_CHANGE);
      expect(modelCalls(call)).toBe(0);
    },
  );

  it.each([
    ['Keep reading.', READING_ITEMS],
    ['Only totals.', READING_TOTALS],
    ['Can you stop reading?', READING_NOTHING],
  ])('[F03] "%s" when it is so already: the same line', async (words, answer) => {
    const call = await callUnderWay();
    for (let times = 0; times < 2; times += 1) {
      await call.h.utter(words);
      expect(await call.heardOut()).toEqual([answer]);
    }
  });

  it.each(SETTINGS)('[F03] what the model reads as %s comes to the same', async (words, level) => {
    const plain = await callUnderWay();
    await plain.h.utter(words);
    const { call, resolver } = await quietCall();
    resolver.next = { kind: 'reading', level };
    await call.h.utter('I would like it some other way.');
    expect(call.reading.level()).toBe(level);
    for (const each of [plain, call]) each.h.fakes.register.scan(TEA);
    expect(await call.heardOut()).toEqual(await plain.heardOut());
  });

  it('[F03] not while speech is paused', async () => {
    const call = await callUnderWay();
    call.h.press('*');
    await call.h.settle();
    await call.h.utter('Stop reading.');
    expect(call.reading.level()).toBe('items');
  });

  it('[F03] "stop listening" pauses their words, and the reading goes on', async () => {
    const call = await callUnderWay();
    await call.h.utter('Stop listening.');
    expect(call.h.callSession.paused()).toBe(true);
    expect(call.reading.level()).toBe('items');
    call.h.fakes.register.scan(TEA);
    expect(await call.heardOut()).toContain(TEA_AGAIN);
  });

  it('[F03] a call that reads nothing by itself says that it cannot help with that', async () => {
    const resolver = wordsResolver();
    const h = await staffedCall({ parts: (real) => ({ ...real, resolver }) });
    resolver.next = { kind: 'reading', level: 'nothing' };
    await h.utter('Stop reading.');
    expect(h.fresh()).toEqual([expect.stringMatching(/^I can't help with that\./u)]);
  });
});

describe('[F03][F05][T06] how much is read, while a question waits for its yes', () => {
  const OTHERS = ['Read every item.', 'What did I miss?'] as const;
  const ALL = [...SETTINGS.map(([words]) => words), ...OTHERS];

  it.each(ALL)(
    '[F05][T06] "%s" to the question of a request: it is answered, nothing is sent or cancelled, and the question is read again',
    async (words) => {
      const { call, resolver } = await quietCall({ tracker: 'scripted' });
      const { h } = call;
      resolver.next = {
        kind: 'change',
        change: { lineId: lineOf(h, BREAD).lineId, proposal: { kind: 'remove' } },
      };
      await h.utter('Remove the bread.');
      resolver.next = { kind: 'abandoned' };
      const question = call.fresh().at(-1);
      const waiting = h.callSession.gate.pending()?.id;
      expect(waiting).toBeDefined();
      for (const heard of [false, true]) {
        if (heard) await h.armReadback();
        call.fresh();
        await h.utter(words);
        expect(call.fresh().at(-1), 'the question again').toBe(question);
        expect(h.callSession.gate.pending()?.id).toBe(waiting);
        expect(h.fakes.requests.sent()).toEqual([]);
      }
      await h.armReadback();
      h.press('1');
      await h.settle();
      expect(h.fakes.requests.sent(), 'and its yes still counts').toHaveLength(1);
    },
  );

  it.each(ALL)(
    '[F05][T06] "%s" to an offer to withdraw: nothing is withdrawn, and the offer is read again',
    async (words) => {
      const { call } = await quietCall({ tracker: 'scripted' });
      const { h } = call;
      const sent = await sendRemoval(h);
      await offerWithdrawal(h);
      const offer = call.lines.at(-1)?.text;
      await hearToTheEnd(h);
      const waiting = h.callSession.gate.pending()?.id;
      call.fresh();
      await h.utter(words);
      expect(call.fresh().at(-1)).toBe(offer);
      expect(h.callSession.gate.pending()?.id).toBe(waiting);
      expect(h.fakes.request.open()?.requestId).toBe(sent.requestId);
      expect(h.fakes.request.open()?.status).toBe(sent.status);
    },
  );

  it.each(SETTINGS)(
    '[F05][T06] the model reads %s while a question waits: the same',
    async (_, level, answer) => {
      const { call, resolver } = await quietCall({ tracker: 'scripted' });
      const { h } = call;
      resolver.next = {
        kind: 'change',
        change: { lineId: lineOf(h, BREAD).lineId, proposal: { kind: 'remove' } },
      };
      await h.utter('Remove the bread.');
      const question = call.fresh().at(-1);
      await h.armReadback();
      resolver.next = { kind: 'reading', level };
      await h.utter('I would like it some other way.');
      expect(call.fresh()).toEqual([answer, question]);
      expect(h.callSession.gate.pending()).not.toBeNull();
      expect(h.fakes.requests.sent()).toEqual([]);
    },
  );
});

describe('[F03] "read every item" when every item is read already', () => {
  const BILL =
    'Instant coffee, two packets, four hundred eighty rupees. Rice, one bag, four hundred rupees. Bread, one loaf, one hundred rupees.';
  const READ_WHOLE_BILL: Resolution = {
    kind: 'questions',
    questions: [{ ask: 'line', of: 'all', items: [], number: 0 }],
    more: false,
  };
  const PLAIN = [
    ...['Read every item.', 'Read the items.', 'Read me each item.', 'Every item, please.'],
    ...['Can you read every item?', 'Read every item again.'],
  ];

  it.each(PLAIN)(
    '[F03] "%s" gets the whole bill, as the model’s "read the whole bill" does, and sets nothing',
    async (words) => {
      const { call, resolver } = await quietCall();
      resolver.next = READ_WHOLE_BILL;
      await call.h.utter('What have we got so far, then?');
      const whole = await call.heardOut();
      expect(whole[0]).toContain(BILL);
      const plain = await callUnderWay();
      const levels: ReadingLevel[] = [];
      plain.reading.onLevel((level) => levels.push(level));
      await plain.h.utter(words);
      expect(await plain.heardOut()).toEqual(whole);
      expect(levels, 'nothing is set').toEqual([]);
      expect(modelCalls(plain)).toBe(0);
    },
  );

  it.each([
    ...['From now on, read every item.', 'Read every item from now on.', 'Keep reading.'],
    ...['Read the items as they are scanned.', 'Go back to reading the items.'],
  ])('[F03] "%s" is about what is to come: the setting', async (words) => {
    const call = await callUnderWay();
    await call.h.utter(words);
    expect(await call.heardOut()).toEqual([READING_ITEMS]);
  });

  it('[F03] what the model reads as the setting stays one', async () => {
    const { call, resolver } = await quietCall();
    resolver.next = { kind: 'reading', level: 'items' };
    await call.h.utter('I would like it some other way.');
    expect(call.fresh()).toEqual([READING_ITEMS]);
  });

  it.each(['Only totals.', 'Stop reading.'])('[F03] after "%s" it is the setting', async (less) => {
    const call = await callUnderWay();
    await call.h.utter(less);
    await call.heardOut();
    await call.h.utter('Read every item.');
    expect(await call.heardOut()).toEqual([READING_ITEMS]);
    expect(call.reading.level()).toBe('items');
  });

  it('[F03] with nothing on the bill it is the setting', async () => {
    const call = await callUnderWay({ lines: [] });
    await call.h.utter('Read every item.');
    expect(await call.heardOut()).toEqual([READING_ITEMS]);
  });

  it('[F03][F06] solo, as the second item is read: what is scanned so far, each item to come once, and the total', async () => {
    const call = await callThatReads({ mode: 'solo', lines: [], toScan: SCANS });
    const { h } = call;
    while (!(call.lines.at(-1)?.text ?? '').startsWith('Rice')) await h.settle(100);
    call.fresh();
    await h.utter('Read the items.');
    expect(await call.heardOut()).toEqual([
      'Instant coffee, one packet, two hundred forty rupees. Rice, one bag, four hundred rupees. Your current total is six hundred forty rupees.',
      // The offer on the rice was not told yet, and nothing was set, so how to hear less follows.
      'Your current total is six hundred forty rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
      HOW_TO_CHANGE,
      'Instant coffee again. Two packets now, four hundred eighty rupees.',
      'Bread, four hundred grams, one hundred rupees.',
      'Tea, two hundred fifty grams, one hundred sixty rupees.',
      'Your current total is one thousand one hundred forty rupees.',
    ]);
    expect(modelCalls(call)).toBe(0);
  });

  it('[F03][F06] solo, after the last scan: the whole bill', async () => {
    const call = await callUnderWay({ mode: 'solo', lines: [], toScan: SCANS });
    await call.h.utter('Read the items.');
    expect((await call.heardOut())[0]).toContain(BILL);
  });

  it.each(['staffed', 'solo'] as const)(
    '[F03] %s, marked ready: the whole bill, also once the offer to read it has gone unanswered',
    async (mode) => {
      const call = await callUnderWay({ mode });
      call.h.fakes.register.setState('READY');
      await call.heardOut();
      await call.h.utter('Read every item.');
      expect((await call.heardOut())[0]).toContain(BILL);
      expect(modelCalls(call)).toBe(0);
    },
  );

  it('[F03] a long bill: "Shall I go on?" after the same place, and a yes goes on', async () => {
    const call = await callUnderWay({ lines: oneOfEach(8), catalog: longCatalog() });
    await call.h.utter('Read every item.');
    expect(call.fresh().at(-1)).toContain(SHALL_I_GO_ON);
    await call.h.utter('Yes.');
    expect(call.fresh()[0]).toMatch(/^Salt, .*Honey, /u);
  });

  it('[F03] not while speech is paused', async () => {
    const call = await callUnderWay();
    call.h.press('*');
    await call.h.settle();
    call.fresh();
    await call.h.utter('Read every item.');
    expect(call.fresh()).toEqual([]);
  });
});

describe('[F03][F06] help in a solo demo whose lines no tracker reports', () => {
  const LESS = 'To hear less, say, only totals, or, stop reading.';
  const END = "When you are done, say, I'm finished.";

  /** What help says as soon as a line that begins so was sent. */
  async function helpAt(begins: string): Promise<string> {
    const call = await callThatReads({ mode: 'solo', lines: [], toScan: SCANS });
    const { h } = call;
    while (!(call.lines.at(-1)?.text ?? '').startsWith(begins)) await h.settle(100);
    call.fresh();
    await h.utter('Help.');
    const said = call.fresh().find((line) => line.endsWith('To hear the keys, say, which keys.'));
    if (said === undefined) throw new Error('No help was said.');
    expect(modelCalls(call)).toBe(0);
    return said;
  }

  it('[F03][F06] as the last item is read, nobody knows yet that it was the last: how to hear less', async () => {
    for (const item of ['Instant coffee', 'Tea']) {
      const said = await helpAt(item);
      expect(said, item).toContain(LESS);
      expect(said, item).not.toContain(END);
    }
  });

  it('[F03][F06] as the total after it is read, the simulated cashier has answered that none is left: how the demo is ended', async () => {
    const said = await helpAt('Your current total');
    expect(said).toContain(END);
    expect(said).not.toContain(LESS);
  });
});

describe('[F03] "what did I miss" in a call', () => {
  it('[F03][T05] with nothing read: what came and went since, and the total; then that nothing is new', async () => {
    const call = await callUnderWay();
    const { h } = call;
    await h.utter('Be quiet.');
    h.fakes.register.scan(TEA);
    await call.heardOut();
    await h.utter('What did I miss?');
    expect(await call.heardOut()).toEqual([`${TEA_AGAIN} ${TOTAL_1300}`]);
    await h.utter('Did I miss anything?');
    expect(await call.heardOut()).toEqual([`${NOTHING_NEW} ${TOTAL_1300}`]);
    expect(modelCalls(call)).toBe(0);
    expect(call.reading.level()).toBe('nothing');
  });
});

describe('[F03] "stop" in a call', () => {
  const STOP = [CALLER_ON, INTERRUPT, CALLER_OFF, prompt('Stop.')] as const;

  it('[F03] over an item: nothing is said to it, nothing is set, and the next scan is read', async () => {
    const call = await callUnderWay();
    const { h } = call;
    h.fakes.register.scan(TEA);
    await h.settle(1_000);
    expect(call.fresh()).toEqual([TEA_AGAIN]);
    call.hear(...STOP);
    await h.settle();
    expect(call.fresh()).toEqual([]);
    expect(await call.heardOut(), 'the total is new').toEqual([TOTAL_1300]);
    expect(call.reading.level()).toBe('items');
    h.fakes.register.scan(BREAD);
    expect((await call.heardOut())[0]).toMatch(/^Bread again/u);
    expect(modelCalls(call)).toBe(0);
  });

  it('[F03] over an answer: nothing is said, and a repeat still gives that answer', async () => {
    const call = await callUnderWay();
    const { h } = call;
    h.press('5');
    await h.settle(500);
    const [answer] = call.fresh();
    call.hear(...STOP);
    await h.settle(10_000);
    expect(call.fresh()).toEqual([]);
    h.press('7');
    await h.settle();
    expect(call.fresh()).toEqual([answer]);
  });

  it('[F03] to "Shall I go on?": "All right.", as it was; "keep reading" and "read every item" go on, and set nothing', async () => {
    for (const words of ['Stop.', 'Keep reading.', 'Read every item.', 'Stop reading.']) {
      const call = await callThatReads({ lines: oneOfEach(8), catalog: longCatalog() });
      await call.h.settle(25_000);
      expect(call.fresh().at(-1)).toContain(SHALL_I_GO_ON);
      await call.h.utter(words);
      const [said] = call.fresh();
      if (words === 'Stop.') expect(said).toBe(ALL_RIGHT);
      else if (words === 'Stop reading.') expect(said).toBe(READING_NOTHING);
      else expect(said).toMatch(/^Salt, .*Honey, /u);
      expect(call.reading.level()).toBe(words === 'Stop reading.' ? 'nothing' : 'items');
    }
  });

  it('[F05][T06] to a question that waits: a no, and nothing is sent or withdrawn', async () => {
    const { call, resolver } = await quietCall({ tracker: 'scripted' });
    const { h } = call;
    resolver.next = {
      kind: 'change',
      change: { lineId: lineOf(h, BREAD).lineId, proposal: { kind: 'remove' } },
    };
    await h.utter('Remove the bread.');
    await h.armReadback();
    call.fresh();
    await h.utter('Stop.');
    expect(call.fresh()[0]).toBe('Request cancelled. Nothing was sent.');
    expect(h.fakes.requests.sent()).toEqual([]);
    expect(h.callSession.gate.pending()).toBeNull();

    await call.heardOut();
    h.fresh();
    const sent = await sendRemoval(h);
    await offerWithdrawal(h);
    await hearToTheEnd(h);
    await h.utter('Stop.');
    expect(h.fakes.request.open()?.requestId, 'the request stays').toBe(sent.requestId);
  });
});

describe('[F03] how to hear less, told once', () => {
  it('[F03] not between a question and its yes, and not twice', async () => {
    const { call } = await quietCall();
    expect(call.lines.filter(({ text }) => text === HOW_TO_CHANGE)).toHaveLength(1);
    call.h.fakes.register.scan(TEA);
    await call.heardOut();
    call.h.press('7');
    await call.heardOut();
    expect(call.lines.filter(({ text }) => text === HOW_TO_CHANGE)).toHaveLength(1);
  });

  it('[F03] while speech is paused it waits for a total after that', async () => {
    const call = await callThatReads();
    const { h } = call;
    h.press('*');
    expect((await call.heardOut()).join(' ')).not.toContain(HOW_TO_CHANGE);
    h.press('*');
    await call.heardOut();
    h.fakes.register.scan(TEA);
    expect((await call.heardOut()).at(-1)).toBe(HOW_TO_CHANGE);
  });
});

describe('[F03] alerts while every item is read', () => {
  it('[F03] a reply about repeats says that each change is read anyway; once it is turned down it does not', async () => {
    const { call, resolver } = await quietCall();
    resolver.next = { kind: 'alerts', repeats: true };
    await call.h.utter('Tell me about repeats.');
    expect(call.fresh()).toEqual([expect.stringMatching(/^Repeat alerts are on\..*anyway\.$/u)]);
    expect(HEARD_ANYWAY).toMatch(/anyway\.$/u);
    await call.h.utter('Only totals.');
    resolver.next = { kind: 'alerts' };
    call.fresh();
    await call.h.utter('Which alerts are on?');
    expect(call.fresh().join(' ')).not.toContain(HEARD_ANYWAY);
  });
});
