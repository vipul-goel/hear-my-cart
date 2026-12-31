import { describe, expect, it } from 'vitest';

import type { ModelReply } from '../conversation/call-support.js';
import { names } from '../queries/spoken.js';
import {
  MODES,
  NOT_UNDERSTOOD,
  UNSUPPORTED,
  callOn,
  expectReading,
  expectSentAlone,
  heardOut,
  lengthen,
  questionFor,
  readbackOf,
  waits,
  type OpenCall,
} from './call-open-support.js';
import { BILLS, proposing, reply, type Proposed } from './open-support.js';

/*
 * Talk and consent are two things. Words that repeat the count of a request, and the words that have
 * a list go on, never answer the question of a request; a yes to "Shall I go on?" has a list go on
 * and does nothing else.
 */

const COFFEE_ONE: Proposed = { do: 'setQuantity', items: ['coffee'], number: 1 };
const TEA: Proposed = { do: 'remove', items: ['tea'] };
const { sample } = BILLS;
const QUESTION = questionFor(sample, COFFEE_ONE);
const GO_ON = 'Shall I go on?';
const LIST: ModelReply = reply([{ ask: 'line' }]);

/** What a model could make of a few words that are no answer: right, wrong and nothing. */
const REPLIES: readonly (readonly [string, ModelReply])[] = [
  ['the same request', proposing(COFFEE_ONE)],
  ['another count', proposing({ ...COFFEE_ONE, number: 3 })],
  ['a removal', proposing({ do: 'remove', items: ['coffee'] })],
  ['another item', proposing(TEA)],
  ['a question about the count', reply([{ ask: 'quantity', items: ['coffee'] }])],
  ['nothing that it can do', UNSUPPORTED],
  ['nothing that it understood', NOT_UNDERSTOOD],
  ['no answer in time', () => ({ kind: 'failure', failure: 'unavailable' })],
];

const COUNT_AGAIN = ['One coffee.', 'Yes, just one coffee.', 'yes one coffee', 'just one packet'];
const GOING_ON = ['go on', 'more', 'next', 'Go on.', 'continue'];

async function coffeeWaits(mode: 'staffed' | 'solo' = 'staffed'): Promise<OpenCall> {
  const call = await callOn('sample', mode);
  await call.say('Make the coffee one.', proposing(COFFEE_ONE));
  expectReading(call, readbackOf(sample, COFFEE_ONE));
  await heardOut(call);
  return call;
}

/** The seventh entry of the lengthened bill, the first of the next part, was heard. */
const goesOn = (heard: readonly string[]): boolean => names(heard.join(' '), 'sugar');

/** The question comes again, or the call first asks what was meant; nothing is sent by either. */
async function untilRead(call: OpenCall): Promise<void> {
  for (let waited = 0; waited < 12_000; waited += 500) {
    const id = call.h.callSession.gate.pending()?.utteranceId ?? null;
    if (id !== null && call.h.callSession.gate.pending()?.state === 'reading') return;
    await call.h.settle(500);
  }
  throw new Error('The question did not come again.');
}

describe.each([...COUNT_AGAIN, ...GOING_ON])('[T06] while one coffee waits, "%s"', (words) => {
  it.each(REPLIES)(
    '[T06] sends nothing by itself when the model makes of it: %s; the question comes again, and one yes then sends one request',
    async (_what, modelReply) => {
      const call = await coffeeWaits();
      const heard = await call.say(words, modelReply);
      expect(call.done().sent, heard.join(' ')).toBe(0);
      expect(waits(call)).toBe(true);
      await untilRead(call);
      expect(call.h.said().at(-1), 'the last thing said').toContain(QUESTION);
      expect(call.done().sent).toBe(0);

      await heardOut(call);
      expect(call.done().sent).toBe(0);
      await call.say('Yes.');
      expectSentAlone(call, sample, COFFEE_ONE);
    },
  );
});

describe('[T06] while the offer to withdraw waits', () => {
  it.each([...COUNT_AGAIN, ...GOING_ON])(
    '[T06] "%s" withdraws nothing, and one yes after the new reading withdraws once',
    async (words) => {
      for (const modelReply of [UNSUPPORTED, NOT_UNDERSTOOD, proposing(COFFEE_ONE), LIST]) {
        const call = await coffeeWaits();
        await call.say('Yes.');
        expectSentAlone(call, sample, COFFEE_ONE);
        await call.press('6');
        await heardOut(call);
        await call.say(words, modelReply);
        expect(call.done().withdrawn).toBe(0);
        await untilRead(call);
        await heardOut(call);
        expect(call.done().withdrawn).toBe(0);
        await call.say('Yes.');
        expect(call.done()).toMatchObject({ sent: 1, withdrawn: 1 });
      }
    },
  );
});

describe.each(MODES)('[T06] a yes to "Shall I go on?" on a %s call', (mode) => {
  async function asked(call: OpenCall): Promise<string> {
    const heard = await call.say('Read me the list.', LIST);
    expect(heard).toHaveLength(1);
    const [line = ''] = heard;
    expect(line.endsWith(GO_ON), line).toBe(true);
    return line;
  }

  it.each(['Yes.', 'go ahead', 'Go on.', 'continue', 'more', 'next'])(
    '[T06] "%s" has the list go on and does nothing to any request',
    async (yes) => {
      const call = await callOn('sample', mode);
      lengthen(call, 5);
      await asked(call);
      const before = call.model.contexts.length;
      const heard = await call.say(yes);
      expect(heard).toHaveLength(1);
      expect(goesOn(heard)).toBe(true);
      expect(call.model.contexts.length, 'the model is not asked').toBe(before);
      expect(call.done()).toEqual({ drafted: 0, sent: 0, withdrawn: 0 });
      expect(waits(call)).toBe(false);
    },
  );

  it('[T06] with a request open it neither withdraws it nor sends another', async () => {
    const call = await callOn('sample', mode);
    await call.say('Remove the tea.', proposing(TEA));
    await heardOut(call);
    await call.say('Yes.');
    expectSentAlone(call, sample, TEA);
    lengthen(call, 5);
    // A solo demo decides the request after a while: only what this yes does is looked at.
    const before = call.done();
    await asked(call);
    const heard = await call.say('Yes.');
    expect(goesOn(heard)).toBe(true);
    expect(call.done()).toEqual(before);
  });

  it('[T06] a yes said just after a request was read back is no answer to it, and the list does not go on', async () => {
    for (const yes of ['Yes.', 'go on', 'more']) {
      const call = await callOn('sample', mode);
      lengthen(call, 5);
      await asked(call);
      call.model.answer('Remove the tea.', proposing(TEA));
      call.model.answer(yes, UNSUPPORTED);
      call.h.speak('Remove the tea.');
      await call.h.settle();
      expectReading(call, readbackOf(sample, TEA));
      call.h.speak(yes);
      await call.h.settle(3_000);
      expect(call.done().sent, yes).toBe(0);
      expect(goesOn(call.h.fresh()), yes).toBe(false);
      expect(waits(call), yes).toBe(true);

      await untilRead(call);
      await heardOut(call);
      await call.say('Yes.');
      expectSentAlone(call, sample, TEA);
    }
  });

  it('[T06] a yes in the instant in which the offer to withdraw begins to wait withdraws nothing', async () => {
    const call = await callOn('sample', mode);
    await call.say('Remove the tea.', proposing(TEA));
    await heardOut(call);
    await call.say('Yes.');
    lengthen(call, 5);
    await asked(call);
    call.h.press('6');
    call.h.speak('Yes.');
    await call.h.settle(1_000);
    expect(call.done().withdrawn).toBe(0);
    expect(call.done().sent).toBe(1);
  });

  it('[T06] a yes that comes while the request is still being worked out ends it, and sends nothing', async () => {
    const call = await callOn('sample', mode);
    lengthen(call, 5);
    await asked(call);
    call.model.answer('Remove the tea.', (context) => ({
      ...proposing(TEA)(context),
      delayMs: 900,
    }));
    call.model.answer('Yes.', UNSUPPORTED);
    call.h.speak('Remove the tea.');
    await call.h.settle(300);
    call.h.speak('Yes.');
    await call.h.settle(3_000);
    // The new words end the question that was with the model: no request comes of it, now or later.
    expect(call.done()).toEqual({ drafted: 0, sent: 0, withdrawn: 0 });
    expect(waits(call)).toBe(false);
    const heard = call.h.fresh();
    expect(heard.at(-1)).toMatch(/^I can't help with that\./);
    expect(goesOn(heard), 'the list does not go on').toBe(false);

    // Asked for again, it is read back, and only a yes after that sends it.
    await call.say('Remove the tea.', proposing(TEA));
    expectReading(call, readbackOf(sample, TEA));
    await heardOut(call);
    expect(call.done().sent).toBe(0);
    await call.say('Yes.');
    expectSentAlone(call, sample, TEA);
  });
});
