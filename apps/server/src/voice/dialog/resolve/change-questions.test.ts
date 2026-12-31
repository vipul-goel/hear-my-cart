import { describe, expect, it } from 'vitest';

import { MAX_TURN_LENGTH, MAX_UTTERANCE_LENGTH } from '../../../ai/index.js';
import type { Resolution } from '../types.js';
import {
  BOTH_COFFEES,
  CLARIFY,
  UNUSABLE,
  askingAbout,
  changeBy,
  checkEveryHarness,
  harness,
  howMany,
  lastSent,
  ref,
  removal,
  reviewOf,
  setTo,
  whichItem,
  type Answer,
  type Harness,
} from './test-support.js';

/*
 * The questions back that belong to a change, and how one is forgotten (docs/FEATURES.md, F05).
 * While a request is open, the call does not ask such a question: it says that a request is
 * already open, and has the resolver forget the question. The way the reply went decides the mark,
 * with the words where the reply leaves it open: every question back on the way to a change has
 * it, and "How many should remain?" always has it. "Which ...?" on the way to an answer about the
 * bill or a watch, and for a clarification with no request in it, has it only when the words were
 * all read and ask for a change themselves, in any words, as an answer to it could then complete
 * that change. There, any other words keep their question back, whatever verbs they use, cut-off
 * words among them, and no answer to it makes a change. Words that the length limit cut lead to no
 * question on the way to a change: the caller is told that not all was heard. The resolver holds
 * the mark for the resolution object it gave, whose shape stays as it was, and forgets the
 * question only while its memory is as that resolution left it.
 */

checkEveryHarness();

/** "Which coffee do you mean: instant coffee or filter coffee?" */
const bothCoffees = (h: Harness): Resolution => whichItem([h.item('COF-I'), h.item('COF-F')]);

/** What words that were not all heard give on the way to a change. */
const NOT_ALL_HEARD: Resolution = { kind: 'refuse', reason: 'notAllHeard', item: null };

/** True when the resolver marks the resolution as a question back that belongs to a change. */
const marked = (h: Harness, resolution: Resolution): boolean =>
  h.resolver.asksAboutChange?.(resolution) === true;

/** The words, then fillers and "no wait keep it" that the length limit cuts away. */
const cut = (words: string): string => `${words} ${'um '.repeat(100)}no wait keep it`;

/** The words, then fillers: longer than an earlier turn is kept, within the length limit. */
const long = (words: string): string => `${words}${' um'.repeat(70)}`;

/** A watch of the instant coffee. */
const watching: Answer = (context) => ({ kind: 'watch', ref: ref(context, 'Instant coffee') });

describe('[F05] the resolver marks the questions back that belong to a change', () => {
  it('[F05] "How many should remain?" is always marked: after a change by an unknown amount or a clarification, however long the words', async () => {
    const sayings: readonly (readonly [string, Answer])[] = [
      ['Take some of the coffee off.', changeBy('Instant coffee', -1)],
      [long('take some of the coffee off'), changeBy('Instant coffee', -1)],
      ['Take some of the coffee off.', () => CLARIFY],
      [long('take some of the coffee off'), () => CLARIFY],
      [cut('take some of the coffee off'), () => CLARIFY],
    ];
    for (const [words, answer] of sayings) {
      const h = harness({ answer });
      const resolution = await h.say(words);
      expect(resolution, words).toEqual(howMany(h.item('COF-I')));
      expect(marked(h, resolution), words).toBe(true);
    }
  });

  it('[F05] a change proposed for words that the length limit cut is refused, with no question back and no mark', async () => {
    const cases: readonly (readonly [string, Answer])[] = [
      ['take some of the coffee off', changeBy('Instant coffee', -1)],
      ['remove coffee', removal('Instant coffee')],
    ];
    for (const [words, answer] of cases) {
      const pastLimit = cut(words);
      expect(pastLimit.length).toBeGreaterThan(MAX_UTTERANCE_LENGTH);
      const h = harness({ lines: BOTH_COFFEES, answer });
      const resolution = await h.say(pastLimit);
      expect(resolution, words).toEqual(NOT_ALL_HEARD);
      expect(marked(h, resolution), words).toBe(false);
    }
  });

  it('[F05] "Which coffee ...?" on the way to a change is always marked, also for words longer than an earlier turn is kept', async () => {
    const pastTurn = long('remove coffee');
    expect(pastTurn.length).toBeGreaterThan(MAX_TURN_LENGTH);
    expect(pastTurn.length).toBeLessThanOrEqual(MAX_UTTERANCE_LENGTH);
    const cases: readonly (readonly [string, Answer])[] = [
      ['Remove coffee.', removal('Instant coffee')],
      [pastTurn, removal('Instant coffee')],
      ['Take some of the coffee off.', changeBy('Instant coffee', -1)],
      ['Check the coffee price.', reviewOf('Instant coffee', 'price')],
    ];
    for (const [words, answer] of cases) {
      const h = harness({ lines: BOTH_COFFEES, answer });
      const resolution = await h.say(words);
      expect(resolution, words).toEqual(bothCoffees(h));
      expect(marked(h, resolution), words).toBe(true);
    }
  });

  it('[F05] the mark leaves words that were not all kept as they were: no answer to their question makes a change', async () => {
    const h = harness({ lines: BOTH_COFFEES, answer: removal('Instant coffee') });
    expect(marked(h, await h.say(long('remove coffee')))).toBe(true);
    expect(await h.say('The instant one.')).toEqual(NOT_ALL_HEARD);

    // Words that the limit cut asked no question: an answer to nothing makes no change either.
    const refused = harness({ lines: BOTH_COFFEES, answer: removal('Instant coffee') });
    expect(await refused.say(cut('remove coffee'))).toEqual(NOT_ALL_HEARD);
    expect(await refused.say('The instant one.')).toEqual(UNUSABLE);
  });

  it('[F05] after "How many should remain?", a further question back would be the task\'s second: it is the keypad offer, which is no question and is not marked', async () => {
    const h = harness({ answer: changeBy('Instant coffee', -1) });
    expect(marked(h, await h.say('Take some of the coffee off.'))).toBe(true);
    // No single count: the answer is asked about again, as the task's next clarification.
    h.answer(setTo('Instant coffee', 1));
    const offer = await h.say('One or two.');
    expect(offer).toEqual({ kind: 'recover', reason: 'clarificationLimit' });
    expect(marked(h, offer)).toBe(false);
  });

  it('[F05] "Which coffee ...?" on the way to an answer about the bill or a watch is marked exactly when the words ask for a change, whatever the reply; for other words it is not, whatever verbs they use', async () => {
    const cases: readonly (readonly [string, Answer, boolean])[] = [
      ['Check how many coffees are on the bill.', askingAbout('Instant coffee', 'quantity'), false],
      ['Remove coffee.', askingAbout('Instant coffee', 'quantity'), true],
      ['Put a watch on the coffee.', watching, false],
      // A price review asked of the cashier (docs/EDGE_CASES.md, EC-INT-17), replied to as a
      // question about the price.
      ['Can they check the coffee price?', askingAbout('Instant coffee', 'linePrice'), true],
      ['Remove coffee.', watching, true],
    ];
    for (const [words, answer, isRequest] of cases) {
      const h = harness({ lines: BOTH_COFFEES, answer });
      const resolution = await h.say(words);
      expect(resolution, words).toEqual(bothCoffees(h));
      expect(marked(h, resolution), words).toBe(isRequest);
    }
  });

  it('[F05] why such a question is marked: after "Which coffee ...?" for a question about the price in words that ask for a price review, a bare answer completes that review', async () => {
    const h = harness({ lines: BOTH_COFFEES, answer: askingAbout('Instant coffee', 'linePrice') });
    expect(marked(h, await h.say('Can they check the coffee price?'))).toBe(true);
    h.answer(reviewOf('Instant coffee', 'price'));
    expect(await h.say('The instant one.')).toEqual({
      kind: 'change',
      change: { lineId: h.lineOf('COF-I'), proposal: { kind: 'priceReview' } },
    });
  });

  it('[F05] for a clarification with no request in it, "Which coffee ...?" is marked only when the words were all read and ask for a change', async () => {
    /** "Which item do you mean?": the words leave no item to offer. */
    const noItem = (): Resolution => whichItem([]);
    const cases: readonly (readonly [string, boolean, (h: Harness) => Resolution])[] = [
      ['Remove coffee.', true, bothCoffees],
      // Fillers after the words change nothing of what they ask for.
      [long('remove coffee'), true, bothCoffees],
      // What the length limit cut away may take the request back: no answer makes a change.
      [cut('remove coffee'), false, bothCoffees],
      ['Take some of the coffee off.', true, bothCoffees],
      ['Check the coffee price.', true, bothCoffees],
      ['Check how many coffees are on the bill.', false, bothCoffees],
      ['How much is the coffee?', false, bothCoffees],
      ['The coffee.', false, bothCoffees],
      ["Don't remove the coffee.", false, noItem],
      // A check with no price or discount named may still be a review that the reply proposes.
      ['Check the coffee.', true, bothCoffees],
    ];
    for (const [words, isRequest, question] of cases) {
      const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
      const resolution = await h.say(words);
      expect(resolution, words).toEqual(question(h));
      expect(marked(h, resolution), words).toBe(isRequest);
    }
  });

  /** Words that use a verb of a change in another sense: they ask for no change. */
  const OTHER_SENSES = [
    'Add up the coffees.',
    'Set a reminder for the coffee.',
    'Make a note of the coffee.',
    'Put the coffees together.',
  ];

  it('[F05] words that use a verb of a change in another sense ask for no change: "Which coffee ...?" is not marked, for a clarification or on the way to an answer about the bill', async () => {
    for (const answer of [
      (): typeof CLARIFY => CLARIFY,
      askingAbout('Instant coffee', 'quantity'),
    ]) {
      for (const words of OTHER_SENSES) {
        const h = harness({ lines: BOTH_COFFEES, answer });
        const resolution = await h.say(words);
        expect(resolution, words).toEqual(bothCoffees(h));
        expect(marked(h, resolution), words).toBe(false);
      }
    }
  });

  it('[F05] after "Which coffee ...?" for words that ask for no change, an answer that names a coffee makes no change, even when the model replies with its removal', async () => {
    for (const words of OTHER_SENSES) {
      const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
      expect(await h.say(words), words).toEqual(bothCoffees(h));
      h.answer(removal('Instant coffee'));
      expect(await h.say('The instant one.'), words).toEqual({
        kind: 'refuse',
        reason: 'notARequest',
        item: h.item('COF-I'),
      });
      expect(lastSent(h).pendingClarification, words).not.toBeNull();
    }
  });

  it('[F05] a request with more words after it, and a look asked for, are requests: the question is marked, and an answer completes exactly what they ask for', async () => {
    for (const [words, right, proposal, wrong] of [
      [
        'Remove the coffee I was tracking.',
        removal('Instant coffee'),
        { kind: 'remove' },
        reviewOf('Instant coffee', 'price'),
      ],
      [
        'Take a look at the coffee.',
        reviewOf('Instant coffee', 'price'),
        { kind: 'priceReview' },
        removal('Instant coffee'),
      ],
    ] as const) {
      const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
      expect(marked(h, await h.say(words)), words).toBe(true);
      h.answer(wrong);
      expect(await h.say('The instant one.'), words).toEqual(UNUSABLE);
      h.answer(right);
      expect(await h.say('The instant one.'), words).toEqual({
        kind: 'change',
        change: { lineId: h.lineOf('COF-I'), proposal },
      });
    }
  });

  it('[F05] for a clarification the model asked for, words of a watch or an alert start no change, whatever verb asks for it: "Which coffee ...?" is not marked', async () => {
    const sayings = [
      'Put a watch on the coffee.',
      'Set an alert for the coffee.',
      'Add a watch on the coffee.',
    ];
    for (const words of sayings) {
      const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
      const resolution = await h.say(words);
      expect(resolution, words).toEqual(bothCoffees(h));
      expect(marked(h, resolution), words).toBe(false);
    }
  });

  it('[F05] "Which coffee ...?" is not marked for a question about the bill or a watch in words that ask for no change', async () => {
    const cases: readonly (readonly [string, Answer])[] = [
      ['How much is the coffee?', () => CLARIFY],
      ['How much is the coffee?', askingAbout('Instant coffee', 'linePrice')],
      ['Watch the coffee.', () => CLARIFY],
      ['Watch the coffee.', watching],
    ];
    for (const [words, answer] of cases) {
      const h = harness({ lines: BOTH_COFFEES, answer });
      const resolution = await h.say(words);
      expect(resolution, words).toEqual(bothCoffees(h));
      expect(marked(h, resolution), words).toBe(false);
    }
  });

  it('[F05] the keypad offer after a second clarification in a row is no question, and is not marked', async () => {
    const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
    expect(marked(h, await h.say('Remove coffee.'))).toBe(true);
    const offer = await h.say('The coffee.');
    expect(offer).toEqual({ kind: 'recover', reason: 'clarificationLimit' });
    expect(marked(h, offer)).toBe(false);
  });

  it('[F05] the mark is held for the resolution object: its shape is as before, and an equal copy or another call is not marked', async () => {
    const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
    const resolution = await h.say('Remove coffee.');
    expect(marked(h, resolution)).toBe(true);
    expect(Object.keys(resolution)).toEqual(['kind', 'question']);
    expect(resolution).toEqual(bothCoffees(h));
    expect(marked(h, { ...resolution })).toBe(false);
    expect(marked(harness({ lines: BOTH_COFFEES }), resolution)).toBe(false);
  });
});

describe('[F05] a question back that was not asked is forgotten, for its own resolution only', () => {
  it('[F05] once forgotten, the next words reach the model with no question pending, and the count starts again', async () => {
    const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
    h.resolver.forgetQuestion?.(await h.say('Remove coffee.'));

    // The same words again: a task's first question, never the keypad offer of a second.
    expect(await h.say('Remove coffee.')).toEqual(bothCoffees(h));
    const context = lastSent(h);
    expect(context.pendingClarification).toBeNull();
    // Only the caller's own words went with them, as the latest reference: not the question.
    expect(context.recentTurns).toEqual([{ speaker: 'caller', text: 'Remove coffee.' }]);
  });

  it('[F05] once forgotten, "it" means the item the words named, as after a refusal that ends the task', async () => {
    const h = harness({ answer: () => CLARIFY });
    h.resolver.forgetQuestion?.(await h.say('Take some of the coffee off.'));

    h.answer(askingAbout('Instant coffee', 'linePrice'));
    expect(await h.say('How much is it?')).toEqual({
      kind: 'query',
      question: { field: 'linePrice', lineId: h.lineOf('COF-I') },
    });
    expect(lastSent(h).pendingClarification).toBeNull();
  });

  it('[F05] forgetting does nothing once a later utterance has begun', async () => {
    const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
    const first = await h.say('Remove coffee.');
    // A new task, with a question of its own pending.
    expect(await h.say('Change the bread.')).toEqual(howMany(h.item('BRD')));
    h.resolver.forgetQuestion?.(first);

    await h.say('Two.');
    const context = lastSent(h);
    expect(context.pendingClarification).toEqual({
      kind: 'howManyRemain',
      refs: [ref(context, 'Bread')],
    });
    expect(context.recentTurns).toContainEqual({
      speaker: 'service',
      text: 'How many should remain?',
    });
  });

  it('[F05] forgetting does nothing after a reset', async () => {
    const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
    const question = await h.say('Remove coffee.');
    h.resolver.reset();
    h.resolver.forgetQuestion?.(question);

    // Nothing is remembered: neither the question nor the words that led to it.
    expect(await h.say('Remove it.')).toEqual(whichItem([]));
    expect(lastSent(h).pendingClarification).toBeNull();
    expect(lastSent(h).recentTurns).toEqual([]);
  });

  it('[F05] forgetting is bound to its resolution: an equal copy, another resolution or an unmarked question forgets nothing', async () => {
    const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
    const question = await h.say('Remove coffee.');
    h.resolver.forgetQuestion?.({ ...question });
    h.resolver.forgetQuestion?.({ kind: 'help' });
    // The question is still pending: the next words are its second clarification in a row.
    expect(await h.say('The coffee.')).toEqual({ kind: 'recover', reason: 'clarificationLimit' });

    const asking = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
    const aboutPrice = await asking.say('How much is the coffee?');
    asking.resolver.forgetQuestion?.(aboutPrice);
    // A question about the bill stays pending, and its answer is the price.
    asking.answer(askingAbout('Instant coffee', 'linePrice'));
    expect(await asking.say('The instant one.')).toEqual({
      kind: 'query',
      question: { field: 'linePrice', lineId: asking.lineOf('COF-I') },
    });
    expect(lastSent(asking).pendingClarification).not.toBeNull();
  });
});
