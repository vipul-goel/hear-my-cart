import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  NUMBER_A,
  hearUntilSilent,
  openParty,
  openWorld,
  type Party,
  type World,
} from './helpers/index.js';
import { SOME_TOPICS, send, type Asked } from './more-requests-support.js';

/*
 * What the caller hears of a topic as the cashier acts on it (docs/TEST_PLAN.md, T07 and T08). The
 * words are written out here, and they never say more than what the cashier has pressed.
 */

/** The request is on the cashier's screen, and everything said of that has been heard. */
async function sendOnCall(asked: Asked): Promise<Party & { readonly world: World }> {
  const world = await openWorld();
  const { cashier, caller } = await openParty(world, NUMBER_A);
  await send(world, cashier, asked);
  await caller.hearEverythingOut();
  caller.heard();
  caller.read();
  return { world, cashier, caller };
}

describe('[T07][T08] the words of a topic', () => {
  it.each(SOME_TOPICS)(
    '[T07] $named: Check with shopper is said as such, with no word of an item to check',
    async (asked) => {
      const { world, cashier, caller } = await sendOnCall(asked);
      expect(await cashier.discuss()).toEqual(APPLIED);
      await hearUntilSilent(world, caller);
      expect(caller.heard()).toEqual(['The cashier would like to check with you.']);
    },
  );

  it.each(SOME_TOPICS)(
    '[T08] $named: Done is said as what the cashier pressed, and as nothing more',
    async (asked) => {
      const { world, cashier, caller } = await sendOnCall(asked);
      expect(await cashier.closeReview()).toEqual(APPLIED);
      await hearUntilSilent(world, caller);
      expect(caller.heard()).toEqual(['The cashier marked your request as done.']);
    },
  );
});
