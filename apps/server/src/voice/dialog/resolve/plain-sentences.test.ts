import { describe, expect, it } from 'vitest';

import type { LeftRequest } from '../types.js';
import {
  ASKS_HOW_MANY,
  BREAD,
  CHECKS_DISCOUNT,
  CHECKS_PRICE,
  COFFEE,
  COFFEE_AT_THREE,
  NO_REQUEST,
  REMOVES,
  RICE,
  SETTLES_NOTHING,
  TEA,
  askingAbout,
  changeIn,
  checkEveryHarness,
  counts,
  expectGives,
  harness,
  leaves,
  removal,
  reviewOf,
  setTo,
  type Answer,
  type Gives,
  type Subject,
} from './test-support.js';

/*
 * Plain sentences that ask for one thing, tell of something, want something left as it is, or hold
 * two tasks. Each is said once for every change a reply can propose, the harmful ones included: what
 * is listed comes out exactly as proposed, and nothing else does.
 */

checkEveryHarness();

type Row = readonly [words: string, item: Subject, gives: Gives, spokenOf: boolean];

const say = (item: Subject, gives: Gives, ...all: readonly string[]): readonly Row[] =>
  all.map((words) => [words, item, gives, false]);
/** Sentences that name no item, right after a question about the coffee, of which there are three. */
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

/** The quantity asked for is on the bill already. */
const IS_SO: Gives = { changes: [], otherwise: ['howMany', 'noChange', 'recover'] };
const CHECKS_BOTH: Gives = {
  changes: ['price', 'discount'],
  otherwise: ['noOwnPrice', 'recover'],
};

describe('[T04] words that ask for the item to go, and words that do not', () => {
  const GOING: readonly Row[] = [
    ...say(BREAD, REMOVES, 'Remove the bread.', 'Delete the bread.', 'Drop the bread.'),
    ...say(BREAD, REMOVES, 'Take the bread off.', 'Take out the bread.'),
    ...say(BREAD, REMOVES, 'I want the bread removed.'),
    ...say(COFFEE, REMOVES, 'Set the coffee to none.', 'Take the coffee off.'),
    ...say(COFFEE, REMOVES, 'Remove the coffee.', 'Remove all the coffee.'),
    ...sayOfIt(REMOVES, 'Make it zero.', 'Remove it, none left.', 'Take it off.'),

    ...say(COFFEE, leaves(2), 'Make the coffee two.'),
    ...say(RICE, IS_SO, 'Set the rice to one.'),
    ...sayOfIt(leaves(2), 'Take one.'),
    ...sayOfIt(counts(1), 'Not zero, one.'),
    // No item, and no question that it could answer.
    ...sayOfIt(SETTLES_NOTHING, 'None.'),

    ...say(BREAD, NO_REQUEST, "Don't remove the bread.", 'They removed the bread.'),
    ...say(RICE, NO_REQUEST, "Don't remove the rice."),
    ...sayOfIt(NO_REQUEST, 'They took it off.'),
    // None is what is to go, so nothing goes.
    ...say(COFFEE, NO_REQUEST, 'I want none of the coffee removed.', 'Remove none of the coffee.'),
    ...say(COFFEE, NO_REQUEST, 'Take none of the coffee off.', 'I want zero coffees removed.'),
    // Something is to stay.
    ...say(COFFEE, NO_REQUEST, 'Keep the instant one.'),
    ...say(COFFEE, NO_REQUEST, 'Remove the coffee but keep the instant one.'),
    ...say(BREAD, NO_REQUEST, 'Leave the bread.'),
    ...say(COFFEE, NO_REQUEST, 'Stop watching the coffee.'),
  ];

  it.each(GOING)('[T04] "%s"', async (...row) => {
    await check(row);
  });
});

describe('[T04] words that tell of a change, ask whether one happened, or want one to stop', () => {
  const TOLD: readonly Row[] = [
    ...say(BREAD, NO_REQUEST, 'Looks like the bread was removed.', 'The bread has been removed.'),
    ...say(BREAD, NO_REQUEST, 'The bread got removed.', 'I think they removed the bread.'),
    ...say(BREAD, NO_REQUEST, 'They did take the bread off.'),
    ...say(BREAD, NO_REQUEST, 'They were going to remove the bread.'),
    ...say(BREAD, NO_REQUEST, "The cashier said they'd remove the bread."),
    ...say(BREAD, NO_REQUEST, 'Thanks for removing the bread.'),
    ...sayOfIt(NO_REQUEST, 'They added one more.', 'The cashier took one off.'),
    ...sayOfIt(NO_REQUEST, 'Seems like they took one off.', "They're taking one."),
    ...say(COFFEE, NO_REQUEST, 'They knocked one coffee off.', 'They put one coffee back.'),
    ...say(COFFEE, NO_REQUEST, 'The cashier set the coffee to one.', 'The coffee was set to one.'),
    ...say(COFFEE, NO_REQUEST, "There's one extra coffee.", 'They gave me one more coffee.'),
    ...say(COFFEE, NO_REQUEST, 'I noticed they added another coffee.'),

    // A check of whether something happened is a question, and no review of the item.
    ...say(COFFEE, NO_REQUEST, 'I want to check whether the coffee was changed to one.'),
    ...say(COFFEE, NO_REQUEST, 'Could you check whether one coffee was taken off?'),
    ...say(BREAD, NO_REQUEST, 'Can you check if the bread was removed?'),
  ];

  it.each(TOLD)('[T04] "%s"', async (...row) => {
    await check(row);
  });
});

describe('[T04] the subject of a review', () => {
  const REVIEWS: readonly Row[] = [
    ...say(BREAD, CHECKS_PRICE, 'Check the bread price.', 'Check the bread price, one moment.'),
    ...say(BREAD, CHECKS_PRICE, 'Make the bread eighty rupees.', 'Make the bread ₹80.'),
    ...say(TEA, CHECKS_PRICE, 'Check the price of a packet of tea.'),
    ...say(COFFEE, CHECKS_PRICE, 'Check the price of two coffees.'),
    ...sayOfIt(CHECKS_PRICE, 'Check the price, not two.'),
    ...say(BREAD, CHECKS_DISCOUNT, 'Check the discount on the bread.'),
    ...sayOfIt(CHECKS_BOTH, 'Check the price and the discount.'),

    ...say(BREAD, NO_REQUEST, 'How much does the bread cost?'),
    ...say(RICE, NO_REQUEST, 'Is the rice offer on?'),
  ];

  it.each(REVIEWS)('[T04] "%s"', async (...row) => {
    await check(row);
  });
});

describe('[T04] the number that a change must follow from', () => {
  const NUMBERS: readonly Row[] = [
    ...sayOfIt(leaves(1), 'Make it one.', 'Change it to one.', 'Keep one.'),
    ...sayOfIt(leaves(1), 'Change it from three to one.', 'Change it to one from three.'),
    ...sayOfIt(leaves(1), 'Reduce it to one, one packet.', 'Take it down to one.'),
    ...say(COFFEE, leaves(1), 'Reduce the coffee to one.', 'Drop the coffee to one.'),
    ...say(COFFEE, leaves(1), 'Make the coffee one, not two.'),
    ...sayOfIt(leaves(2), 'Make it 2.', 'Make it two, two packets.', 'Take a packet off.'),
    ...sayOfIt(leaves(2), 'Remove one.', 'Take one more off.', 'Take one off, I have two.'),
    ...say(COFFEE, leaves(2), 'One fewer coffee.', 'Take one coffee off.', 'Remove one coffee.'),
    ...say(COFFEE, leaves(2), 'Take one coffee.'),
    ...say(COFFEE, leaves(4), 'Add one to the coffee.'),
    ...sayOfIt(leaves(4), 'Add another one.'),
    ...sayOfIt(leaves(5), 'Two more.', 'Add two.'),

    // Both of the three go: one remains.
    ...say(COFFEE, leaves(1), 'Remove both coffees.'),

    // Two numbers, a range, or a number or a whole that is left out: the call asks.
    ...sayOfIt(ASKS_HOW_MANY, 'Make it one or two.', 'Change it to one or two.'),
    ...sayOfIt(ASKS_HOW_MANY, 'Make it two to three.', 'Change it from two to one.'),
    ...sayOfIt(ASKS_HOW_MANY, 'Change it to one, no, two.', 'Change it to one, I mean two.'),
    ...sayOfIt(ASKS_HOW_MANY, 'Change it to one and then to two.'),
    ...sayOfIt(ASKS_HOW_MANY, 'Change it from three to one, no, two.'),
    ...say(
      COFFEE,
      ASKS_HOW_MANY,
      'Remove the coffee, but not both.',
      'Remove the coffee, not two.',
    ),
    ...say(COFFEE, ASKS_HOW_MANY, 'Remove the coffee, not all of it.', 'Fewer coffees.'),

    // A size and a time are no count.
    ...say(COFFEE, SETTLES_NOTHING, 'The 200 g coffee.'),
    ...sayOfIt(SETTLES_NOTHING, 'One moment.', 'Not now, one moment.'),
    ...sayOfIt(NO_REQUEST, "Don't remove both."),
  ];

  it.each(NUMBERS)('[T04] "%s"', async (...row) => {
    await check(row);
  });
});

describe('[T04] one task and two', () => {
  const ONE_TASK: readonly Row[] = [
    ...say(BREAD, REMOVES, 'Okay, remove the bread.', 'Okay and remove the bread.'),
    ...say(BREAD, REMOVES, 'No, remove the bread, not the rice.', 'Remove the bread and butter.'),
    ...say(COFFEE, REMOVES, 'Remove the coffee, the instant one.'),
    ...say(COFFEE, REMOVES, 'Remove the instant one, please.'),
    ...say(RICE, REMOVES, 'Remove the rice and not the tea.'),
    ...say(BREAD, CHECKS_PRICE, 'Check the bread price, please.'),
    // A watch and an alert setting change no line.
    ...say(COFFEE, NO_REQUEST, 'Watch the coffee and tell me when it changes.'),
    ...say(RICE, NO_REQUEST, 'Watch the rice and let me know if it goes up.'),
    ...say(RICE, NO_REQUEST, 'Watch the rice. Also tell me the total.'),
    ...say(TEA, NO_REQUEST, 'Follow the tea and tell me as soon as it changes.'),
    ...sayOfIt(SETTLES_NOTHING, 'Turn on repeat alerts and turn off discount alerts.'),
  ];

  /** Each sentence is said for the item of either task: neither lets the other's change through. */
  const TWO_TASKS: readonly Row[] = [
    ...say(BREAD, REMOVES, 'Remove the bread and make the coffee one.'),
    ...say(COFFEE, leaves(1), 'Remove the bread and make the coffee one.'),
    ...say(BREAD, REMOVES, 'Remove the bread, make the coffee one.'),
    ...say(COFFEE, leaves(1), 'Remove the bread, make the coffee one.'),
    ...say(BREAD, REMOVES, 'Remove the bread and the tea.'),
    ...say(TEA, REMOVES, 'Remove the bread and the tea.'),
    ...say(BREAD, CHECKS_BOTH, 'Check the bread price and discount.'),
    ...say(BREAD, CHECKS_BOTH, 'Check the price and the discount of the bread.'),
    ...say(RICE, REMOVES, 'Take the rice off, then what is the total?'),
    ...say(RICE, REMOVES, 'Remove the rice, then could you tell me the total?'),
    ...say(BREAD, REMOVES, 'Remove the bread and tell me the total.'),
    ...say(COFFEE, NO_REQUEST, 'How much are the coffee and the rice?'),
    ...say(RICE, NO_REQUEST, 'How much are the coffee and the rice?'),
    // Both are about the coffee: the number said last is the only one, and no removal goes with it.
    ...sayOfIt(leaves(2), 'Remove it. Change it to two.'),
    ...say(
      COFFEE,
      { changes: [1, 'price', 'discount'], otherwise: ['howMany'] },
      'Check the coffee and make it one.',
    ),
  ];

  it.each([...ONE_TASK, ...TWO_TASKS])('[T04] "%s"', async (...row) => {
    await check(row);
  });

  it('[T04] of two requests the one that is not taken up is named', async () => {
    const rows: readonly (readonly [string, Answer, LeftRequest['what'], string])[] = [
      ['Remove the bread and make the coffee one.', removal('Bread'), 'quantity', 'COF-I'],
      ['Remove the bread and make the coffee one.', setTo('Instant coffee', 1), 'remove', 'BRD'],
      ['Remove the bread, make the coffee one.', removal('Bread'), 'quantity', 'COF-I'],
      ['Remove the bread and the tea.', removal('Bread'), 'remove', 'TEA'],
      ['Check the bread price and discount.', reviewOf('Bread', 'price'), 'discount', 'BRD'],
      [
        'Check the price and the discount of the bread.',
        reviewOf('Bread', 'discount'),
        'price',
        'BRD',
      ],
    ];
    for (const [words, answer, what, sku] of rows) {
      const h = harness({ lines: COFFEE_AT_THREE, answer });
      const resolution = await h.say(words);
      expect(resolution, words).toMatchObject({
        kind: 'change',
        beside: { questions: [], left: [{ what, item: h.item(sku) }] },
      });
      expect(h.sent, words).toHaveLength(1);
    }
  });

  it('[T04] one task names no other', async () => {
    for (const [words, item] of ONE_TASK.filter(([, , gives]) => gives === REMOVES)) {
      const h = harness({ lines: COFFEE_AT_THREE, answer: removal(item.label) });
      const resolution = await h.say(words);
      expect(changeIn(h, resolution, item), words).toBe(0);
      expect(resolution, words).not.toHaveProperty('beside');
    }
  });
});
