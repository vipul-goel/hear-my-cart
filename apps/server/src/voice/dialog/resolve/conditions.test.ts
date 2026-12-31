import { describe, expect, it } from 'vitest';

import type { Resolution } from '../types.js';
import { setsCondition } from './conditions.js';
import {
  BOTH_COFFEES,
  checkEveryHarness,
  harness,
  howMany,
  removal,
  reviewOf,
  setTo,
  whichItem,
  type Answer,
  type Harness,
} from './test-support.js';

/*
 * A request that hangs on a condition is read back like any other, and its change says that it hung
 * on one, since nothing here checks it. Polite words in the form of a condition set none.
 */

checkEveryHarness();

const REMOVED = { kind: 'remove' } as const;

/** The change of a line, with the mark of a condition or without one. */
const changeOf = (
  h: Harness,
  sku: string,
  proposal: Extract<Resolution, { kind: 'change' }>['change']['proposal'],
  conditional: boolean,
): unknown => ({
  kind: 'change',
  change: { lineId: h.lineOf(sku), proposal },
  ...(conditional ? { conditional: true } : {}),
});

describe('[F04] a request on a condition is read back, and says that it hangs on one', () => {
  it.each([
    'Remove the bread if it is over fifty rupees.',
    'If the bread is over fifty rupees, remove it.',
    'if the bread is over fifty rupees remove it',
    'Remove the bread unless there is an offer on it.',
    "Unless there's an offer on it, take the bread off.",
    'Take the bread off when I say so.',
    'take the bread off if it is stale',
    'Take the bread off, if it is not fresh.',
    'Remove the bread only if it is stale.',
    'As soon as my wife is back, take the bread off.',
    'take the bread off as soon as she is back',
    'Can you take the bread off if it is over fifty?',
    'If it is stale, can you take the bread off?',
    'I want the bread off if there is no offer on it.',
    'Bread off if it is over fifty please.',
    'Take the bread off once they have checked the tea.',
    'Take the bread off in case it is stale.',
  ])('[F04] "%s" hangs on a condition', async (words) => {
    const h = harness({ answer: removal('Bread') });
    expect(await h.say(words)).toEqual(changeOf(h, 'BRD', REMOVED, true));
  });

  it.each([
    ['Make the coffee one if there is no offer on it.', setTo('Instant coffee', 1), 'COF-I'],
    ['Check the price of the tea if it is over a hundred.', reviewOf('Tea', 'price'), 'TEA'],
    ['If the tea is over a hundred, check its price.', reviewOf('Tea', 'price'), 'TEA'],
  ] as const)('[F04] "%s" hangs on one as well', async (words, answer: Answer, sku) => {
    const h = harness({ answer });
    expect(await h.say(words)).toMatchObject({
      kind: 'change',
      change: { lineId: h.lineOf(sku) },
      conditional: true,
    });
  });
});

describe('[F04] a condition in other words is a condition as well', () => {
  it.each([
    ["Take the bread off, but not if it's on offer.", 'Bread', 'BRD'],
    ["Take the bread off but not if it's on offer.", 'Bread', 'BRD'],
    ['Should the bread be over fifty rupees, take it off.', 'Bread', 'BRD'],
    ["Take the bread off, that is if it's stale.", 'Bread', 'BRD'],
    ['On the condition that it is stale, remove the bread.', 'Bread', 'BRD'],
    ['Remove the bread subject to my wife agreeing.', 'Bread', 'BRD'],
    ['Remove the bread after I finish talking.', 'Bread', 'BRD'],
    ['agar bread stale hai to hata do', 'Bread', 'BRD'],
    ['agar bread mehenga hai to hata do', 'Bread', 'BRD'],
    ['bread hata do agar purana hai', 'Bread', 'BRD'],
    ['Can the bread be taken off if it is over fifty?', 'Bread', 'BRD'],
    // These open like polite words, and go on with what they hang on.
    ['Take the tea off if they have a second box cheaper.', 'Tea', 'TEA'],
    ['Remove the bread if she has time to bring a fresh one.', 'Bread', 'BRD'],
  ] as const)('[F04] "%s" hangs on a condition', async (words, label, sku) => {
    const h = harness({ answer: removal(label) });
    expect(await h.say(words)).toEqual(changeOf(h, sku, REMOVED, true));
  });

  it('[F04] "before I pay" says when, and is no condition', async () => {
    const h = harness({ answer: removal('Bread') });
    expect(await h.say('Before I pay, take the bread off.')).toEqual(
      changeOf(h, 'BRD', REMOVED, false),
    );
  });
});

describe('[F04] everyday requests, each with what it hangs on or with polite words', () => {
  it.each([
    ["Take the rice off unless it's the small bag.", 'Rice', 'RIC', true],
    ["if they've no cheaper one take the tea off", 'Tea', 'TEA', true],
    ['remove the bread, but only after my son has seen it', 'Bread', 'BRD', true],
    ['bread hata do agar fresh nahi hai', 'Bread', 'BRD', true],
    ['should there be no offer on the rice, remove it', 'Rice', 'RIC', true],
    ["take the tea off if it isn't too much bother", 'Tea', 'TEA', false],
    ['if the cashier has a minute could she take the bread off', 'Bread', 'BRD', false],
    ["when she's free ask her to take the rice off", 'Rice', 'RIC', false],
  ] as const)('[F04] "%s"', async (words, label, sku, conditional) => {
    const h = harness({ answer: removal(label) });
    expect(await h.say(words)).toEqual(changeOf(h, sku, REMOVED, conditional));
  });

  it('[F04] "Make the coffee one, provided the offer still works."', async () => {
    const h = harness({ answer: setTo('Instant coffee', 1) });
    expect(await h.say('Make the coffee one, provided the offer still works.')).toEqual(
      changeOf(h, 'COF-I', { kind: 'setQuantity', quantity: 1 }, true),
    );
  });
});

describe('[F04] polite words are no condition', () => {
  it.each([
    'Remove the bread.',
    'Remove the bread if you can.',
    'Remove the bread if possible.',
    'If possible, remove the bread.',
    'If you could remove the bread, please.',
    "If you don't mind, remove the bread.",
    'remove the bread if you would not mind',
    "Remove the bread if it's not too much trouble.",
    'If it is okay with you, take the bread off.',
    'When you get a moment, take the bread off.',
    'take the bread off when you get a minute',
    'Take the bread off whenever you have time.',
    'If they have a second, take the bread off.',
    'When you are ready, take the bread off.',
    'Take the bread off as soon as you can.',
    "Take the bread off while you're at it.",
    'Take the bread off even if it is on offer.',
    'If I am not mistaken I took no bread, remove the bread.',
  ])('[F04] "%s" hangs on nothing', async (words) => {
    const h = harness({ answer: removal('Bread') });
    expect(await h.say(words)).toEqual(changeOf(h, 'BRD', REMOVED, false));
  });

  it('[F04] a clause of its own sets a condition, and a polite one does not', () => {
    for (const clause of [
      'if it is over a hundred rupees',
      'unless there is an offer',
      'when i say so',
      'once my son comes',
      'as long as it is stale',
      'if you see that it is stale',
      'if they charged me for it',
    ]) {
      expect(setsCondition(clause.split(' ')), clause).toBe(true);
    }
    for (const clause of [
      'if you can',
      'if you could please',
      'if possible',
      'if that is all right with you',
      'if it is not too much trouble',
      'if it is no bother',
      'when you get a moment',
      'when she has a minute',
      'whenever you like',
      'if you please',
      'while you are at it',
      'whether it is right',
      'the bread is stale',
    ]) {
      expect(setsCondition(clause.split(' ')), clause).toBe(false);
    }
  });
});

describe('[F04] a condition belongs to the request it was said of', () => {
  it('[F04] a condition on the check of another item leaves the removal without one', async () => {
    const words = 'Take the tea off, and check the price of the bread if it is over fifty.';
    const h = harness({ answer: removal('Tea') });
    const tea = await h.say(words);
    expect(tea).toMatchObject({ kind: 'change', change: { lineId: h.lineOf('TEA') } });
    expect(tea).not.toHaveProperty('conditional');
    h.answer(reviewOf('Bread', 'price'));
    expect(await h.say(words)).toMatchObject({
      change: { lineId: h.lineOf('BRD'), proposal: { kind: 'priceReview' } },
      conditional: true,
    });
  });

  it('[F04] of two requests for one item, only the one it was said of hangs on it', async () => {
    const words = 'Make the coffee one and check its price if it is over two hundred.';
    const h = harness({ answer: setTo('Instant coffee', 1) });
    expect(await h.say(words)).not.toHaveProperty('conditional');
    h.answer(reviewOf('Instant coffee', 'price'));
    expect(await h.say(words)).toMatchObject({ kind: 'change', conditional: true });
  });

  it('[F04] "the bread and the tea, if they are stale" says it of both', async () => {
    for (const [label, sku] of [
      ['Bread', 'BRD'],
      ['Tea', 'TEA'],
    ] as const) {
      const h = harness({ answer: removal(label) });
      expect(await h.say('Remove the bread and the tea if they are stale.')).toMatchObject({
        change: { lineId: h.lineOf(sku) },
        conditional: true,
      });
    }
  });
});

describe('[F04] a condition is kept over a question of the call', () => {
  it('[F04] when the call asked which item is meant', async () => {
    const h = harness({ lines: BOTH_COFFEES, answer: removal('Instant coffee') });
    const both = [h.item('COF-I'), h.item('COF-F')];
    expect(await h.say('Remove the coffee if it is stale.')).toEqual(whichItem(both));
    expect(await h.say('The instant one.')).toEqual(changeOf(h, 'COF-I', REMOVED, true));
    // The next request is one of its own.
    expect(await h.say('Remove the instant coffee.')).toEqual(changeOf(h, 'COF-I', REMOVED, false));
  });

  it('[F04] when the call asked how many should remain', async () => {
    const h = harness({ answer: setTo('Instant coffee', 1) });
    expect(await h.say('Take some of the coffee off if it is over a hundred.')).toEqual(
      howMany(h.item('COF-I')),
    );
    expect(await h.say('One.')).toEqual(
      changeOf(h, 'COF-I', { kind: 'setQuantity', quantity: 1 }, true),
    );
  });
});
