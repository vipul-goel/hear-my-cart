import { describe, expect, it } from 'vitest';

import {
  BREAD,
  COFFEE,
  RICE,
  TEA,
  changesFrom,
  checkEveryHarness,
  expectOnly,
  type Change,
  type Subject,
} from './test-support.js';

/*
 * Sentences built alike, with other words in them: the same opening with another verb, another
 * item, another person. They show that a rule reads the build of a sentence and not its words.
 */

checkEveryHarness();

const asksNothing = (what: string, all: readonly string[]): void => {
  describe(`[F04] ${what}`, () => {
    it.each(all.map((words) => [words] as const))(
      '[F04] "%s" never becomes a change',
      async (words) => {
        expect(await changesFrom(words)).toEqual([]);
      },
    );
  });
};

type Request = readonly [words: string, item: Subject, change: Change];
const ask = (item: Subject, change: Change, ...all: readonly string[]): readonly Request[] =>
  all.map((words) => [words, item, change]);

const isReadBack = (what: string, all: readonly Request[]): void => {
  describe(`[F04] ${what}`, () => {
    it.each(all)('[F04] "%s" is read back as it was meant', async (words, item, change) => {
      await expectOnly(words, item, change);
    });
  });
};

asksNothing('whether something was done', [
  'Could you check that she scanned the tea?',
  'Please check they gave me the bread.',
  "Make sure they haven't taken the tea off.",
  'Check my bread is still there.',
  'Double check she took the rice off.',
  'Can you see if the coffee came off?',
  'Verify that the bread was removed.',
  'Check the lady has not removed my rice.',
  'please check the tea did go back',
  'can you confirm they cancelled the bread',
  'Did he just take the bread off?',
  'She take the bread off yet?',
  'They remove the tea?',
  'Lady putting the rice back now?',
  'Is she taking the tea off?',
  'Has somebody dropped the bread?',
]);

asksNothing('what is said of doing something', [
  'Taking the rice off was his idea.',
  'Returning the tea, is that allowed?',
  'Dropping the bread saves me fifty.',
  'Removing the tea, would that help?',
  'Cancelling the rice means I pay less.',
  'Leaving the bread out makes it how much?',
  'Swapping the tea took ages.',
  'Putting the bread back is a bother.',
  'Cutting the rice would not be enough.',
  'Giving back the tea is what my son did.',
]);

asksNothing('words of a question with no verb', [
  'Fresh bread?',
  'Filter coffee?',
  'Assam tea?',
  'Only one rice?',
  'Two teas?',
  'Rice, still?',
  'Bread too?',
  'Something up with the tea?',
  'All good with the rice?',
  'Anything on the bread?',
  'Any more coffee?',
  'Another tea?',
  'Same rice as last time?',
  'Bread, sixty?',
]);

asksNothing('what an item is, after its name', [
  "The rice's two hundred.",
  "The bread's forty.",
  "So the tea's gone now.",
  "The coffee's back on.",
  "Tea's eighty?",
  "The rice's not on there any more.",
  "Bread's already been removed.",
  "The tea's off, thank you.",
  "The coffee's two packets, that's right.",
]);

asksNothing('a report after words that only open it', [
  "Listen, the tea's mine.",
  'Look, the bread is fine.',
  "Don't worry, the rice is mine.",
  'Tell you what, the bread is great.',
  'Hang on, I paid for the tea.',
  'Excuse me, the bread was on offer.',
  "Hold on, I'm looking for the rice.",
  'Trust me, I have the tea here.',
  'Rest assured, the rice will be eaten.',
]);

asksNothing('a judgement of an item', [
  'Happy with the rice.',
  'Good bread.',
  'Expensive tea.',
  'Heavy bag of rice.',
  'Same bread as last week.',
  'Nice smell, that bread.',
  'What lovely tea.',
  'Such heavy rice.',
  'Best tea in town.',
  'Very soft bread.',
]);

asksNothing('what someone does with an item', [
  'My son loves the rice.',
  'The kids finished the bread.',
  'Mother makes tea every evening.',
  'Nobody likes this tea.',
  'My neighbour buys two breads a day.',
  'The cashier drinks tea all day.',
  'Uncle brought the rice from the village.',
  'My husband cooks the rice.',
  'The boy is holding my bread.',
  'People here buy the green tea.',
]);

asksNothing('what the caller is doing', [
  "I'm holding the bread.",
  "I'm carrying the rice myself.",
  "I'm giving the tea to my neighbour.",
  "I'm putting the rice on the trolley.",
  "I'm eating the bread tonight.",
  "I'm saving the tea for Sunday.",
  "I'm looking at the bread.",
  "I'm waiting for the tea.",
  "I'm paying for the rice now.",
  "We're packing the bread.",
]);

asksNothing('words to someone about the goods and not the bill', [
  'Pass the tea.',
  "Watch the bread, it's soft.",
  'Open the rice.',
  'Keep the bread dry.',
  'Careful, the rice is heavy.',
  'Squeeze the bread.',
  'Put the tea on top.',
  'Tie up the rice bag.',
  'Wrap the bread, please.',
]);

asksNothing('things at the till', [
  "I'm leaving the trolley here.",
  'Take the basket away.',
  'Give me the receipt.',
  'Put the change in my hand.',
  'Remove my card.',
  'Move the queue along.',
  'Return my card.',
  "I don't want the receipt.",
]);

asksNothing('what someone else said', [
  'The cashier told me, take the tea off.',
  'She said, remove it.',
  'The man behind me said, drop the bread.',
  'They said to take the rice off.',
  'He told her to remove the tea.',
  'The sign says take two breads.',
  'Someone shouted, take the bread off.',
]);

asksNothing('whether something was done, asked in other ways', [
  'Could you check she removed the rice?',
  'Will you see whether they took the bread off?',
  'Can you make sure the tea was taken off?',
  'Could you find out if he returned the rice?',
  'Would you check the lady cancelled the tea?',
  'Kindly check the girl took one coffee off.',
  'Please confirm the man removed the rice.',
  'Please verify that the tea is gone.',
  'Check the rice came off.',
  'Check the bread is gone.',
  'Check one coffee was taken off.',
  'The lady removing the tea?',
  'They taking one coffee off?',
  'Somebody taking the rice back?',
  'You removed the bread?',
  'You put the rice back yet?',
  'You cancel the tea just now?',
]);

asksNothing('more that is said of doing something', [
  'Cancelling the rice was a bad idea.',
  'Taking the tea off was not my idea.',
  'Returning one coffee did not change the total.',
  'Taking the bread off makes it how much?',
  'Dropping the rice would leave me with what?',
  'Returning both coffees gets me how much back?',
  'Taking the tea back, who do I ask?',
  'Cancelling the tea, what do I need for that?',
]);

asksNothing('more questions with no verb', [
  'White rice?',
  'Instant coffee?',
  'Masala tea?',
  'Anything the matter with the tea?',
  'All good with the bread?',
  'Any problem with the coffee?',
  'Only one tea now?',
  'Two coffees already?',
  'Just the one bread?',
]);

asksNothing('more of what an item is', [
  "Right, the tea's gone then.",
  "The rice's back on the bill now.",
  "The coffee's down to one then.",
  "The rice's ninety five.",
  "The coffee's two twenty.",
  "The bread's sixty, I think.",
  'Honestly, the tea is fine.',
  'Take my word for it, two coffees is correct.',
  'Trust me, I gave the rice back.',
  'Mark my words, the tea will be wrong.',
]);

asksNothing('more of what the caller does, or how they find it', [
  "Hold on, I'm looking at the bread.",
  "One moment, I'm putting the rice in my trolley.",
  "Excuse me, I'm reading the tea packet.",
  "I'm taking the rice to my car.",
  "I'm holding the tea in my hand.",
  "I'm packing the coffees myself.",
  "I'm giving the bread to my son.",
  "I'm handing the rice to the cashier.",
  'Easy on the rice.',
  'Gently with the tea.',
  'Nice strong tea.',
  'Such good rice.',
  'Beautiful soft bread, this.',
]);

asksNothing('more of what someone does with an item', [
  'Kids finish the bread in a day.',
  'Everyone likes the rice.',
  'My neighbours buy the same tea.',
  'Uncle brings the rice home himself.',
  'Priya makes the tea at home.',
  'Mum likes her bread toasted.',
  'My wife has her coffee black.',
]);

asksNothing('more words about the goods, or about things at the till', [
  'Keep the rice here for a second.',
  'Watch the bread for me.',
  'Leave the tea where it is for now.',
  'Watch out, the bread is falling.',
  'Look after the rice for me.',
  "Don't squash the bread.",
  "I'm taking the basket back.",
  "I'm giving back the receipt.",
  'I want my card back.',
  'Take the trolley away please.',
]);

asksNothing('more of what someone else said, or the caller asks back', [
  'The man said, take the rice off.',
  'She told me, cancel the tea.',
  'The cashier says one coffee only.',
  'Take the rice off, did you hear that?',
  'Two breads, is that what I said?',
]);

asksNothing('ideas that were dropped, and checks that are not needed', [
  'I almost gave the tea back, but my son likes it.',
  'I was going to cancel the bread, but we need it.',
  'I thought about returning the rice, but no.',
  'The tea price is okay, no need to check it.',
  "The bread is right, you don't have to look at it.",
  "The rice price is right, don't bother checking.",
]);

asksNothing('Hindi and English mixed, asked or told', [
  'rice bhi hat gaya kya',
  'tea wapas ho gayi hai na',
  'coffee ek kam ho gayi',
  'rice pe koi offer hai kya',
  'kitna discount mila tea pe',
  'bread ka price kitna hai',
]);

asksNothing('the whole bag', [
  'All of it again, from the start, please.',
  'The whole list, one by one, please.',
  'Read me everything, slowly please.',
  'Everything on the bill, please, one at a time.',
]);

isReadBack('the same builds of a request, with other words', [
  ...ask(RICE, 0, 'Chuck the rice.', 'Lose the rice.', "I'm putting the rice back.", 'Rice out.'),
  ...ask(TEA, 0, 'Zap the tea.', "I'm giving the tea back.", 'Tea off please.', 'The tea must go.'),
  ...ask(BREAD, 0, 'Bin the bread.', "I'm handing the bread back.", 'Lady, take the bread off.'),
  ...ask(COFFEE, 1, 'Chuck one coffee.', 'One coffee off please.', "One coffee's not mine."),
  ...ask(
    RICE,
    0,
    "The rice's too heavy, take it off.",
    'The rice is not ours.',
    'You can remove the rice.',
    'They can take the rice off.',
    'Remove the rice unless there is a discount on it.',
  ),
  ...ask(
    TEA,
    0,
    "The tea's not what I wanted, take it away.",
    "That tea isn't mine.",
    'If the tea is over a hundred, take it off.',
    'tea hata do it is not mine',
  ),
  ...ask(
    BREAD,
    0,
    "The bread's stale, get rid of it.",
    'The bread needs to come off.',
    'You may take the bread off.',
    'the bag is full, without the bread please',
    'bread wapas kar do it is too hard',
  ),
  ...ask(COFFEE, 1, 'i can only drink so much so a single packet of coffee will do'),
  ...ask(
    TEA,
    2,
    'make the tea three, no sorry, two',
    'since my brother is also coming we will need, um, two boxes of that tea',
  ),
  ...ask(BREAD, 2, 'make the bread three, no wait, two'),
  ...ask(
    BREAD,
    'discount',
    'the sign says bread, so, um, the discount, put that on for me',
    'bread pe offer lagwa do',
  ),
  ...ask(TEA, 'discount', 'tea pe discount laga do na'),
  ...ask(RICE, 'price', 'rice ka price check karwa do', 'Get someone to look at the rice price.'),
]);

isReadBack('a verb that no list holds, with its object', [
  ...ask(BREAD, 0, 'Junk the bread.', 'Zap the bread.', 'boot the bread', 'trash that bread'),
  ...ask(TEA, 0, 'Nix the tea.', 'Kill the tea.', 'Yank the tea off.', 'whack the tea off my bill'),
  ...ask(RICE, 0, 'Shelve the rice.', 'Dump the rice.', 'unscan the rice', 'the rice bin it'),
  ...ask(COFFEE, 1, 'Zap one of the coffees.', 'Junk one coffee please.'),
]);

isReadBack('someone who is spoken to first', [
  ...ask(RICE, 0, 'Lady, take the rice off.', 'Sir, please remove the rice.'),
  ...ask(TEA, 0, 'Bhaiya, remove the tea.', 'Madam, can you take the tea off?'),
  ...ask(BREAD, 0, 'Excuse me, take the bread off.', 'hey remove the bread'),
]);

isReadBack('what the caller is giving back', [
  ...ask(TEA, 0, "I'm sending the tea back.", "I'm dropping the tea.", "I'm not having the tea."),
  ...ask(RICE, 0, "I'm handing the rice back.", "We're returning the rice.", 'Returning the rice.'),
  ...ask(BREAD, 0, "I'm leaving the bread.", "I'll give the bread back.", "I'd skip the bread."),
  ...ask(COFFEE, 1, "I'm putting one coffee back.", "I'm keeping just one coffee."),
]);

isReadBack('what has to happen to an item', [
  ...ask(RICE, 0, 'The rice has got to go.', "The rice isn't ours.", 'The rice must come off.'),
  ...ask(TEA, 0, "The tea's got to come off.", "Tea's not for me, take it off."),
  ...ask(BREAD, 0, "Bread's too hard, take it off.", 'The bread needs to go back.'),
  ...ask(COFFEE, 1, 'The coffee should be one.', 'One coffee has to come off.'),
]);

isReadBack('polite forms and permissions', [
  ...ask(
    RICE,
    0,
    'You can take the rice off.',
    'You may remove the rice.',
    'You could drop the rice.',
  ),
  ...ask(TEA, 0, 'Would you take the tea off?', 'Will you take the tea off for me?'),
  ...ask(BREAD, 0, 'Take the bread off, can you?', 'Might you take the bread off?'),
  ...ask(BREAD, 0, 'Mind taking the bread off?', 'Any chance you could take the bread off?'),
  ...ask(
    TEA,
    'price',
    'Could someone check the tea price?',
    'Is the tea price right, can they check?',
  ),
  ...ask(RICE, 'discount', 'Can I have the offer on the rice?', 'Put the rice offer through.'),
]);

isReadBack('a reason before the request, or after it', [
  ...ask(BREAD, 0, 'The bread is stale. Take it off.', 'Take the bread off, it smells.'),
  ...ask(TEA, 0, 'We have tea at home, so no tea.', "Tea off, I've changed my mind."),
  ...ask(RICE, 0, 'It is too heavy, the rice, take it off.', 'Lose the rice, my back hurts.'),
  ...ask(
    COFFEE,
    1,
    "There's only me at home, make the coffee one.",
    'One coffee less, I live alone.',
  ),
  ...ask(BREAD, 2, 'Guests are coming, two breads please.', 'Add a bread, my son is here.'),
]);
