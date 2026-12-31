import { describe, expect, it } from 'vitest';

import { MAX_TURN_LENGTH, MAX_UTTERANCE_LENGTH, redactForModel } from '../../../ai/index.js';
import { mayAccompany } from './refs.js';
import {
  BOTH_COFFEES,
  CLARIFY,
  askingAbout,
  checkEveryHarness,
  harness,
  lastSent,
  removal,
  whichItem,
} from './test-support.js';

/*
 * The caller's sentence that the resolver keeps for the next request, redacted and cut to the
 * length of an earlier turn. The cut can fall inside a code that the caller said with words
 * between its digits; what is left before the cut then holds too few digits for the redaction to
 * see a code. So a kept sentence that the cut shortened never goes to the model beside a later
 * utterance. A kept sentence that the cut did not shorten goes beside the next utterance as
 * before, when the two may go together.
 *
 * Values that look like codes are built at run time, from digit words.
 */

checkEveryHarness();

const DIGIT_WORDS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
] as const;

/** A six-digit code, as its digits. */
const CODE = [4, 8, 1].flatMap((digit) => [digit, digit]);

const spoken = (digits: readonly number[]): string =>
  digits.map((digit) => DIGIT_WORDS[digit]).join(' ');

/** The code said in four groups of one, two, two and one digits, with "sorry" between them. */
const GROUPS = [CODE.slice(0, 1), CODE.slice(1, 3), CODE.slice(3, 5), CODE.slice(5)].map(spoken);
const SPLIT_CODE = GROUPS.join(' sorry ');
/** What is left of the split code when the cut takes its last group: five of its six digits. */
const CUT_CODE = `${GROUPS.slice(0, 3).join(' sorry ')} sorry`;

/** Words with no number in them, which bring the split code up to the 200th character. */
const MIDDLE =
  'I am at the counter and the bill looks higher than I expected, so please be patient with me before I pay. My loyalty code is ';

/** A sentence that opens with `opening` and says the split code around its 200th character. */
const withCode = (opening: string): string => `${opening}${MIDDLE}${SPLIT_CODE} thanks.`;

/** Every digit of the code that the text holds, in figures or as a word. */
function codeDigitsIn(text: string): string[] {
  const words = text.toLowerCase().split(/[^\p{L}\p{Nd}]+/u);
  const found: string[] = [];
  for (const digit of new Set(CODE)) {
    const word = DIGIT_WORDS[digit] ?? '';
    if (text.includes(String(digit))) found.push(String(digit));
    if (words.includes(word)) found.push(word);
  }
  return found;
}

/** The caller's sentence as the resolver keeps it for a later request, before any rule of its own. */
const keptForLater = (sentence: string): string => redactForModel(sentence, MAX_TURN_LENGTH);

describe('[F04] a caller sentence that the length cut shortened is not sent beside the next one', () => {
  it('[F04] a question about the coffee with a code said in words around the 200th character: the follow-up goes to the model with no earlier caller turn and no digit of the code', async () => {
    const first = withCode('How much is the coffee? ');
    expect(first.length).toBeGreaterThan(MAX_TURN_LENGTH);
    expect(first.length).toBeLessThanOrEqual(MAX_UTTERANCE_LENGTH);
    // The cut at the length of an earlier turn takes the code's last digit, and the five before it
    // are too few for the redaction to remove. The two texts may go together by the pairing rule,
    // so only the cut itself can keep that sentence from the next request.
    const kept = keptForLater(first);
    expect(kept).toBe(`How much is the coffee? ${MIDDLE}${CUT_CODE}`);
    expect(codeDigitsIn(kept)).not.toEqual([]);
    expect(mayAccompany(kept, 'Remove it.')).toBe(true);

    const h = harness({ answer: askingAbout('Instant coffee', 'linePrice') });
    expect(await h.say(first)).toEqual({
      kind: 'query',
      question: { field: 'linePrice', lineId: h.lineOf('COF-I') },
    });
    // The first request saw the whole code, and the redaction removed every digit of it.
    expect(codeDigitsIn(lastSent(h).utterance)).toEqual([]);

    h.answer(removal('Instant coffee'));
    // "It" is still the coffee: the item that sentence named stays the latest reference.
    expect(await h.say('Remove it.')).toEqual({
      kind: 'change',
      change: { lineId: h.lineOf('COF-I'), proposal: { kind: 'remove' } },
    });
    const context = lastSent(h);
    expect(context).toEqual({
      utterance: 'Remove it.',
      candidates: [
        { ref: 'r1', label: 'Instant coffee 200 g' },
        { ref: 'r2', label: 'Rice 5 kg' },
        { ref: 'r3', label: 'Bread 400 g' },
        { ref: 'r4', label: 'Tea 250 g' },
      ],
      storeItems: [{ ref: 's1', label: 'Filter coffee 200 g' }],
      recentTurns: [],
      pendingClarification: null,
    });
    expect(context.recentTurns.filter((turn) => turn.speaker === 'caller')).toEqual([]);
    for (const text of [context.utterance, ...context.recentTurns.map((turn) => turn.text)]) {
      expect(codeDigitsIn(text)).toEqual([]);
    }
  });

  it('[F04] a request with a code said in words around the 200th character gets a question back: the answer goes to the model with no earlier caller turn and no digit of the code', async () => {
    const first = withCode('Remove the coffee, please. ');
    expect(first.length).toBeGreaterThan(MAX_TURN_LENGTH);
    expect(first.length).toBeLessThanOrEqual(MAX_UTTERANCE_LENGTH);
    const kept = keptForLater(first);
    expect(kept).toBe(`Remove the coffee, please. ${MIDDLE}${CUT_CODE}`);
    expect(mayAccompany(kept, 'The instant coffee.')).toBe(true);

    const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
    expect(await h.say(first)).toEqual(whichItem([h.item('COF-I'), h.item('COF-F')]));
    expect(codeDigitsIn(lastSent(h).utterance)).toEqual([]);

    h.answer(removal('Instant coffee'));
    // An answer never completes a task whose words were not all kept.
    expect(await h.say('The instant coffee.')).toEqual({
      kind: 'refuse',
      reason: 'notAllHeard',
      item: null,
    });
    const context = lastSent(h);
    expect(context.utterance).toBe('The instant coffee.');
    expect(context.candidates).toEqual([
      { ref: 'r1', label: 'Instant coffee 200 g' },
      { ref: 'r2', label: 'Filter coffee 200 g' },
      { ref: 'r3', label: 'Rice 5 kg' },
      { ref: 'r4', label: 'Bread 400 g' },
      { ref: 'r5', label: 'Tea 250 g' },
    ]);
    expect(context.pendingClarification).toEqual({ kind: 'whichItem', refs: ['r1', 'r2'] });
    // No earlier caller turn; nothing but the call's own question may go beside the answer.
    expect(context.recentTurns.filter((turn) => turn.speaker === 'caller')).toEqual([]);
    for (const turn of context.recentTurns) {
      expect(turn).toEqual({
        speaker: 'service',
        text: 'Which coffee do you mean: instant coffee or filter coffee?',
      });
    }
    for (const text of [context.utterance, ...context.recentTurns.map((turn) => turn.text)]) {
      expect(codeDigitsIn(text)).toEqual([]);
    }
  });
});

describe('[F04] a kept caller sentence of 200 characters or fewer still goes beside the next one', () => {
  it('[F04] a question about the coffee of exactly 200 characters goes beside the follow-up when the two may go together', async () => {
    const first =
      'How much is the coffee? I am at the counter and the bill looks higher than I expected, so please be patient with me before I pay, because I want to be sure that nothing on it is wrong at the till now.';
    expect(first).toHaveLength(MAX_TURN_LENGTH);
    expect(keptForLater(first)).toBe(first);
    expect(mayAccompany(first, 'Remove it.')).toBe(true);

    const h = harness({ answer: askingAbout('Instant coffee', 'linePrice') });
    expect(await h.say(first)).toEqual({
      kind: 'query',
      question: { field: 'linePrice', lineId: h.lineOf('COF-I') },
    });
    h.answer(removal('Instant coffee'));
    expect(await h.say('Remove it.')).toEqual({
      kind: 'change',
      change: { lineId: h.lineOf('COF-I'), proposal: { kind: 'remove' } },
    });
    expect(lastSent(h)).toEqual({
      utterance: 'Remove it.',
      candidates: [
        { ref: 'r1', label: 'Instant coffee 200 g' },
        { ref: 'r2', label: 'Rice 5 kg' },
        { ref: 'r3', label: 'Bread 400 g' },
        { ref: 'r4', label: 'Tea 250 g' },
      ],
      storeItems: [{ ref: 's1', label: 'Filter coffee 200 g' }],
      recentTurns: [{ speaker: 'caller', text: first }],
      pendingClarification: null,
    });
  });

  it('[F04] a request of exactly 200 characters that gets a question back goes beside the answer, with the question, when the two may go together', async () => {
    const first =
      'Remove the coffee. See, I am at the counter and the bill looks higher than I expected, so please be patient with me before I pay, because I want to be sure that nothing on it is wrong at the till now.';
    expect(first).toHaveLength(MAX_TURN_LENGTH);
    expect(keptForLater(first)).toBe(first);
    expect(mayAccompany(first, 'The instant coffee.')).toBe(true);

    const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
    expect(await h.say(first)).toEqual(whichItem([h.item('COF-I'), h.item('COF-F')]));
    h.answer(removal('Instant coffee'));
    await h.say('The instant coffee.');
    expect(lastSent(h)).toEqual({
      utterance: 'The instant coffee.',
      candidates: [
        { ref: 'r1', label: 'Instant coffee 200 g' },
        { ref: 'r2', label: 'Filter coffee 200 g' },
        { ref: 'r3', label: 'Rice 5 kg' },
        { ref: 'r4', label: 'Bread 400 g' },
        { ref: 'r5', label: 'Tea 250 g' },
      ],
      storeItems: [],
      recentTurns: [
        { speaker: 'caller', text: first },
        { speaker: 'service', text: 'Which coffee do you mean: instant coffee or filter coffee?' },
      ],
      pendingClarification: { kind: 'whichItem', refs: ['r1', 'r2'] },
    });
  });
});
