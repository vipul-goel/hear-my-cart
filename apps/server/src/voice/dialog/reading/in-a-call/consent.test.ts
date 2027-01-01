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
import {
  BREAD,
  COFFEE,
  RICE,
  TEA,
  hearToTheEnd,
  lineOf,
  offerWithdrawal,
  sendRemoval,
} from '../../controller/key-lines-support.js';
import type { Resolution } from '../../types.js';
import { quietCall, readSince, type AskingCall, type CallThatReads } from './test-support.js';

/*
 * The reading of the bill and a confirmation that waits (docs/FEATURES.md, F05; docs/TEST_PLAN.md,
 * T06): between a question and its answer nothing of the reading is sent, whatever happens at the
 * same moment, and what was scanned meanwhile is told after it. `test-support.ts` checks the first
 * of every call here, line by line; these tests bring about the moments, and say what follows.
 */

/** Longer than the quiet window, and shorter than the gate waits in silence for an answer. */
const A_WHILE = 3_000;

const TEA_AGAIN = 'Tea again. Two boxes now, three hundred twenty rupees.';
const BREAD_AGAIN = 'Bread again. Two loaves now, two hundred rupees.';

/** A call that was read its bill, whose tracker can say that a question was heard. */
const quiet = (): Promise<AskingCall> => quietCall({ tracker: 'scripted' });

const removal = ({ h }: CallThatReads, sku: typeof BREAD): Resolution => ({
  kind: 'change',
  change: { lineId: lineOf(h, sku).lineId, proposal: { kind: 'remove' } },
});

/** The caller asks by voice for the bread to be removed, and the question is read. */
async function askByVoice({ call, resolver }: AskingCall): Promise<void> {
  resolver.next = removal(call, BREAD);
  await call.h.utter('Remove the bread.');
  resolver.next = { kind: 'abandoned' };
  expect(call.h.callSession.gate.pending()?.subject.kind).toBe('draft');
}

describe('[F05][T06] an item is scanned while a question waits for its yes', () => {
  it.each([
    ['a yes by key', (asking: AskingCall) => Promise.resolve(asking.call.h.press('1')), true],
    ['a no by key', (asking: AskingCall) => Promise.resolve(asking.call.h.press('2')), false],
    ['a yes by voice', (asking: AskingCall) => asking.call.h.utter('Yes.'), true],
    ['a no by voice', (asking: AskingCall) => asking.call.h.utter('No.'), false],
  ] as const)(
    '[F05][T06] %s: nothing is read before it, and the item is told once after what it led to',
    async (_, answer, sends) => {
      const asking = await quiet();
      const { call } = asking;
      const { h } = call;
      await askByVoice(asking);
      const from = call.lines.length;
      h.fakes.register.scan(TEA);
      await h.armReadback();
      await h.settle(A_WHILE);
      expect(readSince(call, from), 'while the question waits').toEqual([]);
      call.fresh();
      await answer(asking);
      await h.settle();
      expect(h.callSession.gate.pending()).toBeNull();
      expect(h.fakes.request.open() !== null, 'a request was sent').toBe(sends);
      const after = await call.heardOut();
      expect(after[0], 'what the answer led to comes first').not.toBe(TEA_AGAIN);
      expect(after.filter((text) => text === TEA_AGAIN)).toHaveLength(1);
      expect(readSince(call, from)[0]).toBe(TEA_AGAIN);
    },
  );

  it('[F05][T06] nobody answers: the question runs out, that is said, and then the item is told', async () => {
    const asking = await quiet();
    const { call } = asking;
    await askByVoice(asking);
    const from = call.lines.length;
    call.h.fakes.register.scan(TEA);
    await call.h.settle(120_000);
    expect(call.h.callSession.gate.pending()).toBeNull();
    expect(readSince(call, from)[0]).toBe(TEA_AGAIN);
    expect(call.h.fakes.request.latest()).toBeNull();
  });

  it('[F05][T06] an offer to withdraw holds the reading as a draft does', async () => {
    const { call } = await quiet();
    const { h } = call;
    await sendRemoval(h);
    await offerWithdrawal(h);
    const from = call.lines.length;
    h.fakes.register.scan(TEA);
    await hearToTheEnd(h);
    await h.settle(A_WHILE);
    expect(readSince(call, from)).toEqual([]);
    h.press('2');
    await call.heardOut();
    expect(readSince(call, from)[0]).toBe(TEA_AGAIN);
  });
});

describe('[F05][T06] at the very moment a question begins', () => {
  it.each([
    ['before', true],
    ['after', false],
  ] as const)(
    '[F05][T06] a scan in the same step, right %s the key that asks',
    async (_, scanFirst) => {
      const { call } = await quiet();
      const { h } = call;
      h.press('#1');
      await h.settle();
      const from = call.lines.length;
      if (scanFirst) h.fakes.register.scan(TEA);
      h.press('2');
      if (!scanFirst) h.fakes.register.scan(TEA);
      await h.settle(A_WHILE);
      expect(h.callSession.gate.pending()).not.toBeNull();
      expect(readSince(call, from)).toEqual([]);
      h.press('2');
      await call.heardOut();
      expect(readSince(call, from)[0]).toBe(TEA_AGAIN);
    },
  );

  it('[F05][T06] a line of the reading whose moment has come as the question begins', async () => {
    // The scan is told, and the total would follow. The caller asks in every one of the steps of
    // time around the moment that it is due.
    for (const early of [2_000, 1_010, 1_000, 990, 500, 10, 0]) {
      const asking = await quiet();
      const { call } = asking;
      call.h.fakes.register.scan(TEA);
      await call.h.settle();
      expect(call.fresh()).toEqual([TEA_AGAIN]);
      call.h.tracker.finish();
      // `utter` takes a second to begin and half a second to say.
      await call.h.settle(2_000 - early);
      const from = call.lines.length;
      await askByVoice(asking);
      await call.h.settle(A_WHILE);
      const between = call.lines.slice(from).filter(({ pending }) => pending);
      expect(between.map(({ priority }) => priority)).not.toContain('reading');
      call.h.press('2');
      const texts = await call.heardOut();
      const totals = texts.filter((text) => text.startsWith('Your current total'));
      expect(totals, 'the total is told once').toHaveLength(1);
    }
  });
});

describe('[F05][T06] a line of the reading was sent right before the question', () => {
  it('[F05][T06] the key cut it off: it is told again only after the answer', async () => {
    const { call } = await quiet();
    const { h } = call;
    h.fakes.register.scan(TEA);
    await h.settle(500);
    call.hear(SPEECH_ON, keyPress('#'), SPEECH_OFF, INTERRUPT);
    await h.settle();
    h.press('1');
    h.press('2');
    await h.armReadback();
    const from = call.lines.length;
    await h.settle(A_WHILE);
    expect(readSince(call, from)).toEqual([]);
    h.press('2');
    await call.heardOut();
    expect(readSince(call, from)[0]).toBe(TEA_AGAIN);
  });

  it('[F05][T06] the platform refused it: it is told again only after the answer', async () => {
    const { call } = await quiet();
    const { h } = call;
    h.fakes.register.scan(TEA);
    await h.settle(100);
    expect(call.fresh()).toEqual([TEA_AGAIN]);
    call.hear(PLATFORM_ERROR);
    h.press('#12');
    await h.armReadback();
    const from = call.lines.length;
    await h.settle(A_WHILE);
    expect(h.callSession.gate.pending()).not.toBeNull();
    expect(readSince(call, from)).toEqual([]);
    h.press('2');
    await call.heardOut();
    expect(readSince(call, from).filter((text) => text === TEA_AGAIN)).toHaveLength(1);
  });

  it('[F05][T06] the platform refuses the question: that alone is sent again', async () => {
    const asking = await quiet();
    const { call } = asking;
    const { h } = call;
    h.fakes.register.scan(TEA);
    await h.settle(100);
    expect(call.fresh()).toEqual([TEA_AGAIN]);
    await askByVoice(asking);
    const question = call.fresh().at(-1);
    const from = call.lines.length;
    call.hear(PLATFORM_ERROR);
    await h.settle(A_WHILE);
    expect(h.callSession.gate.pending()).not.toBeNull();
    expect(call.fresh()).toEqual([question]);
    h.press('2');
    await call.heardOut();
    // The item was heard before, so only the total is left to tell.
    expect(readSince(call, from)).toEqual([expect.stringMatching(/^Your current total/u)]);
  });

  it('[F05][T06] 7 and "repeat" read the question again, and never the line of the reading', async () => {
    for (const again of [
      (asking: AskingCall) => Promise.resolve(asking.call.h.press('7')),
      (asking: AskingCall) => asking.call.h.utter('Repeat.'),
    ]) {
      const asking = await quiet();
      const { call } = asking;
      const { h } = call;
      h.fakes.register.scan(TEA);
      await h.settle(10_000);
      call.fresh();
      await askByVoice(asking);
      const [question] = call.fresh().slice(-1);
      await h.armReadback();
      await again(asking);
      await h.settle();
      expect(call.fresh()).toEqual([question]);
      h.press('2');
      await h.settle();
    }
  });
});

describe('[F05][T06] what happens to the bill between the question and its yes', () => {
  it('[F05][T06] the item asked about changes: the question is given up, and the change is told once', async () => {
    const asking = await quiet();
    const { call } = asking;
    const { h } = call;
    await askByVoice(asking);
    await h.armReadback();
    call.fresh();
    h.fakes.register.scan(BREAD);
    const texts = await call.heardOut();
    expect(h.fakes.request.latest(), 'nothing was sent').toBeNull();
    expect(texts).toEqual([
      'Bread changed on the bill. Nothing was sent. You can ask for the change again to hear a new readback.',
      BREAD_AGAIN,
      'Your current total is one thousand two hundred forty rupees.',
    ]);
  });

  it.each([
    [
      'is still on the bill: with its price',
      false,
      'Bread, four hundred grams, one hundred rupees.',
    ],
    ['was taken off right after: that it was', true, 'Bread was taken off your bill.'],
  ] as const)(
    '[F05][T05] an item that the shopper has heard of in the question alone, and that %s',
    async (_, takenOff, told) => {
      const asking = await quietCall({ tracker: 'scripted', lines: [{ sku: RICE, quantity: 1 }] });
      const { call, resolver } = asking;
      const { h } = call;
      // Scanned while the shopper is speaking, so nothing has been read of it yet.
      call.hear(CALLER_ON);
      h.fakes.register.scan(BREAD);
      await h.settle(500);
      resolver.next = removal(call, BREAD);
      call.hear(prompt('Remove the bread.'), CALLER_OFF);
      await h.settle();
      const from = call.lines.length;
      expect(call.fresh()).toEqual([
        expect.stringMatching(/^Bread, .*\. The bill shows one loaf\./u),
      ]);
      await h.armReadback();
      h.press('2');
      await h.settle();
      if (takenOff) h.fakes.register.setQuantity(BREAD, 0);
      await call.heardOut();
      expect(readSince(call, from)[0]).toBe(told);
    },
  );

  it('[F05][T06] everything of the bill changes, and is told together after the answer', async () => {
    const asking = await quiet();
    const { call } = asking;
    const { h } = call;
    await askByVoice(asking);
    const from = call.lines.length;
    h.fakes.register.setQuantity(COFFEE, 1);
    await h.armReadback();
    h.fakes.register.setDiscount(RICE, 4_000);
    h.fakes.register.scan(TEA);
    await h.settle(A_WHILE);
    expect(readSince(call, from)).toEqual([]);
    h.press('2');
    await call.heardOut();
    const [first, ...rest] = readSince(call, from);
    expect(first).toMatch(/coffee.*rice.*tea/iu);
    expect(rest).toEqual([expect.stringMatching(/^Your current total/u)]);
  });
});
