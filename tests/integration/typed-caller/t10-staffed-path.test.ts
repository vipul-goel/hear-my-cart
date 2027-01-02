import { describe, expect, it } from 'vitest';

import { ITEMS } from '../../e2e/register/demo-data.js';
import { TWO_COFFEES } from '../solo/helpers/words.js';
import {
  CHECKOUT_COMPLETED,
  CODE_PROMPT,
  COFFEE_READBACK,
  CONNECTED,
  ON_SCREEN,
  RICE_READBACK,
  SAMPLE_READ,
  SENDING,
  WAITING_FOR_CASHIER,
  billNowShows,
  laneReadback,
  reviewTotal,
  riceDiscountApplied,
} from '../staffed/helpers/words.js';
import { AGENT_ENDED, CHECK_RICE, HOW_MANY, MAKE_IT_ONE, agent } from './helpers/screen-words.js';
import { APPLIED, GUARD_MS, expectNothingSent, openShop } from './helpers/shop.js';

/*
 * A staffed run with the caller's side typed: every line of the terminal, and what the cashier's
 * screen holds at each step. It follows an earlier main run of docs/DEMO_PLAN.md, section 3: the
 * lane starts with the sample bill, the caller uses keys, and the second request is the rice
 * discount, which the plan now gives as an option.
 */

describe('[T10] [T11] the staffed path, typed at a terminal', () => {
  it('[T10] [T11] [F10] 2, the code and 1, and the cashier accepts; one coffee is confirmed with 1 and is a card while the bill still says 1,140; applied, it is 900; the rice offer makes it 860; Ready gives the review total and End ends the call', async () => {
    const shop = await openShop();
    const cashier = await shop.openLane();
    expect(cashier.quantityOf(ITEMS.coffee)).toBe(2);
    const person = await shop.dial();

    // Nothing of the bill is said before both sides have confirmed.
    expect(await cashier.issueCode()).toEqual(APPLIED);
    await person.presses('2', CODE_PROMPT);
    await person.presses(cashier.code(), laneReadback(cashier.lane));
    expect(cashier.offer()).toBeNull();
    await person.presses('1', WAITING_FOR_CASHIER);
    expect(cashier.pairing()?.status).toBe('confirmed');
    expect(cashier.offer()).not.toBeNull();
    await person.seesNothingFor(5_000);
    expect(await cashier.acceptPair()).toEqual(APPLIED);
    await person.sees(...agent(CONNECTED));
    expect(cashier.pairing()?.status).toBe('linked');
    // The call reads the whole bill by itself, and then the total.
    await person.sees(...agent(...SAMPLE_READ));

    // The question, the readback, and a 1 once it has been shown.
    await person.says(HOW_MANY, TWO_COFFEES);
    await person.says(MAKE_IT_ONE, COFFEE_READBACK);
    await person.seesNothingFor(GUARD_MS);
    expectNothingSent(shop);
    await person.presses('1', SENDING, ON_SCREEN);
    expect(cashier.cards()).toHaveLength(1);
    expect(cashier.card()).toMatchObject({
      kind: 'setQuantity',
      itemName: 'Instant coffee',
      size: '200 g',
      unitPricePaise: 24_000,
      existingQuantity: 2,
      requestedQuantity: 1,
      status: 'DELIVERED',
    });
    expect([...cashier.card().actions].sort()).toEqual(['ApplyRequest', 'Decline', 'Discuss']);

    // The card alone changes nothing, however long the cashier looks at it.
    await person.seesNothingFor(20_000);
    expect(cashier.quantityOf(ITEMS.coffee)).toBe(2);
    expect(cashier.bill().totalPaise).toBe(114_000);

    expect(await cashier.approve()).toEqual(APPLIED);
    await person.sees(...agent(billNowShows('one packet', 90_000)));
    expect(cashier.quantityOf(ITEMS.coffee)).toBe(1);
    expect(cashier.bill().totalPaise).toBe(90_000);
    expect(cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND', actions: [] });

    await person.says(CHECK_RICE, RICE_READBACK);
    await person.seesNothingFor(GUARD_MS);
    expect(cashier.cards()).toHaveLength(1);
    await person.presses('1', SENDING, ON_SCREEN);
    expect(cashier.cards()).toHaveLength(2);
    expect(cashier.card()).toMatchObject({
      kind: 'discountReview',
      itemName: 'Rice',
      offerDiscountPaise: 4_000,
      status: 'DELIVERED',
    });
    expect([...cashier.card().actions].sort()).toEqual([
      'ApplyRequest',
      'CloseReview',
      'Decline',
      'Discuss',
    ]);
    expect(cashier.bill().totalPaise).toBe(90_000);
    expect(await cashier.approve()).toEqual(APPLIED);
    await person.sees(...agent(riceDiscountApplied(86_000)));
    expect(cashier.bill().totalPaise).toBe(86_000);
    expect(cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND', actions: [] });

    expect(await cashier.ready()).toEqual(APPLIED);
    await person.sees(...agent(reviewTotal(86_000)));
    expect(cashier.bill()).toMatchObject({ state: 'READY', totalPaise: 86_000 });
    await person.seesNothingFor(30_000);
    expect(await cashier.end()).toEqual(APPLIED);
    await person.sees(...agent(CHECKOUT_COMPLETED), AGENT_ENDED);
    await person.isOver();
    expect(cashier.bill()).toMatchObject({ state: 'CLOSED', totalPaise: 86_000 });
    expect(cashier.pairing()?.status).not.toBe('linked');
    expect(cashier.writes().map(({ kind }) => kind)).toEqual([
      'sampleLoaded',
      'lineChanged',
      'lineChanged',
    ]);
  });
});
