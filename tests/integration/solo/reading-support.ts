import { expect } from 'vitest';

import { Ear, billShown, type BillShown } from '../staffed/reading-support.js';
import {
  expectDemoStarted,
  openShop,
  type Caller,
  type Shop,
  type WatchedDemo,
} from './helpers/index.js';

/*
 * A caller who listens to a solo demo while its simulated cashier scans the bill
 * (docs/TEST_PLAN.md, T02; docs/FEATURES.md, F03 and F06). The shopper's ear and the check of what was
 * told are those of the staffed tests: `Ear` and `audit` in ../staffed/reading-support.ts.
 */

const EMPTY = { lines: [], totalPaise: 0 } as const;

export interface SoloListening {
  readonly shop: Shop;
  readonly caller: Caller;
  readonly demo: WatchedDemo;
  readonly ear: Ear;
}

/** The demo of a caller who pressed 1 just now: the line that starts it is playing, and no more. */
export function listenTo(shop: Shop, caller: Caller): SoloListening {
  const demo = shop.demoOf(caller);
  const ear = new Ear(shop.world, caller, () => demo.bill() ?? EMPTY);
  return { shop, caller, demo, ear };
}

/** One caller dials, hears the welcome and presses 1. */
export async function demoBegun(shop: Shop, number: string): Promise<SoloListening> {
  const caller = await shop.world.dial(number);
  await caller.hearEverythingOut();
  expectDemoStarted(await caller.press('1'));
  return listenTo(shop, caller);
}

/** The same in a shop of its own. */
export async function newDemo(number: string): Promise<SoloListening> {
  return demoBegun(await openShop(), number);
}

/** Time passes until the simulated cashier has scanned so many items. */
export async function scanned({ ear, demo }: SoloListening, count: number): Promise<void> {
  const until = ear.world.now() + 120_000;
  while (demo.scans.length < count) {
    if (ear.world.now() > until) throw new Error(`Only ${String(demo.scans.length)} were scanned.`);
    await ear.pass(250);
  }
  expect(demo.scans, 'one at a time').toHaveLength(count);
}

/** The bill of the demo as a shopper can know it. */
export const shownOn = ({ demo }: SoloListening): BillShown => billShown(demo.bill() ?? EMPTY);
