import { describe, expect, it } from 'vitest';

import { APPLIED, ONE_COFFEE, aboutItem, plainAnswer, type DemoItem } from './helpers/index.js';
import {
  ITEMS,
  audit,
  factsOf,
  isReading,
  justLinked,
  onlyReading,
  timeline,
  type Ear,
  type LineAccount,
} from './reading-support.js';

/*
 * Random walks through a call in which the bill is read aloud (docs/TEST_PLAN.md, T05 and T06;
 * docs/FEATURES.md, F03): writes of every kind, events that come twice, speech, keys, sounds without
 * words, questions with a yes or a no, a lost connection and every setting, in an order that a seed
 * fixes. The seed is in the name of the test. Whatever the order: each line is true when it is said,
 * nothing of the reading comes between a question and its answer, and in the quiet at the end the last
 * thing that was told of each item, and the last total, are those of the bill.
 */

const { coffee, rice, bread, tea, filterCoffee } = ITEMS;

const STEPS = 22;
const SEEDS = Array.from({ length: 24 }, (_, index) => index + 1);

const HOW_MANY = 'How many instant coffees are there?';
const TOTAL = 'What is my total?';

/** Whole numbers from 0 up to this one, in an order that the seed fixes. */
function dice(seed: number): (below: number) => number {
  let state = seed * 2_654_435_761;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

/**
 * What a line tells. An outcome and a correction name how many packets of coffee there are now. Their
 * words leave the price out, which is taken here as the one that goes with the count: whether a shopper
 * has to hear it as well is asked in t05-reading-ready.test.ts.
 */
function accountOf(line: string): LineAccount {
  const facts = factsOf(line);
  const shown = /^(?:Your bill now shows|Your bill already shows) ([a-z ]+?)(?: packets?)?\./.exec(
    line,
  );
  if (shown?.[1] !== undefined) {
    const { items } = factsOf(`Instant coffee. ${shown[1]} packets are on the register.`);
    const quantity = items.get('Instant coffee')?.quantity ?? 0;
    return { ...facts, items: priced(new Map([['Instant coffee', quantity]])) };
  }
  if (/ on the register\.$/.test(line)) {
    const counts = [...facts.items].map(([name, { quantity }]) => [name, quantity ?? 0] as const);
    return { ...facts, items: priced(new Map(counts)) };
  }
  return isReading(line) || / is no longer on the bill\./.test(line)
    ? facts
    : { ...onlyReading()(line), totals: facts.totals };
}

const PRICES: Readonly<Record<string, number>> = { 'Instant coffee': 24_000 };

const priced = (counts: ReadonlyMap<string, number>): LineAccount['items'] =>
  new Map(
    [...counts].map(([name, quantity]) => {
      const price = PRICES[name];
      if (price === undefined) throw new Error(`No correction of ${name} is expected.`);
      return [name, { quantity, pricePaise: quantity * price, discountPaise: 0 }];
    }),
  );

/** The lines of the reading that were said from this line on, as long as no answer was given. */
function expectNothingRead(ear: Ear, asked: number): void {
  expect(ear.since(asked).filter(isReading), timeline(ear)).toEqual([]);
}

async function walk(seed: number): Promise<void> {
  const roll = dice(seed);
  const listening = await justLinked(seed % 3 === 0 ? 'empty' : 'sample', { app: 'tappedEvents' });
  const { world, cashier, ear } = listening;
  const tap = world.eventsOf(cashier);
  world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
  world.model.whenAsked(TOTAL, plainAnswer({ kind: 'query', field: 'total' }));
  world.model.whenAsked(
    HOW_MANY,
    aboutItem('instant coffee', (ref) => ({ kind: 'query', field: 'quantity', ref })),
  );
  /** From here on a line may tell again what is known: the shopper has asked for the whole bill. */
  const repeats = new Set<string>();

  const others = [rice, bread, tea, filterCoffee] as const;
  const one = (): DemoItem => others[roll(others.length)] ?? rice;
  const write = async (): Promise<void> => {
    switch (roll(6)) {
      case 0: {
        const item = one();
        if (cashier.quantityOf(item) > 0) {
          await ear.during(cashier.setQuantity(item, roll(4)));
        }
        break;
      }
      case 1:
        if (cashier.quantityOf(rice) > 0) await ear.during(cashier.applyRiceOffer());
        break;
      case 2:
        await ear.during(cashier.scan(coffee));
        break;
      default:
        expect(await ear.during(cashier.scan(one()))).toEqual(APPLIED);
    }
  };
  const again = async (): Promise<void> => {
    const seen = tap.seen();
    tap.deliver(...seen.slice(roll(Math.max(1, seen.length))));
    await world.settle();
    ear.take();
  };
  const request = async (): Promise<void> => {
    // A value that was cut off just before the question is a case of its own, in
    // t05-reading-corrections.test.ts. Here what was being said is heard to its end first.
    await ear.quiet(3_000);
    if (cashier.quantityOf(coffee) < 2) return;
    await ear.say(ONE_COFFEE.words);
    const question = ear.playing().at(-1);
    if (question === undefined || !/Ask the cashier to change/.test(question.text)) return;
    const asked = ear.said.indexOf(question) + 1;
    for (let index = roll(4); index > 0; index -= 1) {
      await ear.during(cashier.scan(one()));
      await ear.pass(roll(3_000));
    }
    if (roll(3) === 0) await again();
    await ear.heardOut(question);
    await ear.pass(3_200);
    expectNothingRead(ear, asked);
    const yes = roll(3) > 0;
    await ear.say(yes ? 'Yes.' : 'No.');
    await ear.pass(1_500);
    if (!yes) return;
    expect(cashier.cards().length, 'the yes counts').toBeGreaterThan(0);
    await ear.pass(roll(4_000));
    if (roll(2) === 0) await ear.during(cashier.approve());
    else await ear.during(cashier.decline());
  };
  const lose = async (): Promise<void> => {
    cashier.stopHeartbeats();
    await ear.pass(roll(14_000));
    if (roll(2) === 0) await write();
    await ear.pass(16_000);
    if (roll(2) === 0) await write();
    await ear.during(cashier.startHeartbeats());
    await ear.pass(1_000);
  };
  const set = async (words: string): Promise<void> => {
    await ear.answer(words, {}, 500);
    await ear.pass(1_000);
  };

  for (let step = 0; step < STEPS; step += 1) {
    switch (roll(14)) {
      case 0:
        await ear.noise();
        break;
      case 1:
        await ear.press('3');
        break;
      case 2:
        await ear.say(TOTAL);
        break;
      case 3:
        if (cashier.quantityOf(coffee) > 0) await ear.say(HOW_MANY);
        break;
      case 4:
        await again();
        break;
      case 5:
      case 6:
        await request();
        break;
      case 7:
        await lose();
        break;
      case 8:
        await set(['Only totals.', 'Stop reading.', 'Read every item.'][roll(3)] ?? '');
        break;
      case 9:
        await ear.press('1');
        break;
      default:
        await write();
    }
    await ear.pass(roll(6) * 1_000);
  }

  await ear.quiet();
  const from = ear.count;
  await ear.answer('Read every item.');
  await ear.quiet();
  for (const line of ear.since(from)) repeats.add(line);

  const last = factsOf(ear.since(from).join(' ')).totals.at(-1);
  if (last !== undefined) expect(last, timeline(ear)).toBe(cashier.bill().totalPaise);
  audit(ear, cashier.bill(), { accountOf, mayRepeat: () => true });
  const said = ear.since(0).filter(isReading).length;
  expect(said, `nothing is said without end\n${timeline(ear)}`).toBeLessThanOrEqual(STEPS * 5);
  expect(repeats.size).toBeGreaterThan(0);
}

describe('[T05][T06][F03] random walks', () => {
  it.each(SEEDS)('[T05][T06][F03] seed %d: the last thing told of each item is the bill', walk);
});
