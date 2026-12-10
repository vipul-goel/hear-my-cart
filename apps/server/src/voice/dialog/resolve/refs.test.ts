import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  SAMPLE_LINES,
  createFakeFacades,
  type FakeFacades,
} from '../../../../../../tests/support/fake-facade/index.js';
import { MAX_TURN_LENGTH, REDACTION_MARKER } from '../../../ai/index.js';
import { billOf, itemIdOf, type Bill, type ItemId } from './items.js';
import {
  EMPTY_MEMORY,
  createReferenceMemory,
  itemsOf,
  mayAccompany,
  referenceFor,
  remember,
  startsNewTask,
  turnText,
  type Memory,
  type Pending,
  type Recent,
} from './refs.js';
import { itemWords, mentionsIn, readWords, type Mentions, type Said } from './words.js';

/*
 * What one call remembers, and which item an utterance means by its words and that memory. The
 * bills come from the fake facades' view of the sample basket, with filter coffee added where a
 * test needs both coffees.
 */

const id = (sku: string): ItemId => itemIdOf({ sku, variant: 'std' });
const INSTANT = id('COF-I');
const FILTER = id('COF-F');
const RICE = id('RIC');
const BREAD = id('BRD');
const TEA = id('TEA');

const BOTH_COFFEES = [...SAMPLE_LINES, { sku: 'COF-F', quantity: 1 }];

function facadesWith(lines = SAMPLE_LINES): FakeFacades {
  return createFakeFacades({ clock: createFakeScheduler(1_000_000), lines });
}

function billOfView(facades: FakeFacades): Bill {
  const view = facades.query.view();
  if (!view.available) throw new Error('expected a view with facts');
  return billOf(view);
}

function read(text: string, bill: Bill): { readonly said: Said; readonly mentions: Mentions } {
  const said = readWords(text);
  const words = [...bill.items.values()].map(itemWords);
  return { said, mentions: mentionsIn(said, words, (item) => bill.lines.has(item)) };
}

function pending(items: readonly ItemId[], fields: Partial<Pending> = {}): Pending {
  return {
    kind: 'whichItem',
    items,
    taskText: 'Remove coffee.',
    questionText: 'Which coffee do you mean: instant coffee or filter coffee?',
    asking: false,
    clarifications: 1,
    ...fields,
  };
}

/** The reference of `text` with `memory`, on `bill`. */
function referenceOf(text: string, memory: Memory, bill: Bill): ReturnType<typeof referenceFor> {
  const { said, mentions } = read(text, bill);
  return referenceFor(said, mentions, memory, bill);
}

/** A latest reference to `items`. */
const recentOf = (items: readonly ItemId[], text: string): Recent => ({ items, text });

/** A memory with only a latest reference. */
const recalling = (items: readonly ItemId[], text: string): Memory => ({
  recent: recentOf(items, text),
  pending: null,
});

/** A memory with only a pending question. */
const asked = (question: Pending): Memory => ({ recent: null, pending: question });

describe('[T04] the memory of one call', () => {
  it('[T04] a commit from the current utterance is kept', () => {
    const memory = createReferenceMemory();
    expect(memory.current()).toBe(EMPTY_MEMORY);
    const ticket = memory.begin();
    const next = recalling([TEA], 'How much is the tea?');
    expect(memory.isCurrent(ticket)).toBe(true);
    expect(memory.commit(ticket, next)).toBe(true);
    expect(memory.current()).toBe(next);
  });

  it('[T15] a commit from an utterance a newer one replaced changes nothing', () => {
    const memory = createReferenceMemory();
    const older = memory.begin();
    const newer = memory.begin();
    expect(memory.isCurrent(older)).toBe(false);
    expect(memory.commit(older, recalling([TEA], 'Tea.'))).toBe(false);
    expect(memory.current()).toBe(EMPTY_MEMORY);
    expect(memory.isCurrent(newer)).toBe(true);
  });

  it('[T04] a reset forgets everything, and no utterance begun before it can write again', () => {
    const memory = createReferenceMemory();
    const before = memory.begin();
    memory.commit(before, {
      recent: recentOf([INSTANT, FILTER], 'Remove coffee.'),
      pending: pending([INSTANT, FILTER]),
    });
    const inFlight = memory.begin();
    memory.reset();
    expect(memory.current()).toEqual(EMPTY_MEMORY);
    expect(memory.isCurrent(inFlight)).toBe(false);
    expect(memory.commit(inFlight, recalling([TEA], 'Tea.'))).toBe(false);
    expect(memory.current()).toEqual(EMPTY_MEMORY);

    // A ticket taken after the reset with the same serial as an old one is still a new ticket.
    const after = memory.begin();
    expect(after).not.toEqual(before);
    expect(memory.isCurrent(after)).toBe(true);
  });
});

describe('[T04] which item an utterance means', () => {
  it('[T04] its own words: one item on the bill is the item, several are asked about', () => {
    const bill = billOfView(facadesWith(BOTH_COFFEES));
    expect(referenceOf('Remove the bread.', EMPTY_MEMORY, bill)).toEqual({
      kind: 'item',
      id: BREAD,
    });
    expect(referenceOf('Remove coffee.', EMPTY_MEMORY, bill)).toEqual({
      kind: 'ask',
      items: [INSTANT, FILTER],
    });
    expect(referenceOf('Remove the instant coffee.', EMPTY_MEMORY, bill)).toEqual({
      kind: 'item',
      id: INSTANT,
    });
    expect(referenceOf('Take two packets of coffees off.', EMPTY_MEMORY, bill)).toEqual({
      kind: 'ask',
      items: [INSTANT, FILTER],
    });
  });

  it('[T04] "coffee" with only instant coffee on the bill means instant coffee', () => {
    const bill = billOfView(facadesWith());
    expect(referenceOf('How many coffees?', EMPTY_MEMORY, bill)).toEqual({
      kind: 'item',
      id: INSTANT,
    });
    expect(referenceOf("What's the coffee's price?", EMPTY_MEMORY, bill)).toEqual({
      kind: 'item',
      id: INSTANT,
    });
  });

  it('[F04] words that name only items off the bill name items not on the bill', () => {
    const facades = facadesWith();
    facades.register.setQuantity('BRD', 0);
    const bill = billOfView(facades);
    expect(referenceOf('Remove the filter coffee.', EMPTY_MEMORY, bill)).toEqual({
      kind: 'notOnBill',
      ids: [FILTER],
    });
    expect(referenceOf('Remove the bread.', EMPTY_MEMORY, bill)).toEqual({
      kind: 'notOnBill',
      ids: [BREAD],
    });
  });

  it('[F04] items after "not" or "except" are left out', () => {
    const bill = billOfView(facadesWith());
    expect(referenceOf('Not the rice, the bread.', EMPTY_MEMORY, bill)).toEqual({
      kind: 'item',
      id: BREAD,
    });
    expect(referenceOf('Remove the tea, not the rice.', EMPTY_MEMORY, bill)).toEqual({
      kind: 'item',
      id: TEA,
    });
  });

  it('[T04] with no item in its words, "How many should remain?" is about the item it asked about', () => {
    const facades = facadesWith(BOTH_COFFEES);
    const memory = asked(pending([INSTANT], { kind: 'howManyRemain' }));
    expect(referenceOf('One.', memory, billOfView(facades))).toEqual({ kind: 'item', id: INSTANT });
    facades.register.setQuantity('COF-I', 0);
    expect(referenceOf('One.', memory, billOfView(facades))).toEqual({
      kind: 'notOnBill',
      ids: [INSTANT],
    });
  });

  it('[T04] after "Do you mean instant coffee?", only a yes or the item named chooses it', () => {
    const bill = billOfView(facadesWith());
    const memory = asked(
      pending([INSTANT], {
        taskText: 'Remove the coffee.',
        questionText: 'Do you mean instant coffee?',
      }),
    );
    for (const yes of ['Yes.', 'Yeah, that one.', "That's right.", 'Correct.']) {
      expect(referenceOf(yes, memory, bill)).toEqual({ kind: 'item', id: INSTANT });
    }
    expect(referenceOf('The instant coffee.', memory, bill)).toEqual({ kind: 'item', id: INSTANT });
    for (const other of ['No.', 'Never mind.', 'Hmm.', 'Yes, no, never mind.', 'The second one.']) {
      expect(referenceOf(other, memory, bill)).toEqual({ kind: 'ask', items: [INSTANT] });
    }
  });

  it('[T04] an answer that only says which by order chooses among the items offered', () => {
    const bill = billOfView(facadesWith(BOTH_COFFEES));
    const memory = asked(pending([INSTANT, FILTER]));
    expect(referenceOf('The second one.', memory, bill)).toEqual({ kind: 'item', id: FILTER });
    expect(referenceOf('The first.', memory, bill)).toEqual({ kind: 'item', id: INSTANT });
    expect(referenceOf('The last one.', memory, bill)).toEqual({ kind: 'item', id: FILTER });
    expect(referenceOf('Second one.', memory, bill)).toEqual({ kind: 'item', id: FILTER });
    for (const unchosen of [
      'The third one.',
      'That one.',
      'The first or the second.',
      'Yes.',
      'Hold on a second.',
      'Wait a second.',
      'At last.',
    ]) {
      expect(referenceOf(unchosen, memory, bill)).toEqual({
        kind: 'ask',
        items: [INSTANT, FILTER],
      });
    }
  });

  it('[T04] an answer is checked against the bill as it is now', () => {
    const facades = facadesWith(BOTH_COFFEES);
    const memory = asked(pending([INSTANT, FILTER]));
    facades.register.setQuantity('COF-F', 0);
    const bill = billOfView(facades);
    expect(referenceOf('The filter one.', memory, bill)).toEqual({
      kind: 'notOnBill',
      ids: [FILTER],
    });
    expect(referenceOf('The second one.', memory, bill)).toEqual({
      kind: 'notOnBill',
      ids: [FILTER],
    });
    // The one item still offered is asked about, never assumed.
    expect(referenceOf('That one.', memory, bill)).toEqual({ kind: 'ask', items: [INSTANT] });
    facades.register.setQuantity('COF-I', 0);
    expect(referenceOf('That one.', memory, billOfView(facades))).toEqual({
      kind: 'notOnBill',
      ids: [INSTANT, FILTER],
    });
  });

  it('[T04] a question back about no item is asked again when the answer names none', () => {
    const bill = billOfView(facadesWith());
    const memory: Memory = {
      recent: recentOf([TEA], 'How much is the tea?'),
      pending: pending([], { asking: true }),
    };
    expect(referenceOf('That one.', memory, bill)).toEqual({ kind: 'ask', items: [] });
  });

  it('[T04] "it" is the item of the latest reference when it is one; several are asked about', () => {
    const facades = facadesWith();
    const one = recalling([TEA], 'How much is the tea?');
    expect(referenceOf('Remove it.', one, billOfView(facades))).toEqual({ kind: 'item', id: TEA });
    const two = recalling([INSTANT, RICE], 'How much are the coffee and the rice?');
    expect(referenceOf('Change it to one.', two, billOfView(facades))).toEqual({
      kind: 'ask',
      items: [INSTANT, RICE],
    });
    facades.register.setQuantity('TEA', 0);
    expect(referenceOf('Remove it.', one, billOfView(facades))).toEqual({
      kind: 'notOnBill',
      ids: [TEA],
    });
  });

  it('[T04] across utterances, the latest item reference is the assumption', () => {
    const facades = facadesWith();
    const coffee = remember([INSTANT], 'How many coffees?', null, null);
    const rice = remember([RICE], 'How much is the rice?', null, coffee.recent);
    expect(rice).toEqual({
      recent: { items: [RICE], text: 'How much is the rice?' },
      pending: null,
    });
    // A new item reference cancels the previous assumption: "it" is the rice, not the coffee.
    expect(referenceOf('Change it to one.', rice, billOfView(facades))).toEqual({
      kind: 'item',
      id: RICE,
    });
    // An utterance that referred to no item keeps the latest reference as it was.
    expect(remember([], 'What is the total?', null, rice.recent)).toEqual({
      recent: rice.recent,
      pending: null,
    });
  });

  it('[T04] an answer to a question of the call becomes the latest reference by itself', () => {
    const question = pending([INSTANT, FILTER]);
    const before: Memory = {
      recent: recentOf([INSTANT, FILTER], 'Remove coffee.'),
      pending: question,
    };
    expect(remember([INSTANT], 'The instant one.', null, before.recent).recent).toEqual(
      recentOf([INSTANT], 'The instant one.'),
    );
    expect(remember([TEA], 'What about the tea?', null, before.recent).recent).toEqual(
      recentOf([TEA], 'What about the tea?'),
    );
  });

  it('[T04] a new item reference wins over the latest one', () => {
    const bill = billOfView(facadesWith());
    const memory = recalling([TEA], 'How much is the tea?');
    expect(referenceOf('Remove the bread.', memory, bill)).toEqual({ kind: 'item', id: BREAD });
  });

  it('[T04] with nothing to go on, the call asks which item', () => {
    const bill = billOfView(facadesWith());
    expect(referenceOf('Remove it.', EMPTY_MEMORY, bill)).toEqual({ kind: 'ask', items: [] });
    expect(referenceOf('How much is it?', EMPTY_MEMORY, bill)).toEqual({ kind: 'ask', items: [] });
  });

  it('[F04] the items of a reference', () => {
    expect(itemsOf({ kind: 'item', id: TEA })).toEqual([TEA]);
    expect(itemsOf({ kind: 'ask', items: [INSTANT, FILTER] })).toEqual([INSTANT, FILTER]);
    expect(itemsOf({ kind: 'notOnBill', ids: [FILTER] })).toEqual([FILTER]);
  });
});

describe('[T04] a new task while a question is pending', () => {
  const bill = billOfView(facadesWith(BOTH_COFFEES));
  const memory = asked(pending([INSTANT, FILTER]));
  const startsNew = (text: string, on: Memory = memory): boolean =>
    startsNewTask(on, read(text, bill).mentions);

  it('[T04] naming an item the question did not offer starts a new task', () => {
    expect(startsNew('What about the tea?')).toBe(true);
    expect(startsNew('Remove the bread.')).toBe(true);
  });

  it('[T04] answering with an offered item, or naming none, continues the task', () => {
    expect(startsNew('The instant one.')).toBe(false);
    expect(startsNew('The coffee.')).toBe(false);
    expect(startsNew('That one.')).toBe(false);
    expect(startsNew('What is the total?')).toBe(false);
  });

  it('[T04] with no question pending, or one that offered no item, nothing is a new task', () => {
    expect(startsNew('What about the tea?', EMPTY_MEMORY)).toBe(false);
    expect(startsNew('The tea.', asked(pending([])))).toBe(false);
  });
});

describe('[T15] earlier caller turns sent beside the utterance', () => {
  it('[T15] an ordinary earlier turn may go with the utterance', () => {
    expect(mayAccompany('How much is the coffee?', 'Remove it.')).toBe(true);
    expect(mayAccompany('Make it 2.', 'The instant one.')).toBe(true);
  });

  it('[T15] digits that would complete a number together are never sent together', () => {
    expect(mayAccompany('How much is the coffee, four eight two?', 'Nine one five.')).toBe(false);
    expect(mayAccompany('My code starts 448.', 'And ends 811, remove it.')).toBe(false);
  });

  it('[T15] an empty text goes with nothing', () => {
    expect(mayAccompany('', 'Remove it.')).toBe(false);
    expect(mayAccompany('Remove it.', '   ')).toBe(false);
  });

  it('[T15] a kept turn is redacted and cut to the length of an earlier turn', () => {
    // Built at run time: a mobile-shaped number, never a real one.
    const mobile = `9${'8'.repeat(4)} ${'4'.repeat(5)}`;
    expect(turnText(`My number is ${mobile}, remove the bread.`)).toBe(
      `My number is ${REDACTION_MARKER}, remove the bread.`,
    );
    expect(turnText('coffee '.repeat(100)).length).toBeLessThanOrEqual(MAX_TURN_LENGTH);
  });
});
