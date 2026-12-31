import { describe, expect, it } from 'vitest';

import {
  BREAD,
  COFFEE,
  RICE,
  TEA,
  askingAbout,
  changeFrom,
  changesFrom,
  checkEveryHarness,
  harness,
  otherwiseOf,
  removal,
  setTo,
  type Change,
  type Subject,
} from './test-support.js';

/*
 * What makes a sentence a request, and what makes it a question, a report or a remark: its first
 * word, a verb in "-ing", "'s" after an item's name, a lead-in, who does something, a question mark.
 * Words that ask for nothing are said with every change a reply can propose for every item on the
 * bill, and none comes out. Requests are said with the change they ask for, which comes out.
 */

checkEveryHarness();

const each = (all: readonly string[]) => all.map((words) => [words] as const);

const asksNothing = (what: string, all: readonly string[]): void => {
  describe(`[F04] ${what}`, () => {
    it.each(each(all))('[F04] "%s" never becomes a change', async (words) => {
      expect(await changesFrom(words)).toEqual([]);
    });
  });
};

type Request = readonly [words: string, item: Subject, change: Change];
const ask = (item: Subject, change: Change, ...all: readonly string[]): readonly Request[] =>
  all.map((words) => [words, item, change]);

const isReadBack = (what: string, all: readonly Request[]): void => {
  describe(`[F04] ${what}`, () => {
    it.each(all)('[F04] "%s" is read back as it was meant', async (words, item, change) => {
      expect(await changeFrom(words, item, change)).toBe(`${item.label}: ${String(change)}`);
    });
  });
};

asksNothing('a word that is no verb of asking, or a verb of someone else, asks for nothing', [
  'Brown bread?',
  'Basmati rice?',
  'Green tea?',
  'Brown bread.',
  'Something wrong with the rice?',
  'Everything okay with the tea?',
  'Still two coffees?',
  'Still two coffees.',
  'Careful with the bread.',
  'Lovely fresh bread.',
  'Happy with the tea.',
  'Hold the tea for a minute.',
  "Mind the tea, it's hot.",
  'Smell the bread.',
  'Poor tea.',
  'Children eat the bread every day.',
  'Grandma drinks the tea in the morning.',
  'Father takes his tea strong.',
  'Rahul drinks the tea.',
  'Kids love the bread.',
  'Such a lovely bread.',
  'Regarding the tea.',
]);

asksNothing('a question mark is no request, but for the polite forms', [
  'Remove the bread?',
  'Take the tea off?',
  'You take the tea off already?',
  'Cashier taking the bread off now?',
  'Remove the bread and the tea?',
  'Make the coffee one?',
  'Just one coffee?',
]);

asksNothing('a check of what someone did asks whether it was done', [
  'Can you check they took the tea off?',
  'Please check the cashier removed the bread.',
  'Check the tea went back.',
  'Check that the bread is off the bill.',
  'Can they check she took the rice off?',
  'Make sure they took the tea off.',
  'Can you check the bread has been removed?',
]);

asksNothing('what is said of removing something is no request for it', [
  'Removing the bread was a mistake.',
  'Removing the tea would bring it to how much?',
  'Returning the bread, how does that work here?',
  'Taking the tea off is not what I asked.',
  'Dropping the bread makes it cheaper.',
]);

asksNothing('what the caller does with the goods is no request', [
  "I'm putting the bread in my bag.",
  "I'm showing the tea to the lady.",
  "I'm checking the tea.",
  "I'll put the bread in my bag.",
  "I'm going to put the tea in my bag.",
  "I'm eating the bread.",
  "I'm keeping the bread.",
  'I walk back home with the tea.',
  'I always return the empty tea box.',
  'I nearly returned the tea.',
]);

asksNothing('"\'s" after the name of an item says what it is', [
  "So the bread's off the bill now.",
  "The tea's one sixty.",
  "The bread's gone.",
  "The coffee's two.",
  "The tea's been taken off.",
]);

asksNothing('a lead-in asks for nothing, and lends nothing to what is told after it', [
  'Trust me, the bread is right.',
  'Believe me, I paid for the bread already.',
  "Bear with me, I'm checking the tea.",
  'Take your time, the bread is fine.',
  'Mark my words, the tea is stale.',
]);

asksNothing('what someone at the till said is a report, with a mark and without one', [
  'The cashier said, remove the bread.',
  'The cashier said remove the bread.',
  'The lady told me, take the tea off.',
  'He says, take the bread off.',
  'The cashier said, remove the bread and the tea.',
]);

asksNothing('what lies at the till is no goods', [
  "I'm returning the trolley.",
  'Return the trolley.',
  'Take my card.',
  'Give me my change.',
  'Keep the change.',
  "I don't need a bag.",
  'I want my receipt.',
  "I'll leave the queue.",
]);

asksNothing('words of the whole bag change no single item', [
  'Everything in the bag, from the top, please.',
  'The whole bag, please.',
]);

describe('[F04] words that speak of the trolley stay so after an item was spoken of', () => {
  it.each(each(["I'm returning the trolley.", 'Take my card.', 'Remove everything.']))(
    '[F04] "%s" changes no item',
    async (words) => {
      const afterTheBread = async () => {
        const h = harness({ answer: askingAbout('Bread', 'linePrice') });
        await h.say('How much is the bread?');
        return h;
      };
      expect(await changesFrom(words, afterTheBread)).toEqual([]);
    },
  );
});

describe("[T04] a price after an item's name is never a count", () => {
  it('[T04] "The tea\'s one sixty." is no request for sixty, one or a hundred and sixty', async () => {
    for (const words of ["The tea's one sixty.", "the tea's one sixty", 'The tea is one sixty.']) {
      for (const quantity of [1, 60, 99]) {
        const h = harness({ answer: setTo('Tea', quantity) });
        expect(otherwiseOf(await h.say(words)), words).toBe('notARequest');
      }
    }
  });
});

describe('[F04] a request before a report keeps to its own item', () => {
  it.each(
    each([
      'Remove the tea. Lovely fresh bread.',
      'Lovely fresh bread. Remove the tea.',
      'Careful with the bread. Remove the tea.',
      'Remove the tea. The bread is right.',
      'Watch the bread. Remove the tea.',
      'The bread. Remove the tea.',
    ]),
  )('[F04] "%s" removes no bread', async (words) => {
    const h = harness({ answer: removal('Bread') });
    expect((await h.say(words)).kind).not.toBe('change');
    expect(await changeFrom(words, TEA, 0)).toBe('Tea: 0');
  });
});

isReadBack('a verb that no list holds asks when its object follows it', [
  ...ask(BREAD, 0, 'Ditch the bread.', 'Yeet the bread.', 'Yeet the bread off my bill.'),
  ...ask(BREAD, 0, 'yeet that bread please', 'Nuke the brown bread.', 'Please yeet the bread.'),
  ...ask(TEA, 0, 'Bin the tea.', 'Axe the tea.', 'Quickly remove the tea.'),
  ...ask(BREAD, 0, 'Bread off please.', "yeet the bread it's stale"),
  ...ask(COFFEE, 1, 'Yeet one coffee.'),
]);

isReadBack('what the caller says they are giving back asks for it to go', [
  ...ask(
    BREAD,
    0,
    "I'm putting the bread back.",
    "I'm returning the bread.",
    'Returning the bread.',
  ),
  ...ask(BREAD, 0, "I'll put the bread back.", 'Removing the bread please.'),
  ...ask(TEA, 0, "I'm giving the tea back.", "I'm sending back the tea.", "I'll leave the tea."),
  ...ask(COFFEE, 1, "I'm only taking one coffee."),
]);

isReadBack('someone at the till who is spoken to, or asked politely', [
  ...ask(BREAD, 0, 'Cashier, take the bread off.', 'cashier take the bread off'),
  ...ask(TEA, 0, 'You can take the tea off.', 'Take the tea off, would you?'),
  ...ask(TEA, 0, 'Remove the tea, please?', 'Can you take the tea off?'),
  ...ask(TEA, 0, 'Could you, um, take the tea off?', 'Is it possible to take the tea off?'),
  ...ask(TEA, 'price', 'Check the price of the tea.', 'Could they check the price of the tea?'),
]);

isReadBack("an item that has to go, or that is not the caller's", [
  ...ask(BREAD, 0, "The bread's got to go.", 'The bread has to go.'),
  ...ask(TEA, 0, "The tea's too dear, take it off.", "Tea's not mine.", 'The tea is not ours.'),
  ...ask(RICE, 0, "The rice's not needed."),
]);
