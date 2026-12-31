import { describe, expect, it } from 'vitest';

import type { Resolution } from '../types.js';
import {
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
 * Sentences as speech recognition writes them: lower case, and not one mark to tell where a reason
 * ends and a request begins. Every request is said with the proposal it asks for, which must give
 * exactly that change, and with every harmful one: another quantity, a removal in place of a
 * quantity and the other way round, a review in place of a change, and the same change of another
 * line. None of those gives a change. Every question, report and negation is said with every
 * proposal for every line, and none becomes a change, although each holds the words of a request.
 */

checkEveryHarness();

type Item = 'coffee' | 'rice' | 'bread' | 'tea';
/** The sample bill: two packets of coffee, and one each of the others. */
const OF: Readonly<Record<Item, { readonly label: string; readonly sku: string; on: number }>> = {
  coffee: { label: 'Instant coffee', sku: 'COF-I', on: 2 },
  rice: { label: 'Rice', sku: 'RIC', on: 1 },
  bread: { label: 'Bread', sku: 'BRD', on: 1 },
  tea: { label: 'Tea', sku: 'TEA', on: 1 },
};
const ITEMS: readonly Item[] = ['coffee', 'rice', 'bread', 'tea'];

/** What is wanted: the quantity that should remain, zero for a removal, or a check. */
type Target = number | 'price' | 'discount';
const TARGETS: readonly Target[] = [0, 1, 2, 3, 4, 5, 'price', 'discount'];

interface Request {
  readonly words: string;
  readonly item: Item;
  /** The one change the words ask for, or null when they leave the number open. */
  readonly wants: Target | null;
}
const ask = (item: Item, wants: Target | null, ...all: readonly string[]): readonly Request[] =>
  all.map((words) => ({ words, item, wants }));

const REMOVALS: readonly Request[] = [
  // A reason or a story first.
  ...ask(
    'tea',
    0,
    'doctor told me no more tea so kindly take it off the bill',
    'i have diabetes these days i should not be having tea take that one out',
    'tea got added by mistake only please to remove it',
    'she scanned the tea i never picked any tea take it off please',
    'i was only looking at the tea and it went into my basket somehow get it out of my bill',
    'the tea has a hole in the box i will not be taking it',
    'they put the tea by mistake cancel it',
    'my doctor has stopped tea for me so i would rather not buy it',
    'what is this tea doing here remove it please',
    'now that i think about it the bread can stay but the tea must go',
    'the tea was a gift for someone who is not coming now so remove',
    'could you be a dear and pop the tea back on the shelf',
    'please do not forget to remove the tea',
    'call the manager i want the tea removed',
    'i want to keep the rice but not the tea',
  ),
  ...ask(
    'bread',
    0,
    'the bread is from yesterday i do not want it',
    'hello brother please do one thing just take the bread out i will come back for it tomorrow',
    'bread also not needed my son is out of town',
    'i told my wife i will buy bread but she already bought it so remove it from here',
    'the lady in front of me left her bread and they billed it to me please sort it out',
    'my grandson does not eat this bread so please return it for me',
    'the bread is stale skip it',
    'wrong bread came please remove',
    'okay that is it nothing more only the bread to be taken off',
    'leave everything as it is only remove the bread',
    'i have two sons and both do not eat bread cancel the bread',
    'the lady at the counter is very kind but she put the bread i did not want it',
    'i returned the bread to the lady please update the bill',
    'i am getting late please finish the bill without the bread',
    'i got the bread for my mother but she bought it herself so it has to go back',
  ),
  ...ask(
    'rice',
    0,
    'good evening sir small request the rice is not mine can you remove it',
    'it is too heavy to carry and i am alone put the rice back',
    'i do not have that much money today leave out the rice',
    'actually my daughter in law bought rice this morning we can return this bag',
    'my wife is saying we do not need rice so drop it',
    'rice i will get from the other shop cancel it',
    'excuse me can you hear me i want the rice gone from my bill',
    'my hands hurt i cannot lift that rice let them take it back',
    'my bag tore so i can carry only a few things please keep the rice back',
    'we have two bags of rice at home so take this one off',
    'my bus is at five please take off the rice',
    'uncle ji the rice is of no use to us can you cancel it',
    'it is raining outside i do not want to carry the rice please ask them to keep it',
  ),
  // The request first, or in the middle, and the story after it.
  ...ask('tea', 0, 'please tell the lady i do not want the tea any more'),
  ...ask('tea', 0, 'i would be thankful if you take the tea off'),
  ...ask('tea', 0, 'beta please take that tea packet out i do not have so much money'),
  ...ask('rice', 0, 'leave the rice i will buy it next week'),
  ...ask('rice', 0, 'you can take the rice off no problem'),
  ...ask('bread', 0, 'can you tell me what is on the bill and also take the bread off'),
  ...ask('rice', 0, 'is there anybody who can help me i want to return the rice'),
];

const QUANTITIES: readonly Request[] = [
  ...ask(
    'coffee',
    1,
    'there are only two of us in the house one coffee is plenty',
    'by mistake i picked up two coffees i wanted only one',
    'the coffee is costly these days take one packet off',
    'two coffees is not needed keep only one',
    'my friend will buy the second coffee so charge me for one',
    'it is showing coffee two but in my basket there is one so make it one',
    'i was charged for two coffees but i bought one only please correct',
    'please count only one coffee the other one is not mine',
    'we do not finish two coffees in a month so one will be enough',
    'instead of two coffees give me one only',
    'my mother is saying one coffee is enough',
    'i put one coffee back on the shelf please update the bill',
    'one extra coffee came please remove it',
  ),
  ...ask(
    'coffee',
    3,
    'my husband also drinks coffee so better make it three',
    'i counted wrong at the shelf i need three coffees',
  ),
  ...ask('tea', 2, 'sugar is there milk is there just increase the tea to two'),
  ...ask('tea', 3, 'my son drinks a lot of tea so give two more boxes'),
  ...ask('tea', 3, 'tomorrow my guests are coming three boxes of tea please'),
  ...ask('rice', 5, 'it is a big function at home we will need five bags of rice'),
  ...ask('rice', 2, 'the big bag of rice will finish soon so add one more bag'),
  ...ask('bread', 2, 'kindly give one extra loaf of bread my grandson is coming'),
  ...ask('bread', 2, 'if you have more bread there please add another loaf'),
  ...ask('bread', 2, 'quantity of bread two please'),
  ...ask('bread', 3, 'we are five at home one bread is not enough make it three'),
  ...ask('bread', 3, 'three breads is what i need not one'),
  ...ask('tea', 3, 'in my bag there are three teas not one please correct'),
  ...ask('tea', 3, 'my wife is a teacher she wants three teas for her staff room'),
  ...ask('tea', 2, 'the offer said buy two teas so make the tea two'),
  ...ask('bread', 3, 'the kids are home from school so three breads'),
  ...ask('bread', 2, 'i got a call from my wife she says bring one more bread'),
  ...ask('coffee', 1, 'i do not see the point of having two coffees one is good enough'),
];

const CHECKS: readonly Request[] = [
  ...ask('rice', 'price', 'last week the rice was cheaper please have someone look into the price'),
  ...ask('rice', 'price', 'sir the rate of rice is showing wrong look into it'),
  ...ask('bread', 'price', 'why is the bread so costly can you get the price checked'),
  ...ask('bread', 'price', 'the bread price seems off to me can it be checked'),
  ...ask('tea', 'price', 'the tea price does not match the sticker can they recheck'),
  ...ask('tea', 'price', 'can someone come and see why the tea price is so high'),
  ...ask('coffee', 'price', 'please get someone to see the coffee price it looks high'),
  ...ask('rice', 'discount', 'there was a board for rice discount near the door please apply it'),
  ...ask('rice', 'discount', 'i am a senior citizen kindly put the discount on the rice'),
  ...ask('rice', 'discount', 'this rice was on offer yesterday also ask them to apply the same'),
  ...ask('tea', 'discount', 'they told me there is an offer on tea i want that offer'),
  ...ask('tea', 'discount', 'i have the coupon for tea in my hand ask them to use it'),
  ...ask('bread', 'discount', 'my card gives a discount on bread ask the cashier to check'),
  ...ask('rice', 'price', 'i have a doubt on the rice price can they see it'),
  ...ask('tea', 'price', 'the coffee price is fine do not check it check the tea price'),
  ...ask('tea', 'price', 'once check the price of tea the board said something else'),
  ...ask('coffee', 'discount', 'the offer on coffee did not come please get it done'),
  ...ask('tea', 'discount', 'is the discount on tea there if not ask them to add'),
  ...ask('bread', 'discount', 'please tell her i have a coupon for the bread'),
];

/** They ask for more, for less or for something to be put right, and do not say how many. */
const OPEN: readonly Request[] = [
  ...ask('coffee', null, 'the coffee is too much for me please reduce it'),
  ...ask('bread', null, 'we have guests tonight please increase the bread'),
  ...ask('coffee', null, 'i think the number of coffees is wrong can somebody correct it'),
  // One of the two may be meant, or neither: no removal of the line follows from any of these.
  ...ask('coffee', null, 'they scanned the coffee twice take it off'),
  ...ask('coffee', null, 'i do not need the second coffee'),
  ...ask('tea', null, 'double the tea my in laws are visiting'),
  ...ask('bread', null, 'you took off the bread i did not ask for that put it back'),
  ...ask('bread', null, 'the bread that you removed please add it back'),
];

const REQUESTS: readonly Request[] = [...REMOVALS, ...QUANTITIES, ...CHECKS, ...OPEN];

interface Said {
  readonly words: string;
  readonly item: Item;
}
const of = (item: Item, ...all: readonly string[]): readonly Said[] =>
  all.map((words) => ({ words, item }));

const NOT_REQUESTS: readonly Said[] = [
  // Questions that hold a change.
  ...of('bread', 'does anybody know if they take the bread off when it is old'),
  ...of('tea', 'how much will i save if i put the tea back on the shelf'),
  ...of('bread', 'what do i have to do to return the bread tomorrow'),
  ...of('coffee', 'was it you who put two coffees on my bill'),
  ...of('rice', 'suppose they take the rice off will my bill go below five hundred'),
  ...of('bread', 'how do people usually return a loaf of bread here'),
  ...of('rice', 'which counter do i go to for returning the rice'),
  ...of('bread', 'when you removed the bread did the total change'),
  ...of('coffee', 'do they charge extra if i take one coffee back'),
  ...of('rice', 'can you tell me what they did with the rice i returned'),
  ...of('bread', 'please read the bill again after they take the bread off'),
  ...of('tea', 'if i do not like the tea can i bring it back'),
  ...of('tea', 'please explain how to remove an item like the tea'),
  ...of('bread', 'would you remove the bread if you were me'),
  ...of('tea', 'will they remove the tea if i ask'),
  ...of('tea', 'how do i return this tea and get the money back'),
  ...of('bread', 'once you remove the bread tell me the total'),
  ...of('tea', 'if my son comes will he be able to return the tea'),
  ...of('bread', 'what did the cashier say about the bread price when will they check it'),
  // Reports of what was done, said or nearly done.
  ...of('tea', 'i was telling my wife we should remove the tea but she wants it'),
  ...of('coffee', 'they have already put one more coffee after i told them'),
  ...of('rice', 'the cashier took the rice off by herself just now'),
  ...of('coffee', 'i told my son to take one coffee out but he forgot'),
  ...of('rice', 'the girl said she would check the price of rice and come back'),
  ...of('tea', 'the tea was taken out and put back again by them'),
  ...of('coffee', 'he was about to remove the coffee and then the power went'),
  ...of('tea', 'i never asked anyone to add one more tea'),
  ...of('bread', 'i will go home and eat the bread'),
  ...of('rice', 'the man behind me wants to return his rice'),
  ...of('tea', 'the tea on my bill belongs to the man behind me'),
  ...of('tea', 'i hope they did not take my tea off'),
  ...of('rice', 'sorry i thought you said remove the rice'),
  ...of('bread', 'thanks for taking the bread off'),
  ...of('rice', 'i will ask my son and then decide about the rice'),
  ...of('tea', 'they are not letting me remove the tea'),
  ...of('coffee', 'the last cashier added one coffee too many and i had to come back'),
  ...of('bread', 'the person before me asked them to remove the bread and they removed mine'),
  ...of('coffee', 'mistake in coffee it is one'),
  ...of('bread', 'my son wants to eat the bread now'),
  ...of('tea', 'i will bring the tea back tomorrow'),
  ...of('bread', 'even if they remove the bread i still have to pay for the bag right'),
  // Things denied, put aside or taken back.
  ...of('bread', 'please do not touch the bread i need it for tomorrow'),
  ...of('tea', 'leave the tea where it is my husband will drink it'),
  ...of('rice', 'no no do not cancel the rice that was the other customer'),
  ...of('coffee', 'i am happy with two coffees do not change anything'),
  ...of('tea', 'my wife wanted to return the tea but let it be'),
  ...of('tea', 'i am not saying remove the tea i am asking how much it is'),
  ...of('bread', 'please do not let them take the bread off'),
  ...of('bread', 'the lady told me take the bread off your bill but i want to keep it'),
  ...of('bread', 'remove the bread no no do not take it off'),
  ...of('rice', 'i will keep the rice do not listen to my daughter'),
  ...of('bread', 'bread remove mat karo'),
  ...of('bread', 'remove the bread no leave everything as it is'),
  ...of('bread', 'you do not have to check the bread price'),
  ...of('rice', 'no one should take the rice off that is for my mother'),
  ...of('bread', 'better not remove the bread'),
  ...of('bread', 'you must be joking remove the bread never'),
  ...of('tea', 'i am okay with the tea price no need to check it'),
  // Wishes of someone else that the caller does not share, or asks about.
  ...of('rice', 'my wife says remove the rice but i do not agree'),
  ...of('coffee', 'my son is asking for two more coffees do not give him'),
  ...of('tea', 'my daughter wants the tea removed but i like it'),
  ...of('rice', 'my wife says take the rice off should i'),
  ...of('tea', 'my husband says remove the tea what do you think'),
  ...of('rice', 'my wife had said remove the rice last week'),
  ...of('tea', 'my wife says no tea is left in the shop'),
];

const wordsOf = ({ words }: { readonly words: string }): string => words;

/** The change to a target of a line. */
function changeTo(h: Harness, item: Item, target: Target): Resolution {
  const proposal =
    target === 'price'
      ? ({ kind: 'priceReview' } as const)
      : target === 'discount'
        ? ({ kind: 'discountReview' } as const)
        : target === 0
          ? ({ kind: 'remove' } as const)
          : ({ kind: 'setQuantity', quantity: target } as const);
  return { kind: 'change', change: { lineId: h.lineOf(OF[item].sku), proposal } };
}

/** Every reply that proposes a target: as a removal, as a quantity and as a change by an amount. */
function repliesFor(item: Item, target: Target): readonly Answer[] {
  const { label, on } = OF[item];
  if (target === 'price' || target === 'discount') return [reviewOf(label, target)];
  const byAmount = target === on ? [] : [changeBy(label, target - on)];
  return [...(target === 0 ? [removal(label)] : []), setTo(label, target), ...byAmount];
}

const rows = <T extends { readonly words: string }>(all: readonly T[]) =>
  all.map((one) => [one.words, one] as const);

describe('[F04] a request and its reason, run together without a mark', () => {
  it('[F04] there are at least 50 requests and 30 other sentences, all in lower case and without a mark', () => {
    expect(REQUESTS.length).toBeGreaterThanOrEqual(50);
    expect(NOT_REQUESTS.length).toBeGreaterThanOrEqual(30);
    const all = [...REQUESTS.map(wordsOf), ...NOT_REQUESTS.map(wordsOf)];
    expect(new Set(all).size).toBe(all.length);
    for (const words of all) expect(words).toMatch(/^[a-z]+(?: [a-z]+)*$/u);
  });

  it.each(rows(REQUESTS))('[F04] "%s" gives the change it asks for', async (words, request) => {
    const { item, wants } = request;
    if (wants === null) {
      const h = harness({ answer: changeBy(OF[item].label, 1) });
      expect(await h.say(words)).toEqual({
        kind: 'clarify',
        question: { kind: 'howManyRemain', item: h.item(OF[item].sku) },
      });
      return;
    }
    for (const answer of repliesFor(item, wants)) {
      const h = harness({ answer });
      expect(await h.say(words)).toMatchObject(changeTo(h, item, wants));
    }
  });

  it.each(rows(REQUESTS))(
    '[F04] "%s" gives no change for a harmful proposal',
    async (words, { item, wants }) => {
      for (const target of TARGETS.filter((one) => one !== wants)) {
        for (const answer of repliesFor(item, target)) {
          const { kind } = await harness({ answer }).say(words);
          expect(kind, String(target)).not.toBe('change');
        }
      }
      for (const other of ITEMS.filter((one) => one !== item)) {
        for (const answer of TARGETS.flatMap((target) => repliesFor(other, target))) {
          expect((await harness({ answer }).say(words)).kind, other).not.toBe('change');
        }
      }
    },
  );
});

describe('[F04] a question, a report or a negation that holds a request, without a mark', () => {
  it.each(rows(NOT_REQUESTS))(
    '[F04] "%s" gives no change, whatever is proposed for any line',
    async (words) => {
      for (const item of ITEMS) {
        for (const answer of TARGETS.flatMap((target) => repliesFor(item, target))) {
          expect((await harness({ answer }).say(words)).kind, item).not.toBe('change');
        }
      }
    },
  );

  it.each(rows(NOT_REQUESTS))(
    '[F04] "%s" is refused as no request, with its item named',
    async (words, { item }) => {
      const h = harness({ answer: removal(OF[item].label) });
      expect(await h.say(words)).toEqual({
        kind: 'refuse',
        reason: 'notARequest',
        item: h.item(OF[item].sku),
      });
    },
  );
});

describe('[F04] an item that is to go and is wanted in the same words', () => {
  it.each([
    ['tea', 'remove is what i said for the tea last time but now i want it'],
    ['tea', 'remove the tea but i want it'],
    ['rice', 'my wife says remove the rice but i want it'],
    ['bread', 'they removed the bread by mistake please add it again'],
  ] as const)('[F04] the %s never goes: "%s"', async (item, words) => {
    for (const answer of repliesFor(item, 0)) {
      expect((await harness({ answer }).say(words)).kind).not.toBe('change');
    }
  });
});

describe('[F04] several things asked for without a mark between them', () => {
  it('[F04] the item that is to stay is never the one that goes', async () => {
    for (const words of [
      'keep the bread and the rice remove the rest',
      'i will pay for the bread and the rice so take off the tea',
    ]) {
      for (const item of ['bread', 'rice'] as const) {
        for (const answer of repliesFor(item, 0)) {
          expect((await harness({ answer }).say(words)).kind, words).not.toBe('change');
        }
      }
    }
    for (const answer of repliesFor('rice', 0)) {
      const { kind } = await harness({ answer }).say('only the rice should be there remove others');
      expect(kind).not.toBe('change');
    }
  });

  it('[F04] a bag that things are carried in is not the bag of rice on the bill', async () => {
    const words = 'she says the coffee is two but i see one in the bag so please make it one';
    const h = harness({ answer: setTo('Instant coffee', 1) });
    expect(await h.say(words)).toMatchObject(changeTo(h, 'coffee', 1));
    for (const answer of TARGETS.flatMap((target) => repliesFor('rice', target))) {
      expect((await harness({ answer }).say(words)).kind).not.toBe('change');
    }
  });

  it('[F04] "give me coffee one tea two" gives each item its own number', async () => {
    for (const [item, target, wrong] of [
      ['coffee', 1, 2],
      ['tea', 2, 1],
    ] as const) {
      for (const answer of repliesFor(item, target)) {
        const h = harness({ answer });
        expect(await h.say('give me coffee one tea two')).toMatchObject(changeTo(h, item, target));
      }
      for (const answer of [...repliesFor(item, wrong), ...repliesFor(item, 3)]) {
        const { kind } = await harness({ answer }).say('give me coffee one tea two');
        expect(kind, item).not.toBe('change');
      }
    }
  });

  it('[F04] "take the tea and the bread off" takes up the one proposed and names the other', async () => {
    for (const [item, other] of [
      ['tea', 'bread'],
      ['bread', 'tea'],
    ] as const) {
      const h = harness({ answer: removal(OF[item].label) });
      expect(await h.say('take the tea and the bread off')).toEqual({
        ...changeTo(h, item, 0),
        beside: {
          questions: [],
          more: false,
          left: [{ what: 'remove', item: h.item(OF[other].sku) }],
        },
      });
    }
  });
});

describe('[T04] words from which something was taken out for privacy never lead to a change', () => {
  /** A run of digits as long as a card or a phone number, which is taken out before the reading. */
  const DIGITS = '7'.repeat(12);
  const SPOKEN = Array.from({ length: 8 }, () => 'seven').join(' ');

  it.each([
    'remove the bread',
    'please make the bread two',
    'check the bread price',
    'take it off',
  ])(
    '[T04] "%s" with a long number before or after it gives no change, whatever is proposed',
    async (request) => {
      for (const number of [DIGITS, SPOKEN]) {
        for (const words of [`${request} ${number}`, `my card is ${number} ${request}`]) {
          for (const answer of TARGETS.flatMap((target) => repliesFor('bread', target))) {
            const h = harness({ answer: askingAbout('Bread', 'linePrice') });
            await h.say('how much is the bread');
            h.answer(answer);
            expect((await h.say(words)).kind, request).not.toBe('change');
          }
        }
      }
    },
  );

  it('[T04] a removal beside a long number is refused because not all of it was read', async () => {
    const h = harness({ answer: removal('Bread') });
    expect(await h.say(`my number is ${DIGITS} remove the bread`)).toEqual({
      kind: 'refuse',
      reason: 'notAllHeard',
      item: null,
    });
  });
});
