import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  FEED_LOST,
  ITEMS,
  NOTHING_HERE,
  NO_REQUEST_SENT,
  NUMBER_C,
  ONE_COFFEE,
  ON_SCREEN,
  TOTAL_STALE,
  askAndSend,
  askFor,
  billNowShows,
  expectOutcomeOnce,
  expectUntouched,
  markLane,
  openTwoLanes,
  withdrawOffer,
  type LaneMark,
  type Party,
  type World,
} from './helpers/index.js';

/*
 * The register goes away during a call, for half a minute or for good (docs/TEST_PLAN.md, T14;
 * docs/FEATURES.md, F08 criteria 7, 9 and 15; docs/EDGE_CASES.md, EC-CALL-12). The caller is told to
 * pair again only when the pairing itself is gone. The call of lane B is linked all the while.
 */

/* The totals of lane A's bill as the call says them, each written out by hand. */
const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
const TOTAL_900 = 'Your current total is nine hundred rupees.';

/** 2 after the offer to withdraw. As built. */
const KEPT_OPEN = 'Nothing was sent. Your request was not withdrawn and is still open.';

/* What ends the call when its lane is gone, written out in full. As built. */
const RESET_LINE =
  'The cashier reset this checkout, so this call will end now. To carry on, call again and ask the cashier for a new code.';
const CANCELLED_LINE =
  'The cashier cancelled this checkout, so this call will end now. To carry on, call again and ask the cashier for a new code.';
const REQUEST_CANCELLED = 'Your request was cancelled, because the checkout was cancelled.';

interface Checkout {
  readonly world: World;
  readonly a: Party;
  readonly other: LaneMark;
}

/** Two linked lanes; lane B is marked, and nothing of what follows may reach it. */
async function openCheckout(): Promise<Checkout> {
  const { world, a, b } = await openTwoLanes();
  return { world, a, other: markLane(world, b) };
}

describe('[T14] the cashier’s browser loses its connection', () => {
  it('[T14] for 30 seconds with a card open: the caller hears the notice once, no total is said, and the call stays paired with no word of pairing again; after the reconnect the same card is there once, and the request can be finished [EC-CALL-12]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier, caller } = a;
    const { staleAfterMs } = world.config.timing;
    await askAndSend(world, a, ONE_COFFEE);
    await caller.hearOut();
    const card = cashier.card();
    const link = world.services.pairing.linkOf(caller.handle);
    expect(link).toMatchObject({ lane: cashier.lane });

    const goneAt = world.scheduler.now();
    await cashier.disconnect();
    await world.passUntil(goneAt + staleAfterMs);
    expect(caller.heard()).toEqual([FEED_LOST]);
    await caller.hearOut();
    expect(await caller.press('3')).toEqual([TOTAL_STALE]);
    await world.passUntil(goneAt + 30_000);
    await caller.hearOut();
    expect(caller.heard(), 'the notice once, and nothing else').toEqual([]);
    expect(caller.over).toBe(false);
    expect(world.services.pairing.linkOf(caller.handle)).toEqual(link);

    await cashier.connect();
    const sentAgain = cashier
      .received()
      .filter(({ connection }) => connection === 2)
      .flatMap(({ frame }) =>
        frame.type === 'Card' || frame.type === 'CardUpdate' ? [frame.card] : [],
      );
    expect(sentAgain, 'the same card, once').toEqual([card]);
    expect(cashier.cards()).toEqual([card]);
    expect(cashier.pairing()?.status).toBe('linked');
    expect(await caller.press('3')).toEqual([TOTAL_1140]);
    await caller.hearOut();

    expect(await caller.press('6')).toEqual([ON_SCREEN, withdrawOffer('instant coffee')]);
    await caller.hearReadbackOut();
    expect(await caller.press('2')).toEqual([KEPT_OPEN]);
    await caller.hearOut();
    expect(await cashier.approve(card)).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expect(cashier.quantityOf(ITEMS.coffee)).toBe(1);
    expect(caller.lines().filter((line) => /call again|new code/i.test(line))).toEqual([]);
    expectUntouched(other, a);
  });
});

describe('[T14] the cashier ends the lane under a call', () => {
  it.each([
    { button: 'Reset', request: 'read back', closing: [RESET_LINE], id: 'EC-READY-10' },
    {
      button: 'End, before Ready,',
      request: 'read back',
      closing: [CANCELLED_LINE],
      id: 'F08',
    },
    {
      button: 'End, before Ready,',
      request: 'on the cashier’s screen',
      closing: [REQUEST_CANCELLED, CANCELLED_LINE],
      id: 'EC-READY-08',
    },
  ])(
    '[T14] $button with a request $request: the caller is told so and to call again for a new code, the call ends, nothing of the request can be acted on, and the next shopper on the lane starts clean [$id]',
    async ({ button, request, closing }) => {
      const { world, a, other } = await openCheckout();
      const { cashier, caller } = a;
      const sent = request !== 'read back';
      if (sent) {
        await askAndSend(world, a, ONE_COFFEE);
        await caller.hearOut();
      } else {
        await askFor(world, a, ONE_COFFEE);
        await caller.hearReadbackOut();
      }
      const sentCards = cashier.cards();
      expect(sentCards).toHaveLength(sent ? 1 : 0);
      const cards = sentCards.map((card) => ({
        ...card,
        status: 'EXPIRED',
        expiredReason: 'laneCancelled',
        actions: [],
      }));
      const expectCards = (): void => {
        expect(cashier.cards().map((card) => ({ ...card, requestVersion: 0 }))).toEqual(
          cards.map((card) => ({ ...card, requestVersion: 0 })),
        );
      };

      const old = cashier.bill();
      expect(await (button === 'Reset' ? cashier.reset() : cashier.end())).toEqual(APPLIED);
      expect(caller.heard()).toEqual(closing);
      expect(caller.ended(), 'the server ended the call').toBe(true);
      // The closing words are still playing, so this 1 reaches the server.
      expect(caller.playing()).toEqual(closing);
      expect(await caller.press('1'), 'a 1 sends nothing any more').toEqual([]);
      expectCards();
      for (const card of sentCards) {
        expect((await cashier.approve(card)).outcome, 'a late click').toBe('rejected');
      }
      await caller.hearOut();
      expect(caller.relay.closeInfo(), 'the call is over').not.toBeNull();
      expect(caller.heard()).toEqual([]);
      expect(world.services.pairing.linkOf(caller.handle)).toBeNull();
      expectCards();

      if (button !== 'Reset') {
        expect(cashier.bill()).toMatchObject({ id: old.id, state: 'CLOSED' });
        expect((await cashier.issueCode()).outcome, 'a closed bill takes no caller').toBe(
          'rejected',
        );
        expect(await cashier.reset()).toEqual(APPLIED);
      }
      expect(cashier.bill()).toMatchObject({ lines: [], totalPaise: 0, state: 'SCANNING' });
      expect(cashier.bill().generation).toBeGreaterThan(old.generation);
      expect(await cashier.loadSample()).toEqual(APPLIED);
      expect(await cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
      const next = await world.pair(cashier, await world.dial(NUMBER_C));
      await next.caller.hearEverythingOut();
      for (const [key, line] of [
        ['3', TOTAL_900],
        ['6', NO_REQUEST_SENT],
        ['1', NOTHING_HERE],
      ] as const) {
        expect(await next.caller.press(key), `the key ${key}`).toEqual([line]);
        await next.caller.hearOut();
      }
      await world.pass(60_000);
      expect(next.caller.heard()).toEqual([]);
      expect(caller.heard()).toEqual([]);
      expectCards();
      expectUntouched(other, a);
    },
  );
});
