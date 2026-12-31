import type { Intent, Quantity } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { SpokenItem } from '../../../services/facade.js';
import {
  REMOVAL,
  absoluteTarget,
  checkDraftWords,
  proposalForTarget,
  wantsCount,
  type WordsAboutItem,
} from './relative.js';
import { partsOf } from './sentence.js';
import { itemWords, nounsOf, readWords } from './words.js';

/*
 * Relative changes become absolute targets, computed by the application from the current
 * quantity; and a change of quantity needs a count the caller said, as the words say it.
 */

const relative = (delta: number): Intent => ({ kind: 'relativeQuantityDraft', ref: 'r1', delta });
const absolute = (absoluteQuantity: number): Intent => ({
  kind: 'quantityDraft',
  ref: 'r1',
  absoluteQuantity,
});
const REMOVE: Intent = { kind: 'removeDraft', ref: 'r1' };
const REVIEW: Intent = { kind: 'reviewDraft', ref: 'r1', subject: 'price' };

function item(sku: string, name: string, unit: string, unitPlural: string): SpokenItem {
  return {
    sku,
    variant: 'std',
    name,
    spokenName: name.toLowerCase(),
    size: '1 kg',
    unit,
    unitPlural,
  };
}

const ITEMS = [
  item('COF-I', 'Instant coffee', 'packet', 'packets'),
  item('RIC', 'Rice', 'bag', 'bags'),
  item('BRD', 'Bread', 'loaf', 'loaves'),
].map(itemWords);
/** The nouns of a small catalog: "coffee", "rice", "bread", "packet", "bag", "loaf". */
const NOUNS = nounsOf(ITEMS);
/** The words, all taken as being about the item of the proposal. */
const wordsAboutItem = (words: string): WordsAboutItem => ({
  parts: partsOf(readWords(words, NOUNS).tokens, ITEMS),
  nouns: NOUNS,
});

describe('[T04] the absolute target of a relative change', () => {
  it('[T04] the target is the current quantity plus the change', () => {
    expect(absoluteTarget(2, -1)).toBe(1);
    expect(absoluteTarget(2, 3)).toBe(5);
    expect(absoluteTarget(2, -2)).toBe(0);
    expect(absoluteTarget(1, 98)).toBe(99);
  });

  it('[T04] a target outside 0 to 99 is none', () => {
    expect(absoluteTarget(2, 98)).toBeNull();
    expect(absoluteTarget(2, -3)).toBeNull();
    expect(absoluteTarget(2, 0.5)).toBeNull();
  });

  it('[T04] the proposal is always absolute, and zero is a removal', () => {
    expect(proposalForTarget(1)).toEqual({ kind: 'setQuantity', quantity: 1 });
    expect(proposalForTarget(99)).toEqual({ kind: 'setQuantity', quantity: 99 });
    expect(proposalForTarget(0)).toBe(REMOVAL);
    expect(REMOVAL).toEqual({ kind: 'remove' });
  });
});

describe('[T04] a change of quantity needs a count the caller said', () => {
  /** The check of a proposal against the words, for a line holding `current` (two by default). */
  const check = (intent: Intent, words: string, current: Quantity = 2): string =>
    checkDraftWords(intent, wordsAboutItem(words), current);

  it('[T04] a relative change with a count said passes', () => {
    expect(check(relative(-1), 'One fewer coffee.')).toBe('ok');
    expect(check(relative(-1), 'Take one coffee off.')).toBe('ok');
    expect(check(relative(-1), 'Take a packet off.')).toBe('ok');
    expect(check(relative(2), 'Two more, please.')).toBe('ok');
    expect(check(relative(98), 'Add ninety-eight more coffees.')).toBe('ok');
    expect(check(relative(1), 'Add another one.')).toBe('ok');
    expect(check(relative(-1), 'Remove one coffee.')).toBe('ok');
  });

  it('[T04] a relative change with no count, or an amount that is not one, asks how many remain', () => {
    expect(check(relative(-1), 'Take some of the coffee off.')).toBe('howManyRemain');
    expect(check(relative(-1), 'Fewer coffees.')).toBe('howManyRemain');
    expect(check(relative(-2), 'Take a few off.')).toBe('howManyRemain');
    expect(check(relative(1), 'Add a bit more rice.')).toBe('howManyRemain');
  });

  it('[T04] a relative change for words that say the quantity to keep passes only when it leaves that quantity', () => {
    expect(check(relative(-1), 'One.', 2)).toBe('ok');
    expect(check(relative(-1), 'One.', 3)).toBe('howManyRemain');
    expect(check(relative(-1), 'Reduce the coffee to one.', 2)).toBe('ok');
    expect(check(relative(-1), 'Reduce the coffee to one.', 3)).toBe('howManyRemain');
    expect(check(relative(1), 'Make the coffee one.')).toBe('howManyRemain');
    expect(check(relative(-1), 'Take the second one off.')).toBe('howManyRemain');
  });

  it('[T04] the size of a relative change must be a count the caller said', () => {
    expect(check(relative(-2), 'Take one coffee off.')).toBe('howManyRemain');
    expect(check(relative(-1), 'Take two coffees off.')).toBe('howManyRemain');
    expect(check(relative(-3), 'One fewer coffee.')).toBe('howManyRemain');
    expect(check(relative(2), 'Add another one.')).toBe('howManyRemain');
    expect(check(relative(8), 'Add ninety-eight more coffees.')).toBe('howManyRemain');
    expect(check(relative(90), 'Add ninety-eight more coffees.')).toBe('howManyRemain');
  });

  it('[T04] a relative change must go the way the words say', () => {
    expect(check(relative(1), 'One fewer coffee.')).toBe('howManyRemain');
    expect(check(relative(1), 'Take one coffee off.')).toBe('howManyRemain');
    expect(check(relative(1), 'Remove one coffee.')).toBe('howManyRemain');
    expect(check(relative(-2), 'Two more, please.')).toBe('howManyRemain');
    expect(check(relative(-1), 'Add another one.')).toBe('howManyRemain');
    expect(check(relative(1), 'Take one coffee.')).toBe('howManyRemain');
    // "One more off" takes one more away, and adds none.
    expect(check(relative(-1), 'Take one more off.')).toBe('ok');
    expect(check(relative(1), 'Take one more off.')).toBe('howManyRemain');
  });

  it('[T04] with words of a change by an amount, an absolute quantity passes only when it is what that change leaves', () => {
    for (const [words, current, left] of [
      ['One fewer coffee.', 3, 2],
      ['Take one coffee off.', 3, 2],
      ['Two more, please.', 2, 4],
      ['Take two coffees off.', 3, 1],
    ] as const) {
      for (const target of [1, 2, 3, 4, 5, 6]) {
        const expected = target === left ? 'ok' : 'howManyRemain';
        expect(check(absolute(target), words, current), words).toBe(expected);
      }
      for (const intent of [REMOVE, absolute(0)]) {
        expect(check(intent, words, current), words).toBe('howManyRemain');
      }
    }
    // One fewer than one, and two off of two, are the whole line.
    expect(check(absolute(0), 'Take two coffees off.', 2)).toBe('ok');
    expect(check(REMOVE, 'Take one coffee off.', 1)).toBe('ok');
  });

  it('[T04] an absolute quantity needs a count; zero may be said as a removal', () => {
    expect(check(absolute(1), 'Make the coffee one.')).toBe('ok');
    expect(check(absolute(1), 'Ask them to make it one.')).toBe('ok');
    expect(check(absolute(2), 'Set the rice to 2.')).toBe('ok');
    expect(check(absolute(1), 'Change the coffee.')).toBe('howManyRemain');
    expect(check(absolute(3), 'Make it a few.')).toBe('howManyRemain');
    expect(check(absolute(0), 'None.')).toBe('ok');
    expect(check(absolute(0), 'Take it all off.')).toBe('ok');
    // Zero is a removal, and these words do not ask for the item to go.
    expect(check(absolute(0), 'Change the coffee.')).toBe('howManyRemain');
  });

  it('[T04] a removal is used only when the words ask for the item to go', () => {
    for (const intent of [REMOVE, absolute(0)]) {
      expect(check(intent, 'Make the coffee two.', 2)).toBe('howManyRemain');
      expect(check(intent, 'Set the rice to one.', 1)).toBe('howManyRemain');
      expect(check(intent, 'Make the coffee one.')).toBe('howManyRemain');
      expect(check(intent, 'Change the coffee.')).toBe('howManyRemain');
      expect(check(intent, "Don't remove the coffee, make it one.")).toBe('howManyRemain');
      expect(check(intent, 'They removed the coffee.')).toBe('notARequest');
      for (const words of [
        'Remove the coffee.',
        'Delete the coffee.',
        'Drop the coffee.',
        'Take the coffee off.',
        'Take out the coffee.',
        'Remove all the coffee.',
        'Remove everything.',
        'Make it zero.',
        'None.',
        'I want the coffee removed.',
      ]) {
        expect(check(intent, words)).toBe('ok');
      }
    }
    expect(check(REMOVE, 'Check the bread price.')).toBe('unusable');
  });

  it('[T04] with more than one count, a target passes only when the words fix it', () => {
    expect(check(absolute(1), 'Make the coffee one, not two.', 3)).toBe('ok');
    expect(check(absolute(2), 'Make the coffee one, not two.', 3)).toBe('howManyRemain');
    expect(check(absolute(1), 'Change it from three to one.', 3)).toBe('ok');
    expect(check(absolute(3), 'Change it from three to one.', 3)).toBe('howManyRemain');
    for (const quantity of [1, 2, 3]) {
      expect(check(absolute(quantity), 'Make it one or two.', 3)).toBe('howManyRemain');
      expect(check(absolute(quantity), 'Make it two to three.', 3)).toBe('howManyRemain');
    }
    // A second count may only be the quantity on the bill now.
    expect(check(relative(-1), 'Take one coffee off, I have two.', 2)).toBe('ok');
    expect(check(relative(-1), 'Take one coffee off, I have two.', 4)).toBe('howManyRemain');
    expect(check(relative(-2), 'Take one coffee off, I have two.')).toBe('howManyRemain');
    expect(check(relative(-1), "Take one off, don't take two.")).toBe('ok');
    expect(check(relative(-2), "Take one off, don't take two.")).toBe('howManyRemain');
    // A removal needs every number said to be the whole quantity, even one a negation reaches.
    expect(check(REMOVE, 'Remove two coffees, I mean one.', 2)).toBe('howManyRemain');
    expect(check(REMOVE, 'Remove the coffee, not two.', 3)).toBe('howManyRemain');
  });

  it('[T04] an absolute quantity must be a count the caller said', () => {
    expect(check(absolute(2), 'Make the coffee one.')).toBe('howManyRemain');
    expect(check(absolute(0), 'Make the coffee one.')).toBe('howManyRemain');
    expect(check(absolute(3), 'Set the rice to 2.')).toBe('howManyRemain');
    expect(check(absolute(1), 'Reduce the coffee to one.')).toBe('ok');
    expect(check(absolute(1), 'Take it down to one.')).toBe('ok');
    expect(check(absolute(2), 'Reduce the coffee to one.')).toBe('howManyRemain');
  });

  it('[T04] compound numbers are one count', () => {
    expect(check(absolute(150), 'Make it a hundred and fifty coffees.')).toBe('ok');
    for (const part of [1, 50, 100, 15]) {
      expect(check(absolute(part), 'Make it a hundred and fifty coffees.')).toBe('howManyRemain');
    }
    expect(check(absolute(21), 'Make it twenty-one.')).toBe('ok');
    expect(check(absolute(1), 'Make it twenty-one.')).toBe('howManyRemain');
    expect(check(absolute(20), 'Make it twenty-one.')).toBe('howManyRemain');
    expect(check(relative(98), 'Add ninety eight more.')).toBe('ok');
  });

  it('[T04] "one" that stands for an item is not a count', () => {
    expect(check(absolute(1), 'Make it the instant one.')).toBe('howManyRemain');
    expect(check(absolute(1), 'Change that one.')).toBe('howManyRemain');
    expect(check(absolute(2), 'Change the second one.')).toBe('howManyRemain');
    expect(check(REMOVE, 'Remove the second one.')).toBe('ok');
  });

  it('[T04] a size is not a count', () => {
    expect(check(absolute(2), 'Change the 200 g coffee.')).toBe('howManyRemain');
    expect(check(absolute(2), 'Change the 200 g coffee to 2.')).toBe('ok');
  });

  it('[F04] words about a price never set a quantity', () => {
    expect(check(absolute(80), 'Make the bread eighty rupees.')).toBe('price');
    expect(check(relative(-10), 'Make the bread ten rupees less.')).toBe('price');
    expect(check(absolute(80), 'Make the bread ₹80.')).toBe('price');
  });

  it('[T04] a removal of some, not all, asks how many remain', () => {
    expect(check(REMOVE, 'Remove some coffee.')).toBe('howManyRemain');
    expect(check(REMOVE, 'Remove the coffee.')).toBe('ok');
    expect(check(REMOVE, 'Remove the instant one.')).toBe('ok');
  });

  it('[T04] a removal said with a count other than the whole quantity asks how many remain', () => {
    expect(check(REMOVE, 'Remove one coffee.', 2)).toBe('howManyRemain');
    expect(check(REMOVE, 'Remove one coffee.', 1)).toBe('ok');
    expect(check(REMOVE, 'Remove two coffees.', 2)).toBe('ok');
    expect(check(REMOVE, 'Remove two coffees.', 3)).toBe('howManyRemain');
    expect(check(absolute(0), 'Remove one coffee.', 2)).toBe('howManyRemain');
    expect(check(absolute(0), 'Remove one coffee.', 1)).toBe('ok');
    // A count taken away is never read as the quantity that should remain.
    expect(check(absolute(1), 'Remove one coffee.', 3)).toBe('howManyRemain');
    expect(check(absolute(1), 'Take one coffee.', 3)).toBe('howManyRemain');
  });

  it('[F04] a review needs nothing more', () => {
    expect(check(REVIEW, 'Can they check the bread price?')).toBe('ok');
  });

  it('[F04] a review is used only with words of its subject and none of a change of quantity', () => {
    const discount: Intent = { kind: 'reviewDraft', ref: 'r1', subject: 'discount' };
    expect(check(REVIEW, 'Check the bread price.')).toBe('ok');
    expect(check(REVIEW, 'Ask them to check the price of the bread.')).toBe('ok');
    expect(check(REVIEW, 'Make the bread eighty rupees.')).toBe('ok');
    expect(check(REVIEW, 'Make the bread ₹80.')).toBe('ok');
    // The number says what the price is of, and asks for no quantity.
    expect(check(REVIEW, 'Check the price of two coffees.')).toBe('ok');
    // A price that is to be less asks for the price to be looked at, and for no quantity.
    expect(check(REVIEW, 'Make the bread ten rupees less.')).toBe('ok');
    expect(check(discount, 'Check the discount on the bread.')).toBe('ok');
    expect(check(discount, 'Ask them to check the rice offer.')).toBe('ok');
    for (const words of [
      'Make the coffee two.',
      'Remove the bread.',
      'Take one coffee off.',
      'Check the discount on the bread.',
      'Remove the bread, the price is wrong.',
    ]) {
      expect(check(REVIEW, words), words).toBe('unusable');
    }
    // Both are asked for: each reply is one of them, and the call names the other.
    expect(check(REVIEW, 'Check the price and the discount.')).toBe('ok');
    expect(check(discount, 'Check the price and the discount.')).toBe('ok');
    for (const words of ['Remove the bread.', 'Check the bread price.', 'Make the coffee one.']) {
      expect(check(discount, words), words).toBe('unusable');
    }
    // A discount that is to go can only be asked about: the readback says it is a check.
    expect(check(discount, 'Remove the discount on the rice.')).toBe('ok');
  });

  it('[F04] words that ask for a discount or an offer to go never give a removal; a price said as the reason leaves the removal', () => {
    for (const intent of [REMOVE, absolute(0)]) {
      for (const words of ['Remove the discount on the rice.', 'Remove the offer on the rice.']) {
        expect(check(intent, words), words).toBe('price');
      }
      for (const words of [
        "Remove the bread, it's too expensive.",
        'Take the bread off, the price is wrong.',
      ]) {
        expect(check(intent, words), words).toBe('ok');
      }
    }
    // Words that ask for no removal at all stay unusable.
    expect(check(REMOVE, 'Check the bread price.')).toBe('unusable');
  });

  it('[T04] a negation that reaches a count, "both" or "all" leaves the whole line unasked for', () => {
    for (const intent of [REMOVE, absolute(0)]) {
      for (const words of [
        'Remove the coffee, but not both.',
        'Remove the coffee, not two.',
        'Remove the coffee, not all of it.',
      ]) {
        expect(check(intent, words, 2), words).toBe('howManyRemain');
      }
      // "Both" of one line is two.
      expect(check(intent, 'Remove both coffees.', 2)).toBe('ok');
      expect(check(intent, 'Remove both coffees.', 3)).toBe('howManyRemain');
      expect(check(intent, 'Remove the coffee.', 2)).toBe('ok');
    }
  });

  it('[T04] a count after "to" fixes the target only when every other count is the "from" count of its range', () => {
    for (const quantity of [1, 2]) {
      for (const words of [
        'Change the coffee to one, no, two.',
        'Change the coffee to one or two.',
        'Change the coffee to one, I mean two.',
      ]) {
        expect(check(absolute(quantity), words, 3), words).toBe('howManyRemain');
      }
    }
    expect(check(absolute(1), 'Change it from two to one.')).toBe('ok');
    expect(check(absolute(1), 'Reduce it to one.')).toBe('ok');
    expect(check(absolute(1), 'Make it one.')).toBe('ok');
  });

  it('[T04] words whose only task is a check, or that take nothing away or keep the item, change no quantity', () => {
    for (const intent of [REMOVE, absolute(0), absolute(1), relative(-1)]) {
      for (const words of [
        'I want to check whether the coffee was changed to one.',
        'Can you check if one coffee was taken off?',
        'I want none of the coffee removed.',
        'Remove none of the coffee.',
        'Take none of the coffee off.',
      ]) {
        expect(check(intent, words), words).toBe('notARequest');
      }
    }
    // What is said last is what is asked for.
    expect(check(absolute(0), 'Leave the coffee, remove it.')).toBe('ok');
  });
});

describe('[T04] when a question back asks for the count', () => {
  it('[T04] a change of quantity with no count asks for the count', () => {
    expect(wantsCount(readWords('Take some of the coffee off.'))).toBe(true);
    expect(wantsCount(readWords('Change the bread.'))).toBe(true);
    expect(wantsCount(readWords('Make it a little less.'))).toBe(true);
  });

  it('[T04] a count, a question, a price or no change of quantity asks which item instead', () => {
    expect(wantsCount(readWords('Make it one.'))).toBe(false);
    expect(wantsCount(readWords('How many more are there?'))).toBe(false);
    expect(wantsCount(readWords('Make the bread cheaper.'))).toBe(false);
    expect(wantsCount(readWords('Remove it.'))).toBe(false);
  });
});
