import { describe, expect, it } from 'vitest';

import {
  ALREADY_ONE,
  APPLIED,
  FEED_LOST,
  ONE_COFFEE,
  ON_SCREEN,
  SENDING,
  aboutItem,
  withdrawOffer,
  type World,
} from './helpers/index.js';
import {
  ITEMS,
  audit,
  factsOf,
  isReading,
  justLinked,
  onlyReading,
  readOut,
  scanAll,
  tellingsOf,
  timeline,
  type Ear,
  type Listening,
} from './reading-support.js';

/*
 * What comes before the reading of the bill, and what becomes of a line that was not heard
 * (docs/TEST_PLAN.md, T05; docs/FEATURES.md, F03 and 6.6 to 6.8). A lost connection, the outcome of a
 * request and an answer each wait for no more than the one line that is being said. A line that was
 * cut off told nothing: what it held is told afterwards, once, and not over and over.
 */

const { coffee, filterCoffee, rice, bread, tea } = ITEMS;

const HOW_MANY = 'How many instant coffees are there?';
const TWO_COFFEES = 'Instant coffee. Two packets are on the register.';

function scriptCoffeeQuestion({ model }: World, delayMs = 0): void {
  model.whenAsked(
    HOW_MANY,
    aboutItem('instant coffee', (ref) => ({ kind: 'query', field: 'quantity', ref }), { delayMs }),
  );
}

/** One line of the reading plays, and every other item of the store is still to be told. */
async function muchLeft(listening: Listening): Promise<void> {
  const { ear } = listening;
  await scanAll(listening, tea);
  await ear.until(/^Tea/);
  await scanAll(listening, bread, filterCoffee, rice, bread);
  expect(ear.playing(), 'one line is being said').toHaveLength(1);
}

/** The one line that plays as this is said, and how long it still takes. */
function waitsFor(ear: Ear, line: string): { readonly lines: number; readonly ms: number } {
  const said = ear.said.findLast(({ text }) => text === line);
  if (said === undefined) throw new Error(`Not said: ${line}`);
  const ahead = ear.said.filter(
    (other) => other !== said && other.at <= said.at && (other.over ?? Infinity) > said.at,
  );
  return {
    lines: ahead.filter(({ text }) => isReading(text)).length,
    ms: Math.max(0, ...ahead.map(({ endsAt }) => endsAt - said.at)),
  };
}

describe('[T05][F03] one line of the reading at a time, and what comes before the next', () => {
  it('[T05][F03] no line of the reading is handed over before the last one is over, whatever is scanned', async () => {
    const listening = await justLinked('sample');
    const { ear, cashier } = listening;
    for (const item of [bread, tea, coffee, rice, filterCoffee, tea, bread, coffee]) {
      await scanAll(listening, item);
      await ear.pass(2_500);
    }
    await ear.quiet();
    audit(ear, cashier.bill());
    for (const [index, { at }] of ear.said.entries()) {
      const before = ear.said[index - 1]?.over ?? 0;
      expect(at, timeline(ear)).toBeGreaterThanOrEqual(before);
    }
  });

  it('[T05][F03] an approved request: its outcome comes next, behind one line at most, and the rest after it', async () => {
    const listening = await readOut('sample');
    const { ear, world, cashier } = listening;
    world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
    await ear.say(ONE_COFFEE.words);
    await ear.heardOut();
    expect(await ear.answer('Yes.')).toEqual([SENDING, ON_SCREEN]);
    await ear.quiet(6_000);
    await muchLeft(listening);
    const from = ear.count;
    expect(await ear.during(cashier.approve())).toEqual(APPLIED);
    await ear.quiet();
    const outcome = ear.since(from).find((line) => line.startsWith('Your bill now shows')) ?? '';
    expect(ear.since(from)[0], timeline(ear)).toBe(outcome);
    expect(outcome).toMatch(/^Your bill now shows one packet\./);
    expect(waitsFor(ear, outcome).lines).toBeLessThanOrEqual(1);
    const told = { 'Instant coffee': { quantity: 1, pricePaise: 24_000, discountPaise: 0 } };
    audit(ear, cashier.bill(), { accountOf: onlyReading({ [outcome]: told }) });
    expect(tellingsOf(ear.since(from), coffee), 'told once: by its outcome').toEqual([]);
  });

  it('[T05][F03] a declined request: the same, and the bill it did not change is not told again', async () => {
    const listening = await readOut('sample');
    const { ear, world, cashier } = listening;
    world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
    await ear.say(ONE_COFFEE.words);
    await ear.heardOut();
    await ear.answer('Yes.');
    await ear.quiet(6_000);
    await muchLeft(listening);
    const from = ear.count;
    expect(await ear.during(cashier.decline())).toEqual(APPLIED);
    await ear.quiet();
    expect(ear.since(from)[0]).toMatch(/^The cashier declined your request/);
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
    expect(tellingsOf(ear.since(from), coffee)).toEqual([]);
  });

  it('[T05][F03] a question asked over the reading: the answer comes first, and the rest after it', async () => {
    const listening = await readOut('sample');
    const { ear, world, cashier } = listening;
    scriptCoffeeQuestion(world);
    await muchLeft(listening);
    const from = ear.count;
    await ear.say(HOW_MANY);
    await ear.quiet();
    expect(ear.since(from)[0], timeline(ear)).toBe(TWO_COFFEES);
    expect(ear.said[from - 1]?.cut, 'the shopper cut off what was being read').toBe(true);
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });

  it('[T05][F03] a question whose answer takes long: nothing of the bill is read before it', async () => {
    const listening = await readOut('sample');
    const { ear, world, cashier } = listening;
    scriptCoffeeQuestion(world, 2_900);
    await muchLeft(listening);
    const from = ear.count;
    await ear.say(HOW_MANY);
    await ear.quiet();
    const answer = ear.since(from).indexOf(TWO_COFFEES);
    expect(answer).toBeGreaterThanOrEqual(0);
    expect(ear.since(from).slice(0, answer).filter(isReading), timeline(ear)).toEqual([]);
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });

  it('[T05][F03] the total by key over the reading: that total first, and it is not said again when nothing changed', async () => {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    await scanAll(listening, tea);
    await ear.until(/^Tea/);
    await ear.pass(1_000);
    const from = ear.count;
    await ear.press('3');
    await ear.quiet();
    expect(factsOf(ear.since(from)[0] ?? '').totals).toEqual([cashier.bill().totalPaise]);
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });

  it('[T05][F03] an open request and its status: 6 over the reading is answered first, and the offer hides nothing for good', async () => {
    const listening = await readOut('sample');
    const { ear, world, cashier } = listening;
    world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
    await ear.say(ONE_COFFEE.words);
    await ear.heardOut();
    await ear.answer('Yes.');
    await ear.quiet(6_000);
    await muchLeft(listening);
    const from = ear.count;
    await ear.press('6');
    await ear.until(withdrawOffer('instant coffee'), 6_000, from);
    expect(ear.since(from)).toEqual([ON_SCREEN, withdrawOffer('instant coffee')]);
    await ear.heardOut();
    await ear.answer('No.');
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });
});

describe('[T05][F03] a line that was not heard to its end', () => {
  it('[T05][F03] a sound over a line: the line told nothing, and what it held is told after it', async () => {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    await scanAll(listening, filterCoffee);
    await ear.until(/^Filter coffee/);
    await ear.pass(1_000);
    await ear.noise();
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
    expect(tellingsOf(ear.since(0), filterCoffee)).toHaveLength(2);
  });

  it('[T05][F03] a sound over the opening: the whole bill is heard all the same', async () => {
    const { ear, cashier } = await justLinked('sample');
    await ear.until(/^Instant coffee/);
    await ear.pass(2_000);
    await ear.noise();
    await ear.until(/^(?:Instant coffee|Tea)/);
    await ear.pass(2_000);
    await ear.noise();
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });

  it('[T05][F03] a sound over the total: it is said again, with the offer of the store', async () => {
    const { ear, cashier } = await justLinked('sample');
    await ear.until(/^Your current total/);
    await ear.pass(1_500);
    await ear.noise();
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
    const offers = ear.said.filter(({ text, cut }) => !cut && factsOf(text).offers.size > 0);
    expect(offers, timeline(ear)).toHaveLength(1);
  });

  it('[T05][F03] three cuts in a row: what is left is said in one sentence then, and is heard', async () => {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    await scanAll(listening, filterCoffee);
    await ear.until(/^Filter coffee/);
    await scanAll(listening, bread, tea);
    for (let cut = 0; cut < 3; cut += 1) {
      const line = await ear.until(/coffee|bread|tea/i);
      await ear.pass(500);
      await ear.noise();
      expect(line.cut).toBe(true);
    }
    const from = ear.count;
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
    const first = factsOf(ear.since(from)[0] ?? '');
    expect([...first.items.keys()].sort(), timeline(ear)).toEqual([
      'Bread',
      'Filter coffee',
      'Tea',
    ]);
  });

  it('[T05][F03] a shop that is never quiet for long: no more lines than sounds, and the whole bill once it is quiet', async () => {
    const listening = await justLinked('sample');
    const { ear, cashier } = listening;
    const SOUNDS = 15;
    for (let sound = 0; sound < SOUNDS; sound += 1) {
      await ear.until(/./, 30_000);
      await ear.pass(700);
      await ear.noise();
      if (sound % 5 === 0) await scanAll(listening, bread);
      await ear.pass(2_000);
    }
    expect(ear.since(0).filter(isReading).length, timeline(ear)).toBeLessThanOrEqual(SOUNDS + 1);
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });

  it('[T05][F03] a key and words over line after line: nothing is lost', async () => {
    const listening = await justLinked('sample');
    const { ear, world, cashier } = listening;
    scriptCoffeeQuestion(world);
    await ear.until(/^Instant coffee/);
    await ear.pass(5_000);
    await ear.say(HOW_MANY);
    await scanAll(listening, bread);
    await ear.until(/^(?:Instant coffee,|Rice|Bread)/, 20_000);
    await ear.pass(500);
    await ear.press('5');
    await scanAll(listening, rice);
    await ear.quiet();
    audit(ear, cashier.bill(), {
      accountOf: onlyReading(),
      mayRepeat: ({ text }) => text === TWO_COFFEES,
    });
  });

  it('[T05][F03] an error of the platform over a line: the call goes on, and nothing is lost', async () => {
    const listening = await readOut('sample');
    const { ear, world, cashier } = listening;
    await scanAll(listening, filterCoffee);
    await ear.until(/^Filter coffee/);
    await ear.pass(500);
    ear.caller.relay.platformError('The voice could not be played.');
    await world.settle();
    await scanAll(listening, bread);
    await ear.quiet();
    // Nobody can tell what was heard of a line that failed: it may come once more, and no more often.
    audit(ear, cashier.bill(), { accountOf: onlyReading(), mayRepeat: () => true });
    expect(tellingsOf(ear.since(0), filterCoffee).length).toBeLessThanOrEqual(2);
    expect(tellingsOf(ear.since(0), bread), timeline(ear)).toHaveLength(2);
  });
});

describe('[T05][T13][F03] the connection to the register is lost while the bill is read', () => {
  /** The register falls silent in the middle of a line. Gives the place of the safety line. */
  async function loseFeed({ ear, cashier }: Listening): Promise<number> {
    cashier.stopHeartbeats();
    const line = await ear.until(FEED_LOST, 20_000, ear.count);
    return ear.said.indexOf(line);
  }

  it('[T05][T13][F03] the safety line comes first, nothing is read while it is lost, and afterwards what differs is told once', async () => {
    const listening = await readOut('sample');
    const { ear, world, cashier } = listening;
    cashier.stopHeartbeats();
    await ear.pass(world.config.timing.staleAfterMs - 1_500);
    const before = ear.count;
    await cashier.startHeartbeats();
    expect(ear.since(before)).toEqual([]);

    const lost = await loseFeed(listening);
    await ear.pass(20_000);
    expect(ear.since(lost), 'nothing while it is lost').toEqual([FEED_LOST]);
    await ear.during(cashier.startHeartbeats());
    await scanAll(listening, tea, bread);
    await ear.during(cashier.setQuantity(coffee, 1));
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });

  it('[T05][T13][F03] lost in the middle of a line, with much left to tell: behind one line at most, and the rest when it is back', async () => {
    const listening = await readOut('sample');
    const { ear, world, cashier } = listening;
    cashier.stopHeartbeats();
    await ear.pass(world.config.timing.staleAfterMs - 3_500);
    const posted = [tea, bread, filterCoffee, rice].map((item) =>
      cashier.post(cashier.commands.scan(item)),
    );
    for (const command of posted) await command.done();
    await ear.pass(20_000);
    const said = ear.since(0);
    const lost = said.indexOf(FEED_LOST);
    expect(lost, timeline(ear)).toBeGreaterThan(0);
    expect(waitsFor(ear, FEED_LOST).lines).toBeLessThanOrEqual(1);
    await ear.pass(20_000);
    expect(ear.since(lost).filter(isReading), timeline(ear)).toEqual([]);
    await ear.during(cashier.startHeartbeats());
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });

  it('[T05][T13][F03] the register reconnects with another bill than the one that was told: what differs, once', async () => {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    const tab = await cashier.openTab();
    await ear.during(cashier.disconnect());
    await tab.act(tab.commands.scan(tea));
    await tab.act(tab.commands.setQuantity(bread, 0));
    await tab.disconnect();
    await ear.pass(30_000);
    await ear.during(cashier.connect());
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });

  it.each([0, 800, 1_600, 2_800])(
    '[T05][T13][F03] lost while a question is worked out, %d ms before its answer: the caller is not left in silence',
    async (beforeMs) => {
      const listening = await readOut('sample');
      const { ear, world, cashier } = listening;
      scriptCoffeeQuestion(world, 2_900);
      cashier.stopHeartbeats();
      // The words take 0.8 seconds, and the answer 2.9 seconds after them.
      await ear.pass(world.config.timing.staleAfterMs - 800 - 2_900 + beforeMs);
      const from = ear.count;
      await ear.say(HOW_MANY);
      await ear.pass(10_000);
      const said = ear.since(from).filter((line) => line !== 'One moment.');
      expect(said.length, timeline(ear)).toBeGreaterThan(0);
      if (!said.includes(TWO_COFFEES)) {
        expect(said.join(' ')).toMatch(/connection problem|cannot|unavailable/);
        expect(said.filter(isReading)).toEqual([]);
      }
      await ear.during(cashier.startHeartbeats());
      await ear.quiet();
      audit(ear, cashier.bill(), { accountOf: onlyReading() });
    },
  );

  it('[T05][T13][F03] register events are missed while a question is worked out: one short line, no item and no amount, and what differs later', async () => {
    const listening = await justLinked('sample', { app: 'tappedEvents' });
    const { ear, world, cashier } = listening;
    const tap = world.eventsOf(cashier);
    await ear.quiet();
    scriptCoffeeQuestion(world, 2_000);
    const from = ear.count;
    await ear.say(HOW_MANY);
    tap.withholdSnapshots();
    tap.hold();
    await scanAll(listening, tea);
    tap.drop();
    tap.release();
    await scanAll(listening, bread);
    await ear.pass(8_000);
    const said = ear.since(from).filter((line) => line !== 'One moment.');
    expect(said, timeline(ear)).toHaveLength(1);
    expect(said[0]).toMatch(/cannot|connection problem/);
    expect(factsOf(said[0] ?? '')).toMatchObject({ items: new Map(), totals: [] });
    tap.giveSnapshots();
    await scanAll(listening, rice);
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });
});

describe('[T05][F03] a request met by hand while much is left to tell', () => {
  it('[T05][F03] the outcome tells that change, the reading tells the others, and nothing comes twice', async () => {
    const listening = await readOut('sample');
    const { ear, world, cashier } = listening;
    world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
    await ear.say(ONE_COFFEE.words);
    await ear.heardOut();
    await ear.answer('Yes.');
    await ear.quiet(6_000);
    await muchLeft(listening);
    const from = ear.count;
    await ear.during(cashier.setQuantity(coffee, 1));
    await ear.quiet();
    const said = ear.since(from);
    expect(said[0], timeline(ear)).toBe(ALREADY_ONE);
    expect(said.filter((line) => line === ALREADY_ONE)).toHaveLength(1);
    expect(tellingsOf(said, coffee), 'told once: by its outcome').toEqual([]);
    const told = { 'Instant coffee': { quantity: 1, pricePaise: 24_000, discountPaise: 0 } };
    audit(ear, cashier.bill(), { accountOf: onlyReading({ [ALREADY_ONE]: told }) });
  });
});
