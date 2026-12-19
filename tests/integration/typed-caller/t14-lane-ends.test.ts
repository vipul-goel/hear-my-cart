import { describe, expect, it } from 'vitest';

import { TWO_COFFEES } from '../solo/helpers/words.js';
import {
  COFFEE_READBACK,
  LANE_CANCELLED,
  LANE_RESET,
  ON_SCREEN,
  SENDING,
  totalLine,
} from '../staffed/helpers/words.js';
import { AGENT_ENDED, HOW_MANY, MAKE_IT_ONE, agent } from './helpers/screen-words.js';
import { APPLIED, GUARD_MS, openParty, openShop, pair } from './helpers/shop.js';

/*
 * The lane goes away under a typed call (docs/FEATURES.md, F08 and section 7.3): Reset, and End
 * before Ready, which cancels the lane. The caller is told which it was and of the request that was
 * open, and to call again for a new code; then the call ends.
 */

const ENDINGS = [
  {
    button: 'Reset',
    expiredReason: 'laneReset',
    request: 'Your request was cancelled, because the checkout was reset.',
    closing: LANE_RESET,
  },
  {
    button: 'End before Ready',
    expiredReason: 'laneCancelled',
    request: 'Your request was cancelled, because the checkout was cancelled.',
    closing: LANE_CANCELLED,
  },
] as const;

describe('[T14] the cashier ends the lane under a typed call', () => {
  it.each(ENDINGS)(
    '[T14] $button with no request open: the call says so and to call again, and ends; the person dials again and pairs with a new code',
    async ({ button, closing }) => {
      const shop = await openShop();
      const { cashier, person } = await openParty(shop);
      expect(await (button === 'Reset' ? cashier.reset() : cashier.end())).toEqual(APPLIED);
      await person.sees(...agent(closing), AGENT_ENDED);
      await person.isOver();
      expect(cashier.pairing()?.status).not.toBe('linked');

      if (button !== 'Reset') expect(await cashier.reset()).toEqual(APPLIED);
      expect(cashier.bill()).toMatchObject({ lines: [], totalPaise: 0, state: 'SCANNING' });
      expect(await cashier.loadSample()).toEqual(APPLIED);
      const again = await shop.dial();
      await pair(shop, cashier, again);
      const codes = cashier.framesOf('PairingState').flatMap(({ code }) => code ?? []);
      expect(new Set(codes).size, 'the second code is a new one').toBe(2);
      await again.presses('3', totalLine(114_000));
      expect(again.call).not.toBe(person.call);
    },
  );

  it.each(ENDINGS)(
    '[T14] $button with a request on the cashier’s screen: the call says that the request was cancelled and that the checkout is over, and ends; the card has no control left, and nothing was changed',
    async ({ button, expiredReason, request, closing }) => {
      const shop = await openShop();
      const { cashier, person } = await openParty(shop);
      await person.says(HOW_MANY, TWO_COFFEES);
      await person.says(MAKE_IT_ONE, COFFEE_READBACK);
      await person.seesNothingFor(GUARD_MS);
      await person.presses('1', SENDING, ON_SCREEN);
      const card = cashier.card();

      expect(await (button === 'Reset' ? cashier.reset() : cashier.end())).toEqual(APPLIED);
      await person.sees(...agent(request, closing), AGENT_ENDED);
      await person.isOver();
      const closed = { requestId: card.requestId, status: 'EXPIRED', expiredReason, actions: [] };
      expect(cashier.cards()).toHaveLength(1);
      expect(cashier.card()).toMatchObject(closed);
      expect((await cashier.approve(card)).outcome).toBe('rejected');
      await shop.pass(30_000);
      expect(cashier.card()).toMatchObject(closed);
      expect(shop.services.requests.openCards(cashier.lane)).toEqual([]);
      expect(cashier.writes().map(({ kind }) => kind)).toEqual(['sampleLoaded']);
    },
  );
});
