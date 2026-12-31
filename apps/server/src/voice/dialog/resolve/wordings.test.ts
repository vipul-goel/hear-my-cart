import { describe, expect, it } from 'vitest';

import {
  ASKS_HOW_MANY,
  ASKS_WHICH,
  BOTH_COFFEES,
  BREAD,
  CHANGES_SOMETHING,
  CHECKS_DISCOUNT,
  CHECKS_EITHER,
  CHECKS_PRICE,
  CLARIFY,
  COFFEE,
  COFFEE_AT_THREE,
  FILTER,
  NOT_ALL_HEARD,
  NO_REQUEST,
  REMOVES,
  RICE,
  SETTLES_NOTHING,
  TEA,
  askingAbout,
  changeBy,
  changeIn,
  checkEveryHarness,
  counts,
  expectGives,
  harness,
  leaves,
  otherwiseOf,
  removal,
  reviewOf,
  setTo,
  type Gives,
  type Harness,
  type Subject,
} from './test-support.js';

/*
 * A list of plain sentences, and near misses of them, each with everything it gives. Every sentence
 * is said once for each change a reply can propose: a removal, quantities, changes by an amount and
 * both reviews. The changes listed for it come out, exactly as proposed, and no other one does; what
 * every other proposal ends in is listed too.
 */

checkEveryHarness();

/** A sentence, the item it is about, what it gives, and whether that item was spoken of before. */
type Row = readonly [words: string, item: Subject, gives: Gives, spokenOf: boolean];

const say = (item: Subject, gives: Gives, ...all: readonly string[]): readonly Row[] =>
  all.map((words) => [words, item, gives, false]);
/** Sentences that name no item, right after a question about the coffee. */
const sayOfIt = (gives: Gives, ...all: readonly string[]): readonly Row[] =>
  all.map((words) => [words, COFFEE, gives, true]);

const check = async ([words, item, gives, spokenOf]: Row): Promise<void> => {
  await expectGives(words, item, gives, async () => {
    const h = harness({
      lines: COFFEE_AT_THREE,
      answer: askingAbout('Instant coffee', 'linePrice'),
    });
    if (spokenOf) await h.say('How much is the instant coffee?');
    return h;
  });
};

describe('[F04] requests said plainly', () => {
  const REQUESTS: readonly Row[] = [
    ...say(BREAD, REMOVES, 'Remove the bread.', 'Delete the bread.', 'Take the bread off.'),
    ...say(BREAD, REMOVES, 'Take out the bread.', "I'd like the bread taken off."),
    ...say(BREAD, REMOVES, 'Have the bread taken off.', 'Get the bread removed.'),
    ...say(BREAD, REMOVES, 'The bread needs removing.', 'The bread needs to be removed.'),
    ...say(RICE, REMOVES, 'Set the rice to zero.', 'I want the rice removed.'),
    ...say(TEA, REMOVES, 'Remove the packet of tea.'),
    ...say(COFFEE, REMOVES, 'Drop the instant coffee.', 'Remove coffee', 'Remove the instant one.'),
    ...say(COFFEE, REMOVES, 'Remove all of the coffee.', 'Remove all the coffee.'),
    ...say(COFFEE, REMOVES, 'Take all the coffee off.', 'Set the coffee to none.'),
    ...say(COFFEE, REMOVES, 'Make the coffee zero.', 'The coffee needs taking off.'),
    ...sayOfIt(REMOVES, 'Remove it.', 'Remove them.', 'Remove that one.', 'Remove the second one.'),
    ...sayOfIt(REMOVES, 'Remove all of them.', 'Take it off.', 'Take off all of them.'),
    ...sayOfIt(REMOVES, 'We need it removed.'),

    // "Both" of three is two of them: one remains, and never none.
    ...say(COFFEE, leaves(1), 'Remove both coffees.', 'Take both coffees off.'),
    ...sayOfIt(leaves(1), 'Remove both of them.', 'Remove both.', 'Take both off.'),

    ...say(COFFEE, leaves(2), 'Remove one coffee.', 'Remove a packet of coffee.'),
    ...say(COFFEE, leaves(2), 'Take one coffee off.', 'Take one coffee off', 'One fewer coffee'),
    ...say(COFFEE, leaves(2), 'Reduce the coffee by one.', 'Make the instant one two.'),
    ...sayOfIt(leaves(2), 'Remove one of them.', 'Remove one.', 'Take a packet off.'),
    ...sayOfIt(leaves(2), 'Take one off.', 'Take 1 of them off.', 'One fewer.'),
    ...say(COFFEE, leaves(1), 'Remove two coffees.', 'Take off two coffees.', 'Two less coffees.'),
    ...say(COFFEE, leaves(1), 'Make the coffee one.', 'Change the coffee to one.'),
    ...sayOfIt(leaves(1), 'Make it one.', 'Make it 1.', 'Make it one packet.', 'Change it to one.'),
    ...sayOfIt(leaves(1), 'Reduce it to one.', 'Reduce it from three to one.', 'Lower it by two.'),
    ...say(RICE, leaves(3), 'Increase the rice to three bags.'),
    ...say(RICE, leaves(2), 'Increase the rice by one.'),
    ...say(TEA, leaves(2), 'One more tea', 'Add a box of tea.'),
    ...say(COFFEE, leaves(4), 'Add one coffee.', 'Add one extra coffee.', 'Add another coffee.'),
    ...sayOfIt(leaves(4), 'One more.', 'Add another one.', 'Add another.', 'Raise it by one.'),
    ...say(COFFEE, leaves(5), 'Two more packets of coffee.'),
    ...sayOfIt(leaves(5), 'Add two extra.'),

    ...say(BREAD, CHECKS_PRICE, 'Check the bread price.', "I'd like the bread price checked."),
    ...say(BREAD, CHECKS_PRICE, 'Ask for the bread price review.'),
    ...say(TEA, CHECKS_PRICE, 'Review the tea cost.', 'Check the price of the tea.'),
    ...say(TEA, CHECKS_PRICE, 'I want the tea price reviewed.'),
    ...say(TEA, CHECKS_PRICE, 'Ask the cashier for a price review of the tea.'),
    ...sayOfIt(CHECKS_PRICE, 'Check its price.', 'Check the price of it.'),
    ...sayOfIt(CHECKS_PRICE, 'Check the price for that one.'),
    ...say(BREAD, CHECKS_PRICE, 'Make the bread eighty rupees.', 'Make the bread ₹80.'),
    ...say(BREAD, CHECKS_PRICE, 'Set the bread to rs 80.'),
    ...say(RICE, CHECKS_DISCOUNT, 'Check the rice discount.', 'Review the rice offer.'),
    ...say(RICE, CHECKS_DISCOUNT, 'Check the rice promotion.', 'Check the discount on the rice.'),
    ...say(RICE, CHECKS_DISCOUNT, 'I want the rice discount reviewed.'),
    ...say(RICE, CHECKS_DISCOUNT, 'We want the rice offer checked.'),
    ...say(RICE, CHECKS_DISCOUNT, 'Ask for the rice discount review.'),
    ...say(RICE, CHECKS_DISCOUNT, 'Please ask for the rice discount review.'),
    ...say(RICE, CHECKS_DISCOUNT, 'Ask them for a discount review on the rice.'),
    ...say(TEA, CHECKS_DISCOUNT, 'Check the offer for the tea.'),
    ...sayOfIt(CHECKS_DISCOUNT, 'Check its discount.', 'Check the discount on it.'),

    ...say(COFFEE, ASKS_HOW_MANY, 'Take some of the coffee off.', 'Take some of the coffee off'),
    ...say(COFFEE, ASKS_HOW_MANY, 'Take half the coffee off.', 'Remove half the coffee.'),
    ...say(COFFEE, ASKS_HOW_MANY, 'Remove most of the coffee.', 'Reduce the coffee.'),
    ...say(COFFEE, ASKS_HOW_MANY, 'Add more coffee.'),
    ...sayOfIt(ASKS_HOW_MANY, 'Take a few off.', 'Remove some of them.', 'Add some.'),
    ...say(BREAD, CHANGES_SOMETHING, 'Change the bread.'),
    ...say(COFFEE, CHANGES_SOMETHING, 'Change the coffee.'),
    ...sayOfIt(CHANGES_SOMETHING, 'Change it.'),

    // Two is not the quantity on the bill: which of the two numbers is wrong is not known.
    ...say(COFFEE, ASKS_HOW_MANY, 'Change the coffee from two to one.'),
    // More than any of the proposals: see the test of ninety-eight below.
    ...say(COFFEE, ASKS_HOW_MANY, 'Add ninety-eight more coffees'),
    ...sayOfIt(ASKS_HOW_MANY, 'Ninety-eight more of them.'),
    // A long run of number words is taken out before the words are read.
    ...say(COFFEE, NOT_ALL_HEARD, 'Make the coffee a hundred and fifty.'),
  ];

  it.each(REQUESTS)('[F04] "%s"', async (...row) => {
    await check(row);
  });

  it('[F04] ninety-eight more than one is ninety-nine, and more than three is out of range', async () => {
    for (const words of ['Add ninety-eight more teas', 'Ninety-eight more boxes of tea.']) {
      const h = harness({ answer: changeBy('Tea', 98) });
      expect(changeIn(h, await h.say(words), TEA), words).toBe(99);
    }
    const h = harness({ lines: COFFEE_AT_THREE, answer: changeBy('Instant coffee', 98) });
    expect(await h.say('Add ninety-eight more coffees')).toEqual({
      kind: 'refuse',
      reason: 'quantityOutOfRange',
      item: h.item('COF-I'),
    });
  });

  it('[F04] "both" is the whole line only of a line of two', async () => {
    for (const words of ['Remove both coffees.', 'Take both coffees off.', 'Remove two coffees.']) {
      await expectGives(words, COFFEE, REMOVES, () => Promise.resolve(harness()), 2);
    }
  });
});

describe('[F04] sentences close to a request', () => {
  const CLOSE: readonly Row[] = [
    // Requests in other words, which the proposal decides and nothing speaks against.
    ...say(BREAD, REMOVES, 'Get rid of the bread.', 'Remove the bread, I was overcharged.'),
    ...say(BREAD, REMOVES, "Remove the bread, it's too expensive."),
    ...sayOfIt(REMOVES, 'Would you mind dropping it?', 'Drop all of them.', 'I want it dropped.'),
    ...say(COFFEE, leaves(1), 'Remove all but one coffee.', 'Make the coffee one, not two.'),
    ...sayOfIt(leaves(1), 'Drop both.', 'Take both.'),
    ...say(COFFEE, leaves(2), 'Take one coffee.', 'Take one coffee off, I have two.'),
    ...say(COFFEE, leaves(2), "Take one coffee off, don't take two."),
    ...sayOfIt(leaves(2), 'Drop one.', 'One fewer, I think.'),
    ...say(COFFEE, leaves(4), 'Another coffee.'),
    ...say(BREAD, CHECKS_PRICE, 'Reduce the bread to ₹80.', 'Reduce the bread to eighty rupees.'),
    ...say(BREAD, CHECKS_PRICE, '₹45 is wrong, check the bread price.', 'Make the bread cheaper.'),
    ...say(BREAD, CHECKS_PRICE, 'Forty-five rupees is wrong, check the bread price.'),
    ...say(BREAD, CHECKS_PRICE, 'Change the bread price.'),
    ...say(COFFEE, CHECKS_PRICE, 'Check the price of two coffees.'),
    ...say(COFFEE, CHECKS_PRICE, 'Ask for the price review of two coffees.'),
    ...sayOfIt(CHECKS_PRICE, 'Check their price.', 'Check the price.', 'I want its price checked.'),
    ...sayOfIt(CHECKS_PRICE, 'Ask for a price review.'),
    ...say(RICE, CHECKS_DISCOUNT, 'Remove the discount on the rice.'),
    ...say(RICE, CHECKS_DISCOUNT, 'Remove the promotion on the rice.'),
    ...say(RICE, CHECKS_DISCOUNT, 'Check the discount on two bags of rice.'),
    ...say(RICE, CHECKS_DISCOUNT, 'I want the rice discount.', 'Ask for the rice discount.'),
    ...sayOfIt(CHECKS_DISCOUNT, 'Check the discount.'),
    ...say(BREAD, CHECKS_EITHER, 'Check the bread.', 'The bread needs checking.'),
    ...sayOfIt(CHECKS_EITHER, 'Ask for a review.'),
    ...say(COFFEE, CHANGES_SOMETHING, 'Change the coffee to the instant one.'),
    ...say(BREAD, CHANGES_SOMETHING, 'Do something about the bread.'),

    // Requests that leave the quantity open.
    ...say(COFFEE, ASKS_HOW_MANY, 'Remove the coffee, but not both.', 'Take all the coffee.'),
    ...say(COFFEE, ASKS_HOW_MANY, 'Remove one coffee or two.', 'Make the coffee one or two.'),
    ...say(COFFEE, ASKS_HOW_MANY, 'Make the coffee one, no, two.', 'Make the coffee two to three.'),
    ...say(
      COFFEE,
      ASKS_HOW_MANY,
      'Change the coffee from two.',
      'Add coffee.',
      'Take some coffee.',
    ),
    ...say(COFFEE, ASKS_HOW_MANY, 'Reduce the coffee by half.', 'One extra coffee.'),
    ...say(COFFEE, ASKS_HOW_MANY, 'Two extra packets of coffee.'),
    ...say(BREAD, ASKS_HOW_MANY, 'Take the bread.'),
    ...say(RICE, ASKS_HOW_MANY, 'Increase the rice by a lot.'),
    ...sayOfIt(ASKS_HOW_MANY, 'Remove one, no, two.', 'One extra, I think.', 'One extra.'),
    ...sayOfIt(ASKS_HOW_MANY, 'Remove some of it later.', 'Add more later.'),

    // Checks of every price or offer: the call checks one item.
    ...sayOfIt(ASKS_WHICH, 'Check prices.', 'Check the prices.', 'Can you check the prices?'),
    ...sayOfIt(ASKS_WHICH, 'Check the discounts.', 'Can you check the offers?'),

    ...sayOfIt(SETTLES_NOTHING, 'Drop it.', 'Drop that.'),
    ...sayOfIt(SETTLES_NOTHING, "I'm not interested in anything.", "I'm not interested."),

    // What was done, what is so, and what is only to be told.
    ...say(BREAD, NO_REQUEST, 'Removed the bread.', 'They took the bread off.'),
    ...say(BREAD, NO_REQUEST, 'Had the bread removed.', 'Looks like the bread was removed.'),
    ...say(BREAD, NO_REQUEST, 'I want to confirm the bread was removed.'),
    ...say(BREAD, NO_REQUEST, 'I need to know if the bread was removed.'),
    ...say(BREAD, NO_REQUEST, 'The bread needed removing.', 'The bread price was checked.'),
    ...say(BREAD, NO_REQUEST, 'I want the bread price.', 'Ask for the bread price.'),
    ...say(BREAD, NO_REQUEST, 'I asked for the bread price review.'),
    ...say(COFFEE, NO_REQUEST, 'The cashier set the coffee to one.'),
    ...say(COFFEE, NO_REQUEST, 'I want none of the coffee removed.'),
    ...sayOfIt(NO_REQUEST, 'The cashier took one off.', 'One fell off.', 'They added one more.'),
    ...say(RICE, NO_REQUEST, 'I wanted the rice discount reviewed.'),
    ...say(RICE, NO_REQUEST, 'I want to know if the rice discount was reviewed.'),
    ...say(RICE, NO_REQUEST, 'The rice discount was reviewed.'),
    ...say(RICE, NO_REQUEST, 'I asked for the rice discount review.'),
    ...say(RICE, NO_REQUEST, 'Did you ask for the rice discount review?'),
    ...say(RICE, NO_REQUEST, "Don't ask for the rice discount review."),
    ...say(RICE, NO_REQUEST, 'Ask about the rice discount review.'),
  ];

  it.each(CLOSE)('[F04] "%s"', async (...row) => {
    await check(row);
  });
});

describe('[F04] requests with other words around them', () => {
  const AROUND: readonly Row[] = [
    ...['you', 'they', 'the cashier'].flatMap((person) =>
      ['Can', 'Could', 'Will', 'Would'].flatMap((modal) =>
        say(BREAD, REMOVES, `${modal} ${person} remove the bread?`),
      ),
    ),
    ...say(
      BREAD,
      REMOVES,
      'Can someone remove the bread?',
      'Tell the cashier to remove the bread.',
    ),
    ...say(BREAD, REMOVES, 'Can you ask the cashier to remove the bread?'),
    ...say(BREAD, REMOVES, 'Can I remove the bread?', 'Can we remove the bread'),
    ...say(BREAD, REMOVES, 'Would you mind removing the bread?', 'You remove the bread.'),
    ...say(BREAD, REMOVES, 'Would you mind if I removed the bread?'),
    ...say(BREAD, REMOVES, 'If you could remove the bread, please.'),
    ...say(BREAD, REMOVES, 'Have the cashier take the bread off.', 'Get them to remove the bread.'),
    ...say(BREAD, REMOVES, 'I want them to remove the bread.', 'I want to remove the bread.'),
    ...say(COFFEE, leaves(2), 'Could you please take one coffee off?'),
    ...say(
      COFFEE,
      leaves(2),
      'Could I please take one coffee off?',
      'I need to take one coffee off.',
    ),
    ...say(COFFEE, leaves(2), 'Do you mind taking one coffee off?'),
    ...sayOfIt(leaves(2), 'I need one less.'),
    ...say(
      COFFEE,
      leaves(1),
      'Let them make the coffee one.',
      "I'd like you to make the coffee one.",
    ),
    ...sayOfIt(leaves(1), 'Ask them to make it one.', 'Can you make it one?', 'Can I make it one?'),
    ...sayOfIt(leaves(1), 'Could you ask them to make it one?', 'Okay. Ask them to make it one.'),
    ...say(COFFEE, leaves(4), 'I want one more coffee.', 'Can I have one more coffee?'),
    ...say(BREAD, CHECKS_PRICE, 'Can they check the bread price?'),
    ...say(BREAD, CHECKS_PRICE, 'Can someone check the bread price?'),
    ...say(BREAD, CHECKS_PRICE, 'Would you mind asking them to check the bread price?'),
    ...say(BREAD, CHECKS_PRICE, 'I want them to check the bread price.'),
    ...say(BREAD, CHECKS_PRICE, 'Could I ask them to check the bread price?'),
    ...say(BREAD, CHECKS_PRICE, 'I want to ask them to check the bread price.'),
    ...say(BREAD, CHECKS_PRICE, 'Can I make the bread eighty rupees?'),
    // A caller who wants to check a price or an offer asks for the review of it.
    ...say(BREAD, CHECKS_PRICE, 'Can I check the bread price?', 'I want to check the bread price.'),
    ...say(BREAD, CHECKS_DISCOUNT, 'Can we check the bread discount?'),
    ...say(TEA, CHECKS_PRICE, 'Could I check the price of the tea?'),
    ...say(TEA, CHECKS_PRICE, "I'd like to check the price of the tea."),
    ...say(RICE, CHECKS_DISCOUNT, 'Can we check the rice discount?'),
    ...say(RICE, CHECKS_DISCOUNT, 'I need to check the rice discount.'),
    ...say(COFFEE, CHECKS_PRICE, 'Can I check the coffee price?'),
    ...say(RICE, CHECKS_DISCOUNT, 'Ask them to check the rice discount.'),
    ...say(RICE, CHECKS_DISCOUNT, 'Can they check the rice discount?'),
    ...say(RICE, CHECKS_DISCOUNT, 'Could somebody check the rice discount?'),
    ...say(BREAD, CHECKS_EITHER, 'Ask them to check the bread.'),
    ...say(BREAD, ASKS_HOW_MANY, 'I want the bread.'),

    ...say(BREAD, REMOVES, 'Okay, so, remove the bread.', 'Um, actually, remove the bread.'),
    ...say(BREAD, REMOVES, 'Yes, remove the bread.', 'Please remove the bread.'),
    ...say(BREAD, REMOVES, 'Now remove the bread.', 'Remove the bread, please.'),
    ...say(BREAD, REMOVES, 'Remove the bread please', 'Remove the bread, thank you.'),
    ...say(BREAD, REMOVES, 'Remove the bread. Thanks.', 'Remove the bread if possible.'),
    ...say(BREAD, REMOVES, 'Okay. Remove the bread.', 'Um. Remove the bread.'),
    ...say(BREAD, REMOVES, 'Yes. Remove the bread.', 'So. Um. Remove the bread.'),
    ...say(BREAD, REMOVES, 'No. Remove the bread.', 'No, remove the bread.'),
    ...say(BREAD, REMOVES, 'Wait, remove the bread.', 'Remove the bread now.'),
    ...say(BREAD, REMOVES, 'I think we should remove the bread.'),
    // What is said last is what is asked for.
    ...say(COFFEE, REMOVES, 'Leave the coffee, remove it.'),
  ];

  it.each(AROUND)('[F04] "%s"', async (...row) => {
    await check(row);
  });

  const NOT_ASKED: readonly Row[] = [
    ...say(BREAD, NO_REQUEST, 'Ask them if they removed the bread.', 'Did they remove the bread?'),
    ...say(BREAD, NO_REQUEST, 'Could they have removed the bread?', 'Was the bread removed?'),
    ...say(BREAD, NO_REQUEST, 'Could they have removed the bread by mistake?'),
    ...say(BREAD, NO_REQUEST, 'Would it be cheaper to remove the bread?'),
    ...say(BREAD, NO_REQUEST, 'Will I remove the bread?', 'Have they removed the bread?'),
    ...say(BREAD, NO_REQUEST, 'Can you tell me if they removed the bread?'),
    ...say(BREAD, NO_REQUEST, 'If they removed the bread, tell me.', 'You removed the bread.'),
    ...say(BREAD, NO_REQUEST, 'I want to know if the bread was removed.'),
    ...say(BREAD, NO_REQUEST, 'Okay. They removed the bread.', 'Stop removing the bread.'),
    ...say(COFFEE, NO_REQUEST, 'You set the coffee to one.'),
    ...say(COFFEE, NO_REQUEST, 'Please find out if one coffee was taken off.'),
    ...say(COFFEE, NO_REQUEST, 'The instant one. They brought one back.'),
    ...say(COFFEE, NO_REQUEST, 'Remove the coffee but keep the instant one.'),
    ...sayOfIt(NO_REQUEST, 'You set it to one.', 'Get them to tell me the total.'),
    ...sayOfIt(NO_REQUEST, 'I want you to find out if one came off.'),
    ...sayOfIt(NO_REQUEST, 'Please look up whether one more was added.'),
    ...say(BREAD, NOT_ALL_HEARD, 'Remove the bread one two three four five six.'),
    ...say(BREAD, NOT_ALL_HEARD, 'One two three four five six remove the bread.'),
  ];

  it.each(NOT_ASKED)('[F04] "%s"', async (...row) => {
    await check(row);
  });

  it('[F04] of two requests the proposed one comes out, and the other is named', async () => {
    for (const [words, answer, sku, proposal, left] of [
      ['Remove the bread. Remove the rice.', removal('Bread'), 'BRD', 'remove', ['remove', 'RIC']],
      ['Remove the bread; the rice too.', removal('Bread'), 'BRD', 'remove', ['remove', 'RIC']],
      ['Remove both the bread and the rice.', removal('Bread'), 'BRD', 'remove', ['remove', 'RIC']],
      [
        'Check the rice discount and the bread price.',
        reviewOf('Rice', 'discount'),
        'RIC',
        'discountReview',
        ['price', 'BRD'],
      ],
      [
        'Check the rice discount and the bread price.',
        reviewOf('Bread', 'price'),
        'BRD',
        'priceReview',
        ['discount', 'RIC'],
      ],
    ] as const) {
      const h = harness({ answer });
      expect(await h.say(words), words).toEqual({
        kind: 'change',
        change: { lineId: h.lineOf(sku), proposal: { kind: proposal } },
        beside: { questions: [], more: false, left: [{ what: left[0], item: h.item(left[1]) }] },
      });
    }
    const h = harness({ answer: removal('Instant coffee') });
    expect(await h.say('Remove both coffees and the bread.')).toMatchObject({
      kind: 'change',
      change: { lineId: h.lineOf('COF-I'), proposal: { kind: 'remove' } },
      beside: { left: [{ what: 'remove', item: h.item('BRD') }] },
    });
  });
});

describe('[F04] a number without a verb goes the way of the request beside it', () => {
  const NUMBERS: readonly Row[] = [
    ...say(COFFEE, leaves(1), 'Two coffees, take them off.', 'Two coffees, please, take them off.'),
    ...say(COFFEE, leaves(1), 'Just one coffee, take the rest off.', 'Make the coffee, um, one.'),
    ...say(COFFEE, leaves(1), 'Take the coffees off, just leave one.'),
    ...say(COFFEE, leaves(2), 'The coffee, one, take it off.', 'Take the coffee off, one packet.'),
    ...say(COFFEE, leaves(2), 'One coffee too many, take it off.'),
    ...say(COFFEE, leaves(5), 'Add coffee, two.'),
    // One to keep, or one to take: the caller is asked.
    ...say(COFFEE, ASKS_HOW_MANY, 'Take the coffee off, just one.', 'Reduce the coffee, two.'),
    ...sayOfIt(ASKS_HOW_MANY, 'Take one off, sorry, two.'),
  ];

  it.each(NUMBERS)('[F04] "%s"', async (...row) => {
    await check(row);
  });
});

describe('[F04] an item and a number, and no verb', () => {
  const COUNTED: readonly Row[] = [
    ...say(COFFEE, counts(2), 'Two coffees.', 'Two coffees', '2 coffees.', 'Um, two coffees.'),
    ...say(COFFEE, counts(2), 'Okay, two coffees.', 'Two packets of instant coffee.'),
    ...say(COFFEE, counts(2), 'Coffee, two.', 'The coffee, two.', 'Two of the coffees.'),
    ...say(COFFEE, counts(1), 'One coffee.', 'One packet of coffee.', 'Coffee, one, not three.'),
    ...say(COFFEE, counts(0), 'Zero coffees.', 'None of the coffee.'),
    ...say(TEA, counts(2), 'Two teas.', 'Two boxes of tea.', 'Tea. Two.'),
    ...say(RICE, counts(2), 'Two bags of rice.'),
    ...say(BREAD, counts(2), 'Two loaves of bread.', 'Two loaves.'),
    // Two numbers, or more than any proposal: the call asks.
    ...say(COFFEE, { changes: [], otherwise: ['howMany'] }, 'One or two coffees.', 'Nine coffees.'),

    // The number is a size, or says which ones are meant.
    ...say(COFFEE, SETTLES_NOTHING, 'The two coffees.', 'Both coffees.', 'The 200 gram coffee.'),
    ...say(COFFEE, SETTLES_NOTHING, 'The instant one.', 'The coffee.', 'A coffee.'),
    ...say(RICE, SETTLES_NOTHING, 'Five kilo rice.'),
    // A yes answers something, such as a request that was read back, and asks for nothing new.
    ...say(COFFEE, SETTLES_NOTHING, 'Yes, one coffee.', 'Yes one coffee', 'Yeah, two coffees.'),
    ...say(COFFEE, SETTLES_NOTHING, 'One coffee, yes.', 'Yes. One coffee.', 'Sure, one coffee.'),
    // No item is named. Only coffee comes in packets.
    ...sayOfIt(SETTLES_NOTHING, 'Two.', 'Two of them.'),
    ...sayOfIt(counts(2), 'Two packets.'),

    // A question, or words that say what is there.
    ...say(COFFEE, NO_REQUEST, 'Two coffees?', 'Um, two coffees?', 'Two coffees, right?'),
    ...say(COFFEE, NO_REQUEST, 'Two coffees. Is that right?', 'Two coffees, is that right?'),
    ...say(COFFEE, NO_REQUEST, 'Two coffees, how much is that?', 'There are two coffees.'),
    ...say(COFFEE, NO_REQUEST, 'Two coffees were scanned.', 'Two coffees, they added one.'),
  ];

  it.each(COUNTED)('[F04] "%s"', async (...row) => {
    await check(row);
  });

  it('[F04] with a number that fits two items the call asks which, and the answer completes it', async () => {
    const h = harness({ lines: BOTH_COFFEES, answer: setTo('Filter coffee', 2) });
    const question = await h.say('Two coffees.');
    expect(otherwiseOf(question)).toBe('which');
    expect(h.resolver.asksAboutChange?.(question)).toBe(true);
    expect(changeIn(h, await h.say('The filter one.'), FILTER)).toBe(2);
  });

  it('[F04] of two items with a number each, the first is taken up and the other is named', async () => {
    const h = harness({ lines: COFFEE_AT_THREE, answer: setTo('Instant coffee', 2) });
    expect(await h.say('Two coffees and two teas.')).toEqual({
      kind: 'change',
      change: { lineId: h.lineOf('COF-I'), proposal: { kind: 'setQuantity', quantity: 2 } },
      beside: { questions: [], more: false, left: [{ what: 'quantity', item: h.item('TEA') }] },
    });
  });
});

/* Answers to the call's own question. */

type AnswerRow = readonly [words: string, item: Subject, gives: Gives];
const answers = (item: Subject, gives: Gives, ...all: readonly string[]): readonly AnswerRow[] =>
  all.map((words) => [words, item, gives]);

describe('[F04] answers to "Which coffee do you mean?" about a removal', () => {
  const askWhich = async (): Promise<Harness> => {
    const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
    await h.say('Remove coffee.');
    return h;
  };
  /** The item is chosen: the task's own words ask for its removal, and for nothing else. */
  const CHOSEN: Gives = { changes: [0], otherwise: ['limit', 'recover'] };
  /** No item is chosen: it is asked once more, which is once too often. */
  const NOT_CHOSEN: Gives = { changes: [], otherwise: ['limit'] };
  const DECLINED: Gives = { changes: [], otherwise: ['declined'] };

  const ANSWERS: readonly AnswerRow[] = [
    ...answers(COFFEE, CHOSEN, 'The instant one.', 'The instant one', 'Instant coffee.'),
    ...answers(COFFEE, CHOSEN, 'Yes, the instant one.', 'Yes. The instant one.', 'The first.'),
    ...answers(COFFEE, CHOSEN, 'Okay. The instant one.'),
    ...answers(FILTER, CHOSEN, 'The filter coffee, please.', 'The second one.', 'Second one.'),
    ...answers(FILTER, CHOSEN, 'The last one.'),
    // The other coffee than the one the reply says.
    ...answers(COFFEE, SETTLES_NOTHING, 'The second one.', 'Second one.', 'The last one.'),
    ...answers(FILTER, SETTLES_NOTHING, 'The instant one.', 'The first.'),
    // Something else than what was asked about.
    ...answers(BREAD, SETTLES_NOTHING, 'The bread.'),
    // An item the question did not offer, with a number: a new request, and no answer.
    ...answers(TEA, counts(2), 'Two teas.'),
    ...answers(COFFEE, NOT_CHOSEN, 'Yes.', 'Yes, that one.', "That's right.", 'Yeah, yeah.'),
    ...answers(COFFEE, NOT_CHOSEN, 'That one.', 'Yes?', 'Yes, but not that one.', 'Yes. Send it.'),
    ...answers(COFFEE, NOT_CHOSEN, 'One.', 'Two packets.', 'Two coffees.', 'None.', 'Zero.'),
    ...answers(COFFEE, NOT_CHOSEN, 'Just one.', 'Keep one.', 'Leave two coffees.', 'One?'),
    ...answers(COFFEE, NOT_CHOSEN, 'One moment.', 'One or two.', 'Not two.', 'One, not two.'),
    ...answers(COFFEE, NOT_CHOSEN, 'Remove one.', 'One more.', 'One extra, I think.'),
    ...answers(COFFEE, NOT_CHOSEN, 'They made it one.', 'Not the instant one.'),
    ...answers(COFFEE, NOT_CHOSEN, 'Second.', 'Hold on a second.'),
    ...answers(COFFEE, NO_REQUEST, 'The instant one?', 'Leave the instant one.', 'The second?'),
    ...answers(COFFEE, NO_REQUEST, 'The instant one. I wonder if one came off.'),
    ...answers(COFFEE, NO_REQUEST, 'The instant one, I returned one.'),
    // A "no" is no choice, also with an item after it.
    ...answers(COFFEE, DECLINED, 'No.', 'No, the filter one.', 'No. The filter one.'),
    ...answers(FILTER, DECLINED, 'No, the filter one.', 'No. The filter one.'),
    ...answers(COFFEE, DECLINED, 'None of them.'),
  ];

  it.each(ANSWERS)('[F04] "%s"', async (words, item, gives) => {
    await expectGives(words, item, gives, askWhich, item === COFFEE ? 2 : item.on);
  });

  it('[F04] after "Do you mean instant coffee?" a yes completes the task, exactly as it was asked for', async () => {
    const doYouMean = async (): Promise<Harness> => {
      const h = harness({ answer: () => CLARIFY });
      await h.say('Remove the coffee.');
      return h;
    };
    for (const words of ['Yes.', 'Yes, that one.', "That's right.", 'Yeah, yeah.', 'That one.']) {
      await expectGives(words, COFFEE, CHOSEN, doYouMean, 2);
    }
    // Words that only hold a yes choose nothing.
    for (const words of ['Is that right?', 'They removed it, right?', 'They removed it, right.']) {
      await expectGives(words, COFFEE, NO_REQUEST, doYouMean, 2);
    }
  });
});

describe('[F04] a yes to "Do you mean instant coffee?" goes by the words that began the task', () => {
  const after = (task: string) => async (): Promise<Harness> => {
    const h = harness({ lines: COFFEE_AT_THREE, answer: () => CLARIFY });
    expect(otherwiseOf(await h.say(task)), task).toBe('which');
    return h;
  };

  it('[F04] it completes the quantity they said, and no other', async () => {
    const one: Gives = { changes: [1], otherwise: ['limit', 'recover'] };
    for (const words of ['Yes.', 'Yes, that one.']) {
      await expectGives(words, COFFEE, one, after('Make the coffee one.'));
    }
  });

  it('[F04] it makes no request of words that asked for none', async () => {
    await expectGives('Yes.', COFFEE, NO_REQUEST, after('The coffee.'));
  });
});

describe('[F04] answers to "How many should remain?"', () => {
  const askHowMany = async (): Promise<Harness> => {
    const h = harness({ lines: COFFEE_AT_THREE, answer: () => CLARIFY });
    await h.say('Take some of the coffee off.');
    return h;
  };
  /** One number is said: a reply with another one is not used, and the question stays open. */
  const says = (quantity: number): Gives => ({ changes: [quantity], otherwise: ['recover'] });
  const NONE: Gives = { changes: [0], otherwise: ['limit', 'recover'] };
  /** No number is said, or more than one: it is asked once more, which is once too often. */
  const ASKED_AGAIN: Gives = { changes: [], otherwise: ['limit'] };
  const ASKED_AGAIN_OR_UNUSABLE: Gives = { changes: [], otherwise: ['limit', 'recover'] };

  const ANSWERS: readonly AnswerRow[] = [
    ...answers(COFFEE, says(1), 'One.', 'One', 'Just one.', 'Keep one.', 'Um, one, please.'),
    ...answers(COFFEE, says(1), 'Um. One.', 'Make it one.'),
    ...answers(COFFEE, says(2), 'Two packets.', 'Two coffees.', 'Leave two coffees.'),
    ...answers(COFFEE, says(2), 'Keep two coffees.'),
    // One less than three, and one more.
    ...answers(COFFEE, says(2), 'Remove one.'),
    ...answers(COFFEE, says(4), 'One more.'),
    ...answers(COFFEE, says(0), 'Zero.'),
    ...answers(COFFEE, NONE, 'None.', 'None of them.', 'Leave none.'),
    ...answers(COFFEE, { changes: [1], otherwise: ['limit', 'recover'] }, 'One, not two.'),
    ...answers(COFFEE, SETTLES_NOTHING, 'Ninety-nine.'),
    ...answers(TEA, SETTLES_NOTHING, 'One.'),
    // Another item with a number: a new request, and no answer.
    ...answers(TEA, counts(2), 'Two teas.'),
    ...answers(BREAD, SETTLES_NOTHING, 'The bread.'),
    ...answers(COFFEE, ASKED_AGAIN, 'Yes.', 'Yeah, yeah.', 'One moment.', 'Not two.', 'Yes?'),
    ...answers(COFFEE, ASKED_AGAIN, 'Hold on a second.', 'Not the instant one.', 'Yes. Send it.'),
    ...answers(COFFEE, ASKED_AGAIN, 'Yes, but not that one.', "That's right."),
    ...answers(COFFEE, ASKED_AGAIN_OR_UNUSABLE, 'The instant one.', 'Instant coffee.', 'Second.'),
    ...answers(COFFEE, ASKED_AGAIN_OR_UNUSABLE, 'Yes, the instant one.', 'Yes. The instant one.'),
    ...answers(COFFEE, ASKED_AGAIN_OR_UNUSABLE, 'The second one.', 'Second one.', 'The last one.'),
    ...answers(COFFEE, ASKED_AGAIN, 'Yes, that one.', 'That one.'),
    ...answers(COFFEE, ASKED_AGAIN_OR_UNUSABLE, 'The first.'),
    ...answers(COFFEE, ASKED_AGAIN_OR_UNUSABLE, 'One or two.', 'One extra, I think.'),
    ...answers(COFFEE, NO_REQUEST, 'One?', 'They made it one.', 'The instant one?', 'The second?'),
    ...answers(COFFEE, NO_REQUEST, 'Leave the instant one.'),
    ...answers(COFFEE, NO_REQUEST, 'The instant one. I wonder if one came off.'),
    ...answers(COFFEE, NO_REQUEST, 'The instant one, I returned one.'),
    ...answers(COFFEE, { changes: [], otherwise: ['declined'] }, 'No.', 'No, the filter one.'),
  ];

  it.each(ANSWERS)('[F04] "%s"', async (words, item, gives) => {
    await expectGives(words, item, gives, askHowMany);
  });
});

describe('[F04] an answer to a question back that belonged to a question', () => {
  it('[F04] is never a request, whatever the reply proposes', async () => {
    for (const task of [
      'How many coffees?',
      'How much is the coffee?',
      'Was the coffee removed?',
    ]) {
      const asked = async (): Promise<Harness> => {
        const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
        const question = await h.say(task);
        expect(otherwiseOf(question), task).toBe('which');
        return h;
      };
      for (const words of ['The instant one.', 'Yes.', 'One.']) {
        await expectGives(words, COFFEE, NO_REQUEST, asked, 2);
      }
    }
  });

  it('[F04] an answer to a question about a check completes that check alone', async () => {
    const asked = async (): Promise<Harness> => {
      const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
      expect(otherwiseOf(await h.say('Check the coffee price.'))).toBe('which');
      return h;
    };
    await expectGives('The instant one.', COFFEE, CHECKS_PRICE, asked, 2);
  });
});
