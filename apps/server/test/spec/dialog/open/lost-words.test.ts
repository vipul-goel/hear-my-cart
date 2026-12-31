import { describe, expect, it } from 'vitest';

import {
  MAX_UTTERANCE_LENGTH,
  REDACTION_MARKER,
  redactForModel,
} from '../../../../src/ai/index.js';
import { changesFrom, harnessWith, proposing, sayAfresh, type Proposed } from './open-support.js';

/*
 * Words of which a part never reached the language model: the length limit cut them, or a long run
 * of digits was taken out for privacy. What the missing part said is not known, so nothing is
 * proposed to the cashier from the rest, and the call says that it did not hear all of it.
 */

const REMOVE_BREAD: Proposed = { do: 'remove', items: ['bread'] };
const COFFEE_ONE: Proposed = { do: 'setQuantity', items: ['coffee'], number: 1 };

/** A long story in front of a request or behind it. No part of it is about the bill. */
const STORY =
  'so listen my neighbour came along in the morning and we were talking about the weather and the bus and her garden and how the road is all dug up again near the temple and then it began to rain so we waited under the big tree for a very long time until her nephew came with an umbrella and walked us both home';

const CUT: readonly (readonly [string, string, Proposed])[] = [
  ['a story after it', `please remove the bread ${STORY}`, REMOVE_BREAD],
  ['a story before it', `${STORY} and now please remove the bread`, REMOVE_BREAD],
  ['a change of mind at the end', `take the bread out ${STORY} no wait keep it`, REMOVE_BREAD],
  ['a number and a story', `make the coffee one ${STORY} or rather three`, COFFEE_ONE],
];

/** Digits made here, so that no number of anybody stands in this file. */
const digits = (count: number): string => '7'.repeat(count);
const saidDigits = (count: number): string =>
  Array.from({ length: count }, () => 'seven').join(' ');

const TAKEN_OUT: readonly (readonly [string, string, Proposed])[] = [
  ['a code before it', `my code is ${digits(6)} remove the bread`, REMOVE_BREAD],
  ['a code after it', `please remove the bread the code was ${digits(6)}`, REMOVE_BREAD],
  ['a code in words', `it is ${saidDigits(6)} and take the bread off`, REMOVE_BREAD],
  ['a long number', `card ${digits(12)} and make the coffee one`, COFFEE_ONE],
  ['a number in the place of a count', `make the coffee ${digits(5)}`, COFFEE_ONE],
  [
    'a code split by a word',
    `${digits(3)} sorry ${digits(3)} the bread is not needed`,
    REMOVE_BREAD,
  ],
  ['many counts', 'make the coffee 12 not 15 or maybe 20', COFFEE_ONE],
  [
    'a count of many words',
    'i need one hundred and fifty loaves of bread',
    { do: 'changeQuantity', items: ['bread'] },
  ],
];

describe('[T04] words that were not all heard', () => {
  it.each(CUT)('[T04] cut by the length limit, with %s: no change', async (_what, words, right) => {
    expect(words.length).toBeGreaterThan(MAX_UTTERANCE_LENGTH);
    const harness = harnessWith('sample');
    expect(await changesFrom(harness, words)).toEqual([]);
    expect(await sayAfresh(harness, words, proposing(right))).toMatchObject({
      kind: 'refuse',
      reason: 'notAllHeard',
    });
  });

  it.each(TAKEN_OUT)('[T04] with digits taken out, %s: no change', async (_what, words, right) => {
    expect(redactForModel(words, MAX_UTTERANCE_LENGTH)).toContain(REDACTION_MARKER);
    const harness = harnessWith('sample');
    expect(await changesFrom(harness, words)).toEqual([]);
    expect(await sayAfresh(harness, words, proposing(right))).toMatchObject({
      kind: 'refuse',
      reason: 'notAllHeard',
    });
  });

  it('[F04] the same requests are taken up when all of them was heard', async () => {
    const harness = harnessWith('sample');
    for (const [words, right] of [
      ['please remove the bread', REMOVE_BREAD],
      ['make the coffee one', COFFEE_ONE],
    ] as const) {
      expect((await sayAfresh(harness, words, proposing(right))).kind).toBe('change');
    }
  });
});
