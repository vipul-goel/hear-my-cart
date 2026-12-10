import type { Intent } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { REDACTION_MARKER } from '../../../ai/index.js';
import type { SpokenItem } from '../../../services/facade.js';
import {
  REQUEST_FORMS,
  WHOLE_FORMS,
  WRAPPERS,
  readAnswer,
  readRequest,
  wordsAskFor,
  type AnswerReading,
  type Ask,
  type Hearing,
  type ItemSlot,
} from './forms.js';
import { itemIdOf, type ItemId } from './items.js';
import type { Pending } from './refs.js';
import { itemWords, nounsOf, readWords, type Said } from './words.js';

/*
 * The closed lists of words that can lead to a change: each request form and each answer form with
 * an example and a near miss, the filler words around them, and the check that a proposal is
 * exactly what the words ask for.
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
const id = (sku: string): ItemId => itemIdOf({ sku, variant: 'std' });
const INSTANT = id('COF-I');
const FILTER = id('COF-F');
const BREAD = id('BRD');
const RICE = id('RIC');
const TEA = id('TEA');
/** The sample basket: every item but filter coffee is on the bill. */
const ON_SAMPLE_BILL = new Set([INSTANT, RICE, BREAD, TEA]);

/** The words as the resolver reads them: with the nouns of the catalog. */
const said = (text: string): Said => readWords(text, NOUNS);
const request = (text: string) => readRequest(said(text), WORDS);
const answer = (text: string): AnswerReading | null => readAnswer(said(text), WORDS);

const REMOVAL: Ask = { kind: 'removal', both: false };
const BOTH: Ask = { kind: 'removal', both: true };
const HOW_MANY: Ask = { kind: 'howMany' };
const takeAway = (count: number): Ask => ({ kind: 'takeAway', count });
const by = (delta: number): Ask => ({ kind: 'by', delta });
const to = (quantity: number): Ask => ({ kind: 'to', quantity });
const PRICE: Ask = { kind: 'review', subject: 'price' };
const DISCOUNT: Ask = { kind: 'review', subject: 'discount' };

/** An example of a form: its name, the words, what they ask for and where the item is. */
type Example = readonly [form: string, words: string, ask: Ask, item: ItemSlot];

/** At least one example of every request form, said plainly. */
const FORM_EXAMPLES: readonly Example[] = [
  ['remove ITEM', 'Remove the bread.', REMOVAL, 'named'],
  ['remove ITEM', 'Delete the bread.', REMOVAL, 'named'],
  ['remove ITEM', 'Drop the instant coffee.', REMOVAL, 'named'],
  ['remove ITEM', 'Remove coffee', REMOVAL, 'named'],
  ['remove ITEM', 'Remove it.', REMOVAL, 'pronoun'],
  ['remove ITEM', 'Remove them.', REMOVAL, 'pronoun'],
  ['remove ITEM', 'Remove that one.', REMOVAL, 'pronoun'],
  ['remove ITEM', 'Remove the second one.', REMOVAL, 'pronoun'],
  ['remove ITEM', 'Remove the instant one.', REMOVAL, 'named'],
  ['remove ITEM', 'Remove the packet of tea.', REMOVAL, 'named'],
  ['remove all of ITEM', 'Remove all of the coffee.', REMOVAL, 'named'],
  ['remove all of ITEM', 'Remove all the coffee.', REMOVAL, 'named'],
  ['remove all of ITEM', 'Remove all of them.', REMOVAL, 'pronoun'],
  ['remove both', 'Remove both coffees.', BOTH, 'named'],
  ['remove both', 'Remove both of them.', BOTH, 'pronoun'],
  ['remove both', 'Remove both.', BOTH, 'none'],
  ['take ITEM off', 'Take the bread off.', REMOVAL, 'named'],
  ['take ITEM off', 'Take out the bread.', REMOVAL, 'named'],
  ['take ITEM off', 'Take it off.', REMOVAL, 'pronoun'],
  ['take all of ITEM off', 'Take all the coffee off.', REMOVAL, 'named'],
  ['take all of ITEM off', 'Take off all of them.', REMOVAL, 'pronoun'],
  ['take both off', 'Take both coffees off.', BOTH, 'named'],
  ['take both off', 'Take both off.', BOTH, 'none'],
  ['remove COUNT', 'Remove one coffee.', takeAway(1), 'named'],
  ['remove COUNT', 'Remove two coffees.', takeAway(2), 'named'],
  ['remove COUNT', 'Remove a packet of coffee.', takeAway(1), 'named'],
  ['remove COUNT', 'Remove one of them.', takeAway(1), 'pronoun'],
  ['remove COUNT', 'Remove one.', takeAway(1), 'none'],
  ['take COUNT off', 'Take one coffee off.', by(-1), 'named'],
  ['take COUNT off', 'Take one coffee off', by(-1), 'named'],
  ['take COUNT off', 'Take off two coffees.', by(-2), 'named'],
  ['take COUNT off', 'Take a packet off.', by(-1), 'named'],
  ['take COUNT off', 'Take one off.', by(-1), 'none'],
  ['take COUNT off', 'Take 1 of them off.', by(-1), 'pronoun'],
  ['make ITEM COUNT', 'Make the coffee one.', to(1), 'named'],
  ['make ITEM COUNT', 'Make the instant one two.', to(2), 'named'],
  ['make ITEM COUNT', 'Make it one.', to(1), 'pronoun'],
  ['make ITEM COUNT', 'Make it 1.', to(1), 'pronoun'],
  ['make ITEM COUNT', 'Make it one packet.', to(1), 'named'],
  ['make ITEM COUNT', 'Set the rice to zero.', to(0), 'named'],
  ['make ITEM COUNT', 'Set the coffee to none.', to(0), 'named'],
  ['make ITEM COUNT', 'Make the coffee a hundred and fifty.', to(150), 'named'],
  ['change ITEM to COUNT', 'Change the coffee to one.', to(1), 'named'],
  ['change ITEM to COUNT', 'Change it to one.', to(1), 'pronoun'],
  ['change ITEM to COUNT', 'Reduce it to one.', to(1), 'pronoun'],
  ['change ITEM to COUNT', 'Increase the rice to three bags.', to(3), 'named'],
  ['change ITEM from COUNT to COUNT', 'Change the coffee from two to one.', to(1), 'named'],
  ['change ITEM from COUNT to COUNT', 'Reduce it from three to one.', to(1), 'pronoun'],
  ['COUNT fewer', 'One fewer.', by(-1), 'none'],
  ['COUNT fewer', 'One fewer coffee', by(-1), 'named'],
  ['COUNT fewer', 'Two less coffees.', by(-2), 'named'],
  ['COUNT more', 'One more.', by(1), 'none'],
  ['COUNT more', 'One more tea', by(1), 'named'],
  ['COUNT more', 'Two more packets of coffee.', by(2), 'named'],
  ['COUNT more', 'Ninety-eight more of them.', by(98), 'pronoun'],
  ['add COUNT', 'Add one coffee.', by(1), 'named'],
  ['add COUNT', 'Add ninety-eight more coffees', by(98), 'named'],
  ['add COUNT', 'Add a box of tea.', by(1), 'named'],
  ['add COUNT', 'Add one extra coffee.', by(1), 'named'],
  ['add COUNT', 'Add two extra.', by(2), 'none'],
  ['add another', 'Add another coffee.', by(1), 'named'],
  ['add another', 'Add another one.', by(1), 'none'],
  ['add another', 'Add another.', by(1), 'none'],
  ['reduce ITEM by COUNT', 'Reduce the coffee by one.', by(-1), 'named'],
  ['reduce ITEM by COUNT', 'Lower it by two.', by(-2), 'pronoun'],
  ['increase ITEM by COUNT', 'Increase the rice by one.', by(1), 'named'],
  ['increase ITEM by COUNT', 'Raise it by one.', by(1), 'pronoun'],
  ['check ITEM price', 'Check the bread price.', PRICE, 'named'],
  ['check ITEM price', 'Review the tea cost.', PRICE, 'named'],
  ['check ITEM price', 'Check its price.', PRICE, 'pronoun'],
  ['check the price of ITEM', 'Check the price of the tea.', PRICE, 'named'],
  ['check the price of ITEM', 'Check the price of it.', PRICE, 'pronoun'],
  ['check the price of ITEM', 'Check the price for that one.', PRICE, 'pronoun'],
  ['check ITEM discount', 'Check the rice discount.', DISCOUNT, 'named'],
  ['check ITEM discount', 'Review the rice offer.', DISCOUNT, 'named'],
  ['check ITEM discount', 'Check the rice promotion.', DISCOUNT, 'named'],
  ['check ITEM discount', 'Check its discount.', DISCOUNT, 'pronoun'],
  ['check the discount on ITEM', 'Check the discount on the rice.', DISCOUNT, 'named'],
  ['check the discount on ITEM', 'Check the offer for the tea.', DISCOUNT, 'named'],
  ['check the discount on ITEM', 'Check the discount on it.', DISCOUNT, 'pronoun'],
  ['make ITEM AMOUNT', 'Make the bread eighty rupees.', PRICE, 'named'],
  ['make ITEM AMOUNT', 'Make the bread ₹80.', PRICE, 'named'],
  ['make ITEM AMOUNT', 'Set the bread to rs 80.', PRICE, 'named'],
  ['take some of ITEM off', 'Take some of the coffee off.', HOW_MANY, 'named'],
  ['take some of ITEM off', 'Take some of the coffee off', HOW_MANY, 'named'],
  ['take some of ITEM off', 'Take half the coffee off.', HOW_MANY, 'named'],
  ['take some of ITEM off', 'Take a few off.', HOW_MANY, 'none'],
  ['remove some of ITEM', 'Remove half the coffee.', HOW_MANY, 'named'],
  ['remove some of ITEM', 'Remove most of the coffee.', HOW_MANY, 'named'],
  ['remove some of ITEM', 'Remove some of them.', HOW_MANY, 'pronoun'],
  ['change ITEM', 'Change the bread.', HOW_MANY, 'named'],
  ['change ITEM', 'Reduce the coffee.', HOW_MANY, 'named'],
  ['change ITEM', 'Change it.', HOW_MANY, 'pronoun'],
  ['add more ITEM', 'Add more coffee.', HOW_MANY, 'named'],
  ['add more ITEM', 'Add some.', HOW_MANY, 'none'],
  // Requests said whole.
  ['I want ITEM removed', 'I want the rice removed.', REMOVAL, 'named'],
  ['I want ITEM removed', "I'd like the bread taken off.", REMOVAL, 'named'],
  ['I want ITEM removed', 'We need it removed.', REMOVAL, 'pronoun'],
  ['have ITEM removed', 'Have the bread taken off.', REMOVAL, 'named'],
  ['have ITEM removed', 'Get the bread removed.', REMOVAL, 'named'],
  ['ITEM needs removing', 'The bread needs removing.', REMOVAL, 'named'],
  ['ITEM needs removing', 'The bread needs to be removed.', REMOVAL, 'named'],
  ['ITEM needs removing', 'The coffee needs taking off.', REMOVAL, 'named'],
  ['I want ITEM price reviewed', "I'd like the bread price checked.", PRICE, 'named'],
  ['I want ITEM price reviewed', 'I want the tea price reviewed.', PRICE, 'named'],
  ['I want ITEM discount reviewed', 'I want the rice discount reviewed.', DISCOUNT, 'named'],
  ['I want ITEM discount reviewed', 'We want the rice offer checked.', DISCOUNT, 'named'],
  ['ask for the ITEM price review', 'Ask for the bread price review.', PRICE, 'named'],
  [
    'ask for the ITEM price review',
    'Ask the cashier for a price review of the tea.',
    PRICE,
    'named',
  ],
  ['ask for the ITEM discount review', 'Ask for the rice discount review.', DISCOUNT, 'named'],
  [
    'ask for the ITEM discount review',
    'Please ask for the rice discount review.',
    DISCOUNT,
    'named',
  ],
  [
    'ask for the ITEM discount review',
    'Ask them for a discount review on the rice.',
    DISCOUNT,
    'named',
  ],
];

/** At least one near miss of every request form: words close to it that take no form at all. */
const FORM_NEAR_MISSES: readonly (readonly [form: string, words: string])[] = [
  ['remove ITEM', 'Get rid of the bread.'],
  ['remove ITEM', 'Removed the bread.'],
  ['remove ITEM', 'Remove the discount on the rice.'],
  ['remove ITEM', 'Remove the promotion on the rice.'],
  ['remove ITEM', 'Remove the bread, I was overcharged.'],
  ['remove ITEM', 'Remove the coffee, but not both.'],
  ['remove ITEM', "Remove the bread, it's too expensive."],
  ['remove ITEM', 'Drop it.'],
  ['remove ITEM', 'Drop that.'],
  ['remove ITEM', 'Would you mind dropping it?'],
  ['remove all of ITEM', 'Remove all but one coffee.'],
  ['remove all of ITEM', 'Drop all of them.'],
  ['remove both', 'Remove both the bread and the rice.'],
  ['remove both', 'Drop both.'],
  ['take ITEM off', 'Take the bread.'],
  ['take ITEM off', 'They took the bread off.'],
  ['take all of ITEM off', 'Take all the coffee.'],
  ['take both off', 'Take both.'],
  ['remove COUNT', 'Remove one coffee or two.'],
  ['remove COUNT', 'Remove one, no, two.'],
  ['remove COUNT', 'Drop one.'],
  ['take COUNT off', 'Take one coffee.'],
  ['take COUNT off', 'Take one coffee off, I have two.'],
  ['take COUNT off', "Take one coffee off, don't take two."],
  ['take COUNT off', 'The cashier took one off.'],
  ['make ITEM COUNT', 'Make the coffee one, not two.'],
  ['make ITEM COUNT', 'Make the coffee one or two.'],
  ['make ITEM COUNT', 'Make the coffee one, no, two.'],
  ['make ITEM COUNT', 'Make the coffee two to three.'],
  ['make ITEM COUNT', 'The cashier set the coffee to one.'],
  ['change ITEM to COUNT', 'Reduce the bread to ₹80.'],
  ['change ITEM to COUNT', 'Reduce the bread to eighty rupees.'],
  ['change ITEM to COUNT', 'Change the coffee to the instant one.'],
  ['change ITEM from COUNT to COUNT', 'Change the coffee from two.'],
  ['COUNT fewer', 'One fewer, I think.'],
  ['COUNT fewer', 'One fell off.'],
  ['COUNT more', 'One extra, I think.'],
  ['COUNT more', 'They added one more.'],
  ['COUNT more', 'One extra.'],
  ['COUNT more', 'One extra coffee.'],
  ['COUNT more', 'Two extra packets of coffee.'],
  ['add COUNT', 'Add coffee.'],
  ['add another', 'Another coffee.'],
  ['reduce ITEM by COUNT', 'Reduce the coffee by half.'],
  ['increase ITEM by COUNT', 'Increase the rice by a lot.'],
  ['check ITEM price', 'Check the bread.'],
  ['check ITEM price', '₹45 is wrong, check the bread price.'],
  ['check ITEM price', 'Forty-five rupees is wrong, check the bread price.'],
  ['check ITEM price', 'Check prices.'],
  ['check ITEM price', 'Check their price.'],
  ['check the price of ITEM', 'Check the price of two coffees.'],
  ['check the price of ITEM', 'Check the price.'],
  ['check the price of ITEM', 'Can you check the prices?'],
  ['check ITEM discount', 'Check the rice discount and the bread price.'],
  ['check ITEM discount', 'Check the discounts.'],
  ['check the discount on ITEM', 'Check the discount on two bags of rice.'],
  ['check the discount on ITEM', 'Check the discount.'],
  ['check the discount on ITEM', 'Can you check the offers?'],
  ['make ITEM AMOUNT', 'Make the bread cheaper.'],
  ['take some of ITEM off', 'Take some coffee.'],
  ['remove some of ITEM', 'Remove some of it later.'],
  ['change ITEM', 'Change the bread price.'],
  ['add more ITEM', 'Add more later.'],
  ['I want ITEM removed', 'I want none of the coffee removed.'],
  ['I want ITEM removed', 'I want to confirm the bread was removed.'],
  ['I want ITEM removed', 'I need to know if the bread was removed.'],
  ['I want ITEM removed', 'I want it dropped.'],
  ['have ITEM removed', 'Had the bread removed.'],
  ['have ITEM removed', 'Looks like the bread was removed.'],
  ['ITEM needs removing', 'The bread needs checking.'],
  ['ITEM needs removing', 'The bread needed removing.'],
  ['I want ITEM price reviewed', 'I want the bread price.'],
  ['I want ITEM price reviewed', 'The bread price was checked.'],
  ['I want ITEM price reviewed', 'I want its price checked.'],
  ['I want ITEM discount reviewed', 'I wanted the rice discount reviewed.'],
  ['I want ITEM discount reviewed', 'I want to know if the rice discount was reviewed.'],
  ['I want ITEM discount reviewed', 'I want the rice discount.'],
  ['I want ITEM discount reviewed', 'The rice discount was reviewed.'],
  ['ask for the ITEM price review', 'Ask for the bread price.'],
  ['ask for the ITEM price review', 'Ask for a price review.'],
  ['ask for the ITEM price review', 'I asked for the bread price review.'],
  ['ask for the ITEM price review', 'Ask for the price review of two coffees.'],
  ['ask for the ITEM discount review', 'I asked for the rice discount review.'],
  ['ask for the ITEM discount review', 'Did you ask for the rice discount review?'],
  ['ask for the ITEM discount review', "Don't ask for the rice discount review."],
  ['ask for the ITEM discount review', 'Ask for the rice discount.'],
  ['ask for the ITEM discount review', 'Ask about the rice discount review.'],
  ['ask for the ITEM discount review', 'Ask for a review.'],
];

/** At least one example of every wrapper, and of a request passed on. */
const WRAPPER_EXAMPLES: readonly (readonly [wrapper: string, words: string, ask: Ask])[] = [
  ['plain', 'Remove the bread.', REMOVAL],
  ['plain', 'Ask them to make it one.', to(1)],
  ['plain', 'Tell the cashier to remove the bread.', REMOVAL],
  ['plain', 'Ask them to check the rice discount.', DISCOUNT],
  ['can you', 'Can you remove the bread?', REMOVAL],
  ['can you', 'Could you remove the bread?', REMOVAL],
  ['can you', 'Will you remove the bread?', REMOVAL],
  ['can you', 'Would you remove the bread?', REMOVAL],
  ['can you', 'Can they remove the bread?', REMOVAL],
  ['can you', 'Could they remove the bread?', REMOVAL],
  ['can you', 'Will they remove the bread?', REMOVAL],
  ['can you', 'Would they remove the bread?', REMOVAL],
  ['can you', 'Can the cashier remove the bread?', REMOVAL],
  ['can you', 'Could the cashier remove the bread?', REMOVAL],
  ['can you', 'Will the cashier remove the bread?', REMOVAL],
  ['can you', 'Would the cashier remove the bread?', REMOVAL],
  ['can you', 'Can someone remove the bread?', REMOVAL],
  ['can you', 'Could you please take one coffee off?', by(-1)],
  ['can you', 'Can they check the bread price?', PRICE],
  ['can you', 'Can they check the rice discount?', DISCOUNT],
  ['can you', 'Can someone check the bread price?', PRICE],
  ['can you', 'Could somebody check the rice discount?', DISCOUNT],
  ['can you', 'Can you make it one?', to(1)],
  ['can you', 'Could you ask them to make it one?', to(1)],
  ['can I', 'Can I remove the bread?', REMOVAL],
  ['can I', 'Can we remove the bread', REMOVAL],
  ['can I', 'Could I please take one coffee off?', by(-1)],
  ['can I', 'Can I make it one?', to(1)],
  ['would you mind', 'Would you mind removing the bread?', REMOVAL],
  ['would you mind', 'Do you mind taking one coffee off?', by(-1)],
  ['would you mind', 'Would you mind asking them to check the bread price?', PRICE],
  ['if you could', 'If you could remove the bread, please.', REMOVAL],
  ['you', 'You remove the bread.', REMOVAL],
  ['have them', 'Have the cashier take the bread off.', REMOVAL],
  ['have them', 'Let them make the coffee one.', to(1)],
  ['get them to', 'Get them to remove the bread.', REMOVAL],
  ['I want them to', 'I want them to remove the bread.', REMOVAL],
  ['I want them to', "I'd like you to make the coffee one.", to(1)],
  ['I want them to', 'I want them to check the bread price.', PRICE],
  ['I want to', 'I want to remove the bread.', REMOVAL],
  ['I want to', 'I need to take one coffee off.', by(-1)],
  ['I want', 'I want one more coffee.', by(1)],
  ['I want', 'I need one less.', by(-1)],
];

/** At least one near miss of every wrapper: a question or a statement, never a request. */
const WRAPPER_NEAR_MISSES: readonly (readonly [wrapper: string, words: string])[] = [
  ['plain', 'Ask them if they removed the bread.'],
  ['plain', 'Ask them to check the bread.'],
  ['can you', 'Could they have removed the bread?'],
  ['can you', 'Could they have removed the bread by mistake?'],
  ['can you', 'Did they remove the bread?'],
  ['can you', 'Was the bread removed?'],
  ['can you', 'Would it be cheaper to remove the bread?'],
  ['can you', 'Will I remove the bread?'],
  ['can you', 'Can you tell me if they removed the bread?'],
  ['can I', 'Can I have one more coffee?'],
  ['can I', 'Can I check the bread price?'],
  ['can I', 'Could I check the price of the tea?'],
  ['can I', 'Can we check the rice discount?'],
  ['can I', 'Can I check the coffee price?'],
  ['can I', 'Could I ask them to check the bread price?'],
  ['can I', 'Can I make the bread eighty rupees?'],
  ['would you mind', 'Would you mind if I removed the bread?'],
  ['if you could', 'If they removed the bread, tell me.'],
  ['you', 'You removed the bread.'],
  ['you', 'You set it to one.'],
  ['you', 'You set the coffee to one.'],
  ['have them', 'Have they removed the bread?'],
  ['get them to', 'Get them to tell me the total.'],
  ['I want them to', 'I want you to find out if one came off.'],
  ['I want to', 'I want to know if the bread was removed.'],
  ['I want to', 'I want to check the bread price.'],
  ['I want to', 'I need to check the rice discount.'],
  ['I want to', "I'd like to check the price of the tea."],
  ['I want to', 'I want to ask them to check the bread price.'],
  ['I want', 'I want the bread.'],
];

describe('[T04] the closed request forms', () => {
  it('[T04] every request form and every wrapper has an example and a near miss', () => {
    const forms = [...REQUEST_FORMS, ...WHOLE_FORMS].map((form) => form.name);
    expect(new Set(FORM_EXAMPLES.map(([form]) => form))).toEqual(new Set(forms));
    expect(new Set(FORM_NEAR_MISSES.map(([form]) => form))).toEqual(new Set(forms));
    const wrappers = WRAPPERS.map((wrapper) => wrapper.name);
    expect(new Set(WRAPPER_EXAMPLES.map(([wrapper]) => wrapper))).toEqual(new Set(wrappers));
    expect(new Set(WRAPPER_NEAR_MISSES.map(([wrapper]) => wrapper))).toEqual(new Set(wrappers));
  });

  it.each(FORM_EXAMPLES)('[T04] the form "%s" is taken by "%s"', (form, words, ask, slot) => {
    expect(request(words)).toMatchObject({ form, ask, item: slot });
  });

  it.each(FORM_NEAR_MISSES)('[T04] a near miss of "%s", "%s", takes no form', (_form, words) => {
    expect(request(words)).toBeNull();
  });

  it.each(WRAPPER_EXAMPLES)(
    '[T04] the wrapper "%s" keeps "%s" a request',
    (wrapper, words, ask) => {
      expect(request(words)).toMatchObject({ wrapper, ask });
    },
  );

  it.each(WRAPPER_NEAR_MISSES)(
    '[T04] a near miss of the wrapper "%s", "%s", is no request',
    (_wrapper, words) => {
      expect(request(words)).toBeNull();
    },
  );

  it('[T04] a request passed on to the cashier says so', () => {
    expect(request('Ask them to make it one.')).toMatchObject({ relayed: true });
    expect(request('Can you ask the cashier to remove the bread?')).toMatchObject({
      relayed: true,
    });
    expect(request('Remove the bread.')).toMatchObject({ relayed: false });
  });

  it('[T04] the listed filler words may lead or follow a request, with or without a comma', () => {
    for (const words of [
      'Okay, so, remove the bread.',
      'Um, actually, remove the bread.',
      'Yes, remove the bread.',
      'Please remove the bread.',
      'Now remove the bread.',
      'Remove the bread, please.',
      'Remove the bread please',
      'Remove the bread, thank you.',
      'Remove the bread. Thanks.',
      'Remove the bread if possible.',
    ]) {
      expect(request(words), words).toMatchObject({ form: 'remove ITEM', ask: REMOVAL });
    }
  });

  it('[T04] a filler word said first may be a sentence of its own, ended by a full stop', () => {
    for (const words of [
      'Okay. Remove the bread.',
      'Um. Remove the bread.',
      'Yes. Remove the bread.',
      'So. Um. Remove the bread.',
    ]) {
      expect(request(words), words).toMatchObject({ form: 'remove ITEM', ask: REMOVAL });
    }
    expect(request('Okay. Ask them to make it one.')).toMatchObject({ ask: to(1), relayed: true });
    for (const words of ['Okay. They removed the bread.', 'No. Remove the bread.']) {
      expect(request(words), words).toBeNull();
    }
  });

  it('[T04] other words around a request, or two sentences, leave no form', () => {
    for (const words of [
      'No, remove the bread.',
      'Wait, remove the bread.',
      'I think we should remove the bread.',
      'Remove the bread now.',
      'Remove the bread. Remove the rice.',
      'The instant one. They brought one back.',
      'Remove the bread; the rice too.',
      'Stop removing the bread.',
      'Please find out if one coffee was taken off.',
      'Please look up whether one more was added.',
    ]) {
      expect(request(words), words).toBeNull();
    }
  });

  it('[T04] words the redaction removed take no form', () => {
    expect(request(`Remove the bread ${REDACTION_MARKER}.`)).toBeNull();
    expect(request(`${REDACTION_MARKER} remove the bread.`)).toBeNull();
  });

  it('[T04] "both" asks for the removal of a line of two, and "two" for two taken away', () => {
    expect(request('Remove both coffees.')).toMatchObject({ ask: BOTH });
    expect(request('Remove two coffees.')).toMatchObject({ ask: takeAway(2) });
  });
});

/** An example of an answer form: its name, the words and what they answer. */
const ANSWER_EXAMPLES: readonly (readonly [form: AnswerReading['form'], words: string])[] = [
  ['count', 'One.'],
  ['count', 'One'],
  ['count', 'Two packets.'],
  ['count', 'Two coffees.'],
  ['count', 'None.'],
  ['count', 'Zero.'],
  ['count', 'Just one.'],
  ['count', 'Keep one.'],
  ['count', 'Leave two coffees.'],
  ['count', 'Um, one, please.'],
  ['count', 'Um. One.'],
  ['item', 'The instant one.'],
  ['item', 'The instant one'],
  ['item', 'Instant coffee.'],
  ['item', 'The filter coffee, please.'],
  ['item', 'Yes, the instant one.'],
  ['item', 'Yes. The instant one.'],
  ['item', 'Okay. The instant one.'],
  ['item', 'The bread.'],
  ['ordinal', 'The second one.'],
  ['ordinal', 'The first.'],
  ['ordinal', 'Second one.'],
  ['ordinal', 'The last one.'],
  ['yes', 'Yes.'],
  ['yes', 'Yes, that one.'],
  ['yes', "That's right."],
  ['yes', 'Yeah, yeah.'],
  ['yes', 'That one.'],
];

/** Near misses of each answer form: words close to an answer that answer nothing. */
const ANSWER_NEAR_MISSES: readonly (readonly [form: AnswerReading['form'], words: string])[] = [
  ['count', 'One?'],
  ['count', 'One moment.'],
  ['count', 'One or two.'],
  ['count', 'Not two.'],
  ['count', 'One, not two.'],
  ['count', 'Remove one.'],
  ['count', 'One more.'],
  ['count', 'One extra, I think.'],
  ['count', 'They made it one.'],
  ['item', 'Not the instant one.'],
  ['item', 'The instant one?'],
  ['item', 'The instant one. I wonder if one came off.'],
  ['item', 'The instant one, I returned one.'],
  ['item', 'No, the filter one.'],
  ['item', 'No. The filter one.'],
  ['item', 'Leave the instant one.'],
  ['ordinal', 'Second.'],
  ['ordinal', 'Hold on a second.'],
  ['ordinal', 'The second?'],
  ['yes', 'Yes?'],
  ['yes', 'Yes, but not that one.'],
  ['yes', 'Yes. Send it.'],
  ['yes', 'No.'],
  ['yes', 'None of them.'],
];

describe('[T04] the closed answer forms', () => {
  it('[T04] every answer form has an example and a near miss', () => {
    const forms = new Set(['count', 'item', 'ordinal', 'yes']);
    expect(new Set(ANSWER_EXAMPLES.map(([form]) => form))).toEqual(forms);
    expect(new Set(ANSWER_NEAR_MISSES.map(([form]) => form))).toEqual(forms);
  });

  it.each(ANSWER_EXAMPLES)('[T04] the answer form "%s" is taken by "%s"', (form, words) => {
    expect(answer(words)).toMatchObject({ form });
  });

  it.each(ANSWER_NEAR_MISSES)(
    '[T04] a near miss of the answer form "%s", "%s", answers nothing',
    (_form, words) => {
      expect(answer(words)).toBeNull();
    },
  );

  it('[T04] a count answer says the count, "none" and zero included', () => {
    expect(answer('One.')).toEqual({ form: 'count', count: 1 });
    expect(answer('Two packets.')).toEqual({ form: 'count', count: 2 });
    expect(answer('None.')).toEqual({ form: 'count', count: 0 });
    expect(answer('Leave none.')).toEqual({ form: 'count', count: 0 });
    expect(answer('Ninety-nine.')).toEqual({ form: 'count', count: 99 });
  });
});

/* The check of a proposal against the words. */

const intentOf = {
  removal: (): Intent => ({ kind: 'removeDraft', ref: 'r1' }),
  setTo: (absoluteQuantity: number): Intent => ({
    kind: 'quantityDraft',
    ref: 'r1',
    absoluteQuantity,
  }),
  changeBy: (delta: number): Intent => ({ kind: 'relativeQuantityDraft', ref: 'r1', delta }),
  review: (subject: 'price' | 'discount'): Intent => ({ kind: 'reviewDraft', ref: 'r1', subject }),
};

/** Every change a reply may propose for a line: each kind, each way, both reviews. */
const EVERY_INTENT: readonly Intent[] = [
  intentOf.removal(),
  intentOf.setTo(0),
  intentOf.setTo(1),
  intentOf.setTo(2),
  intentOf.setTo(3),
  intentOf.changeBy(-2),
  intentOf.changeBy(-1),
  intentOf.changeBy(1),
  intentOf.changeBy(2),
  intentOf.review('price'),
  intentOf.review('discount'),
];

function hearing(
  words: string,
  pending: Pending | null = null,
  onBill = ON_SAMPLE_BILL,
  whole = true,
): Hearing {
  return { said: said(words), whole, items: WORDS, isOnBill: (item) => onBill.has(item), pending };
}

function pendingOf(
  kind: Pending['kind'],
  items: readonly ItemId[],
  taskText: string,
  asking = false,
): Pending {
  return { kind, items, taskText, questionText: 'A question.', asking, clarifications: 1 };
}

/** The intents among every one that the words allow for the target at the current quantity. */
function allowed(heard: Hearing, target: ItemId, current: number): Intent[] {
  return EVERY_INTENT.filter((intent) => wordsAskFor(heard, { intent, target, current }));
}

describe('[T04] a proposal is used only when the words ask for exactly that change', () => {
  it('[T04] a request allows only the kinds its form allows, with the count it says', () => {
    expect(allowed(hearing('Remove the bread.'), BREAD, 1)).toEqual([
      intentOf.removal(),
      intentOf.setTo(0),
    ]);
    expect(allowed(hearing('Take one coffee off.'), INSTANT, 2)).toEqual([intentOf.changeBy(-1)]);
    expect(allowed(hearing('Remove one coffee.'), INSTANT, 2)).toEqual([intentOf.changeBy(-1)]);
    // A count taken away that is all of the line is the line's removal.
    expect(allowed(hearing('Remove two coffees.'), INSTANT, 2)).toEqual([
      intentOf.removal(),
      intentOf.setTo(0),
      intentOf.changeBy(-2),
    ]);
    expect(allowed(hearing('Make the coffee one.'), INSTANT, 2)).toEqual([intentOf.setTo(1)]);
    expect(allowed(hearing('Make the coffee zero.'), INSTANT, 2)).toEqual([
      intentOf.removal(),
      intentOf.setTo(0),
    ]);
    expect(allowed(hearing('One more tea.'), TEA, 1)).toEqual([intentOf.changeBy(1)]);
    expect(allowed(hearing('Check the bread price.'), BREAD, 1)).toEqual([
      intentOf.review('price'),
    ]);
    expect(allowed(hearing('Can they check the rice discount?'), RICE, 1)).toEqual([
      intentOf.review('discount'),
    ]);
    expect(allowed(hearing('Make the bread eighty rupees.'), BREAD, 1)).toEqual([
      intentOf.review('price'),
    ]);
  });

  it('[T04] an amount that is not a count allows no change at all', () => {
    for (const words of [
      'Take some of the coffee off.',
      'Remove half the coffee.',
      'Remove most of the coffee.',
      'Change the coffee.',
      'Add more coffee.',
    ]) {
      expect(allowed(hearing(words), INSTANT, 2), words).toEqual([]);
    }
  });

  it('[T04] "both" is a removal only of a line of two', () => {
    expect(allowed(hearing('Remove both coffees.'), INSTANT, 2)).toEqual([
      intentOf.removal(),
      intentOf.setTo(0),
    ]);
    expect(allowed(hearing('Remove both coffees.'), INSTANT, 3)).toEqual([]);
  });

  it('[T04] a named item must be the target, and the only item the words name', () => {
    expect(allowed(hearing('Remove the bread.'), RICE, 1)).toEqual([]);
    // With both coffees on the bill, "coffee" names two items: neither is the target.
    const both = new Set([...ON_SAMPLE_BILL, FILTER]);
    expect(allowed(hearing('Remove the coffee.', null, both), INSTANT, 2)).toEqual([]);
    expect(allowed(hearing('Remove the instant one.', null, both), INSTANT, 2)).toEqual([
      intentOf.removal(),
      intentOf.setTo(0),
    ]);
    // With only instant coffee on the bill, "coffee" names it.
    expect(allowed(hearing('Remove the coffee.'), INSTANT, 2)).toEqual([
      intentOf.removal(),
      intentOf.setTo(0),
    ]);
  });

  it('[T04] a pronoun, an ordinal or no item leaves the item to the memory, and names none', () => {
    expect(allowed(hearing('Make it one.'), INSTANT, 2)).toEqual([intentOf.setTo(1)]);
    expect(allowed(hearing('One fewer.'), INSTANT, 2)).toEqual([intentOf.changeBy(-1)]);
    expect(allowed(hearing('Remove the second one.'), FILTER, 1)).toEqual([
      intentOf.removal(),
      intentOf.setTo(0),
    ]);
  });

  it('[T04] words that take no form allow no change, whatever the proposal', () => {
    for (const words of [
      'Get rid of the bread.',
      'Could they have removed the bread?',
      'Did they remove the bread?',
      'Was the bread removed?',
      'Would it be cheaper to remove the bread?',
      'I want none of the coffee removed.',
      'Make the coffee one, not two.',
    ]) {
      for (const target of [BREAD, INSTANT]) {
        expect(allowed(hearing(words), target, 2), words).toEqual([]);
      }
    }
  });

  it('[T04] after "Which ... do you mean?", the item named, its place or a yes gives the task\'s change', () => {
    const which = pendingOf('whichItem', [INSTANT, FILTER], 'Remove coffee.');
    const both = new Set([...ON_SAMPLE_BILL, FILTER]);
    expect(allowed(hearing('The instant one.', which, both), INSTANT, 2)).toEqual([
      intentOf.removal(),
      intentOf.setTo(0),
    ]);
    expect(allowed(hearing('The instant one.', which, both), FILTER, 1)).toEqual([]);
    expect(allowed(hearing('The second one.', which, both), FILTER, 1)).toEqual([
      intentOf.removal(),
      intentOf.setTo(0),
    ]);
    expect(allowed(hearing('The second one.', which, both), INSTANT, 2)).toEqual([]);
    const doYouMean = pendingOf('whichItem', [INSTANT], 'Make the coffee one.');
    expect(allowed(hearing('Yes.', doYouMean), INSTANT, 2)).toEqual([intentOf.setTo(1)]);
    expect(allowed(hearing('Yes, that one.', doYouMean), INSTANT, 2)).toEqual([intentOf.setTo(1)]);
    // An item not offered, or a task whose own words take no form, gives no change.
    expect(allowed(hearing('The bread.', doYouMean), BREAD, 1)).toEqual([]);
    const noForm = pendingOf('whichItem', [INSTANT], 'The coffee.');
    expect(allowed(hearing('Yes.', noForm), INSTANT, 2)).toEqual([]);
  });

  it('[T04] after "How many should remain?", only a count, as the quantity that should remain', () => {
    const howMany = pendingOf('howManyRemain', [INSTANT], 'Take some of the coffee off.');
    expect(allowed(hearing('One.', howMany), INSTANT, 3)).toEqual([intentOf.setTo(1)]);
    expect(allowed(hearing('Keep two coffees.', howMany), INSTANT, 3)).toEqual([intentOf.setTo(2)]);
    expect(allowed(hearing('None.', howMany), INSTANT, 3)).toEqual([
      intentOf.removal(),
      intentOf.setTo(0),
    ]);
    for (const words of ['Two teas.', 'One?', 'Remove one.', 'The instant one.', 'Yes.']) {
      expect(allowed(hearing(words, howMany), INSTANT, 3), words).toEqual([]);
    }
    // The answer counts only for the item the question was about.
    expect(allowed(hearing('One.', howMany), TEA, 3)).toEqual([]);
  });

  it('[T04] an answer to a task whose words cannot make a change gives no change', () => {
    for (const pending of [
      pendingOf('howManyRemain', [INSTANT], 'How many coffees?'),
      pendingOf('howManyRemain', [INSTANT], 'Check the coffee price.'),
      pendingOf('howManyRemain', [INSTANT], 'Take some of the coffee off.', true),
      pendingOf('whichItem', [INSTANT], 'Remove the coffee.', true),
    ]) {
      for (const words of ['One.', 'Yes.', 'The instant one.']) {
        expect(allowed(hearing(words, pending), INSTANT, 3), words).toEqual([]);
      }
    }
  });

  it('[T04] a request said as the answer is read as a request', () => {
    const howMany = pendingOf('howManyRemain', [INSTANT], 'Take some of the coffee off.');
    expect(allowed(hearing('Make it one.', howMany), INSTANT, 3)).toEqual([intentOf.setTo(1)]);
  });

  it('[T04] a review needs an item the words refer to, and someone other than the caller', () => {
    expect(allowed(hearing('Check its price.'), BREAD, 1)).toEqual([intentOf.review('price')]);
    expect(allowed(hearing('Can they check the bread price?'), BREAD, 1)).toEqual([
      intentOf.review('price'),
    ]);
    for (const words of [
      'Check the prices.',
      'Check the discounts.',
      'Can I check the bread price?',
      'Can we check the bread discount?',
      'I want to check the bread price.',
    ]) {
      expect(allowed(hearing(words), BREAD, 1), words).toEqual([]);
    }
  });

  it('[T04] words the length limit cut allow no change, as a request or as an answer', () => {
    const cut = (words: string, pending: Pending | null = null, onBill = ON_SAMPLE_BILL) =>
      hearing(words, pending, onBill, false);
    expect(allowed(cut('Remove the bread.'), BREAD, 1)).toEqual([]);
    const which = pendingOf('whichItem', [INSTANT, FILTER], 'Remove coffee.');
    const both = new Set([...ON_SAMPLE_BILL, FILTER]);
    expect(allowed(cut('The instant one.', which, both), INSTANT, 2)).toEqual([]);
    // The same words read in full allow the change.
    expect(allowed(hearing('The instant one.', which, both), INSTANT, 2)).toEqual([
      intentOf.removal(),
      intentOf.setTo(0),
    ]);
  });
});
