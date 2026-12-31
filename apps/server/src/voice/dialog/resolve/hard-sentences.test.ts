import { describe, expect, it } from 'vitest';

import {
  BREAD,
  COFFEE,
  RICE,
  TEA,
  changeFrom,
  changesFrom,
  checkEveryHarness,
  expectOnly,
  type Change,
  type Subject,
} from './test-support.js';

/*
 * Sentences that lie close to the line between a request and anything else: a subject that is left
 * out, a verb that means two things, a number that counts something other than the item. Each one
 * was chosen because the words next to it are read the other way.
 */

checkEveryHarness();

type Request = readonly [words: string, item: Subject, change: Change];
const ask = (item: Subject, change: Change, ...all: readonly string[]): readonly Request[] =>
  all.map((words) => [words, item, change]);

const REQUESTS: readonly Request[] = [
  // The one who asks is left out.
  ...ask(
    TEA,
    0,
    'must take the tea off',
    'would like to remove the tea',
    'would like the tea off please',
    'gotta drop the tea',
    'got to lose the tea sorry',
    'can take the tea off now',
    'will not need the tea',
    'looking to return the tea',
    'wanting to give the tea back',
    'have to leave the tea this time',
  ),
  ...ask(COFFEE, 1, 'should be one coffee not two', 'should only be one coffee'),
  ...ask(COFFEE, 1, 'will take only one coffee', 'would prefer one coffee'),
  // Politeness around a verb.
  ...ask(
    BREAD,
    0,
    'feel free to remove the bread',
    'take the bread off is that okay',
    'take the bread off, is that possible?',
    'take the bread off if that is not a problem',
    "i'd appreciate it if you took the bread off",
    'i would be happy if somebody removed the bread',
    'can you be a dear and drop the bread',
    'change of plan take the bread off',
    'my bad take the bread off',
    'yeet the bread my wife bought some',
    'any chance to return the bread',
    'be so kind and take the bread off',
  ),
  // The reason is the longer part.
  ...ask(
    RICE,
    0,
    'the rice was not supposed to be on there',
    'i doubt i will need the rice',
    "that's my neighbour's rice not mine take it off",
    'i came for bread only so the rice must go',
    'the rice is too heavy for an old lady like me please take it away',
    'my doctor says no rice so take that off would you',
    "i've no room for the rice so it'll have to go",
    'nobody at home eats rice so please take it off the bill',
    'what i do not need is the rice',
    'the one i want gone is the rice',
    'i changed my mind on the rice please remove it',
  ),
  // Numbers.
  ...ask(BREAD, 6, 'half a dozen breads please', 'make the bread half a dozen'),
  ...ask(BREAD, 12, 'a dozen loaves of bread please', 'twelve breads for the party please'),
  ...ask(BREAD, 24, 'two dozen breads please'),
  ...ask(COFFEE, 3, 'one more coffee for my sister'),
  ...ask(COFFEE, 1, 'i have only got one coffee here so please correct it to one'),
  ...ask(TEA, 2, 'we drink a lot so give me two teas'),
  ...ask(RICE, 2, 'two bags of rice for me please'),
  // A check, asked in passing.
  ...ask(
    TEA,
    'price',
    'the tea is meant to be sixty please check the price',
    'double check the tea price for me love',
    'have somebody check the price of the tea',
    "i'm not sure the tea price is right can you ask them to check",
  ),
  ...ask(
    RICE,
    'discount',
    'the poster says money off the rice please apply it',
    'my rice should have the offer on it',
  ),
];

/** A wish, a correction on the way, a list, and words of two languages. */
const WISHES_AND_CORRECTIONS: readonly Request[] = [
  ...ask(
    RICE,
    0,
    'it would be nice to lose the rice',
    'i wish they would take the rice off',
    'i think we had better return the rice',
    'i am afraid the rice will have to go back',
    'rice hata do please mujhe nahi chahiye',
    'the rice ko wapas kar do',
    'remove the tea no no the rice',
    'not the tea the rice take that off',
    'take away the rice for some reason they gave me the wrong one',
  ),
  ...ask(
    TEA,
    0,
    'the tea will need to come off',
    'i wish you would take the tea off',
    'the tea i want gone',
    'the tea i would like removed',
    'tea is the one thing i want off',
    'take off the bread sorry i mean the tea',
    'tea wala hata dijiye',
    'do me a favour and take the tea off',
    'remove that little box of tea',
  ),
  ...ask(
    BREAD,
    0,
    'cancel the bread from my order',
    'the bread has mould on it so i would like to return it',
    'bread please remove thanks',
    'my bread is squashed swap it or take it off',
    'you can keep that bread i do not want it',
    'bread nahi chahiye',
    'no bread for us today thanks',
  ),
  ...ask(COFFEE, 0, 'take one coffee off no sorry take both off', 'the coffees both of them off'),
  ...ask(
    COFFEE,
    1,
    'only one coffee is what i wanted',
    'at most one coffee',
    'coffee ek kam kar do',
    'one coffee i will take and the other one goes back',
    'two coffees is one too many',
  ),
  ...ask(COFFEE, 3, 'one coffee no wait make that three coffees', 'three coffees i want not two'),
  ...ask(BREAD, 3, 'make the bread two no sorry make it three'),
  ...ask(BREAD, 2, 'my son ate half of the bread already so give me another bread'),
  ...ask(
    RICE,
    'price',
    'i would like them to go through the rice price again',
    'could you find out if the price of the rice is right',
    'the rice rate is wrong check karo',
  ),
  ...ask(TEA, 'price', 'have them look up the tea price', 'the tea price check it please'),
  ...ask(
    TEA,
    'discount',
    'the tea is supposed to be half price please apply it',
    'tea pe offer laga do',
    'put the two for one on the tea please',
  ),
];

describe('[F04] a request in words that lie close to something else is read back', () => {
  it.each([...REQUESTS, ...WISHES_AND_CORRECTIONS])('[F04] "%s"', async (words, item, change) => {
    // "Half price" speaks of the price as well as of an offer.
    await expectOnly(words, item, change, words.includes('half price'));
  });
});

it('[F04] words that ask for something of two items may give either, and nothing else', async () => {
  const both = 'the bread is stale and the tea is old take them off';
  expect(await changesFrom(both)).toEqual(['Bread: 0', 'Tea: 0']);
  const more = 'add one more rice and one more tea';
  expect(await changesFrom(more)).toEqual(['Rice: 2', 'Tea: 2']);
});

it('[F04] one small word leaves a corrected number open, and two of them replace it', async () => {
  expect(await changeFrom('make the coffee three, no, four', COFFEE, 4)).toBe('howMany');
  expect(await changeFrom('make the coffee three, no, four', COFFEE, 3)).toBe('howMany');
  for (const words of ['make the coffee three, no sorry, four', 'three coffees, no wait, four']) {
    expect(await changeFrom(words, COFFEE, 4)).toBe('Instant coffee: 4');
    expect(await changeFrom(words, COFFEE, 3)).toBe('howMany');
  }
});

it('[F04] a number after "so", or said to be all there is, is the one to keep', async () => {
  for (const words of ['one more coffee please so three', 'add a coffee, three in all']) {
    expect(await changeFrom(words, COFFEE, 3)).toBe('Instant coffee: 3');
    expect(await changeFrom(words, COFFEE, 5)).toBe('howMany');
  }
});

it.each(['Order the tea.', 'Try the tea.', 'Bring me the tea.', 'Bread rolls, please.'])(
  '[F04] "%s" asks for something to be had, and never for it to go',
  async (words) => {
    const changes = await changesFrom(words);
    expect(changes.filter((one) => one.endsWith(': 0'))).toEqual([]);
  },
);

it('[F04] coffees that are "put down" may be written down or laid down: the call asks', async () => {
  for (const quantity of [3, 0]) {
    expect(await changeFrom('put three coffees down', COFFEE, quantity)).toBe('howMany');
  }
});

it('[F04] when "it" may be one of two, the call asks how many should remain', async () => {
  const words = 'one coffee is mine the other one is not take it off';
  expect(await changeFrom(words, COFFEE, 1)).toBe('howMany');
  expect(await changeFrom(words, COFFEE, 0)).toBe('howMany');
});

const NO_REQUESTS: readonly string[] = [
  // An earlier request is taken back, or spoken of.
  'cancel the removal of the tea',
  'cancel the bread check',
  'cancel the change to the coffee',
  'drop the request for the bread',
  'forget the thing about the rice',
  'remove the bread was the idea of my son',
  'remove the bread is what i said an hour ago',
  // Two sides of a question.
  'take the bread off or leave it',
  'remove the tea or not',
  'rice off yet',
  'bread gone already',
  'tea off right',
  'you sure the bread is off',
  'can you imagine the tea costs eighty',
  'you take the tea off for people or not',
  'any chance the bread is on offer',
  // What is had at home, and what is missed there.
  'no bread left at home',
  'no tea in the house',
  'fancy a cup of tea',
  'i wish the rice was cheaper',
  'i wish i had taken the other bread',
  'i take my tea with milk',
  // Prices and offers that sound like a number of things.
  'the tea should be sixty',
  'the bread should be forty',
  'buy one get one free on the coffee is it',
  'two for one on the coffee',
  // Where the goods are put.
  'take the tea off the top shelf for me',
  'get the bread out of the bag so i can feel it',
  'drop the tea into my trolley',
  "i'm taking the bread out of the bag",
  'throw the bread in with the rice',
  'two bags for the rice please',
  'can i have a bag for the bread',
  'take the bread to the lady over there',
  'take care of the bread',
  'take care with the tea',
  'leave the rice with my son',
  // Someone else, and another time.
  'they said they would take the bread off',
  'she is meant to take the tea off',
  'they made me take one more tea',
  'he let me keep the bread',
  'they let me take the tea back last time',
  'the shop next door took their bread back',
  'my mother would never return rice',
  'we removed the tea last week as well',
  'when i was young we took the bread back',
  // Change of plan, and other openings that ask for nothing.
  'change of plan the bread stays',
  'my mistake the tea is fine',
  'wait the bread is right',
  'no no the tea is mine',
  'oh good the rice is there',
  "well that's the bread sorted then",
  'so much for the tea',
  'about the bread never mind',
  'nothing wrong with the rice',
  'nothing to change on the coffee',
  'not a word about the bread',
];

/** The whole bag, what is only told or planned, and what was taken back at once. */
const WHOLE_BAG_AND_PLANS: readonly string[] = [
  'cancel my bill',
  'take the whole lot off',
  'clear the whole bill',
  'remove everything',
  'i do not want any of it',
  'take it all off and start again',
  'just take everything out of the bag',
  'i had to put the bread back',
  'must be the bread',
  'can they take it back tomorrow',
  'i take my tea with two sugars',
  'i was going to take the tea off but i changed my mind',
  'i nearly put the rice back',
  'i might take the bread off later',
  'i could always return the tea next week',
  'one day i will take the tea back',
  'take the bread off no wait leave it',
  'remove the tea actually no keep it',
  'take off the rice oh never mind',
  'delete the bread sorry forget it',
  'you have already taken the bread off right',
  'they took the tea off and then they put it back',
  'she cut the bread and put it in the bag',
  'my son picked the tea and put it in the trolley',
  'he scanned the rice and set it down',
  'the man cut the price of the rice and put up a sign',
  'whose idea was it to take the tea off',
  'who told you to remove the bread',
  'when did they take the bread off',
  'how do i take the bread off',
  'what if i take the tea off',
  'what happens to the total without the rice',
  'is it worth taking the tea off',
  'should the bread come off',
  'do people return bread here',
  'does removing the tea get me under a hundred',
  'would taking the bread off help',
  'if only i had left the bread at home',
  'the bread is the one i like',
  'the tea i want is the green one',
  'the rice i like is not here',
  'tea hai kya bill mein',
  'bread ka price kya hai',
  'rice to hata diya na',
  'coffee kitne hain',
  'chai kitne ki hai',
  'i like that you removed the tea',
  'it is good that the bread is gone',
  'good thing you took the rice off',
  'i love how fresh the bread is',
  'you know the bread is stale here every week',
  'they never take the tea off when i ask',
  'nobody asked you to take the bread off',
  'i never said to remove the bread',
];

describe('[F04] words that lie close to a request and are none change nothing', () => {
  const ALL = [...NO_REQUESTS, ...WHOLE_BAG_AND_PLANS];
  it.each(ALL.map((words) => [words] as const))('[F04] "%s"', async (words) => {
    expect(await changesFrom(words)).toEqual([]);
  });
});
