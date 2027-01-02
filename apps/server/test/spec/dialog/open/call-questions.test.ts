import { describe, expect, it } from 'vitest';

import {
  HOW_TO_ANSWER,
  MODES,
  NOTHING_DONE,
  UNSUPPORTED,
  after,
  callOn,
  expectAnswer,
  expectReading,
  expectSentAlone,
  heardOut,
  readbackOf,
  waits,
  type OpenCall,
} from './call-open-support.js';
import {
  BILLS,
  amountsIn,
  having,
  linePrice,
  onBill,
  labelOf,
  proposing,
  reply,
  skuOf,
  total,
  type ItemName,
  type Proposed,
} from './open-support.js';
import { names } from '../queries/spoken.js';
import { PLAIN_QUESTIONS, QUESTION_KINDS, type QuestionSentence } from './question-sentences.js';

/*
 * Questions on a whole call. What the caller hears is one answer, from the bill as the line is
 * sent. It drafts, sends and withdraws nothing. While a request waits for its answer, its question
 * is read again after the answer, and only a yes after that new reading counts.
 */

const HELP_LINE =
  /^You can ask about any item, for example, how much is the (.+), or say, read the whole bill\. You can also ask the cashier for a change, for example, remove the (.+?)\./;
const KEYS_LINE = / To hear the keys, say, which keys\.$/;
const FINISHED = "When you are done, say, I'm finished.";

const TEA: Proposed = { do: 'remove', items: ['tea'] };

describe.each(MODES)('[F02][T03] three plain sentences on a %s call', (mode) => {
  it.each(['sample', 'riceOff', 'breadGone', 'noOffer', 'bothCoffees'] as const)(
    '[F02] "Help." names two items that are on the bill and none that is not: %s',
    async (name) => {
      const call = await callOn(name, mode);
      const heard = await call.say('Help.');
      expect(heard).toHaveLength(1);
      const [line = ''] = heard;
      const [, asked = '', removed = ''] = HELP_LINE.exec(line) ?? [];
      const here = onBill(BILLS[name]).map(labelOf);
      expect(here, line).toContain(asked);
      expect(here, line).toContain(removed);
      expect(asked, 'two different items').not.toBe(removed);
      for (const item of ['instant coffee', 'filter coffee', 'rice', 'bread', 'tea']) {
        if (!here.includes(item)) expect(names(line, item), line).toBe(false);
      }
      expect(line).toMatch(KEYS_LINE);
      expect(line.includes(FINISHED)).toBe(mode === 'solo');
      expect(call.done()).toEqual(NOTHING_DONE);
    },
  );

  it('[F02] what help offers can be said and is done', async () => {
    const call = await callOn('sample', mode);
    const [line = ''] = await call.say('Help.');
    const [, asked = '', removed = ''] = HELP_LINE.exec(line) ?? [];
    const itemOf = (label: string) => {
      const item = onBill(BILLS.sample).find((name) => labelOf(name) === label);
      if (item === undefined) throw new Error(`Not on the bill: ${label}`);
      return item;
    };
    const price = await call.say(
      `How much is the ${asked}?`,
      reply([{ ask: 'linePrice', items: [itemOf(asked)] }]),
    );
    expect(price).toHaveLength(1);
    expect(amountsIn(price.join(' '))).toContain(linePrice(BILLS.sample, itemOf(asked)));
    const whole = await call.say('Read the whole bill.', reply([{ ask: 'line' }]));
    expect(amountsIn(whole.join(' ')).at(-1)).toBe(total(BILLS.sample));
    const removal: Proposed = { do: 'remove', items: [itemOf(removed)] };
    expect(await call.say(`Remove the ${removed}.`, proposing(removal))).toEqual([
      readbackOf(BILLS.sample, removal),
    ]);
  });

  it('[F02] "Help." on an empty bill offers no item', async () => {
    const call = await callOn('empty', mode);
    const heard = await call.say('Help.');
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatch(
      /^No items are on your bill yet\. Once one is scanned, you can ask about it or ask for a change\./,
    );
    for (const item of ['coffee', 'rice', 'bread', 'tea']) {
      expect(names(heard.join(' '), item)).toBe(false);
    }
  });

  it.each([
    ['Is there any discount on any item?', PLAIN_QUESTIONS[0]],
    ['List the items in the bag.', PLAIN_QUESTIONS[1]],
  ] as const)('[F02][T03] "%s" is answered in full', async (words, sentence) => {
    if (sentence === undefined) throw new Error('The sentence is missing.');
    const call = await callOn('sample', mode);
    const heard = await call.say(words, reply(sentence.asks));
    expect(heard).toHaveLength(1);
    expectAnswer(sentence, heard.join(' '));
    expect(call.done()).toEqual(NOTHING_DONE);
    expect(waits(call)).toBe(false);
  });
});

/** The one kind of question with nothing to tell: the call offers to ask the cashier instead. */
const NO_ANSWER = 'what the data cannot tell';

/** The question of the offer: about the item that the sentence names, or about none. */
const offerAbout = (item: ItemName | undefined): string =>
  item === undefined
    ? 'Ask the cashier a question about an item?'
    : `Ask the cashier about the ${labelOf(item)}?`;

/**
 * The line just heard is the short answer and, in the same message, an offer to ask the cashier, which
 * waits. Nobody asked for it, so a yes before it was heard out sends nothing, one after it sends
 * exactly this request, and a second one nothing more. The harness shows what was sent: a request for
 * the cashier is no change of the bill, and `drafted` does not count it.
 */
async function expectOfferThatOnlyAYesSends(
  call: OpenCall,
  sentence: QuestionSentence,
  line: string,
): Promise<void> {
  const [item, ...others] = sentence.asks.flatMap(({ items = [] }) => items);
  expect(others, 'a sentence names one item at most').toEqual([]);
  const question = offerAbout(item);
  expect(line).toBe(`I don't have that information. ${question}${HOW_TO_ANSWER}`);
  expectReading(call, line);
  const { requests, register } = call.h.fakes;
  expect(requests.sent(), 'nothing is sent by asking').toEqual([]);

  const again = await call.say('Yes.', UNSUPPORTED);
  expect(call.done(), 'a yes before it was heard out').toEqual(NOTHING_DONE);
  expect(requests.sent()).toEqual([]);
  expect(again.at(-1)).toContain(question);

  await heardOut(call);
  expect(call.done(), 'hearing it out').toEqual(NOTHING_DONE);
  await call.say('Yes.');
  const about = item === undefined ? null : register.line(skuOf(item))?.lineId;
  const [request, ...more] = requests.sent();
  expect(more).toEqual([]);
  expect(request).toMatchObject({ kind: 'topic', topic: 'itemQuestion' });
  expect(request !== undefined && 'lineId' in request ? request.lineId : null).toBe(about);

  await call.say('Yes.', UNSUPPORTED);
  expect(requests.sent(), 'a second yes').toHaveLength(1);
  expect(call.done()).toEqual({ ...NOTHING_DONE, sent: 1 });
}

describe.each(QUESTION_KINDS)('[T03] questions on a call: %s', (kind, sentences) => {
  const cases = sentences.map((sentence) => [sentence.words, sentence] as const);

  it.each(cases)('[F02] "%s" is answered, and nothing is done', async (words, sentence) => {
    const call = await callOn(sentence.bill ?? 'sample');
    const heard = await call.say(words, reply(sentence.asks));
    expect(heard).toHaveLength(1);
    expectAnswer(sentence, heard.join(' '));
    expect(call.done()).toEqual(NOTHING_DONE);
    if (kind === NO_ANSWER) {
      await expectOfferThatOnlyAYesSends(call, sentence, heard.join(' '));
      return;
    }
    expect(waits(call)).toBe(false);
    // A yes afterwards finds nothing to answer.
    await call.say('Yes.', () => ({ kind: 'intent', intent: { kind: 'unsupported' } }));
    expect(call.done()).toEqual(NOTHING_DONE);
  });

  it.each(cases)(
    '[T06] "%s" while a request waits: the answer, the question again, and only a yes after it counts',
    async (words, sentence) => {
      const name = sentence.bill ?? 'sample';
      const reading = readbackOf(BILLS[name], TEA);
      const call = await callOn(name);
      expect(await call.say('Remove the tea.', proposing(TEA))).toEqual([reading]);
      await heardOut(call);

      const heard = await call.say(words, reply(sentence.asks));
      expect(heard).toHaveLength(2);
      const [answer = '', question] = heard;
      expect(question).toBe(reading);
      expectAnswer(sentence, answer);
      expectReading(call, reading);
      expect(call.done()).toEqual({ drafted: 1, sent: 0, withdrawn: 0 });

      await call.say('Yes.');
      expect(call.done().sent, 'a yes before the new reading was heard').toBe(0);
      expectReading(call, reading);
      await heardOut(call);
      await call.say('Yes.');
      expectSentAlone(call, BILLS[name], TEA);
    },
  );
});

describe('[T03] the bill as the line is sent', () => {
  const removed = having(BILLS.sample, 'bread', { quantity: 0 });

  it.each([
    ['the total', 'what is it all together', { ask: 'total' }, [total(removed)]],
    [
      'the whole bill',
      'tell me each and every thing',
      { ask: 'line' },
      [...onBill(removed).map((name) => linePrice(removed, name)), total(removed)],
    ],
    [
      'what the total would be',
      'and without the tea how much',
      { ask: 'totalIfRemoved', items: ['tea'] },
      [total(having(removed, 'tea', { quantity: 0 }))],
    ],
  ] as const)(
    '[T03] %s is told from the bill that stands when the answer is said, not when it was asked',
    async (_what, words, asked, amounts) => {
      const call = await callOn('sample');
      call.model.answer(words, after(800, reply([asked])));
      call.h.speak(words);
      await call.h.settle(400);
      call.h.fakes.register.setQuantity('BRD', 0);
      await call.h.settle(1_000);
      const said = call.h.fresh().join(' ');
      for (const amount of amounts) expect(amountsIn(said), said).toContain(amount);
      expect(amountsIn(said), said).not.toContain(total(BILLS.sample));
      expect(names(said, 'bread'), said).toBe(false);
    },
  );
});
