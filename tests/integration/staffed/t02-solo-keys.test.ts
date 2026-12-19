import { describe, expect, it } from 'vitest';

import {
  ASK_ANOTHER,
  NOTHING_WAITING,
  openRealShop,
  openShop,
  pressUntilSilent,
  sendInDemo,
  startDemo,
  type Shop,
} from '../solo/helpers/index.js';
import {
  APPLIED,
  CODE_PROMPT,
  CONNECTED,
  ITEMS,
  NUMBER_A,
  NUMBER_B,
  ONE_COFFEE,
  REVIEW_WITHDRAWN,
  TOTAL_A,
  WAITING_FOR_CASHIER,
  askAndSend,
  billNowShows,
  laneReadback,
  reviewTotal,
  totalLine,
  type Cashier,
  type Party,
  type World,
} from './helpers/index.js';

/*
 * 8 and 9 on a staffed call (docs/TEST_PLAN.md, T02; docs/FEATURES.md, sections 6.2 and 6.3;
 * docs/EDGE_CASES.md, EC-SOLO-19 and EC-PAUSE-22): both are ignored silently, whatever stage the
 * call is at. The shop is one in which a caller can also start a solo demo, so a simulated cashier
 * could exist here: every one that is built is counted.
 */

const { coffee } = ITEMS;
/** A partial code is cleared this long after its last digit (docs/FEATURES.md, section 7.5). */
const PARTIAL_CODE_MS = 10_000;

/** All that the keys could change: what each side was sent, and what the register holds. */
function stateOf({ services }: World, cashier: Cashier, caller: Party['caller']): unknown {
  return {
    sentToCall: caller.relay.messages().length,
    // The answers to the page's own heartbeats go on all the while.
    sentToRegister: cashier.received().filter(({ frame }) => frame.type !== 'Ack').length,
    commandsWritten: cashier.writes().length,
    page: structuredClone([cashier.bill(), cashier.cards(), cashier.pairing()]),
    register: structuredClone(services.store.current(cashier.lane)?.basket),
    openCards: structuredClone(services.requests.openCards(cashier.lane)),
  };
}

/** 8, 9, and both again together: nothing is said, then or later, and nothing changes anywhere. */
async function expectKeysIgnored(world: World, { cashier, caller }: Party): Promise<void> {
  const before = stateOf(world, cashier, caller);
  for (const keys of ['8', '9', '98']) {
    expect(await caller.press(keys), `what is said to ${keys}`).toEqual([]);
    await world.pass(5_000);
    expect(caller.heard(), `what is said after ${keys}`).toEqual([]);
  }
  expect(stateOf(world, cashier, caller)).toEqual(before);
  expect(caller.ended()).toBe(false);
}

/** No demo was started and no simulated cashier was ever built. */
function expectNoSimulatedCashier(shop: Shop): void {
  expect(shop.demos(), 'solo demos').toEqual([]);
  expect(shop.simulatedCashiers(), 'simulated cashiers').toBe(0);
}

/** A lane with the sample bill and a call linked to it, with nothing playing. */
async function linkedParty(world: World, number = NUMBER_A): Promise<Party> {
  const party = await world.pair(await world.openLane(), await world.dial(number));
  await party.caller.hearEverythingOut();
  return party;
}

/** The cashier marks the basket ready, and the caller hears the review total out. */
async function markReady({ cashier, caller }: Party): Promise<void> {
  expect(await cashier.ready()).toEqual(APPLIED);
  expect(caller.heard()).toEqual([reviewTotal(TOTAL_A)]);
  await caller.hearOut();
}

describe('[T02] 8 and 9 on a staffed call', () => {
  it('[T02] before the call is linked: 8 and 9 are digits of the code while it is entered, and are ignored silently at the lane readback and while the cashier has not accepted; the pairing goes on, and no simulated cashier exists (EC-SOLO-19)', async () => {
    const shop = await openShop();
    const { world } = shop;
    const cashier = await world.openLane();
    const caller = await world.dial(NUMBER_A);
    const party: Party = { cashier, caller };
    expect(await caller.press('2')).toEqual([CODE_PROMPT]);
    await caller.hearOut();
    expect(await cashier.issueCode()).toEqual(APPLIED);

    expect(await caller.press('89'), 'two digits of a code').toEqual([]);
    await world.pass(PARTIAL_CODE_MS - 1);
    expect(caller.heard()).toEqual([]);
    await world.pass(1);
    expect(caller.heard(), 'they were a code that was not finished').toEqual([CODE_PROMPT]);
    await caller.hearOut();
    expect(await caller.press(cashier.code())).toEqual([laneReadback(cashier.lane)]);
    await caller.hearOut();
    await expectKeysIgnored(world, party);

    expect(await caller.press('1')).toEqual([WAITING_FOR_CASHIER]);
    await caller.hearOut();
    await expectKeysIgnored(world, party);
    expectNoSimulatedCashier(shop);

    expect(await cashier.acceptPair(), 'the caller still waits').toEqual(APPLIED);
    expect(caller.heard()).toEqual([CONNECTED]);
  });

  it.each([
    { what: 'the basket open and no request', ready: false, request: false },
    { what: 'the basket open and a request on the cashier’s screen', ready: false, request: true },
    { what: 'the basket marked ready and no request', ready: true, request: false },
    {
      what: 'the basket marked ready and a request on the cashier’s screen',
      ready: true,
      request: true,
    },
  ])(
    '[T02] linked, with $what: nothing is said, no command is issued, the register and the cashier’s page are as before, and no simulated cashier exists; the call goes on with its own cashier (EC-SOLO-19)',
    async ({ ready, request }) => {
      const shop = await openShop();
      const { world } = shop;
      const party = await linkedParty(world);
      const { cashier, caller } = party;
      if (ready) await markReady(party);
      if (request) {
        await askAndSend(world, party, ONE_COFFEE);
        await caller.hearOut();
      }
      expect(cashier.bill().state).toBe(ready ? 'READY' : 'SCANNING');
      expect(cashier.cards().map(({ status }) => status)).toEqual(request ? ['DELIVERED'] : []);

      await expectKeysIgnored(world, party);
      // The end after a quiet belongs to solo calls: a staffed call waits for its cashier.
      await world.pass(60_000);
      expect(caller.heard()).toEqual([]);
      expect(caller.ended()).toBe(false);
      expectNoSimulatedCashier(shop);

      if (request) {
        expect(await cashier.approve(), 'the request still waits for its cashier').toEqual(APPLIED);
        const said = caller.heard();
        await caller.hearOut();
        await world.pass(world.config.timing.coalesceMs);
        said.push(...caller.heard());
        await caller.hearEverythingOut();
        await world.pass(world.config.timing.alertQuietMs);
        said.push(...caller.heard());
        // The outcome alone: what to ask next is a line of solo calls.
        const outcome = billNowShows('one packet', 90_000);
        expect(said).toEqual(ready ? [REVIEW_WITHDRAWN, outcome] : [outcome]);
        expect(said.join(' ')).not.toContain(ASK_ANOTHER);
        expect(cashier.quantityOf(coffee)).toBe(1);
      } else {
        expect(await caller.press('3'), 'the call is alive').toEqual([totalLine(TOTAL_A)]);
        expect(cashier.quantityOf(coffee)).toBe(2);
      }
    },
  );

  it('[T02] beside a solo call in the same shop: 9 has the simulated cashier review the solo caller’s request and is ignored on the staffed call, whose own open request stays with its cashier; the one simulated cashier is the solo caller’s', async () => {
    const shop = await openShop();
    const { world } = shop;
    const staffed = await linkedParty(world);
    await askAndSend(world, staffed, ONE_COFFEE);
    await staffed.caller.hearOut();
    expectNoSimulatedCashier(shop);

    const solo = await startDemo(shop, NUMBER_B);
    expect(shop.simulatedCashiers(), 'the count sees one when there is one').toBe(1);
    await sendInDemo(shop, solo, ONE_COFFEE);
    await expectKeysIgnored(world, staffed);
    const demo = shop.demoOf(solo);
    expect(demo.actions, 'the staffed 9 moved nothing in the demo').toEqual(['CardRendered']);

    const before = stateOf(world, staffed.cashier, staffed.caller);
    const said = await pressUntilSilent(world, solo, '9');
    expect(said.join(' ')).toBe(`${billNowShows('one packet', 90_000)} ${ASK_ANOTHER}`);
    expect(demo.bill()?.totalPaise).toBe(90_000);
    expect(stateOf(world, staffed.cashier, staffed.caller)).toEqual(before);
    expect(staffed.cashier.card().status).toBe('DELIVERED');
    expect(shop.simulatedCashiers()).toBe(1);
  });

  it('[T02] on the app the server runs, with its own composition: 8 and 9 on a linked call are ignored silently before Ready and after it, while a solo caller of the same app is answered', async () => {
    const world = await openRealShop();
    const party = await linkedParty(world);
    await expectKeysIgnored(world, party);
    await markReady(party);
    await expectKeysIgnored(world, party);

    const solo = await startDemo({ world }, NUMBER_B);
    expect(await solo.press('9')).toEqual([NOTHING_WAITING]);
  });
});
