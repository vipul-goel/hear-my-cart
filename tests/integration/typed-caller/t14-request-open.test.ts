import { describe, expect, it } from 'vitest';

import { ITEMS } from '../../e2e/register/demo-data.js';
import { TWO_COFFEES } from '../solo/helpers/words.js';
import type { Cashier } from '../staffed/helpers/cashier.js';
import {
  CODE_NOT_ACCEPTED,
  CODE_PROMPT,
  COFFEE_READBACK,
  DISCUSS_LINE,
  HOW_TO_CHANGE,
  NOTHING_HERE,
  NO_REQUEST_SENT,
  ON_SCREEN,
  SAMPLE_READ,
  SENDING,
  totalLine,
} from '../staffed/helpers/words.js';
import {
  CONNECTION_LOST,
  END_OF_INPUT,
  HOW_MANY,
  HUNG_UP,
  MAKE_IT_ONE,
  SERVER_STOPPED,
  agent,
} from './helpers/screen-words.js';
import {
  APPLIED,
  GUARD_MS,
  expectNothingSent,
  openParty,
  openShop,
  pair,
  type Person,
  type Shop,
} from './helpers/shop.js';

/*
 * A typed call that ends with a request open ends as a lost phone call does (docs/FEATURES.md, F08
 * and section 7.6; docs/TEST_PLAN.md, T14; the same assertions for a phone call are in
 * tests/integration/staffed/t14-hang-up.test.ts). A second person is linked to a second lane all the
 * while, and nothing of it reaches them.
 */

const CALL_ENDED = { status: 'EXPIRED', expiredReason: 'callEnded', actions: [] } as const;
/** 4 with no change since this call was linked. As built. */
const NO_CHANGES = 'No item on the bill has changed since you connected.';

/** What a person sees when their call ends this way. */
const WAYS = {
  '/hangup': {
    end: (person: Person): Promise<void> => person.types('/hangup'),
    printed: [HUNG_UP],
  },
  'the end of the input': {
    end: (person: Person): void => {
      person.endInput();
    },
    printed: END_OF_INPUT,
  },
  'a cut connection': {
    end: (person: Person): void => {
      person.cutOff();
    },
    printed: [CONNECTION_LOST],
  },
} as const;

/** A lane with a person whose request was read back, and a bystander on a lane of their own. */
async function readBack() {
  const shop = await openShop();
  const { cashier, person } = await openParty(shop);
  const other = await openParty(shop);
  await person.says(HOW_MANY, TWO_COFFEES);
  await person.says(MAKE_IT_ONE, COFFEE_READBACK);
  await person.seesNothingFor(GUARD_MS);
  /** The bystander saw nothing, and their lane is linked, with no card and the sample bill. */
  const expectOtherUntouched = async (): Promise<void> => {
    await other.person.seesNothingFor(0);
    expect(other.cashier.pairing()?.status).toBe('linked');
    expect(other.cashier.cards()).toEqual([]);
    expect(other.cashier.bill().totalPaise).toBe(114_000);
  };
  return { shop, cashier, person, other, expectOtherUntouched };
}

/** The sample bill with one coffee, as it is read once a call is linked. */
const ONE_COFFEE_READ: readonly string[] = [
  'Instant coffee, one packet, two hundred forty rupees. Rice, one bag, four hundred rupees. Bread, one loaf, one hundred rupees.',
  'Tea, one box, one hundred sixty rupees.',
  'Your current total is nine hundred rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
  HOW_TO_CHANGE,
];

/** The next person on the lane hears the bill as it is, and nothing of the call before. */
async function expectNextStartsClean(
  shop: Shop,
  cashier: Cashier,
  total: 114_000 | 90_000,
): Promise<void> {
  const next = await shop.dial();
  await pair(shop, cashier, next, total === 114_000 ? SAMPLE_READ : ONE_COFFEE_READ);
  await next.presses('3', totalLine(total));
  await next.presses('4', NO_CHANGES);
  await next.presses('6', NO_REQUEST_SENT);
  await next.presses('1', NOTHING_HERE);
  await next.seesNothingFor(60_000);
}

describe('[T14] a typed call ends before the cashier has approved', () => {
  it.each([
    { way: '/hangup', state: 'DELIVERED' },
    { way: 'the end of the input', state: 'QUEUED' },
    { way: 'a cut connection', state: 'DISCUSS' },
  ] as const)(
    '[T14] by $way, with the request $state: it expires because the call ended, its card has no control left, a late click changes nothing, and the next person on the lane starts clean',
    async ({ way, state }) => {
      const { shop, cashier, person, expectOtherUntouched } = await readBack();
      if (state === 'QUEUED') cashier.receipts = 'manual';
      await person.presses('1', ...(state === 'QUEUED' ? [SENDING] : [SENDING, ON_SCREEN]));
      if (state === 'DISCUSS') {
        expect(await cashier.discuss()).toEqual(APPLIED);
        await person.sees(...agent(DISCUSS_LINE));
      }
      const card = cashier.card();
      expect(card.status).toBe(state);

      const { end, printed } = WAYS[way];
      await end(person);
      await person.isOver();
      await person.sees(...printed);
      expect(cashier.pairing()?.status).not.toBe('linked');
      expect(cashier.cards()).toHaveLength(1);
      expect(cashier.card()).toMatchObject({ requestId: card.requestId, ...CALL_ENDED });
      expect(shop.services.requests.openCards(cashier.lane)).toEqual([]);

      await expectNextStartsClean(shop, cashier, 114_000);
      for (const late of [card, cashier.card()]) {
        expect((await cashier.approve(late)).outcome).toBe('rejected');
      }
      expect(cashier.card()).toMatchObject({ requestId: card.requestId, ...CALL_ENDED });
      expect(cashier.writes().map(({ kind }) => kind)).toEqual(['sampleLoaded']);
      await expectOtherUntouched();
    },
  );

  it.each(Object.keys(WAYS) as (keyof typeof WAYS)[])(
    '[T14] by %s, with the readback shown and no 1 pressed: no card is ever on a lane, and the next person’s 1 sends nothing',
    async (way) => {
      const { shop, cashier, person, expectOtherUntouched } = await readBack();
      const { end, printed } = WAYS[way];
      await end(person);
      await person.isOver();
      await person.sees(...printed);
      expectNothingSent(shop);
      await expectNextStartsClean(shop, cashier, 114_000);
      expectNothingSent(shop);
      await expectOtherUntouched();
    },
  );
});

describe('[T14] a typed call ends after the cashier has approved', () => {
  it('[T14] by a cut connection, while the register is still writing: the request does not expire, the change is made once on its own lane, and nobody is told', async () => {
    const { shop, cashier, person, expectOtherUntouched } = await readBack();
    const { faults } = shop.services;
    if (faults === null) throw new Error('A local server has a fault switch.');
    await person.presses('1', SENDING, ON_SCREEN);
    faults.setCommitFault(cashier.lane, { kind: 'delay', delayMs: 6_000 });
    const approvedAt = shop.now();
    expect(await cashier.approve()).toEqual(APPLIED);
    faults.clear(cashier.lane);
    await person.seesNothingFor(1_000);
    person.cutOff();
    await person.isOver();
    await person.sees(CONNECTION_LOST);
    expect(cashier.card()).toMatchObject({ status: 'APPROVED_PENDING', actions: [] });
    expect(cashier.bill().totalPaise).toBe(114_000);

    await shop.pass(approvedAt + 6_000 - shop.now());
    expect(cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND', actions: [] });
    expect(cashier.quantityOf(ITEMS.coffee)).toBe(1);
    await expectNextStartsClean(shop, cashier, 90_000);
    expect(cashier.writes().map(({ kind }) => kind)).toEqual(['sampleLoaded', 'lineChanged']);
    expect(cashier.cards()).toHaveLength(1);
    await expectOtherUntouched();
  });
});

describe('[T14] the server stops under a typed call', () => {
  it('[T14] with a request on the cashier’s screen: each terminal says in one sentence that the server stopped, returns and leaves no timer; a new server knows no lane, code or call of it', async () => {
    const { shop, cashier, person, other } = await readBack();
    const { scheduler } = shop.server;
    const code = cashier.framesOf('PairingState').flatMap((frame) => frame.code ?? [])[0] ?? '';
    await person.presses('1', SENDING, ON_SCREEN);
    expect(cashier.card().status).toBe('DELIVERED');
    expect(scheduler.pendingCount()).toBeGreaterThan(0);

    await shop.stopServer();
    for (const someone of [person, other.person]) {
      await someone.isOver();
      await someone.sees(SERVER_STOPPED);
    }
    expect(scheduler.pendingCount(), 'timers of the server and of both terminals').toBe(0);
    expect(cashier.bill().totalPaise).toBe(114_000);

    const next = await openShop();
    expect(next.services.store.current(cashier.lane)).toBeNull();
    expect(next.services.pairing.linkOf(person.call)).toBeNull();
    const again = await next.dial();
    await again.presses('2', CODE_PROMPT);
    await again.presses(code, CODE_NOT_ACCEPTED);
  });
});
