import { describe, expect, it } from 'vitest';

import { REDACTION_MARKER } from '../../../ai/index.js';
import type { SpokenItem } from '../../../services/facade.js';
import { itemIdOf } from './items.js';
import {
  affirms,
  allowsRelative,
  askedCounts,
  asksOnlyForReview,
  asksToKeep,
  asksToRemove,
  bestItems,
  changeDirection,
  countsIn,
  declines,
  distinctCounts,
  everyCountIn,
  hasAction,
  hasCount,
  hasRelativeCue,
  hasTaskWords,
  isQuestionOnly,
  itemWords,
  lineCountsIn,
  mayBeRelative,
  negatesAmount,
  negatesEveryAction,
  nounsOf,
  ordinalChoice,
  readWords,
  reviewSubjectOf,
  saysBoth,
  speaksOfRemoval,
  statesTarget,
  stem,
  takesNothingAway,
  tasksIn,
  tellsOfChange,
  tokenize,
} from './words.js';

/*
 * The application's own reading of the caller's words: questions, tasks, counts and the items
 * named. Each check can only turn a proposed action into a question or a refusal.
 */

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

const CATALOG = [
  item('COF-I', 'Instant coffee', 'packet', 'packets'),
  item('RIC', 'Rice', 'bag', 'bags'),
  item('BRD', 'Bread', 'loaf', 'loaves'),
  item('TEA', 'Tea', 'box', 'boxes'),
  item('COF-F', 'Filter coffee', 'packet', 'packets'),
];
const WORDS = CATALOG.map(itemWords);
const NOUNS = nounsOf(WORDS);
const id = (sku: string): string => itemIdOf({ sku, variant: 'std' });
const named = (text: string): string[] => bestItems(WORDS, readWords(text).stems);
/** The words as the resolver reads them: with the nouns of the catalog. */
const said = (text: string): ReturnType<typeof readWords> => readWords(text, NOUNS);

describe('[T04] questions', () => {
  it('[T04] a sentence that opens with a question word only asks', () => {
    for (const text of [
      'Why two?',
      'How many coffees?',
      'Is there only one instant coffee?',
      'What is the total',
      'Um, how much is the bread?',
      'Tell me the total.',
      'Could you tell me the price of rice?',
      'Which one is cheaper? Why?',
    ]) {
      expect(isQuestionOnly(readWords(text))).toBe(true);
    }
  });

  it('[T04] a request phrased as a question does not only ask', () => {
    for (const text of [
      'Can they check the bread price?',
      'Could you remove the bread?',
      'Is it possible to remove the bread?',
      'Any chance you could remove the bread?',
      'Remove the bread?',
      'How much is it? Remove it.',
      'Two coffees',
      'Okay.',
      '',
    ]) {
      expect(isQuestionOnly(readWords(text))).toBe(false);
    }
  });

  it('[T04] a sentence with a question mark that does not open as a request only asks', () => {
    for (const text of [
      'Any discount on the rice?',
      'Any discounts?',
      'Anything scanned twice?',
      'Two coffees?',
      'The bread?',
      'Should I remove the bread?',
      'Um, two coffees?',
    ]) {
      expect(isQuestionOnly(readWords(text))).toBe(true);
    }
  });

  it('[T04] a sentence that opens with a modal only asks, unless a person and a task verb follow', () => {
    for (const text of [
      'Could they have removed the bread by mistake?',
      'Could they have removed the bread by mistake.',
      'Would it be cheaper to remove the bread?',
      'Would it be cheaper to remove the bread',
      'Could that be removed?',
      'Can there be two coffees?',
      'So could the bread be removed?',
      'Will it change?',
    ]) {
      expect(isQuestionOnly(readWords(text))).toBe(true);
    }
    for (const text of [
      'Could you remove the bread?',
      'Can I remove the bread?',
      'Can we remove the bread',
      'Can they please check the bread price?',
      'Could the cashier remove the bread?',
      'Could someone check the rice discount?',
      'Would you mind removing the bread?',
      'Would you please remove the bread?',
      'Could you ask them to make it one?',
      'Um, could you remove the bread?',
    ]) {
      expect(isQuestionOnly(readWords(text))).toBe(false);
    }
  });

  it('[T04] a verb that tells of a change done or going on is no task word', () => {
    for (const text of [
      'They removed the bread.',
      'The cashier took the coffee off.',
      'They have removed the bread.',
      'They have already removed the bread.',
      'I wanted to say they removed the bread.',
      'They are removing the bread.',
      'They are now taking the coffee off.',
      "It's taking long.",
    ]) {
      expect(hasTaskWords(said(text))).toBe(false);
    }
    for (const text of [
      'I want the bread removed.',
      'I want it removed.',
      "I'd like the rice taken off.",
      'Have the bread removed.',
      'Would you mind removing the bread?',
      'Removing the bread, please.',
    ]) {
      expect(hasTaskWords(said(text))).toBe(true);
    }
    // Every form still counts when every task is negated.
    expect(negatesEveryAction(readWords("They haven't removed the bread."))).toBe(true);
  });

  it('[T04] words that ask for the item to go', () => {
    for (const text of [
      'Remove the bread.',
      'Delete the bread.',
      'Drop the bread.',
      'Take the bread off.',
      'Take out the bread.',
      'Make it zero.',
      'None.',
      'I want the bread removed.',
    ]) {
      expect(asksToRemove(said(text))).toBe(true);
    }
    for (const text of [
      'Make the coffee two.',
      'Set the rice to one.',
      'Check the bread price.',
      "Don't remove the bread.",
      'They removed the bread.',
      'Take one.',
      'Not zero, one.',
    ]) {
      expect(asksToRemove(said(text))).toBe(false);
    }
  });

  it('[T04] a change needs task words of its own: a task verb or a change by an amount', () => {
    for (const text of [
      'Remove the bread.',
      'Ask them to make it one.',
      'One fewer coffee.',
      'Two more, please.',
      'Take one off.',
      'Can they check the bread price?',
    ]) {
      expect(hasTaskWords(said(text))).toBe(true);
    }
    for (const text of [
      'Two coffees',
      'Two coffees?',
      'The instant one.',
      'Any discounts?',
      'One.',
      "Don't remove the rice.",
      'Cancel that.',
    ]) {
      expect(hasTaskWords(said(text))).toBe(false);
    }
  });
});

describe('[T04] words that tell of a change, ask whether one happened, or ask for one to stop', () => {
  it('[T04] words that tell of a change made or going on carry no task', () => {
    for (const text of [
      'Looks like the bread was removed.',
      'The bread has been removed.',
      'The bread got removed.',
      'I think they removed the bread.',
      'They did take the bread off.',
      'They were going to remove the bread.',
      "The cashier said they'd remove the bread.",
      'Thanks for removing the bread.',
      'They added one more.',
      'The cashier took one off.',
      'Seems like they took one off.',
      'They knocked one coffee off.',
      'They put one coffee back.',
      'The cashier set the coffee to one.',
      'The coffee was set to one.',
      "There's one extra coffee.",
      'They gave me one more coffee.',
      'I noticed they added another coffee.',
    ]) {
      expect(hasTaskWords(said(text)), text).toBe(false);
      expect(allowsRelative(said(text)), text).toBe(false);
      expect(asksToRemove(said(text)), text).toBe(false);
    }
  });

  it('[T04] words that ask whether a change happened carry no task, or only a check', () => {
    for (const text of [
      'I want to confirm the bread was removed.',
      'I need to know if the bread was removed.',
      'Can you confirm that the bread was taken off?',
      'I am wondering if the bread was removed.',
    ]) {
      expect(isQuestionOnly(said(text)), text).toBe(true);
    }
    for (const text of [
      'Please confirm the bread was removed.',
      'Have you removed the bread',
      'Have you set the coffee to one',
      'Did they remove the bread',
      'Make sure the bread is removed.',
      'I wonder whether they removed the bread.',
    ]) {
      expect(hasTaskWords(said(text)), text).toBe(false);
    }
    for (const text of [
      'I want to check whether the coffee was changed to one.',
      'Can you check if the bread was removed?',
      'Could you check whether one coffee was taken off?',
    ]) {
      expect(asksOnlyForReview(said(text)), text).toBe(true);
      expect(asksToRemove(said(text)), text).toBe(false);
      expect(allowsRelative(said(text)), text).toBe(false);
    }
    expect(asksOnlyForReview(said('Check the coffee and make it one.'))).toBe(false);
    expect(asksOnlyForReview(said('Remove the bread.'))).toBe(false);
  });

  it('[T04] words that ask for a change to stop or not to be done carry no task', () => {
    for (const text of [
      'Stop removing the bread.',
      'Cancel removing the bread.',
      'Please stop taking the coffee off.',
      'Stop adding coffee.',
      'Hold off on removing the bread.',
      'Avoid removing the bread.',
      "I don't want one more coffee.",
    ]) {
      expect(hasTaskWords(said(text)), text).toBe(false);
    }
    for (const text of [
      'I want none of the coffee removed.',
      'Remove none of the coffee.',
      'Take none of the coffee off.',
      'I want zero coffees removed.',
    ]) {
      expect(takesNothingAway(said(text)), text).toBe(true);
      expect(asksToRemove(said(text)), text).toBe(false);
    }
    for (const text of [
      'None.',
      'Set the coffee to none.',
      'Make it zero.',
      'Remove it, none left.',
    ]) {
      expect(takesNothingAway(said(text)), text).toBe(false);
      expect(asksToRemove(said(text)), text).toBe(true);
    }
  });

  it('[T04] requests in every form still carry a task', () => {
    for (const text of [
      'I want the rice removed.',
      "I'd like the bread taken off.",
      'Have the bread taken off.',
      'Get it removed.',
      'Remove the bread.',
      'Take one coffee off.',
      'One fewer.',
      'Add one more coffee.',
      'Ask them to make it one.',
      'Could you remove the bread?',
      'Would you mind removing the bread?',
      'Will the cashier remove the bread?',
      'If you could remove the bread, please.',
      'If possible remove the bread.',
      'The bread needs removing.',
      'You remove the bread.',
      'Have the cashier take the bread off.',
      'I want one more coffee.',
      'One more coffee if possible.',
      'Stop watching the coffee and remove the bread.',
    ]) {
      expect(hasTaskWords(said(text)), text).toBe(true);
    }
    // "Stop" and "cancel" are still read as verbs of their own.
    expect(hasAction(said('Stop watching the coffee.'))).toBe(true);
  });

  it('[T04] a verb of a change that does not ask for it now tells of one', () => {
    for (const text of [
      'They removed the instant one.',
      'It was set to one.',
      'Check whether it was removed.',
      'Hold off on removing it.',
      'They made it one.',
    ]) {
      expect(tellsOfChange(said(text)), text).toBe(true);
    }
    for (const text of ['Remove it.', 'The instant one.', 'I want it removed.', 'One.']) {
      expect(tellsOfChange(said(text)), text).toBe(false);
    }
  });

  it('[T04] words that ask for something to stay', () => {
    expect(asksToKeep(said('Keep the instant one.'))).toBe(true);
    expect(asksToKeep(said('Leave the bread.'))).toBe(true);
    expect(asksToKeep(said('Remove the coffee but keep the instant one.'))).toBe(true);
    expect(asksToKeep(said('Remove the bread.'))).toBe(false);
  });
});

describe('[T04] the subject of a review and the amount of a removal', () => {
  it('[T04] the subject of a review: a price, a cost or money, or a discount or an offer', () => {
    expect(reviewSubjectOf(said('Check the bread price.'))).toBe('price');
    expect(reviewSubjectOf(said('How much does the bread cost?'))).toBe('price');
    expect(reviewSubjectOf(said('Make the bread eighty rupees.'))).toBe('price');
    expect(reviewSubjectOf(said('Make the bread ₹80.'))).toBe('price');
    expect(reviewSubjectOf(said('Check the discount on the bread.'))).toBe('discount');
    expect(reviewSubjectOf(said('Is the rice offer on?'))).toBe('discount');
    expect(reviewSubjectOf(said('Make the coffee two.'))).toBeNull();
    expect(reviewSubjectOf(said('Remove the bread.'))).toBeNull();
    expect(reviewSubjectOf(said('Check the price and the discount.'))).toBeNull();
  });

  it('[T04] the counts of a line leave out amounts of money, times and "a" before a noun', () => {
    expect(lineCountsIn(said('Make the bread eighty rupees.'))).toEqual([]);
    expect(lineCountsIn(said('Make the bread ₹80.'))).toEqual([]);
    expect(lineCountsIn(said('Check the price of a packet of tea.'))).toEqual([]);
    expect(lineCountsIn(said('Check the bread price, one moment.'))).toEqual([]);
    expect(lineCountsIn(said('Check the price of two coffees.'))).toEqual([2]);
    expect(lineCountsIn(said('Check the price, not two.'))).toEqual([2]);
    expect(tokenize('₹80').map((token) => token.text)).toEqual(['₹', '80']);
  });

  it('[T04] words of taking away, in any form', () => {
    for (const text of ['Remove the bread.', 'They took it off.', 'Make it zero.', 'None.']) {
      expect(speaksOfRemoval(said(text)), text).toBe(true);
    }
    for (const text of ['Check the bread price.', 'Make the coffee two.', 'Take one.']) {
      expect(speaksOfRemoval(said(text)), text).toBe(false);
    }
  });

  it('[T04] a negation that reaches a count, "both" or "all"', () => {
    for (const text of [
      'Remove the coffee, but not both.',
      'Remove the coffee, not two.',
      'Remove the coffee, not all of it.',
      "Don't remove both.",
    ]) {
      expect(negatesAmount(said(text)), text).toBe(true);
    }
    for (const text of [
      'Remove the coffee.',
      'Remove both coffees.',
      'Remove all the coffee.',
      'Not now, one moment.',
    ]) {
      expect(negatesAmount(said(text)), text).toBe(false);
    }
    expect(saysBoth(said('Remove both coffees.'))).toBe(true);
    expect(saysBoth(said('Remove the coffee.'))).toBe(false);
  });
});

describe('[T04] tasks', () => {
  it('[T04] two task verbs, or a task and a question, in two parts are two tasks', () => {
    expect(tasksIn(readWords('Remove the bread and make the coffee one.'), WORDS)).toEqual([
      id('BRD'),
      id('COF-I'),
      id('COF-F'),
    ]);
    expect(tasksIn(readWords('Take the rice off, then what is the total?'), WORDS)).toEqual([
      id('RIC'),
    ]);
    expect(tasksIn(readWords('Remove it. Change it to two.'), WORDS)).toEqual([]);
    expect(tasksIn(readWords('Remove the bread and tell me the total.'), WORDS)).toEqual([
      id('BRD'),
    ]);
    expect(tasksIn(readWords('Remove the rice, then could you tell me the total?'), WORDS)).toEqual(
      [id('RIC')],
    );
    expect(tasksIn(readWords('Watch the rice. Also tell me the total.'), WORDS)).toEqual([
      id('RIC'),
    ]);
  });

  it('[T04] two parts naming different items are two tasks', () => {
    expect(tasksIn(readWords('Remove the bread and the tea.'), WORDS)).toEqual([
      id('BRD'),
      id('TEA'),
    ]);
    expect(tasksIn(readWords('How much are the coffee and the rice?'), WORDS)).toEqual([
      id('COF-I'),
      id('COF-F'),
      id('RIC'),
    ]);
  });

  it('[T04] a comma splits two tasks, and a price and a discount are two reviews', () => {
    expect(tasksIn(readWords('Remove the bread, make the coffee one.'), WORDS)).toEqual([
      id('BRD'),
      id('COF-I'),
      id('COF-F'),
    ]);
    expect(tasksIn(readWords('Check the bread price and discount.'), WORDS)).toEqual([id('BRD')]);
    expect(tasksIn(readWords('Check the price and the discount of the bread.'), WORDS)).toEqual([
      id('BRD'),
    ]);
    for (const text of [
      'Okay, remove the bread.',
      'Remove the coffee, the instant one.',
      'No, remove the bread, not the rice.',
      'Check the bread price, please.',
    ]) {
      expect(tasksIn(readWords(text), WORDS)).toBeNull();
    }
  });

  it('[T04] one task stays one task', () => {
    for (const text of [
      'Remove the bread.',
      'Remove the instant one, please.',
      'Remove the bread and butter.',
      'Remove the rice and not the tea.',
      'Turn on repeat alerts and turn off discount alerts.',
      'Watch the coffee and tell me when it changes.',
      'Watch the rice and let me know if it goes up.',
      'Follow the tea and tell me as soon as it changes.',
      'Okay and remove the bread.',
    ]) {
      expect(tasksIn(readWords(text), WORDS)).toBeNull();
    }
  });

  it('[F04] a negated task verb asks for nothing to be done', () => {
    expect(negatesEveryAction(readWords("Don't remove the rice."))).toBe(true);
    expect(negatesEveryAction(readWords('Please do not remove the rice.'))).toBe(true);
    expect(negatesEveryAction(readWords("Don't remove the rice, remove the bread."))).toBe(false);
    expect(negatesEveryAction(readWords('Remove the rice.'))).toBe(false);
    expect(negatesEveryAction(readWords('The rice.'))).toBe(false);
    expect(hasAction(readWords("Don't remove the rice."))).toBe(false);
    expect(hasAction(readWords('Take it off.'))).toBe(true);
  });

  it('[F04] a negation reaches a task verb anywhere in its clause', () => {
    for (const text of [
      "I don't want the rice removed.",
      'No need to remove the rice.',
      "Don't take off the rice.",
      'I do not want the rice taken off.',
      'Never remove the bread.',
    ]) {
      expect(negatesEveryAction(readWords(text))).toBe(true);
    }
    // A clause ends at a mark or a join, so a negation in one clause leaves the next one alone.
    expect(negatesEveryAction(readWords('I want the rice removed, not the bread.'))).toBe(false);
    expect(negatesEveryAction(readWords('Remove the rice and not the tea.'))).toBe(false);
  });
});

describe('[T04] items named', () => {
  it('[T04] name words count more than unit words, plurals and possessives included', () => {
    expect(named('Remove the bread.')).toEqual([id('BRD')]);
    expect(named('Two loaves please.')).toEqual([id('BRD')]);
    expect(named("The coffee's price.")).toEqual([id('COF-I'), id('COF-F')]);
    expect(named('A packet of tea.')).toEqual([id('TEA')]);
    expect(named('The instant one.')).toEqual([id('COF-I')]);
    expect(named('Make it two.')).toEqual([]);
  });

  it('[T04] items after "not", "except" or "without" are left out', () => {
    expect(named('Not the rice, the bread.')).toEqual([id('BRD')]);
    expect(named('What is the total without the bread?')).toEqual([]);
    expect(named('Everything except the tea.')).toEqual([]);
  });

  it('[T15] text the redaction removed is a break in the words', () => {
    expect(tokenize(`four ${REDACTION_MARKER} remove`).map((token) => token.text)).toEqual([
      'four',
      ',',
      'remove',
    ]);
  });

  it('[F04] plurals become singulars', () => {
    expect(stem('coffees')).toBe('coffee');
    expect(stem('boxes')).toBe('box');
    expect(stem('teas')).toBe('tea');
    expect(stem("coffee's")).toBe('coffee');
    expect(stem('glass')).toBe('glass');
  });
});

describe('[T04] counts and choices', () => {
  it('[T04] a count is a number or a word for one, never a size', () => {
    expect(hasCount(readWords('Make it 2.'))).toBe(true);
    expect(hasCount(readWords('Two more.'))).toBe(true);
    expect(hasCount(said('Take a packet off.'))).toBe(true);
    expect(hasCount(readWords('The 200 g coffee.'))).toBe(false);
    expect(hasCount(readWords('Fewer coffees.'))).toBe(false);
  });

  it('[T04] "one" that stands for an item is not a count', () => {
    for (const text of [
      'The 200 g one.',
      'The instant one.',
      'That one.',
      'The second one.',
      'Remove the instant one.',
    ]) {
      expect(countsIn(said(text))).toEqual([]);
    }
    expect(countsIn(said('Make it one.'))).toEqual([1]);
    expect(countsIn(said('Make the coffee one.'))).toEqual([1]);
    expect(countsIn(said('One fewer coffee.'))).toEqual([1]);
    expect(countsIn(said('Remove one coffee.'))).toEqual([1]);
    expect(countsIn(said('Change it to one.'))).toEqual([1]);
  });

  it('[T04] compound numbers are one count, in digits or words', () => {
    expect(countsIn(said('Add ninety-eight more coffees.'))).toEqual([98]);
    expect(countsIn(said('Make it a hundred and fifty coffees.'))).toEqual([150]);
    expect(countsIn(said('Make it one hundred fifty.'))).toEqual([150]);
    expect(countsIn(said('Make it twenty one.'))).toEqual([21]);
    expect(countsIn(said('Set it to 12.'))).toEqual([12]);
    // Number words that cannot make one number are separate counts.
    expect(countsIn(said('Four eight two.'))).toEqual([4, 8, 2]);
    expect(countsIn(said('Hold on a second.'))).toEqual([]);
  });

  it('[T04] a count a negation reaches, or a time, is no count', () => {
    expect(countsIn(said('Make the coffee one, not two.'))).toEqual([1]);
    expect(countsIn(said('Not two but one.'))).toEqual([1]);
    expect(countsIn(said("I didn't ask for two, just one."))).toEqual([1]);
    // "No" corrects rather than excludes: both counts stay, and neither is chosen.
    expect(countsIn(said('Two, no, three.'))).toEqual([2, 3]);
    for (const text of [
      'One moment.',
      'One second.',
      'Hold on one sec.',
      'Give me one more minute.',
      'Two minutes, please.',
    ]) {
      expect(countsIn(said(text))).toEqual([]);
    }
  });

  it('[T04] the counts asked for: the one count said, or the one fixed as the target with "to"', () => {
    expect(askedCounts(said('Make it one.'))).toEqual([1]);
    expect(askedCounts(said('Make it two, two packets.'))).toEqual([2]);
    expect(askedCounts(said('Change it from three to one.'))).toEqual([1]);
    expect(askedCounts(said('Make it one or two.'))).toEqual([1, 2]);
    expect(askedCounts(said('Make it two to three.'))).toEqual([2, 3]);
    expect(askedCounts(said('Take one off, I have two.'))).toEqual([1, 2]);
    expect(askedCounts(said('One moment.'))).toEqual([]);
    expect(distinctCounts(said('Change it from three to one.'))).toEqual([3, 1]);
    expect(statesTarget(said('Change it from three to one.'))).toBe(true);
  });

  it('[T04] a count after "to" fixes the target only when every other count is the "from" count of the same range', () => {
    expect(askedCounts(said('Change it from two to one.'))).toEqual([1]);
    expect(askedCounts(said('Change it to one from three.'))).toEqual([1]);
    expect(askedCounts(said('Reduce it to one, one packet.'))).toEqual([1]);
    expect(askedCounts(said('Change it to one, no, two.'))).toEqual([1, 2]);
    expect(askedCounts(said('Change it to one or two.'))).toEqual([1, 2]);
    expect(askedCounts(said('Change it to one, I mean two.'))).toEqual([1, 2]);
    expect(askedCounts(said('Change it to one and then to two.'))).toEqual([1, 2]);
    expect(askedCounts(said('Change it from three to one, no, two.'))).toEqual([3, 1, 2]);
  });

  it('[T04] a check that can only refuse reads every number and every form of a verb', () => {
    expect(everyCountIn(said('Make the coffee one, not two.'))).toEqual([1, 2]);
    expect(everyCountIn(said('One moment.'))).toEqual([1]);
    // "They're taking one" asks for no change by an amount, but its count is never one to keep.
    expect(allowsRelative(said("They're taking one."))).toBe(false);
    expect(mayBeRelative(said("They're taking one."))).toBe(true);
    expect(mayBeRelative(said('Remove one.'))).toBe(true);
    expect(mayBeRelative(said('Keep one.'))).toBe(false);
  });

  it('[T04] a change by an amount, its way, and a target said with "to"', () => {
    expect(hasRelativeCue(said('One fewer coffee.'))).toBe(true);
    expect(hasRelativeCue(said('Take one coffee off.'))).toBe(true);
    expect(hasRelativeCue(said('Add two.'))).toBe(true);
    expect(hasRelativeCue(said('Take the coffee off.'))).toBe(false);
    expect(hasRelativeCue(said('Remove one coffee.'))).toBe(false);
    expect(hasRelativeCue(said('Reduce the coffee to one.'))).toBe(false);
    expect(hasRelativeCue(said('Take it down to one.'))).toBe(false);
    expect(allowsRelative(said('Remove one coffee.'))).toBe(true);
    expect(allowsRelative(said('Drop the coffee to one.'))).toBe(false);
    expect(allowsRelative(said('Make it one.'))).toBe(false);
    expect(statesTarget(said('Change it to one.'))).toBe(true);
    expect(statesTarget(said('Add one to the coffee.'))).toBe(false);
    expect(changeDirection(said('One fewer coffee.'))).toBe('down');
    expect(changeDirection(said('Take one coffee off.'))).toBe('down');
    expect(changeDirection(said('Remove one coffee.'))).toBe('down');
    expect(changeDirection(said('Add another one.'))).toBe('up');
    expect(changeDirection(said('Take one coffee.'))).toBeNull();
    expect(changeDirection(said('Take one more off.'))).toBeNull();
  });

  it('[T04] an answer may choose an offered item by order', () => {
    expect(ordinalChoice(readWords('The second one.'), 2)).toBe(1);
    expect(ordinalChoice(readWords('The last one.'), 3)).toBe(2);
    expect(ordinalChoice(readWords('Second one.'), 2)).toBe(1);
    expect(ordinalChoice(said('The first coffee.'), 2)).toBe(0);
    expect(ordinalChoice(readWords('The third one.'), 2)).toBeUndefined();
    expect(ordinalChoice(readWords('The first, no, the second.'), 2)).toBeUndefined();
    expect(ordinalChoice(readWords('That one.'), 2)).toBeUndefined();
  });

  it('[T04] an ordinal chooses only in a choosing phrase', () => {
    for (const text of ['Hold on a second.', 'Wait a second.', 'At last.', 'First of all, hmm.']) {
      expect(ordinalChoice(said(text), 2)).toBeUndefined();
    }
  });

  it('[T04] answers that decline, and answers that say yes', () => {
    for (const text of [
      'No.',
      'Nope.',
      'Never mind.',
      'Cancel.',
      'Forget it.',
      'Stop.',
      'No, the instant one.',
    ]) {
      expect(declines(readWords(text))).toBe(true);
      expect(affirms(readWords(text))).toBe(false);
    }
    for (const text of ['Yes.', 'Yeah, that one.', "That's right.", 'Correct.']) {
      expect(affirms(readWords(text))).toBe(true);
      expect(declines(readWords(text))).toBe(false);
    }
    for (const text of [
      'Hmm.',
      'The second one.',
      'One.',
      "That's not right.",
      'Not that one.',
      'Not exactly.',
      "I don't think so, sure.",
    ]) {
      expect(affirms(readWords(text))).toBe(false);
    }
  });
});
