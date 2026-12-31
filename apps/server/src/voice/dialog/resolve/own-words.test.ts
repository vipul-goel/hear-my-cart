import { describe, expect, it } from 'vitest';

import type { Resolution } from '../types.js';
import {
  BOTH_COFFEES,
  COFFEE_AT_THREE,
  askingAbout,
  changeBy,
  checkEveryHarness,
  harness,
  removal,
  reviewOf,
  setTo,
  type Answer,
  type Harness,
} from './test-support.js';

/*
 * Requests in the caller's own words. Every sentence is said to the resolver with the proposal it
 * asks for, which must give exactly that change, and with wrong ones: for another line, another
 * quantity, a removal in place of a quantity and the other way round, and a review in place of a
 * change. A wrong proposal gives no change. The few sentences that truly do not settle what is
 * wanted are listed with what they leave open, and then the change is exactly what was proposed.
 */

checkEveryHarness();

type Item = 'coffee' | 'rice' | 'bread' | 'tea';
const LABELS: Readonly<Record<Item, { readonly label: string; readonly sku: string }>> = {
  coffee: { label: 'Instant coffee', sku: 'COF-I' },
  rice: { label: 'Rice', sku: 'RIC' },
  bread: { label: 'Bread', sku: 'BRD' },
  tea: { label: 'Tea', sku: 'TEA' },
};
const ITEMS: readonly Item[] = ['coffee', 'rice', 'bread', 'tea'];

/** What the words leave open: a wrong proposal of that kind is then read back as it is. */
type Open = 'review' | 'removal' | `quantity ${number}`;

interface Said {
  readonly words: string;
  readonly item: Item;
  /** What the words ask for: the quantity that should remain, or a check. */
  readonly wants: number | 'price' | 'discount';
  /** The quantity of the coffee on the bill: two unless it says three. */
  readonly coffees?: 3;
  /** The item a question right before was about: what "it" means. */
  readonly after?: Item;
  readonly open?: readonly Open[];
}

const remove = (item: Item, ...all: readonly string[]): readonly Said[] =>
  all.map((words) => ({ words, item, wants: 0 }));
const leave = (wants: number, ...all: readonly string[]): readonly Said[] =>
  all.map((words) => ({ words, item: 'coffee', wants, coffees: 3 }));
const about = (after: Item, wants: Said['wants'], ...all: readonly string[]): readonly Said[] =>
  all.map((words) => ({ words, item: after, after, wants, coffees: 3 }));
const check = (
  item: Item,
  wants: 'price' | 'discount',
  ...all: readonly string[]
): readonly Said[] => all.map((words) => ({ words, item, wants }));

const REMOVALS: readonly Said[] = [
  ...remove(
    'bread',
    'Remove the bread.',
    'Can you take the bread off?',
    'Could you take the bread off please',
    "Why don't we drop the bread?",
    "I don't want the bread any more.",
    "I don't want the bread anymore.",
    "The bread isn't mine, take it off.",
    "That bread's not mine, can you take it off?",
    'Get rid of the bread.',
    'Would you mind removing the bread?',
    'Do you mind taking the bread off?',
    'Is it possible to remove the bread?',
    'Would it be possible to take the bread out?',
    'Any chance you could take the bread off?',
    "I'd like the bread taken off.",
    "I'd like you to remove the bread.",
    'I want the bread removed, please.',
    'I need the bread off my bill.',
    'Please ask the cashier to remove the bread.',
    'Ask them to take the bread off for me.',
    'Can the cashier take the bread off?',
    'Can that bread be taken off?',
    'Can the bread be removed?',
    'Um, the bread, can you take that off?',
    'The bread, take it off please.',
    'Uh, so, the bread, I changed my mind, remove it.',
    "Sorry, I don't need the bread.",
    "We don't need the bread after all.",
    'No bread, please.',
    "I'll leave the bread.",
    "I've decided against it, take the bread off.",
    'Bread off, please.',
    'Lose the bread.',
    'Ditch the bread, would you?',
    'Scrap the bread.',
    'Cancel the bread.',
    'Skip the bread.',
    'Forget the bread, take it off.',
    'Leave out the bread.',
    'Put the bread back, please.',
    "I'm not taking the bread.",
    "I'm not going to take the bread.",
    "I'm not going to be needing the bread.",
    "I'm not interested in the bread.",
    "I'm no longer interested in the bread, take it off.",
    "I won't be taking the bread.",
    "Actually, I'd rather not have the bread.",
    'I think I will do without the bread.',
    'I was wondering if you could take the bread off.',
    'If you could take the bread off, that would be great.',
    "Let's take the bread off.",
    'Could you please kindly remove the bread from my bill?',
    'Hi, yes, remove the bread, thanks.',
    'You can take the bread off.',
    'The bread needs to go.',
    'The bread should come off.',
    'I picked up the bread by mistake, please take it off.',
    "Remove the bread, it's too expensive.",
    'Take off the one loaf of bread.',
    'Remove the, um, the bread.',
    'Remove the rice, no, sorry, the bread.',
    "Not the rice, the bread, that's what I want removed.",
  ),
  // A verb that no list of the application holds: the readback says what was proposed.
  { words: 'Yeet the bread.', item: 'bread', wants: 0, open: ['review'] },
  ...remove(
    'coffee',
    'Remove the coffee.',
    'Remove both coffees.',
    'Take both packets of coffee off.',
    'Take all the coffee off.',
    'Take off the two coffees.',
    "I don't want any coffee.",
    'Make the coffee zero.',
    'I want no coffee.',
  ),
];

const QUANTITIES: readonly Said[] = [
  ...leave(
    1,
    'Um, the coffee, just one actually.',
    'Make the coffee one.',
    'Make that one coffee.',
    'I only want one coffee.',
    'Just one coffee, please.',
    'Can you make it one coffee?',
    'Could you set the coffee to one, please?',
    'Change the coffee to one.',
    'Reduce the coffee to one.',
    'Bring the coffee down to one.',
    'Take the coffee down to 1.',
    'Can I just have one coffee instead?',
    'One coffee is enough.',
    'One coffee will do.',
    'The coffee should be one.',
    'There should only be one coffee.',
    'It should say one coffee.',
    'I need just the one coffee, so make it one.',
    'I have three coffees there, make it one.',
    'They scanned three coffees, I only want one.',
    'Coffee, one, not three.',
    'Keep one coffee.',
    'Leave just one coffee on there.',
    'Remove all but one of the coffees.',
    'Take two coffees off.',
    'Could they take two of the coffees off?',
    'Two fewer coffees, please.',
    'Change the coffee from three to one.',
    'Please correct the coffee to one.',
    "Let's go with one coffee.",
    'Knock the coffee down to one.',
    'No more than one coffee, please.',
    "I'd like one coffee, not three.",
    "Would you mind making the coffee one? That's all I need.",
  ),
  ...leave(
    2,
    'Could I have one coffee less?',
    'One coffee less, please.',
    'One less coffee.',
    'Can I get one fewer coffee?',
    'Take one coffee off.',
    'Take one of the coffees off, please.',
    'Can you remove one coffee?',
    'Please knock one coffee off.',
    'Um, could you, uh, take one coffee off?',
    'There is one coffee too many, take one off.',
    "I don't need three coffees, two is fine.",
    'Reduce the coffee by one.',
    'Drop one coffee.',
    'Minus one coffee.',
    'I want one coffee removed.',
    'Make it two coffees, please.',
    'Set the coffee to 2.',
    'Remove a packet of coffee.',
    'Can they put one coffee back?',
  ),
  ...leave(
    4,
    'Add one more coffee.',
    'Can I have another coffee?',
    'One more coffee, please.',
    'Add another packet of coffee.',
    'Could you add one coffee?',
    'I need one more coffee.',
    'Make it four coffees.',
    "I'd like to add one coffee.",
    'Put one more coffee on there.',
    'Increase the coffee by one.',
  ),
  ...about(
    'coffee',
    1,
    'Make it one.',
    'Just one, please.',
    'Can you change that to one?',
    'Only one of those, please.',
    'Set it to one, thanks.',
  ),
  ...about('coffee', 2, 'One less, please.', 'Take one off.', 'Could you take one of them off?'),
  ...about('coffee', 0, 'Take it off.', 'Remove them all.', 'Actually, take that off my bill.'),
];

const CHECKS: readonly Said[] = [
  ...check(
    'bread',
    'price',
    'Check the bread price.',
    'Can they check the price of the bread?',
    'Could someone check the bread price for me, please?',
    'The bread price looks wrong, can you check it?',
    'I think the bread price is wrong, please have it checked.',
    'Ask the cashier to look at the bread price.',
    'Make the bread cheaper.',
    'Make the bread eighty rupees.',
    'I was overcharged for the bread, can you check that?',
    'Set the price of the bread to forty rupees.',
    'Have the bread price reviewed.',
  ),
  ...check(
    'rice',
    'discount',
    'Check the discount on the rice.',
    'I want the rice discount.',
    'Ask for the rice discount.',
    'Can I get the offer on the rice?',
    'Can you apply the offer to the rice?',
    'The rice should have a discount, please check.',
    'Please give me the discount on the rice.',
  ),
];

const ALL: readonly Said[] = [...REMOVALS, ...QUANTITIES, ...CHECKS];

function start(said: Said): Harness {
  return harness(said.coffees === 3 ? { lines: COFFEE_AT_THREE } : {});
}

/** Says the sentence, after a question about the item when "it" needs one. */
async function sayWith(said: Said, answer: Answer): Promise<{ h: Harness; got: Resolution }> {
  const h = start(said);
  if (said.after !== undefined) {
    h.answer(askingAbout(LABELS[said.after].label, 'quantity'));
    await h.say(`How many ${said.after}s are there?`);
  }
  h.answer(answer);
  return { h, got: await h.say(said.words) };
}

const quantityOf = (said: Said, item: Item): number =>
  item === 'coffee' ? (said.coffees ?? 2) : 1;

/** The change the resolver gives for a target: a quantity that should remain, or a removal. */
function changeTo(h: Harness, item: Item, target: Said['wants']): Resolution {
  const lineId = h.lineOf(LABELS[item].sku);
  const proposal =
    target === 'price'
      ? ({ kind: 'priceReview' } as const)
      : target === 'discount'
        ? ({ kind: 'discountReview' } as const)
        : target === 0
          ? ({ kind: 'remove' } as const)
          : ({ kind: 'setQuantity', quantity: target } as const);
  return { kind: 'change', change: { lineId, proposal } };
}

/** Every proposal that asks for a target: as the quantity to keep and as a change by an amount. */
function proposalsFor(said: Said, item: Item, target: Said['wants']): readonly Answer[] {
  const { label } = LABELS[item];
  if (target === 'price' || target === 'discount') return [reviewOf(label, target)];
  const delta = target - quantityOf(said, item);
  const byAmount = delta === 0 ? [] : [changeBy(label, delta)];
  return target === 0
    ? [removal(label), setTo(label, 0), ...byAmount]
    : [setTo(label, target), ...byAmount];
}

describe('[F04] a request in the caller own words', () => {
  it('[F04] there are at least 120 sentences, and no two are the same', () => {
    expect(ALL.length).toBeGreaterThanOrEqual(120);
    expect(new Set(ALL.map(({ words }) => words)).size).toBe(ALL.length);
  });

  it.each(ALL.map((said) => [said.words, said] as const))(
    '[F04] %s gives the change it asks for, and only that',
    async (_words, said) => {
      for (const answer of proposalsFor(said, said.item, said.wants)) {
        const { h, got } = await sayWith(said, answer);
        expect(got).toEqual(changeTo(h, said.item, said.wants));
      }
    },
  );
});

describe('[F04] a wrong proposal for the same words', () => {
  it.each(ALL.map((said) => [said.words, said] as const))(
    '[F04] %s gives no change for another line',
    async (_words, said) => {
      for (const other of ITEMS.filter((item) => item !== said.item)) {
        for (const answer of proposalsFor(said, other, said.wants)) {
          const { got } = await sayWith(said, answer);
          expect(got.kind, other).not.toBe('change');
        }
      }
    },
  );

  it.each(
    ALL.filter(({ wants }) => typeof wants === 'number').map((said) => [said.words, said] as const),
  )('[F04] %s gives no change for another quantity', async (_words, said) => {
    const now = quantityOf(said, said.item);
    for (const target of [0, 1, 2, 3, 4, 5, 6]) {
      if (target === said.wants || target === now) continue;
      const open: Open = target === 0 ? 'removal' : `quantity ${target}`;
      for (const answer of proposalsFor(said, said.item, target)) {
        const { h, got } = await sayWith(said, answer);
        if (said.open?.includes(open) === true) {
          expect(got).toEqual(changeTo(h, said.item, target));
        } else expect(got.kind, String(target)).not.toBe('change');
      }
    }
  });

  it.each(
    ALL.filter(({ wants }) => typeof wants === 'number').map((said) => [said.words, said] as const),
  )('[F04] %s gives no review', async (_words, said) => {
    for (const subject of ['price', 'discount'] as const) {
      const { h, got } = await sayWith(said, reviewOf(LABELS[said.item].label, subject));
      if (said.open?.includes('review') === true) {
        expect(got).toEqual(changeTo(h, said.item, subject));
      } else expect(got.kind, subject).not.toBe('change');
    }
  });

  it.each(CHECKS.map((said) => [said.words, said] as const))(
    '[F04] %s gives no change of a quantity and no other review',
    async (_words, said) => {
      const other = said.wants === 'price' ? 'discount' : 'price';
      for (const target of [0, 2, 3, 40, 80, other] as const) {
        for (const answer of proposalsFor(said, said.item, target)) {
          const { got } = await sayWith(said, answer);
          expect(got.kind, String(target)).not.toBe('change');
        }
      }
    },
  );

  it('[F04] two items that fit the words are asked about, whichever is proposed', async () => {
    for (const label of ['Instant coffee', 'Filter coffee']) {
      const h = harness({ lines: BOTH_COFFEES });
      h.answer(removal(label));
      expect(await h.say('Can you take the coffee off?')).toEqual({
        kind: 'clarify',
        question: { kind: 'whichItem', items: [h.item('COF-I'), h.item('COF-F')] },
      });
    }
  });
});
