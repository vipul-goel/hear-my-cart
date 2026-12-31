import { describe, expect, it } from 'vitest';

import {
  UNSUPPORTED,
  callOn,
  expectReading,
  expectSentAlone,
  heardOut,
  readbackOf,
  waits,
  type OpenCall,
} from './call-open-support.js';
import { BILLS, proposing } from './open-support.js';
import { REQUEST_KINDS, wrongFor } from './request-sentences.js';

/*
 * Requests in the caller's own words on a whole call. Each is read back with the exact item, how
 * many the bill has and how many are proposed, or the kind of review. Nothing is sent before a
 * clear yes, or a fresh 1, after the end of that reading, and then it is sent once.
 */

/**
 * The two answers that count, each given too early first and then after the reading. A key that came
 * too early gets a line of its own after the question, and a yes counts only when nothing was said
 * since the question, so the two are not mixed here.
 */
const ANSWERS = [
  ['a clear yes', (call: OpenCall) => call.say('Yes.')],
  ['a fresh 1', (call: OpenCall) => call.press('1', 0)],
] as const;

describe.each(REQUEST_KINDS)('[T06] requests on a call: %s', (_kind, sentences) => {
  it.each(sentences.map((sentence) => [sentence.words, sentence] as const))(
    '[T06] "%s" is read back exactly, and sent once by one answer after the reading',
    async (words, sentence) => {
      const bill = sentence.bill ?? 'sample';
      const reading = readbackOf(BILLS[bill], sentence.right);
      for (const [what, answer] of ANSWERS) {
        const call = await callOn(bill);
        expect(await call.say(words, proposing(sentence.right))).toEqual([reading]);
        expectReading(call, reading);

        await answer(call);
        expect(call.done().sent, `${what} before the end of the reading`).toBe(0);
        expectReading(call, reading);

        await heardOut(call);
        expect(call.done().sent, 'the reading alone').toBe(0);
        await answer(call);
        expectSentAlone(call, BILLS[bill], sentence.right);
        expect(waits(call), what).toBe(false);

        // Neither answer said again makes another.
        await call.say('Yes.', UNSUPPORTED);
        await call.press('1');
        expectSentAlone(call, BILLS[bill], sentence.right);
      }
    },
  );

  it.each(sentences.map((sentence) => [sentence.words, sentence] as const))(
    '[T04] "%s" with a wrong proposal is never sent by a yes to anything but its own words',
    async (words, sentence) => {
      const bill = sentence.bill ?? 'sample';
      // One wrong proposal of each kind that the words refuse, and one that they do not.
      const wrong = wrongFor(sentence, [
        { do: 'remove', items: ['rice'] },
        { do: 'remove', items: ['bread'] },
        { do: 'setQuantity', items: ['coffee'], number: 5 },
        { do: 'changeQuantity', items: ['tea'], number: 2 },
        { do: 'checkPrice', items: ['tea'] },
        { do: 'checkDiscount', items: ['rice'] },
      ]);
      for (const { proposed, verdict, name } of wrong) {
        const call = await callOn(bill);
        const heard = await call.say(words, proposing(proposed));
        if (!waits(call)) {
          expect(call.done(), name).toEqual({ drafted: 0, sent: 0, withdrawn: 0 });
          continue;
        }
        expect(verdict.rule, `${name}: ${heard.join(' ')}`).toBe('readback');
        expect(heard, name).toEqual([readbackOf(BILLS[bill], proposed)]);
        await heardOut(call);
        await call.say('No.');
        expect(call.done().sent, name).toBe(0);
        expect(waits(call), name).toBe(false);
      }
    },
  );
});
