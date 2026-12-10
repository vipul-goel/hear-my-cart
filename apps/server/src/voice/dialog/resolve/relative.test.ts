import type { Intent, Quantity } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { SpokenItem } from '../../../services/facade.js';
import {
  REMOVAL,
  absoluteTarget,
  checkDraftWords,
  proposalForTarget,
  wantsCount,
} from './relative.js';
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

/** The nouns of a small catalog: "coffee", "rice", "bread", "packet", "bag", "loaf". */
const NOUNS = nounsOf(
  [
    item('COF-I', 'Instant coffee', 'packet', 'packets'),
    item('RIC', 'Rice', 'bag', 'bags'),
    item('BRD', 'Bread', 'loaf', 'loaves'),
  ].map(itemWords),
);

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
    checkDraftWords(intent, readWords(words, NOUNS), current);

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

  it('[T04] a relative change from words that speak of no change by an amount is not used', () => {
    expect(check(relative(-1), 'One.')).toBe('unusable');
    expect(check(relative(1), 'Make the coffee one.')).toBe('unusable');
    expect(check(relative(-1), 'Reduce the coffee to one.')).toBe('unusable');
    expect(check(relative(-1), 'Take the second one off.')).toBe('unusable');
  });

  it('[T04] the size of a relative change must be a count the caller said', () => {
    expect(check(relative(-2), 'Take one coffee off.')).toBe('unusable');
    expect(check(relative(-1), 'Take two coffees off.')).toBe('unusable');
    expect(check(relative(-3), 'One fewer coffee.')).toBe('unusable');
    expect(check(relative(2), 'Add another one.')).toBe('unusable');
    expect(check(relative(8), 'Add ninety-eight more coffees.')).toBe('unusable');
    expect(check(relative(90), 'Add ninety-eight more coffees.')).toBe('unusable');
  });

  it('[T04] a relative change must go the way the words say', () => {
    expect(check(relative(1), 'One fewer coffee.')).toBe('unusable');
    expect(check(relative(1), 'Take one coffee off.')).toBe('unusable');
    expect(check(relative(1), 'Remove one coffee.')).toBe('unusable');
    expect(check(relative(-2), 'Two more, please.')).toBe('unusable');
    expect(check(relative(-1), 'Add another one.')).toBe('unusable');
    // Words that say neither way, or both, allow no relative change.
    expect(check(relative(-1), 'Take one coffee.')).toBe('unusable');
    expect(check(relative(-1), 'Take one more off.')).toBe('unusable');
    expect(check(relative(1), 'Take one more off.')).toBe('unusable');
  });

  it('[T04] with words of a change by an amount, only a relative change is used', () => {
    expect(check(absolute(1), 'One fewer coffee.')).toBe('unusable');
    expect(check(absolute(0), 'One fewer instant coffee.')).toBe('unusable');
    expect(check(absolute(4), 'Two more, please.')).toBe('unusable');
    expect(check(absolute(0), 'Take two coffees off.')).toBe('unusable');
    expect(check(absolute(1), 'Take one coffee off.')).toBe('unusable');
    expect(check(REMOVE, 'Take one coffee off.', 1)).toBe('unusable');
    expect(check(REMOVE, 'One fewer coffee.', 1)).toBe('unusable');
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
    expect(check(absolute(0), 'Change the coffee.')).toBe('unusable');
  });

  it('[T04] a removal is used only when the words ask for the item to go', () => {
    for (const intent of [REMOVE, absolute(0)]) {
      expect(check(intent, 'Make the coffee two.', 2)).toBe('unusable');
      expect(check(intent, 'Set the rice to one.', 1)).toBe('unusable');
      expect(check(intent, 'Make the coffee one.')).toBe('unusable');
      expect(check(intent, 'Change the coffee.')).toBe('unusable');
      expect(check(intent, "Don't remove the coffee, make it one.")).toBe('unusable');
      expect(check(intent, 'They removed the coffee.')).toBe('unusable');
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

  it('[T04] with more than one count, only a target fixed with "to" is used', () => {
    expect(check(absolute(1), 'Make the coffee one, not two.', 3)).toBe('ok');
    expect(check(absolute(2), 'Make the coffee one, not two.', 3)).toBe('unusable');
    expect(check(absolute(1), 'Change it from three to one.', 3)).toBe('ok');
    expect(check(absolute(3), 'Change it from three to one.', 3)).toBe('unusable');
    for (const quantity of [1, 2, 3]) {
      expect(check(absolute(quantity), 'Make it one or two.', 3)).toBe('howManyRemain');
      expect(check(absolute(quantity), 'Make it two to three.', 3)).toBe('howManyRemain');
    }
    // A relative change needs the one count the words say.
    expect(check(relative(-1), 'Take one coffee off, I have two.')).toBe('unusable');
    expect(check(relative(-2), 'Take one coffee off, I have two.')).toBe('unusable');
    expect(check(relative(-1), "Take one off, don't take two.")).toBe('ok');
    expect(check(relative(-2), "Take one off, don't take two.")).toBe('unusable');
    // A removal needs every number said to be the whole quantity, even one a negation reaches.
    expect(check(REMOVE, 'Remove two coffees, I mean one.', 2)).toBe('unusable');
    expect(check(REMOVE, 'Remove the coffee, not two.', 3)).toBe('unusable');
  });

  it('[T04] an absolute quantity must be a count the caller said', () => {
    expect(check(absolute(2), 'Make the coffee one.')).toBe('unusable');
    expect(check(absolute(0), 'Make the coffee one.')).toBe('unusable');
    expect(check(absolute(3), 'Set the rice to 2.')).toBe('unusable');
    expect(check(absolute(1), 'Reduce the coffee to one.')).toBe('ok');
    expect(check(absolute(1), 'Take it down to one.')).toBe('ok');
    expect(check(absolute(2), 'Reduce the coffee to one.')).toBe('unusable');
  });

  it('[T04] compound numbers are one count', () => {
    expect(check(absolute(150), 'Make it a hundred and fifty coffees.')).toBe('ok');
    for (const part of [1, 50, 100, 15]) {
      expect(check(absolute(part), 'Make it a hundred and fifty coffees.')).toBe('unusable');
    }
    expect(check(absolute(21), 'Make it twenty-one.')).toBe('ok');
    expect(check(absolute(1), 'Make it twenty-one.')).toBe('unusable');
    expect(check(absolute(20), 'Make it twenty-one.')).toBe('unusable');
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

  it('[T04] a removal said with a count other than the whole quantity is unusable', () => {
    expect(check(REMOVE, 'Remove one coffee.', 2)).toBe('unusable');
    expect(check(REMOVE, 'Remove one coffee.', 1)).toBe('ok');
    expect(check(REMOVE, 'Remove two coffees.', 2)).toBe('ok');
    expect(check(REMOVE, 'Remove two coffees.', 3)).toBe('unusable');
    expect(check(absolute(0), 'Remove one coffee.', 2)).toBe('unusable');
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
    expect(check(discount, 'Check the discount on the bread.')).toBe('ok');
    expect(check(discount, 'Ask them to check the rice offer.')).toBe('ok');
    for (const words of [
      'Make the coffee two.',
      'Remove the bread.',
      'Take one coffee off.',
      'Check the discount on the bread.',
      'Check the price of two coffees.',
      'Remove the bread, the price is wrong.',
      'Make the bread ten rupees less.',
      'Check the price and the discount.',
    ]) {
      expect(check(REVIEW, words), words).toBe('unusable');
    }
    for (const words of [
      'Remove the bread.',
      'Check the bread price.',
      'Make the coffee one.',
      'Remove the discount on the rice.',
    ]) {
      expect(check(discount, words), words).toBe('unusable');
    }
  });

  it('[F04] words about a price, a discount or an offer never give a removal', () => {
    for (const intent of [REMOVE, absolute(0)]) {
      for (const words of [
        'Remove the discount on the rice.',
        'Remove the offer on the rice.',
        "Remove the bread, it's too expensive.",
        'Take the bread off, the price is wrong.',
      ]) {
        expect(check(intent, words), words).toBe('price');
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
        expect(check(intent, words, 2), words).toBe('unusable');
      }
      // "Both" of one line is two.
      expect(check(intent, 'Remove both coffees.', 2)).toBe('ok');
      expect(check(intent, 'Remove both coffees.', 3)).toBe('unusable');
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
        expect(check(intent, words), words).toBe('unusable');
      }
    }
    expect(check(REMOVE, 'Remove the coffee but keep the instant one.')).toBe('unusable');
    expect(check(absolute(0), 'Leave the coffee, remove it.')).toBe('unusable');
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
