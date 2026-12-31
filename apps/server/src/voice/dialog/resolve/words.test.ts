import { describe, expect, it } from 'vitest';

import { REDACTION_MARKER } from '../../../ai/index.js';
import type { SpokenItem } from '../../../services/facade.js';
import { itemIdOf } from './items.js';
import {
  affirms,
  bestItems,
  countsIn,
  declines,
  hasTaskWords,
  isQuestionOnly,
  itemWords,
  negatesEveryAction,
  nounsOf,
  ordinalChoice,
  readWords,
  stem,
  tellsOfChange,
  tokenize,
} from './words.js';

/*
 * The application's own reading of the caller's words: questions, words of a task, counts and the
 * items named. Each check can only turn a proposed action into a question or a refusal. What a
 * sentence gives in the end is in the tests that say it to the resolver.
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
    }
  });

  it('[T04] words that ask whether a change happened only ask, or carry no task', () => {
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

  it('[F04] a negated task verb asks for nothing to be done', () => {
    expect(negatesEveryAction(readWords("Don't remove the rice."))).toBe(true);
    expect(negatesEveryAction(readWords('Please do not remove the rice.'))).toBe(true);
    expect(negatesEveryAction(readWords("Don't remove the rice, remove the bread."))).toBe(false);
    expect(negatesEveryAction(readWords('Remove the rice.'))).toBe(false);
    expect(negatesEveryAction(readWords('The rice.'))).toBe(false);
    expect(negatesEveryAction(readWords('Take it off.'))).toBe(false);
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

  it('[T04] the rupee sign is a word of its own', () => {
    expect(tokenize('₹80').map((token) => token.text)).toEqual(['₹', '80']);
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
    expect(countsIn(readWords('Make it 2.'))).toEqual([2]);
    expect(countsIn(readWords('Two more.'))).toEqual([2]);
    expect(countsIn(said('Take a packet off.'))).toEqual([1]);
    expect(countsIn(readWords('The 200 g coffee.'))).toEqual([]);
    expect(countsIn(readWords('Fewer coffees.'))).toEqual([]);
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
