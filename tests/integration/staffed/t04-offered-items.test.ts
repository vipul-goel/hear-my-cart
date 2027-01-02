import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  ITEMS,
  NOTHING_HERE,
  NUMBER_A,
  ON_SCREEN,
  SENDING,
  hearUntilSilent,
  openParty,
  openWorld,
  type Party,
  type World,
} from './helpers/index.js';
import {
  ADD_ONE_FILTER_COFFEE,
  A_FILTER_COFFEE,
  billNow,
  byItsWords,
  expectWordsKept,
  hearAll,
} from './more-requests-call-support.js';
import { ADDED_PAISE, activeLines } from './more-requests-support.js';
import { answer } from './t06-spoken-support.js';

/*
 * A short answer to the call's question which coffee is to be added, on whole staffed calls with the
 * built-in mock provider (docs/TEST_PLAN.md, T04; docs/FEATURES.md, F04). No coffee is on the bill, so
 * the question offers two items of the store.
 */

interface OnCall extends Party {
  readonly world: World;
}

/** The caller asked for a coffee, with none on the bill, was asked which, and heard that out. */
async function askedWhich(): Promise<OnCall> {
  const world = await openWorld();
  const party = await openParty(world, NUMBER_A, [
    { item: ITEMS.tea, quantity: 1 },
    { item: ITEMS.bread, quantity: 1 },
  ]);
  const { caller } = party;
  world.model.whenAsked('Add a coffee.', byItsWords);
  expect(await caller.say('Add a coffee.')).toEqual([
    'Which coffee do you mean: instant coffee or filter coffee?',
  ]);
  await hearUntilSilent(world, caller);
  expect(caller.heard()).toEqual([]);
  return { world, ...party };
}

describe('[T04] the items of the store that the question which coffee offered', () => {
  it('[T04] "Add a coffee.", "The filter one.", "Yes." and the press of the cashier put one filter coffee on the bill, once', async () => {
    const call = await askedWhich();
    const { world, cashier, caller } = call;
    const before = billNow(world, cashier);

    world.model.whenAsked('The filter one.', byItsWords);
    expect(await caller.say('The filter one.')).toEqual([ADD_ONE_FILTER_COFFEE]);
    await caller.hearReadbackOut();
    expect(cashier.cards(), 'a readback sends nothing').toEqual([]);

    expect(await answer(world, caller, 'Yes.')).toEqual([SENDING, ON_SCREEN]);
    expect(cashier.cards()).toHaveLength(1);
    expect(cashier.card()).toMatchObject(A_FILTER_COFFEE.card);
    expect(billNow(world, cashier), 'the bill is the cashier’s').toEqual(before);
    await hearUntilSilent(world, caller);

    expect(await cashier.approve()).toEqual(APPLIED);
    const { said } = await hearAll(world, call);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^Your bill now shows one packet of filter coffee, /);
    expect(activeLines(world, cashier)).toMatchObject([{ quantity: 1 }]);
    expect(billNow(world, cashier).totalPaise).toBe(before.totalPaise + ADDED_PAISE);
    expect(cashier.cards(), 'no second request').toHaveLength(1);
    expectWordsKept(call);
  });

  it('[T04] [T06] "Filter coffee is not what I want." is not read back, and a 1 after it finds nothing to send', async () => {
    const call = await askedWhich();
    const { world, cashier, caller } = call;
    const before = billNow(world, cashier);
    const words = 'Filter coffee is not what I want.';
    world.model.whenAsked(words, byItsWords);
    const heard = await caller.say(words);
    expect(heard).toHaveLength(1);
    expect(heard[0]).not.toMatch(/Ask the cashier/);
    await hearUntilSilent(world, caller);
    expect(await caller.press('1')).toEqual([NOTHING_HERE]);
    expect(cashier.cards()).toEqual([]);
    expect(billNow(world, cashier)).toEqual(before);
    expectWordsKept(call);
  });
});
