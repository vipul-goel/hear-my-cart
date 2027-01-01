import type { Event } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { APPLIED, NOTHING_SCANNED, aboutItem, plainAnswer, type World } from './helpers/index.js';
import {
  BLAMING,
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
  type Listening,
} from './reading-support.js';

/*
 * Every genuine change of the bill is told exactly once, and nothing is told for what is no change
 * (docs/TEST_PLAN.md, T05; docs/FEATURES.md, F03): fast and large changes, changes that were undone
 * before anybody heard of them, scans while the shopper speaks, events that come twice or late, and
 * changes that several reasons match. "Once" is counted over everything that the call said.
 */

const { coffee, filterCoffee, rice, bread, tea } = ITEMS;

const HOW_MANY = 'How many instant coffees are there?';

function scriptCoffeeQuestion({ model }: World, delayMs = 0): void {
  model.whenAsked(
    HOW_MANY,
    aboutItem('instant coffee', (ref) => ({ kind: 'query', field: 'quantity', ref }), { delayMs }),
  );
}

describe('[T05][F03] many at once', () => {
  it('[T05][F03] forty scans in one go: every item with its whole count, and no line for each scan', async () => {
    const listening = await justLinked('empty');
    const { cashier, ear } = listening;
    await ear.until(NOTHING_SCANNED);
    const goods = [coffee, rice, bread, tea, filterCoffee, bread, coffee, tea];
    const posted = Array.from({ length: 40 }, (_, index) =>
      cashier.post(cashier.commands.scan(goods[index % goods.length] ?? coffee)),
    );
    for (const command of posted) expect(await command.done()).toEqual(APPLIED);
    await ear.quiet();
    audit(ear, cashier.bill());
    expect(cashier.quantityOf(bread)).toBe(10);
    expect(ear.since(0).filter(isReading).length, timeline(ear)).toBeLessThanOrEqual(8);
  });

  it('[T05][F03] ninety nine of an item, and then one of it, each with its line price', async () => {
    const listening = await readOut([{ item: rice, quantity: 1 }]);
    const { cashier, ear } = listening;
    const from = ear.count;
    expect(await ear.during(cashier.setQuantity(rice, 99))).toEqual(APPLIED);
    await ear.quiet();
    expect(factsOf(tellingsOf(ear.since(from), rice).join(' ')).items.get('Rice')).toEqual({
      quantity: 99,
      pricePaise: 3_960_000,
      discountPaise: 0,
    });
    expect(await ear.during(cashier.setQuantity(rice, 1))).toEqual(APPLIED);
    await ear.quiet();
    audit(ear, cashier.bill());
    expect(tellingsOf(ear.since(from), rice)).toHaveLength(2);
  });

  it('[T05][F03] several lines that one write puts on the bill are told together, each once', async () => {
    const { cashier, ear } = await justLinked('empty');
    await ear.quiet(5_000);
    const from = ear.count;
    expect(await ear.during(cashier.loadSample())).toEqual(APPLIED);
    await ear.quiet();
    audit(ear, cashier.bill());
    for (const item of [coffee, rice, bread, tea]) {
      expect(tellingsOf(ear.since(from), item), item.name).toHaveLength(1);
    }
  });

  it('[T05][F03] the same change of two items at once: both are named, and each has its own amount', async () => {
    const listening = await readOut('sample');
    const { cashier, ear } = listening;
    const from = ear.count;
    cashier.post(cashier.commands.setQuantity(bread, 3));
    cashier.post(cashier.commands.setQuantity(tea, 3));
    await ear.quiet();
    audit(ear, cashier.bill());
    for (const item of [bread, tea]) expect(tellingsOf(ear.since(from), item)).toHaveLength(1);
  });
});

describe('[T05][F03] a change undone before it was told', () => {
  /** The first item is being read, so what comes meanwhile waits. */
  async function whileItemIsRead(): Promise<Listening & { readonly from: number }> {
    const listening = await readOut('sample');
    await scanAll(listening, filterCoffee);
    const line = await listening.ear.until(/^Filter coffee/);
    return { ...listening, from: listening.ear.said.indexOf(line) };
  }

  it('[T05][F03] an item scanned and taken off while another is read is never heard of', async () => {
    const { cashier, ear, from } = await whileItemIsRead();
    await ear.during(cashier.scan(bread));
    await ear.during(cashier.setQuantity(bread, 1));
    await ear.during(cashier.scan(tea));
    await ear.during(cashier.setQuantity(tea, 1));
    await ear.quiet();
    audit(ear, cashier.bill());
    const said = ear.since(from);
    expect([...tellingsOf(said, bread), ...tellingsOf(said, tea)]).toEqual([]);
  });

  it('[T05][F03] a new item scanned and taken off while another is read is never heard of, not as taken off either', async () => {
    const listening = await readOut([{ item: coffee, quantity: 1 }]);
    const { cashier, ear } = listening;
    await scanAll(listening, tea);
    await ear.until(/^Tea/);
    await scanAll(listening, bread);
    await ear.during(cashier.setQuantity(bread, 0));
    await ear.quiet();
    audit(ear, cashier.bill());
    expect(tellingsOf(ear.since(0), bread)).toEqual([]);
  });

  it('[T05][F03] a line taken off and scanned again, told of in between: off, and then back with its price', async () => {
    const listening = await readOut('sample');
    const { cashier, ear } = listening;
    const from = ear.count;
    await ear.during(cashier.setQuantity(tea, 0));
    await ear.quiet(5_000);
    await scanAll(listening, tea);
    await ear.quiet();
    audit(ear, cashier.bill());
    expect(tellingsOf(ear.since(from), tea)).toHaveLength(2);
  });

  it('[T05][F03] a line taken off and scanned again before it was told: what differs then, and nothing else', async () => {
    const { cashier, ear, from } = await whileItemIsRead();
    await ear.during(cashier.setQuantity(coffee, 0));
    await ear.during(cashier.scan(coffee));
    await ear.quiet();
    audit(ear, cashier.bill());
    const told = tellingsOf(ear.since(from), coffee);
    expect(told, timeline(ear)).toHaveLength(1);
    expect(factsOf(told[0] ?? '').items.get('Instant coffee')).toEqual({
      quantity: 1,
      pricePaise: 24_000,
      discountPaise: 0,
    });
  });

  it('[T05][F03] a discount lost because its line went off and came back is told', async () => {
    const listening = await readOut('sample');
    const { cashier, ear } = listening;
    await ear.during(cashier.applyRiceOffer());
    await ear.quiet();
    await scanAll(listening, filterCoffee);
    await ear.until(/^Filter coffee/);
    await ear.during(cashier.setQuantity(rice, 0));
    await ear.during(cashier.scan(rice));
    await ear.quiet();
    audit(ear, cashier.bill());
  });
});

describe('[T05][F03] while the shopper speaks', () => {
  it('[T05][F03] scans while the shopper asks: the answer first, and then what was scanned, once', async () => {
    const listening = await readOut('sample');
    const { world, cashier, ear } = listening;
    scriptCoffeeQuestion(world, 1_000);
    const from = ear.count;
    await ear.say(HOW_MANY, {
      during: () => cashier.post(cashier.commands.scan(tea)),
      after: () => cashier.post(cashier.commands.scan(bread)),
    });
    await ear.pass(500);
    await scanAll(listening, bread);
    await ear.quiet();
    expect(ear.since(from)[0]).toBe('Instant coffee. Two packets are on the register.');
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
    for (const item of [bread, tea]) expect(tellingsOf(ear.since(from), item)).toHaveLength(1);
  });

  it('[T05][F03] an item read and then asked about is not read again, and a change of it after the answer is told once', async () => {
    const listening = await readOut('sample');
    const { world, cashier, ear } = listening;
    scriptCoffeeQuestion(world);
    await ear.say(HOW_MANY);
    await ear.quiet();
    const from = ear.count;
    await scanAll(listening, coffee);
    await ear.quiet();
    const told = ear.since(from).filter((line) => /coffee/i.test(line));
    expect(told, timeline(ear)).toHaveLength(1);
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });
});

describe('[T05][F03] events that are no change', () => {
  /** A call whose register events a test can deliver again. */
  async function tapped() {
    const listening = await justLinked('empty', { app: 'tappedEvents' });
    const tap = listening.world.eventsOf(listening.cashier);
    await listening.ear.quiet(5_000);
    return { ...listening, tap };
  }

  it('[T05][F03] every event delivered a second time, at once and much later: nothing is told for it', async () => {
    const listening = await tapped();
    const { world, cashier, ear, tap } = listening;
    const again = async (events: readonly Event[]): Promise<void> => {
      tap.deliver(...events);
      await world.settle();
      ear.take();
    };
    for (const item of [coffee, coffee, rice, bread]) {
      await scanAll(listening, item);
      await again(tap.seen().slice(-1));
      await ear.pass(1_500);
      await again(tap.seen());
    }
    await ear.quiet();
    const from = ear.count;
    await again(tap.seen());
    await again([...tap.seen()].reverse());
    await ear.quiet();
    expect(ear.since(from), 'old events alone').toEqual([]);
    audit(ear, cashier.bill());
  });

  it('[T05][F03] old events that come while new ones are told change nothing of what is told', async () => {
    const listening = await tapped();
    const { world, cashier, ear, tap } = listening;
    await scanAll(listening, tea, bread, tea);
    await ear.during(cashier.setQuantity(tea, 1));
    await ear.until(/tea/i);
    tap.deliver(...tap.seen());
    await world.settle();
    await scanAll(listening, rice);
    tap.deliver(...tap.seen().slice(0, 3));
    await ear.quiet();
    audit(ear, cashier.bill());
  });

  it('[T05][F03] two events that change places on their way: what the register holds is told, once', async () => {
    const listening = await tapped();
    const { world, cashier, ear, tap } = listening;
    tap.hold();
    await scanAll(listening, coffee, bread);
    const [first, second] = tap.waiting();
    if (first === undefined || second === undefined) throw new Error('Two events must wait.');
    tap.deliver(second);
    await world.settle();
    tap.deliver(first);
    tap.release();
    await ear.quiet();
    audit(ear, cashier.bill());
  });
});

describe('[T05][F03] one announcement even when several reasons match', () => {
  const FOLLOW = 'Tell me when the rice changes.';
  const ALERTS = 'Tell me about discounts and repeats.';

  it.each(['every item', 'only totals', 'nothing'] as const)(
    '[T05][F03] rice is followed and both alerts are on, with %s read: each change of the rice is told once',
    async (level) => {
      const listening = await readOut('sample');
      const { world, cashier, ear } = listening;
      world.model.whenAsked(
        FOLLOW,
        aboutItem('rice', (ref) => ({ kind: 'watch', ref })),
      );
      world.model.whenAsked(
        ALERTS,
        plainAnswer({ kind: 'alerts', repeats: true, discounts: true }),
      );
      for (const words of [
        FOLLOW,
        ALERTS,
        ...(level === 'only totals' ? ['Only totals.'] : []),
        ...(level === 'nothing' ? ['Stop reading.'] : []),
      ]) {
        await ear.answer(words);
        await ear.quiet(6_000);
      }
      for (const change of [
        () => cashier.applyRiceOffer(),
        () => cashier.scan(rice),
        () => cashier.setQuantity(rice, 1),
      ]) {
        const from = ear.count;
        expect(await ear.during(change())).toEqual(APPLIED);
        await ear.quiet();
        const told = ear.since(from).filter((line) => /\brice\b/i.test(line));
        expect(told, timeline(ear)).toHaveLength(1);
        expect(told[0]).not.toMatch(BLAMING);
        const totals = ear.since(from).filter((line) => /^Your current total/.test(line));
        expect(totals, timeline(ear)).toHaveLength(level === 'nothing' ? 0 : 1);
      }
    },
  );

  it('[T05][F03] coffee is followed and changes while every item is read: told once, alone or with others', async () => {
    const listening = await readOut('sample');
    const { world, cashier, ear } = listening;
    world.model.whenAsked(
      'Follow the instant coffee.',
      aboutItem('instant coffee', (ref) => ({ kind: 'watch', ref })),
    );
    await ear.say('Follow the instant coffee.');
    await ear.quiet(6_000);
    await scanAll(listening, coffee);
    await ear.quiet(6_000);
    await scanAll(listening, bread, coffee, tea);
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
    const lines = ear.since(0).filter((line) => /packets? of instant coffee are/i.test(line));
    expect(lines, 'no alert beside the reading').toEqual([]);
  });
});
