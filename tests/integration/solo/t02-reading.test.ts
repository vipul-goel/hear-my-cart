import { describe, expect, it } from 'vitest';

import { relayFrame } from '../../support/mock-relay-caller/index.js';
import {
  BLAMING,
  Ear,
  audit,
  factsOf,
  isReading,
  justLinked,
  onlyReading,
  scanAll,
  tellingsOf,
  timeline,
} from '../staffed/reading-support.js';
import { SPOKEN_SO_FAR } from '../staffed/helpers/caller.js';
import {
  ITEMS,
  NUMBER_A,
  NUMBER_B,
  NUMBER_C,
  ONE_COFFEE,
  RECEIVED,
  SAMPLE,
  SCANNED,
  SCANS_FIRST,
  aboutItem,
  expectDemoStarted,
  expectOnlyScanned,
  openShop,
} from './helpers/index.js';
import { demoBegun, listenTo, newDemo, scanned, shownOn } from './reading-support.js';

/*
 * The bill of a solo demo is read aloud as its simulated cashier scans it (docs/TEST_PLAN.md, T02;
 * docs/FEATURES.md, F03 and F06 "Solo mode"). A caller who says nothing knows the whole bill at the
 * end: every item, how many, what they cost, and 1,140 rupees in all. Each caller hears only their own
 * bill, and a staffed call has no simulated cashier.
 */

const { coffee, rice, bread, tea, filterCoffee } = ITEMS;

/** An item that the call reads by itself, by how the line begins. */
const ANY_ITEM = /^(?:Instant coffee|Rice|Bread|Tea)\b/;

/** Everything of the sample bill, as it has to be known at the end. */
const WHOLE = {
  'Instant coffee': { quantity: 2, pricePaise: 48_000, discountPaise: 0 },
  Rice: { quantity: 1, pricePaise: 40_000, discountPaise: 0 },
  Bread: { quantity: 1, pricePaise: 10_000, discountPaise: 0 },
  Tea: { quantity: 1, pricePaise: 16_000, discountPaise: 0 },
};

describe('[T02][F03] a solo caller who says nothing', () => {
  it('[T02][F03] hears each item as it is scanned, coffee again as two, and at the end knows the whole bill', async () => {
    const listening = await newDemo(NUMBER_A);
    const { ear, demo } = listening;
    for (let count = 1; count <= SCANNED.length; count += 1) {
      const from = ear.count;
      await scanned(listening, count);
      await ear.until(ANY_ITEM, 10_000, from);
      const [told] = ear.since(from).filter((line) => ANY_ITEM.test(line));
      expect(factsOf(told ?? '').items.size, 'the item that was scanned, alone').toBe(1);
    }
    await ear.quiet();
    const known = audit(ear, demo.bill() ?? { lines: [], totalPaise: 0 });
    expect(Object.fromEntries(known.items)).toEqual(WHOLE);
    expect(known.totalPaise).toBe(SAMPLE);
    expect(tellingsOf(ear.since(0), coffee), 'one packet, then two').toHaveLength(2);
    for (const line of ear.since(0)) expect(line).not.toMatch(BLAMING);
    expect(
      ear.since(0).flatMap((line) => factsOf(line).totals),
      'the total once',
    ).toEqual([SAMPLE]);
    expect([...factsOf(ear.since(0).join(' ')).offers]).toEqual([['Rice', 4_000]]);
  });

  it('[T02][F03] and then is finished: the count, the total and the offer, and a yes reads every item', async () => {
    const listening = await newDemo(NUMBER_A);
    const { ear } = listening;
    await scanned(listening, SCANNED.length);
    await ear.quiet(6_000);
    const from = ear.count;
    await ear.press('8');
    const line = await ear.until(/Shall I read every item\?$/, 10_000, from);
    expect(line.text).toMatch(/Four different items are on your bill, five units in all\./);
    expect(factsOf(line.text).totals).toEqual([SAMPLE]);
    await ear.heardOut(line);
    await ear.answer('Yes.');
    await ear.until(/^Instant coffee/, 10_000, from + 1);
    await ear.heardOut();
    expect(Object.fromEntries(factsOf(ear.since(from + 1).join(' ')).items)).toEqual(WHOLE);
  });

  it('[T02][F03] is finished before the last scan: every item is still scanned and told, and none is lost', async () => {
    const listening = await newDemo(NUMBER_A);
    const { ear, demo } = listening;
    await scanned(listening, 2);
    await ear.pass(1_000);
    expect(await ear.press('8')).toContain(SCANS_FIRST);
    await ear.until(/Shall I read every item\?$/, 120_000);
    const shown = shownOn(listening);
    expect(shown.totalPaise).toBe(SAMPLE);
    await ear.heardOut();
    expect(demo.scans).toEqual(SCANNED);
    const told = factsOf(
      ear.said
        .filter(({ cut, text }) => !cut && isReading(text))
        .map(({ text }) => text)
        .join(' '),
    ).items;
    expect(Object.fromEntries(told), timeline(ear)).toEqual(WHOLE);
  });
});

describe('[T02][F03] the simulated cashier waits for the caller', () => {
  // The platform hands over unfinished words while a caller goes on speaking. A sound that comes to
  // nothing is another thing: it holds a scan for about 20 seconds at most (docs/FEATURES.md, F06).
  it('[T02][F03] while the caller speaks for a quarter of a minute nothing is scanned and nothing is read', async () => {
    const listening = await newDemo(NUMBER_A);
    const { ear, demo, caller, shop } = listening;
    const words = 'How many rice bags?';
    shop.world.model.whenAsked(
      words,
      aboutItem('rice', (ref) => ({ kind: 'query', field: 'quantity', ref })),
    );
    await scanned(listening, 2);
    await ear.quiet(500);
    const from = ear.count;
    const scans = demo.scans.length;
    caller.relay.sendFrame(relayFrame('callerSpeaking', { state: 'on' }));
    await caller.relay.sync();
    for (let second = 1; second <= 15; second += 1) {
      if (second % 2 === 0) {
        caller.relay.sendFrame(relayFrame('promptPartial', { text: words.slice(0, second) }));
      }
      await ear.pass(1_000);
      expect(demo.scans, `after ${String(second)} seconds`).toHaveLength(scans);
    }
    expect(ear.since(from).filter(isReading), timeline(ear)).toEqual([]);
    caller.relay.sendFrame(relayFrame('callerSpeaking', { state: 'off' }));
    caller.relay.say(words);
    await scanned(listening, SCANNED.length);
    await ear.quiet();
    audit(ear, demo.bill() ?? { lines: [], totalPaise: 0 }, { accountOf: onlyReading() });
  });

  it('[T02][F03] a question over an item: it is answered, and the rest of the bill is heard all the same', async () => {
    const listening = await newDemo(NUMBER_A);
    const { ear, demo, shop } = listening;
    shop.world.model.whenAsked(
      'How many rice bags?',
      aboutItem('rice', (ref) => ({ kind: 'query', field: 'quantity', ref })),
    );
    await scanned(listening, 2);
    await ear.until(/^Rice/);
    await ear.pass(800);
    await ear.say('How many rice bags?');
    await scanned(listening, SCANNED.length);
    await ear.quiet();
    audit(ear, demo.bill() ?? { lines: [], totalPaise: 0 }, { accountOf: onlyReading() });
    expectOnlyScanned(demo);
  });

  it('[T02][T06][F03] nothing is read between a question and its yes, and nothing is scanned while the request is open', async () => {
    const listening = await newDemo(NUMBER_A);
    const { ear, demo, shop } = listening;
    shop.world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
    await scanned(listening, 3);
    await ear.until(/^Instant coffee again/);
    await ear.heardOut();
    const from = ear.count;
    await ear.say(ONE_COFFEE.words);
    await ear.until(ONE_COFFEE.readback, 10_000, from);
    await ear.heardOut();
    const asked = ear.count;
    const scans = demo.scans.length;
    await ear.pass(6_000);
    expect(ear.since(asked).filter(isReading)).toEqual([]);
    await ear.answer('Yes.', {}, 0);
    await ear.heardOut(await ear.until(RECEIVED));
    await ear.pass(1_000);
    expect(demo.cards.at(-1)?.status).toBe('DELIVERED');
    expect(demo.scans).toHaveLength(scans);
    await ear.press('9');
    await scanned(listening, SCANNED.length);
    await ear.quiet();
    const bill = shownOn(listening);
    expect(bill.totalPaise).toBe(SAMPLE - 24_000);
    const told = { quantity: 1, pricePaise: 24_000, discountPaise: 0 };
    const outcome = ear.since(from).find((line) => line.startsWith('Your bill now shows')) ?? '';
    audit(ear, demo.bill() ?? { lines: [], totalPaise: 0 }, {
      accountOf: onlyReading({ [outcome]: { 'Instant coffee': told } }),
      // The store's offer is told with a total, also when the outcome has just said that total.
      mayRepeat: ({ text }) => factsOf(text).offers.size > 0,
    });
  });
});

describe('[T02][F03] two judges at the same moment, and a staffed checkout beside them', () => {
  it('[T02][F03] each bill is scanned independently to 1,140 rupees, and each hears only their own', async () => {
    const shop = await openShop();
    const { world } = shop;
    const staffed = await justLinked('empty', { in: world, number: NUMBER_C });
    await staffed.ear.quiet(3_000);
    const callers = [await world.dial(NUMBER_A), await world.dial(NUMBER_B)] as const;
    for (const caller of callers) {
      caller.relay.press('1');
      caller.relay.interrupt(SPOKEN_SO_FAR);
    }
    await world.settle();
    for (const caller of callers) expectDemoStarted(caller.heard());
    const [first, second] = [listenTo(shop, callers[0]), listenTo(shop, callers[1])];
    const all = [first.ear, second.ear, staffed.ear];
    Ear.together(...all);
    await scanned(first, 2);
    await scanAll(staffed, filterCoffee, filterCoffee, filterCoffee);
    // One judge asks for the total in the middle, and the other goes on hearing the scans.
    await second.ear.press('3');
    for (const ear of all) await ear.quiet();

    for (const { ear, demo } of [first, second]) {
      expect(demo.scans).toEqual(SCANNED);
      expect(demo.bill()?.totalPaise).toBe(SAMPLE);
      audit(ear, demo.bill() ?? { lines: [], totalPaise: 0 }, {
        mayRepeat: () => ear === second.ear,
      });
      expect(tellingsOf(ear.since(0), filterCoffee)).toEqual([]);
    }
    audit(staffed.ear, staffed.cashier.bill());
    for (const item of [coffee, rice, bread, tea]) {
      expect(tellingsOf(staffed.ear.since(0), item), timeline(staffed.ear)).toEqual([]);
    }
    expect(shop.simulatedCashiers(), 'one for each judge, none for the staffed call').toBe(2);
  });

  it('[T02][F03] 9 in a staffed checkout: nothing is said, nothing is simulated, and the reading goes on', async () => {
    const shop = await openShop();
    const staffed = await justLinked('sample', { in: shop.world, number: NUMBER_A });
    const { ear, cashier } = staffed;
    await ear.quiet(6_000);
    const bill = JSON.stringify(cashier.bill());
    const from = ear.count;
    await ear.press('9');
    await ear.pass(60_000);
    expect(ear.since(from)).toEqual([]);
    expect(JSON.stringify(cashier.bill())).toBe(bill);
    expect(shop.simulatedCashiers()).toBe(0);
    expect(shop.demos()).toEqual([]);
    await scanAll(staffed, tea);
    await ear.press('9');
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
    expect(shop.simulatedCashiers()).toBe(0);
  });

  it('[T02][F03] a demo after another that was changed begins empty and is told whole again', async () => {
    const shop = await openShop();
    const first = await demoBegun(shop, NUMBER_A);
    await scanned(first, 3);
    await first.caller.hangUp();
    const second = await demoBegun(shop, NUMBER_B);
    expect(second.demo.bill()).toMatchObject({ lines: [], totalPaise: 0 });
    await scanned(second, SCANNED.length);
    await second.ear.quiet();
    const known = audit(second.ear, second.demo.bill() ?? { lines: [], totalPaise: 0 });
    expect(Object.fromEntries(known.items)).toEqual(WHOLE);
  });
});
