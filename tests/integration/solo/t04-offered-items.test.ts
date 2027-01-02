import { describe, expect, it } from 'vitest';

import {
  ADD_ONE_FILTER_COFFEE,
  A_FILTER_COFFEE,
  byItsWords,
} from '../staffed/more-requests-call-support.js';
import { speak } from '../staffed/spoken-support.js';
import { answer } from '../staffed/t06-spoken-support.js';
import {
  ASK_ANOTHER,
  NUMBER_A,
  RECEIVED,
  SENDING,
  expectDemoStarted,
  openShop,
  pressUntilSilent,
  type Caller,
  type WatchedDemo,
  type World,
} from './helpers/index.js';

/*
 * A short answer to the call's question which coffee is to be added, in a whole solo demo with the
 * built-in mock provider (docs/TEST_PLAN.md, T04; docs/FEATURES.md, F04 and F06 "Solo mode"). The
 * caller asks before the simulated cashier has scanned anything, so that both coffees are items of the
 * store and none is on the bill.
 */

interface OnDemo {
  readonly world: World;
  readonly caller: Caller;
  readonly demo: WatchedDemo;
}

/** The demo has just begun, and the caller was asked which coffee. */
async function askedWhich(): Promise<OnDemo> {
  const shop = await openShop();
  const { world } = shop;
  const caller = await world.dial(NUMBER_A);
  await caller.hearEverythingOut();
  expectDemoStarted(await caller.press('1'));
  await caller.hearEverythingOut();
  const demo = shop.demoOf(caller);
  world.model.whenAsked('Add a coffee.', byItsWords);
  expect(await speak(world, caller, 'Add a coffee.')).toEqual([
    'Which coffee do you mean: instant coffee or filter coffee?',
  ]);
  expect(demo.scans, 'nothing is scanned yet').toEqual([]);
  return { world, caller, demo };
}

/** How many filter coffees each line of the bill holds. */
const filterCoffees = (demo: WatchedDemo): number[] =>
  (demo.bill()?.lines ?? []).filter(({ sku }) => sku === 'COF-F').map(({ quantity }) => quantity);

describe('[T04] the items of the store that the question which coffee offered, in a solo demo', () => {
  it('[T04] [F06] "Add a coffee.", "The filter one." and "Yes.": the simulated cashier adds one filter coffee, once', async () => {
    const { world, caller, demo } = await askedWhich();
    world.model.whenAsked('The filter one.', byItsWords);
    expect(await speak(world, caller, 'The filter one.')).toEqual([ADD_ONE_FILTER_COFFEE]);
    await caller.hearReadbackOut();
    expect(demo.cards, 'a readback sends nothing').toEqual([]);

    expect(await answer(world, caller, 'Yes.')).toEqual([SENDING]);
    await caller.hearEverythingOut();
    expect(caller.heard()).toEqual([RECEIVED]);
    expect(demo.cards.at(-1)).toMatchObject(A_FILTER_COFFEE.card);

    const said = await pressUntilSilent(world, caller, '9');
    expect(said[0]).toMatch(/^Your bill now shows one packet of filter coffee, /);
    expect(said.at(-1)).toBe(ASK_ANOTHER);
    expect(demo.cards.at(-1)?.status).toBe('VERIFIED');
    expect(new Set(demo.cards.map(({ requestId }) => requestId)).size, 'requests').toBe(1);
    expect(demo.actions.filter((action) => action === 'ApplyRequest')).toHaveLength(1);
    expect(filterCoffees(demo)).toEqual([1]);
  });

  it('[T04] [T06] "Filter coffee is not what I want." is not read back, and a yes and a 1 after it send nothing', async () => {
    const { world, caller, demo } = await askedWhich();
    const words = 'Filter coffee is not what I want.';
    world.model.whenAsked(words, byItsWords);
    world.model.whenAsked('Yes.', byItsWords);
    const heard = await speak(world, caller, words);
    expect(heard).toHaveLength(1);
    expect(heard[0]).not.toMatch(/Ask the cashier/);
    await caller.hearEverythingOut();
    await answer(world, caller, 'Yes.');
    await caller.press('1');
    expect(demo.cards).toEqual([]);
    expect(filterCoffees(demo)).toEqual([]);
  });
});
