import { describe, expect, it } from 'vitest';

import { ITEMS } from '../../e2e/register/demo-data.js';
import { KEPT_OPEN, TWO_COFFEES } from '../solo/helpers/words.js';
import {
  COFFEE_READBACK,
  OFFER_TOO_EARLY,
  ON_SCREEN,
  SENDING,
  TWO_PACKETS_SHOWN,
  declined,
  readyBlocked,
  reviewTotal,
  withdrawOffer,
  withdrawn,
} from '../staffed/helpers/words.js';
import { SAY_YES_OR_NO } from '../staffed/t06-spoken-support.js';
import { HOW_MANY, MAKE_IT_ONE, agent, pressed, pressedEarly } from './helpers/screen-words.js';
import { APPLIED, GUARD_MS, openParty, openShop, type Shop } from './helpers/shop.js';

/*
 * The other ways a request of a typed call ends (docs/FEATURES.md, F06): the cashier declines, or
 * the person withdraws it with 6 and the key offered. The bill stays as it was.
 */

const OFFER = withdrawOffer('instant coffee');

/** A person whose request for one coffee is on the cashier's screen. */
async function withCardOpen(shop: Shop) {
  const { cashier, person } = await openParty(shop);
  await person.says(HOW_MANY, TWO_COFFEES);
  await person.says(MAKE_IT_ONE, COFFEE_READBACK);
  await person.seesNothingFor(GUARD_MS);
  await person.presses('1', SENDING, ON_SCREEN);
  expect(cashier.cards()).toHaveLength(1);
  expect(cashier.card().status).toBe('DELIVERED');
  /** The card closed with this status and no control, and the sample bill was never written to. */
  const expectClosedAs = (status: 'DECLINED' | 'WITHDRAWN'): void => {
    expect(cashier.cards()).toHaveLength(1);
    expect(cashier.card()).toMatchObject({ status, origin: null, actions: [] });
    expect(shop.services.requests.openCards(cashier.lane)).toEqual([]);
    expect(cashier.quantityOf(ITEMS.coffee)).toBe(2);
    expect(cashier.bill().totalPaise).toBe(114_000);
    expect(cashier.writes().map(({ kind }) => kind)).toEqual(['sampleLoaded']);
  };
  return { cashier, person, expectClosedAs };
}

describe('[T10] a request of a typed call that changes nothing', () => {
  it('[T10] the cashier declines: the call says so with the count on the bill, the card is closed, and the bill is still 1,140', async () => {
    const shop = await openShop();
    const { cashier, person, expectClosedAs } = await withCardOpen(shop);
    const card = cashier.card();
    expect(await cashier.decline()).toEqual(APPLIED);
    await person.sees(...agent(declined('instant coffee', TWO_PACKETS_SHOWN)));
    expectClosedAs('DECLINED');
    expect((await cashier.approve(card)).outcome).toBe('rejected');
    await person.seesNothingFor(10_000);
    expectClosedAs('DECLINED');
  });

  it('[T10] the person presses 6 and then the 1 of the offer: the call says it was withdrawn, the card is closed, and a late click of the cashier changes nothing', async () => {
    const shop = await openShop();
    const { cashier, person, expectClosedAs } = await withCardOpen(shop);
    const card = cashier.card();
    await person.presses('6', ON_SCREEN, OFFER);
    await person.seesNothingFor(GUARD_MS);
    expect(cashier.card()).toEqual(card);
    await person.presses('1', withdrawn('instant coffee', TWO_PACKETS_SHOWN));
    expectClosedAs('WITHDRAWN');
    expect((await cashier.approve(card)).outcome).toBe('rejected');
    await person.seesNothingFor(10_000);
    expectClosedAs('WITHDRAWN');
  });

  it('[T06] [T10] a 1 typed when the status is shown and the offer after it is not withdraws nothing; 2 then keeps the request, and the cashier can still decide it', async () => {
    const shop = await openShop();
    const { cashier, person, expectClosedAs } = await withCardOpen(shop);
    const card = cashier.card();
    await person.types('/6');
    await person.sees(pressed('6'), ...agent(ON_SCREEN));
    await person.types('/1');
    await person.sees(pressedEarly('1'), ...agent(OFFER, OFFER_TOO_EARLY));
    // The line about the 1 was the last one said. After a silence the offer is made once more.
    await person.sees(...agent(OFFER, SAY_YES_OR_NO));
    expect(cashier.card()).toEqual(card);
    await person.seesNothingFor(6_000);
    expect(cashier.card()).toEqual(card);
    await person.presses('2', KEPT_OPEN);
    expect(cashier.card()).toEqual(card);
    expect(await cashier.decline()).toEqual(APPLIED);
    await person.sees(...agent(declined('instant coffee', TWO_PACKETS_SHOWN)));
    expectClosedAs('DECLINED');
  });
});

describe('[T11] Ready while a request of a typed call is open', () => {
  it('[T11] Ready is refused and the reason is said once; after the request was declined, Ready gives the review total of the bill as it is', async () => {
    const shop = await openShop();
    const { cashier, person, expectClosedAs } = await withCardOpen(shop);
    expect((await cashier.ready()).outcome).toBe('rejected');
    await person.sees(...agent(readyBlocked('instant coffee')));
    expect((await cashier.ready()).outcome).toBe('rejected');
    await person.seesNothingFor(10_000);
    expect(cashier.bill().state).toBe('SCANNING');

    expect(await cashier.decline()).toEqual(APPLIED);
    await person.sees(...agent(declined('instant coffee', TWO_PACKETS_SHOWN)));
    expect(await cashier.ready()).toEqual(APPLIED);
    await person.sees(...agent(reviewTotal(114_000)));
    expect(cashier.bill().state).toBe('READY');
    expectClosedAs('DECLINED');
  });
});
