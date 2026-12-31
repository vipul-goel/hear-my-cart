import { describe, expect, it } from 'vitest';

import { MAX_TURN_LENGTH, MAX_UTTERANCE_LENGTH, redactForModel } from '../../../ai/index.js';
import { itemIdOf, type ItemId } from './items.js';
import { createReferenceMemory, mayAccompany, type Memory, type Pending } from './refs.js';
import {
  BOTH_COFFEES,
  CLARIFY,
  UNUSABLE,
  askingAbout,
  checkEveryHarness,
  harness,
  lastSent,
  removal,
  whichItem,
} from './test-support.js';

/*
 * The caller's words that the resolver keeps for a later request are redacted and cut to the length
 * of an earlier turn. Words that the cut shortened never go to the model again, beside any later
 * utterance, while the call still uses them to know which item "it" means. Words that the cut did
 * not shorten go beside a later utterance as before, when the two may go together.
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
const CODE = [2, 7, 5].flatMap((digit) => [digit, digit]);

const spoken = (digits: readonly number[]): string =>
  digits.map((digit) => DIGIT_WORDS[digit]).join(' ');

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

/** The caller's words as the resolver keeps them for a later request. */
const keptForLater = (sentence: string): string => redactForModel(sentence, MAX_TURN_LENGTH);

/** Words with no number in them, 107 characters long. */
const COUNTER =
  'I am standing at the counter and the line behind me is very long, so please bear with me as I find my card.';

/** The code said in four groups of one, two, two and one digits, with "sorry" between them. */
const GROUPS = [CODE.slice(0, 1), CODE.slice(1, 3), CODE.slice(3, 5), CODE.slice(5)].map(spoken);

/** A sentence that opens with `opening` and says the split code around its 200th character. */
const withCode = (opening: string): string =>
  `${opening}${COUNTER} My member code is ${GROUPS.join(' sorry ')} thanks.`;

/** What the cut leaves of such a sentence: the code without its last group, five of its digits. */
const cutWithCode = (opening: string): string =>
  `${opening}${COUNTER} My member code is ${GROUPS.slice(0, 3).join(' sorry ')} sorry`;

const WHICH_COFFEE = {
  speaker: 'service',
  text: 'Which coffee do you mean: instant coffee or filter coffee?',
} as const;

const SAMPLE_CANDIDATES = [
  { ref: 'r1', label: 'Instant coffee 200 g' },
  { ref: 'r2', label: 'Rice 5 kg' },
  { ref: 'r3', label: 'Bread 400 g' },
  { ref: 'r4', label: 'Tea 250 g' },
];

/** The item the store sells that is not on the sample bill. */
const SAMPLE_STORE_ITEMS = [{ ref: 's1', label: 'Filter coffee 200 g' }];

const id = (sku: string): ItemId => itemIdOf({ sku, variant: 'std' });
const TEA = id('TEA');
const RICE = id('RIC');

/** Words that stand for a caller's sentence that the cut shortened when it was kept. */
const SHORTENED = 'How much is the tea? I am standing at the counter and the line behind me is';
const WHOLE = 'How much is the rice?';

const recalling = (items: readonly ItemId[], text: string): Memory => ({
  recent: { items, text },
  pending: null,
});

/** A question about the tea, pending on a task that `taskText` began. */
const askedWith = (taskText: string): Pending => ({
  kind: 'whichItem',
  items: [TEA],
  taskText,
  questionText: 'Which tea do you mean?',
  asking: true,
  clarifications: 1,
});

describe('[F04] the memory of one call knows which kept words the cut shortened', () => {
  it('[F04] words committed as shortened stay so while the memory keeps them, as a reference or as the words of a pending task, and no longer once it lets them go', () => {
    const memory = createReferenceMemory();
    const next = recalling([TEA], SHORTENED);
    expect(memory.commit(memory.begin(), next, SHORTENED)).toBe(true);
    // The memory is kept as given.
    expect(memory.current()).toBe(next);
    expect(memory.wasShortened(SHORTENED)).toBe(true);
    expect(memory.wasShortened(WHOLE)).toBe(false);

    expect(memory.commit(memory.begin(), next)).toBe(true);
    expect(memory.wasShortened(SHORTENED)).toBe(true);
    const asking: Memory = {
      recent: { items: [RICE], text: WHOLE },
      pending: askedWith(SHORTENED),
    };
    expect(memory.commit(memory.begin(), asking)).toBe(true);
    expect(memory.wasShortened(SHORTENED)).toBe(true);
    expect(memory.wasShortened(WHOLE)).toBe(false);

    expect(memory.commit(memory.begin(), recalling([RICE], WHOLE))).toBe(true);
    expect(memory.wasShortened(SHORTENED)).toBe(false);
    // The same words kept whole by a later utterance are not shortened.
    expect(memory.commit(memory.begin(), recalling([TEA], SHORTENED))).toBe(true);
    expect(memory.wasShortened(SHORTENED)).toBe(false);
  });

  it('[F04] a reset forgets which words were shortened, and a commit that no longer counts marks nothing', () => {
    const memory = createReferenceMemory();
    memory.commit(memory.begin(), recalling([TEA], SHORTENED), SHORTENED);
    memory.reset();
    expect(memory.wasShortened(SHORTENED)).toBe(false);

    const older = memory.begin();
    const newer = memory.begin();
    expect(memory.commit(older, recalling([TEA], SHORTENED), SHORTENED)).toBe(false);
    expect(memory.wasShortened(SHORTENED)).toBe(false);
    expect(memory.commit(newer, recalling([TEA], SHORTENED))).toBe(true);
    expect(memory.wasShortened(SHORTENED)).toBe(false);
  });

  it('[F04] words are told apart by their text: the same words kept whole count as shortened while the shortened ones are remembered', () => {
    const memory = createReferenceMemory();
    memory.commit(memory.begin(), recalling([TEA], SHORTENED), SHORTENED);
    memory.commit(memory.begin(), {
      recent: { items: [RICE], text: SHORTENED },
      pending: askedWith(SHORTENED),
    });
    expect(memory.wasShortened(SHORTENED)).toBe(true);
  });
});

describe('[F04] a caller sentence whose redacted text is longer than 200 characters never goes beside a later utterance', () => {
  it('[F04] a sentence of 201 to 300 characters with no number in it: the follow-up goes to the model with no earlier caller turn', async () => {
    const first = `How much is the coffee? ${COUNTER} ${COUNTER}`;
    expect(first.length).toBeGreaterThan(MAX_TURN_LENGTH);
    expect(first.length).toBeLessThanOrEqual(MAX_UTTERANCE_LENGTH);
    // Only the cut can keep the sentence from the next request: the two may go together.
    expect(mayAccompany(keptForLater(first), 'Remove it.')).toBe(true);

    const h = harness({ answer: askingAbout('Instant coffee', 'linePrice') });
    expect(await h.say(first)).toEqual({
      kind: 'query',
      question: { field: 'linePrice', lineId: h.lineOf('COF-I') },
    });
    expect(lastSent(h).utterance).toBe(first);

    h.answer(removal('Instant coffee'));
    expect(await h.say('Remove it.')).toEqual({
      kind: 'change',
      change: { lineId: h.lineOf('COF-I'), proposal: { kind: 'remove' } },
    });
    expect(lastSent(h)).toEqual({
      utterance: 'Remove it.',
      candidates: SAMPLE_CANDIDATES,
      storeItems: SAMPLE_STORE_ITEMS,
      recentTurns: [],
      pendingClarification: null,
    });
  });

  it('[F04] a sentence of more than 300 characters: the follow-up goes to the model with no earlier caller turn', async () => {
    const first = `How much is the coffee? ${COUNTER} ${COUNTER} ${COUNTER}`;
    expect(first.length).toBeGreaterThan(MAX_UTTERANCE_LENGTH);
    expect(mayAccompany(keptForLater(first), 'Remove it.')).toBe(true);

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
      candidates: SAMPLE_CANDIDATES,
      storeItems: SAMPLE_STORE_ITEMS,
      recentTurns: [],
      pendingClarification: null,
    });
  });

  it('[F04] a sentence of 200 characters or fewer that redaction makes longer than 200: the follow-up goes to the model with no earlier caller turn', async () => {
    const digits = CODE.map((digit) => spoken([digit])).join(' sorry ');
    const first = `How much is the coffee? I am standing at the counter and the line behind me is very long today. My member code is ${digits} thanks.`;
    expect(first.length).toBeLessThanOrEqual(MAX_TURN_LENGTH);
    // Each digit said on its own becomes a marker, which is longer than the word it replaces.
    expect(redactForModel(first, MAX_UTTERANCE_LENGTH).length).toBeGreaterThan(MAX_TURN_LENGTH);

    const h = harness({ answer: askingAbout('Instant coffee', 'linePrice') });
    expect(await h.say(first)).toEqual({
      kind: 'query',
      question: { field: 'linePrice', lineId: h.lineOf('COF-I') },
    });
    expect(codeDigitsIn(lastSent(h).utterance)).toEqual([]);

    h.answer(removal('Instant coffee'));
    expect(await h.say('Remove it.')).toEqual({
      kind: 'change',
      change: { lineId: h.lineOf('COF-I'), proposal: { kind: 'remove' } },
    });
    expect(lastSent(h)).toEqual({
      utterance: 'Remove it.',
      candidates: SAMPLE_CANDIDATES,
      storeItems: SAMPLE_STORE_ITEMS,
      recentTurns: [],
      pendingClarification: null,
    });
  });

  it('[F04] a shortened sentence goes beside no later utterance while the call remembers it, and "it" still means the item it named', async () => {
    const first = withCode('How much is the coffee? ');
    expect(first.length).toBeGreaterThan(MAX_TURN_LENGTH);
    expect(first.length).toBeLessThanOrEqual(MAX_UTTERANCE_LENGTH);
    const kept = keptForLater(first);
    expect(kept).toBe(cutWithCode('How much is the coffee? '));
    expect(codeDigitsIn(kept)).not.toEqual([]);

    const h = harness({ answer: askingAbout('Instant coffee', 'linePrice') });
    await h.say(first);
    h.answer(() => ({ kind: 'help' }));
    expect(await h.say('Help.')).toEqual({ kind: 'help' });
    expect(lastSent(h).recentTurns).toEqual([]);

    h.answer(removal('Instant coffee'));
    expect(await h.say('Remove it.')).toEqual({
      kind: 'change',
      change: { lineId: h.lineOf('COF-I'), proposal: { kind: 'remove' } },
    });
    expect(lastSent(h).recentTurns).toEqual([]);
    expect(h.sent).toHaveLength(3);
    for (const context of h.sent) {
      for (const text of [context.utterance, ...context.recentTurns.map((turn) => turn.text)]) {
        expect(codeDigitsIn(text)).toEqual([]);
      }
    }
  });

  it('[F04] after an answer that the cut shortened, the whole words that began the task still go beside the next utterance, and the answer never does', async () => {
    const answer = withCode('I mean the coffee, sorry. ');
    expect(answer.length).toBeGreaterThan(MAX_TURN_LENGTH);
    expect(answer.length).toBeLessThanOrEqual(MAX_UTTERANCE_LENGTH);
    const kept = keptForLater(answer);
    expect(kept).toBe(cutWithCode('I mean the coffee, sorry. '));
    expect(codeDigitsIn(kept)).not.toEqual([]);
    expect(mayAccompany(kept, 'Remove it.')).toBe(true);

    const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
    const bothCoffees = whichItem([h.item('COF-I'), h.item('COF-F')]);
    expect(await h.say('Remove coffee.')).toEqual(bothCoffees);

    // The reply to the long answer cannot be used: the question stays, and the coffees the answer
    // names become the latest reference.
    h.answer(() => ({ kind: 'failure', failure: 'invalid' }));
    expect(await h.say(answer)).toEqual(UNUSABLE);
    expect(lastSent(h).recentTurns).toEqual([
      { speaker: 'caller', text: 'Remove coffee.' },
      WHICH_COFFEE,
    ]);

    // A question that ends the task: the words that began it were kept whole, and go beside it.
    h.answer(() => ({ kind: 'query', field: 'total' }));
    expect(await h.say('What is the total?')).toEqual({
      kind: 'query',
      question: { field: 'total' },
    });
    expect(lastSent(h).recentTurns).toEqual([
      { speaker: 'caller', text: 'Remove coffee.' },
      WHICH_COFFEE,
    ]);

    // "It" means the coffees the long answer named, and its words do not go to the model.
    h.answer(removal('Instant coffee'));
    expect(await h.say('Remove it.')).toEqual(bothCoffees);
    expect(lastSent(h).recentTurns).toEqual([]);
    for (const context of h.sent) {
      for (const text of [context.utterance, ...context.recentTurns.map((turn) => turn.text)]) {
        expect(codeDigitsIn(text)).toEqual([]);
      }
    }
  });
});

describe('[F04] a kept caller sentence that the cut did not shorten still goes beside a later utterance', () => {
  it('[F04] a whole sentence said after a shortened one goes beside the next utterance as before', async () => {
    const h = harness({ answer: askingAbout('Instant coffee', 'linePrice') });
    await h.say(withCode('How much is the coffee? '));

    h.answer(askingAbout('Rice', 'linePrice'));
    expect(await h.say('How much is the rice?')).toEqual({
      kind: 'query',
      question: { field: 'linePrice', lineId: h.lineOf('RIC') },
    });
    expect(lastSent(h).recentTurns).toEqual([]);

    h.answer(removal('Rice'));
    expect(await h.say('Remove it.')).toEqual({
      kind: 'change',
      change: { lineId: h.lineOf('RIC'), proposal: { kind: 'remove' } },
    });
    expect(lastSent(h).recentTurns).toEqual([{ speaker: 'caller', text: 'How much is the rice?' }]);
  });
});
