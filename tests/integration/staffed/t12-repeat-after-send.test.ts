import type { CommandResult } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  ITEMS,
  ONE_COFFEE,
  ON_SCREEN,
  REQUEST_CANCELLED,
  SENDING,
  TOO_EARLY,
  TWO_PACKETS_SHOWN,
  askAndSend,
  askFor,
  billNowShows,
  declined,
  expectOutcomeOnce,
  expectUntouched,
  markLane,
  menuOpened,
  openTwoLanes,
  plainAnswer,
  readyBlocked,
  type Party,
  type World,
} from './helpers/index.js';

/*
 * 7 and a repeat asked for in speech after a request was sent, over whole calls (docs/TEST_PLAN.md,
 * T12; docs/FEATURES.md, F03, F08 and section 6.6): a line that says nothing was sent is never said
 * again once a request was sent after it. The repeat says the request's status, as the register has
 * it then. The call of lane B is linked all the while and must hear and show nothing of it.
 */

/** 0 in the item list of the keypad menu. As built. */
const MENU_LEFT = 'You have left the keypad menu.';

const REQUEST_OPEN: CommandResult = { outcome: 'rejected', reason: 'requestOpen' };

/** The caller asks in speech to hear the last answer again: the lines said for it, heard out. */
async function askedAgain({ model }: World, { caller }: Party): Promise<string[]> {
  model.whenAsked('Please say that again.', plainAnswer({ kind: 'repeat' }));
  const lines = await caller.say('Please say that again.');
  await caller.hearOut();
  return lines;
}

/** 7: the lines said for it, heard out. */
async function seven({ caller }: Party): Promise<string[]> {
  const lines = await caller.press('7');
  await caller.hearOut();
  return lines;
}

/** The hash key and 0: the keypad menu at the coffee, so many of it, then the line that it was left. */
async function menuOpenedAndLeft({ caller }: Party, coffee: string): Promise<void> {
  expect(await caller.press('#')).toEqual([menuOpened(coffee)]);
  await caller.hearOut();
  expect(await caller.press('0')).toEqual([MENU_LEFT]);
  await caller.hearOut();
}

/** A 1 while the readback of one coffee is still playing sends nothing; a fresh 1 then sends it. */
async function sentAfterAnEarlyOne(world: World, party: Party): Promise<void> {
  const { cashier, caller } = party;
  await askFor(world, party, ONE_COFFEE);
  expect(await caller.press('1')).toEqual([]);
  await world.pass(world.config.timing.coalesceMs);
  expect(caller.heard(), 'the line for the early 1').toEqual([TOO_EARLY]);
  expect(cashier.cards(), 'the early 1 sends nothing').toEqual([]);
  await caller.hearReadbackOut();
  expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
  await caller.hearOut();
  expect(cashier.cards(), 'the fresh 1 sends one card').toHaveLength(1);
}

describe('[T12] the repeat after a request was sent', () => {
  it('[T12][F08] an early 1, then the request sent, and the keypad menu opened and left: 7 and a spoken repeat say that the request is on the screen, and once it is approved and the menu was opened and left again, what the bill now shows; never that nothing was sent', async () => {
    const { world, a, b } = await openTwoLanes();
    const other = markLane(world, b);
    const { cashier } = a;
    await sentAfterAnEarlyOne(world, a);

    await menuOpenedAndLeft(a, 'Instant coffee, two packets');
    expect(await seven(a), '7 while the request is open').toEqual([ON_SCREEN]);
    expect(await askedAgain(world, a), 'a spoken repeat then').toEqual([ON_SCREEN]);

    expect(await cashier.approve()).toEqual(APPLIED);
    const applied = billNowShows('one packet', 90_000);
    await expectOutcomeOnce(world, a, applied);
    await menuOpenedAndLeft(a, 'Instant coffee, one packet');
    expect(await seven(a), '7 once the change is on the bill').toEqual([applied]);
    expect(await askedAgain(world, a), 'a spoken repeat then').toEqual([applied]);

    expect(cashier.quantityOf(ITEMS.coffee)).toBe(1);
    expect(cashier.cards(), 'no repeat sends anything').toHaveLength(1);
    expectUntouched(other, a);
  });

  it('[T12][F08] a request cancelled, then one sent, and Ready refused as it is open: 7 says that the request is on the screen, and a spoken repeat, once the request is declined, says the decline; never that nothing was sent', async () => {
    const { world, a, b } = await openTwoLanes();
    const other = markLane(world, b);
    const { cashier, caller } = a;
    await askFor(world, a, ONE_COFFEE);
    await caller.hearReadbackOut();
    expect(await caller.press('2')).toEqual([REQUEST_CANCELLED]);
    await caller.hearOut();
    await askAndSend(world, a, ONE_COFFEE);
    await caller.hearOut();

    expect(await cashier.ready()).toEqual(REQUEST_OPEN);
    expect(caller.heard()).toEqual([readyBlocked('instant coffee')]);
    await caller.hearOut();
    expect(await seven(a), '7 once Ready was refused').toEqual([ON_SCREEN]);

    expect(await cashier.decline()).toEqual(APPLIED);
    const refusal = declined('instant coffee', TWO_PACKETS_SHOWN);
    expect(caller.heard(), 'the decline').toEqual([refusal]);
    await caller.hearOut();
    expect(await askedAgain(world, a), 'a spoken repeat once declined').toEqual([refusal]);

    expect(cashier.cards(), 'one request was sent').toHaveLength(1);
    expect(cashier.quantityOf(ITEMS.coffee)).toBe(2);
    expectUntouched(other, a);
  });
});
