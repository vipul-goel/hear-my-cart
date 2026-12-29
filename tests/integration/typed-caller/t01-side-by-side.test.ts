import { describe, expect, it } from 'vitest';

import { ITEMS } from '../../e2e/register/demo-data.js';
import { ASK_ANOTHER, NOTHING_WAITING, RECEIVED, TWO_COFFEES } from '../solo/helpers/words.js';
import type { Cashier } from '../staffed/helpers/cashier.js';
import {
  COFFEE_READBACK,
  ON_SCREEN,
  RICE_READBACK,
  SENDING,
  billNowShows,
  riceDiscountApplied,
  totalLine,
} from '../staffed/helpers/words.js';
import {
  CHECK_RICE,
  HOW_MANY,
  HUNG_UP,
  MAKE_IT_ONE,
  SOLO_STARTED,
  agent,
  pressed,
  said,
} from './helpers/screen-words.js';
import { APPLIED, GUARD_MS, openParty, openShop } from './helpers/shop.js';

/*
 * Typed calls side by side in one server (docs/DEMO_PLAN.md, "Second lane in parallel";
 * docs/FEATURES.md, F01). Every line of both terminals is compared, so a line of one call on the
 * other's screen fails.
 */

/** Everything the server sent to a register, as text. */
const sentTo = (cashier: Cashier): string => JSON.stringify(cashier.received());

/** Nothing that names a thing of the other lane was ever sent to this one. */
function expectApart(cashier: Cashier, other: Cashier): void {
  const codes = other.framesOf('PairingState').flatMap(({ code }) => code ?? []);
  const offers = other.framesOf('PairingOffer').map(({ offerId }) => offerId);
  const cards = other.cards().map(({ requestId }) => requestId);
  const lines = other.bill().lines.map(({ lineId }) => lineId);
  expect(offers.length).toBeGreaterThan(0);
  for (const owned of [other.lane, other.bill().id, ...codes, ...offers, ...cards, ...lines]) {
    expect(sentTo(cashier).includes(owned), `${owned} on ${cashier.lane}`).toBe(false);
  }
}

describe('[T01] two typed calls on two lanes at once', () => {
  it('[T01] one asks for one coffee and the other for the rice review at the same time: each card, line and total stays on its own lane, and when one hangs up the other goes on to 860', async () => {
    const shop = await openShop();
    const a = await openParty(shop);
    const b = await openParty(shop);
    expect(a.cashier.lane).not.toBe(b.cashier.lane);
    expect(a.person.call).not.toBe(b.person.call);

    // So long after the link the first sentence of each can be typed at once.
    await shop.pass(7_000);
    // Both type, then both confirm, with no time between the two.
    await a.person.says(HOW_MANY, TWO_COFFEES);
    await a.person.types(MAKE_IT_ONE);
    await b.person.types(CHECK_RICE);
    await a.person.sees(said(MAKE_IT_ONE), ...agent(COFFEE_READBACK));
    await b.person.sees(said(CHECK_RICE), ...agent(RICE_READBACK));
    await shop.pass(GUARD_MS);
    await a.person.types('/1');
    expect([a.cashier.cards().length, b.cashier.cards().length]).toEqual([1, 0]);
    await b.person.types('/1');
    await a.person.sees(pressed('1'), ...agent(SENDING, ON_SCREEN));
    await b.person.sees(pressed('1'), ...agent(SENDING, ON_SCREEN));
    expect(a.cashier.cards().map(({ kind }) => kind)).toEqual(['setQuantity']);
    expect(b.cashier.cards().map(({ kind }) => kind)).toEqual(['discountReview']);

    // Lane A decides: nothing moves, and nothing is said, on lane B.
    expect(await a.cashier.approve()).toEqual(APPLIED);
    await a.person.sees(...agent(billNowShows('one packet', 90_000)));
    await b.person.seesNothingFor(5_000);
    expect(a.cashier.bill().totalPaise).toBe(90_000);
    expect(b.cashier.bill().totalPaise).toBe(114_000);
    expect(b.cashier.card().status).toBe('DELIVERED');
    expect(await b.cashier.approve()).toEqual(APPLIED);
    await b.person.sees(...agent(riceDiscountApplied(110_000)));
    await a.person.seesNothingFor(5_000);
    await a.person.presses('3', totalLine(90_000));
    await b.person.presses('3', totalLine(110_000));

    // The end of one call is not the end of the other.
    const sentToB = b.cashier.received().filter(({ frame }) => frame.type !== 'Ack').length;
    await a.person.types('/hangup');
    await a.person.sees(HUNG_UP);
    await a.person.isOver();
    expect(a.cashier.pairing()?.status).not.toBe('linked');
    await b.person.seesNothingFor(5_000);
    expect(b.cashier.pairing()?.status).toBe('linked');
    expect(b.cashier.received().filter(({ frame }) => frame.type !== 'Ack')).toHaveLength(sentToB);
    await b.person.says(HOW_MANY, TWO_COFFEES);
    await b.person.says(MAKE_IT_ONE, COFFEE_READBACK);
    await shop.pass(GUARD_MS);
    await b.person.presses('1', SENDING, ON_SCREEN);
    expect(await b.cashier.approve()).toEqual(APPLIED);
    await b.person.sees(...agent(billNowShows('one packet', 86_000)));

    expect([a.cashier.cards().length, b.cashier.cards().length]).toEqual([1, 2]);
    expect(a.cashier.bill().totalPaise).toBe(90_000);
    expect(b.cashier.bill().totalPaise).toBe(86_000);
    expectApart(a.cashier, b.cashier);
    expectApart(b.cashier, a.cashier);
  });
});

describe('[T02] a typed solo demo beside a typed call on a lane', () => {
  it.each(['solo', 'staffed'] as const)(
    '[T02] each has its own bill, request and cashier: 9 reviews the solo request alone, the solo change never reaches the lane, and when the %s call hangs up the other goes on',
    async (leaver) => {
      const shop = await openShop();
      const { cashier, person: shopper } = await openParty(shop);
      const judge = await shop.dial();
      await judge.presses('1', SOLO_STARTED);

      // The shopper's request waits for a person at the register, whoever presses 9.
      await shopper.says(HOW_MANY, TWO_COFFEES);
      await shopper.says(MAKE_IT_ONE, COFFEE_READBACK);
      await shop.pass(GUARD_MS);
      await shopper.presses('1', SENDING, ON_SCREEN);
      const card = cashier.card();
      await judge.presses('9', NOTHING_WAITING);
      await shopper.presses('9');
      await shopper.seesNothingFor(10_000);
      expect(cashier.cards()).toEqual([card]);
      expect(cashier.bill().totalPaise).toBe(114_000);

      // The judge's request is reviewed by the simulated cashier, and the lane is sent nothing.
      const sent = cashier.received().filter(({ frame }) => frame.type !== 'Ack').length;
      await judge.says(CHECK_RICE, RICE_READBACK);
      await shop.pass(GUARD_MS);
      await judge.presses('1', SENDING, RECEIVED);
      await judge.presses('9', riceDiscountApplied(110_000), ASK_ANOTHER);
      await shopper.seesNothingFor(5_000);
      expect(cashier.received().filter(({ frame }) => frame.type !== 'Ack')).toHaveLength(sent);
      expect(await cashier.approve()).toEqual(APPLIED);
      await shopper.sees(...agent(billNowShows('one packet', 90_000)));
      await judge.seesNothingFor(5_000);
      await judge.presses('3', totalLine(110_000));
      await shopper.presses('3', totalLine(90_000));
      expect(cashier.line(ITEMS.rice).discountPaise).toBe(0);

      const gone = leaver === 'solo' ? judge : shopper;
      await gone.types('/hangup');
      await gone.sees(HUNG_UP);
      await gone.isOver();
      if (leaver === 'solo') {
        expect(cashier.pairing()?.status).toBe('linked');
        await shopper.says(CHECK_RICE, RICE_READBACK);
        await shop.pass(GUARD_MS);
        await shopper.presses('1', SENDING, ON_SCREEN);
        expect(await cashier.approve()).toEqual(APPLIED);
        await shopper.sees(...agent(riceDiscountApplied(86_000)));
        expect(cashier.bill().totalPaise).toBe(86_000);
        expect(cashier.cards()).toHaveLength(2);
      } else {
        expect(cashier.pairing()?.status).not.toBe('linked');
        await judge.says(HOW_MANY, TWO_COFFEES);
        await judge.says(MAKE_IT_ONE, COFFEE_READBACK);
        await shop.pass(GUARD_MS);
        await judge.presses('1', SENDING, RECEIVED);
        await judge.presses('9', billNowShows('one packet', 86_000), ASK_ANOTHER);
        expect(cashier.bill().totalPaise).toBe(90_000);
        expect(cashier.cards()).toHaveLength(1);
      }
    },
  );
});
