import { describe, expect, it } from 'vitest';

import {
  ITEMS,
  audit,
  justLinked,
  onlyReading,
  scanAll,
  tellingsOf,
  timeline,
  type Listening,
} from './reading-support.js';

/*
 * The bill read aloud by the app as the server runs it, with each of its two ways to learn that a line
 * was played (docs/TEST_PLAN.md, T05; docs/FEATURES.md, F03): by the time that the words take, as with
 * the default settings, and by the reports of the platform. This shopper hears each line in the time
 * that the platform takes at a brisk pace. What is told is the same with both.
 */

const { coffee, filterCoffee, rice, bread, tea } = ITEMS;

const TRACKERS = [
  { how: 'by the time of its words', env: {} },
  { how: 'by the reports of the platform', env: { PLAYBACK_TRACKER: 'event' } },
] as const;

/** A call of the app that the server runs, whose whole sample bill was read out. */
async function linked(env: Readonly<Record<string, string>>): Promise<Listening> {
  const listening = await justLinked('sample', { app: 'failClosed', env });
  await listening.ear.quiet();
  audit(listening.ear, listening.cashier.bill());
  return listening;
}

describe.each(TRACKERS)('[T05][F03] the end of a line is known $how', ({ env }) => {
  it('[T05][F03] a shopper who says nothing knows the bill after scans, a count, a removal and a discount', async () => {
    const listening = await linked(env);
    const { ear, cashier } = listening;
    await scanAll(listening, tea, tea, filterCoffee);
    await ear.during(cashier.setQuantity(coffee, 1));
    await ear.pass(2_000);
    await ear.during(cashier.setQuantity(bread, 0));
    await ear.during(cashier.applyRiceOffer());
    await ear.quiet();
    await scanAll(listening, rice);
    await ear.quiet();
    audit(ear, cashier.bill());
  });

  it('[T05][F03] a sound over a line: what it held is told after it, and nothing else twice', async () => {
    const listening = await linked(env);
    const { ear, cashier } = listening;
    await scanAll(listening, filterCoffee);
    await ear.until(/^Filter coffee/);
    await ear.pass(1_000);
    await scanAll(listening, bread);
    await ear.noise();
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
    expect(tellingsOf(ear.since(0), filterCoffee), timeline(ear)).toHaveLength(2);
  });

  it('[T05][F03] the settings by voice, with no language model: totals alone, nothing, and back to every item', async () => {
    const listening = await linked(env);
    const { ear, cashier } = listening;
    for (const words of ['Only totals.', 'Stop reading.']) {
      await ear.answer(words);
      await ear.quiet();
      const from = ear.count;
      await scanAll(listening, tea);
      await ear.quiet();
      expect(tellingsOf(ear.since(from), tea)).toEqual([]);
      expect(ear.since(from), timeline(ear)).toHaveLength(words === 'Only totals.' ? 1 : 0);
    }
    await ear.answer('Read every item.');
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });
});
