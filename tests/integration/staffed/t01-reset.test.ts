import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  CODE_NOT_ACCEPTED,
  CODE_PROMPT,
  CONNECTED,
  ITEMS,
  LANE_RESET,
  NO_REQUEST_SENT,
  NUMBER_A,
  NUMBER_B,
  NUMBER_C,
  ONE_COFFEE,
  PAIRING_NOT_COMPLETED,
  WAITING_FOR_CASHIER,
  WELCOME_CHOICES,
  askAndSend,
  expectNothingCrossed,
  expectUntouched,
  laneReadback,
  markLane,
  openParty,
  openTwoLanes,
  openWorld,
  type Caller,
  type Cashier,
  type Party,
  type RegisterCommand,
  type World,
} from './helpers/index.js';

/*
 * Reset of a lane while a call has to do with it (docs/TEST_PLAN.md T01; docs/FEATURES.md F01
 * criterion 11, F08 and section 7.6; docs/EDGE_CASES.md EC-PAIR-23, EC-PAIR-24 and EC-READY-10).
 * Relay tokens, codes, offers, cards and line versions belong to one basket generation.
 */

const TOTAL_OF_B = 'Your current total is five hundred twenty rupees.';
/** The next shopper's bill: one instant coffee and two loaves of bread, 24000 and 20000 paise. */
const TOTAL_OF_NEXT = 'Your current total is four hundred forty rupees.';

/**
 * The caller is told of the request that Reset closed, before the line that ends the call (F08).
 * The wording is as built.
 */
const REQUEST_CANCELLED_BY_RESET = 'Your request was cancelled, because the checkout was reset.';

/** The next shopper pairs: `oldCodes` first, each refused, then a new code of the lane. */
async function pairNext(
  cashier: Cashier,
  caller: Caller,
  oldCodes: readonly string[],
): Promise<Party> {
  expect(await caller.press('2')).toEqual([CODE_PROMPT]);
  for (const code of oldCodes) expect(await caller.press(code)).toEqual([CODE_NOT_ACCEPTED]);
  expect(cashier.offer()).toBeNull();
  expect(await cashier.issueCode()).toEqual(APPLIED);
  expect(oldCodes).not.toContain(cashier.code());
  expect(await caller.press(cashier.code())).toEqual([laneReadback(cashier.lane)]);
  expect(await caller.press('1')).toEqual([WAITING_FOR_CASHIER]);
  expect(await cashier.acceptPair()).toEqual(APPLIED);
  expect(caller.heard()).toEqual([CONNECTED]);
  return { cashier, caller };
}

/** The command as it was kept, and the same made to look as if it were for the present bill. */
function oldAndRestamped(command: RegisterCommand, cashier: Cashier): RegisterCommand[] {
  if (!('generation' in command)) throw new Error('The command names no generation.');
  return [command, { ...command, generation: cashier.bill().generation }];
}

/** The old relay token and call identifier open nothing, and nothing is said on their socket. */
async function expectOldCallRefused(world: World, old: Caller): Promise<void> {
  const attempt = await world.presentRelay(old.credentials);
  expect(attempt).toMatchObject({ refusedStatus: null, close: { code: 1008 }, lines: [] });
}

describe('[T01] Reset of a paired lane', () => {
  it('[T01] with a request open the caller is told and the call ends; the old relay token, code, offer, card and line version are refused and change nothing; the next shopper pairs with a new code and hears the new bill alone; lane B is untouched throughout [EC-PAIR-23, EC-PAIR-24]', async () => {
    const { world, a, b } = await openTwoLanes();
    const { cashier } = a;
    const markOfB = markLane(world, b);
    const card = await askAndSend(world, a, ONE_COFFEE);
    await a.caller.hearOut();
    expect(card.status).toBe('DELIVERED');

    // Everything of this generation that somebody could keep.
    const oldBill = cashier.bill();
    const oldCodes = cashier
      .framesOf('PairingState')
      .flatMap(({ code }) => (code === null ? [] : [code]));
    expect(oldCodes).toHaveLength(1);
    const [oldOffer] = cashier.framesOf('PairingOffer');
    if (oldOffer === undefined) throw new Error('The lane never showed an offer.');
    const { generation, offerId } = oldOffer;
    const oldLine = cashier.line(ITEMS.coffee);
    const { setQuantity, applyRequest, discuss, decline, cardRendered, scan } = cashier.commands;
    const kept: readonly RegisterCommand[] = [
      setQuantity(ITEMS.coffee, 3),
      applyRequest(card),
      discuss(card),
      decline(card),
      cardRendered(card),
      { type: 'AcceptPair', generation, offerId },
      { type: 'RejectPair', generation, offerId },
    ];
    const oldScan = scan(ITEMS.tea);

    expect(await cashier.reset()).toEqual(APPLIED);
    expect(a.caller.heard()).toEqual([REQUEST_CANCELLED_BY_RESET, LANE_RESET]);
    // The new bill has its first item while those lines still play on the open socket of the old
    // call, which asks for the total. `press` fails unless the server got the key.
    expect(await cashier.scan(ITEMS.coffee)).toEqual(APPLIED);
    expect(cashier.bill().generation).toBeGreaterThan(oldBill.generation);
    expect(cashier.bill().totalPaise).toBe(24_000);
    expect(a.caller.playing()).toEqual([REQUEST_CANCELLED_BY_RESET, LANE_RESET]);
    expect(a.caller.relay.closeInfo()).toBeNull();
    const sentToOldCall = a.caller.relay.messages().length;
    expect(await a.caller.press('3')).toEqual([]);
    expect(a.caller.relay.closeInfo(), 'the closing lines still play').toBeNull();
    await a.caller.hearOut();
    expect(a.caller.heard()).toEqual([]);
    expect(a.caller.relay.messages().slice(sentToOldCall), 'sent after Reset').toEqual([]);
    expect(a.caller.ended(), 'the server has ended the call').toBe(true);
    expect(a.caller.relay.closeInfo(), 'and it is closed').not.toBeNull();
    expect(world.services.pairing.linkOf(a.caller.handle)).toBeNull();

    // A new generation on the same lane, with nothing linked and the old card disabled.
    const started = cashier.framesOf('Snapshot').map(({ basket }) => basket);
    expect(started).toHaveLength(2);
    expect(started[1]).toMatchObject({ revision: 0, lines: [], totalPaise: 0, state: 'SCANNING' });
    const newBill = cashier.bill();
    expect(cashier.pairing()).toMatchObject({ generation: newBill.generation, code: null });
    expect(cashier.pairing()?.status).not.toBe('linked');
    expect(cashier.offer()).toBeNull();
    expect(cashier.cards()).toHaveLength(1);
    const closed = { status: 'EXPIRED', expiredReason: 'laneReset', actions: [] };
    expect(cashier.card()).toMatchObject({ requestId: card.requestId, ...closed });
    await expectOldCallRefused(world, a.caller);

    // The old line's item is on the new bill at the same version, so only the line itself is old.
    for (let loaf = 0; loaf < 2; loaf += 1) {
      expect(await cashier.scan(ITEMS.bread)).toEqual(APPLIED);
    }
    expect(cashier.line(ITEMS.coffee).version).toBe(oldLine.version);
    expect(cashier.line(ITEMS.coffee).lineId).not.toBe(oldLine.lineId);
    const next = await pairNext(cashier, await world.dial(NUMBER_C), oldCodes);
    await next.caller.hearOut();
    const billOfNext = cashier.bill();
    const writes = cashier.writes().length;
    for (const command of kept) {
      for (const sent of oldAndRestamped(command, cashier)) {
        expect(await cashier.act(sent), sent.type).toMatchObject({ outcome: 'rejected' });
      }
    }
    // A scan names no line, so only its generation can tell that it is an old one.
    expect(await cashier.act(oldScan)).toMatchObject({ outcome: 'rejected' });
    await expectOldCallRefused(world, a.caller);
    await world.pass(world.config.timing.coalesceMs + world.config.timing.alertQuietMs);
    expect(cashier.bill()).toEqual(billOfNext);
    expect(cashier.writes()).toHaveLength(writes);
    expect(cashier.card()).toMatchObject({ requestId: card.requestId, ...closed });
    expect(world.services.pairing.linkOf(next.caller.handle)).toMatchObject({
      lane: cashier.lane,
      generation: newBill.generation,
    });

    // The next shopper hears the new bill, and nothing of the shopper before.
    expect(next.caller.heard()).toEqual([]);
    expect(await next.caller.press('3')).toEqual([TOTAL_OF_NEXT]);
    await next.caller.hearOut();
    expect(await next.caller.press('6')).toEqual([NO_REQUEST_SENT]);
    expect(a.caller.heard(), 'nothing is said to the old call').toEqual([]);

    expectUntouched(markOfB, a);
    expectUntouched(markOfB, next);
    expect(await b.caller.press('3')).toEqual([TOTAL_OF_B]);
  });
});

describe('[T01] Reset of a lane somebody is pairing with', () => {
  it('[T01] a code issued before Reset pairs nobody after it, and the new code does, while lane B is untouched [EC-PAIR-24]', async () => {
    const world = await openWorld();
    const b = await openParty(world, NUMBER_B, [{ item: ITEMS.filterCoffee, quantity: 2 }]);
    const cashier = await world.openLane('sample');
    const markOfB = markLane(world, b);
    expect(await cashier.issueCode()).toEqual(APPLIED);
    const oldCode = cashier.code();
    expect(await cashier.reset()).toEqual(APPLIED);
    expect(cashier.pairing()?.code ?? null).toBeNull();

    const next = await pairNext(cashier, await world.dial(NUMBER_C), [oldCode]);
    expectUntouched(markOfB, next);
  });

  it('[T01] a caller at the lane readback when the lane is reset is not connected by a 1, and the lane shows no caller [EC-PAIR-24]', async () => {
    const world = await openWorld();
    const b = await openParty(world, NUMBER_B, [{ item: ITEMS.filterCoffee, quantity: 2 }]);
    const cashier = await world.openLane('sample');
    const caller = await world.dial(NUMBER_A);
    const markOfB = markLane(world, b);
    expect(await caller.press('2')).toEqual([CODE_PROMPT]);
    expect(await cashier.issueCode()).toEqual(APPLIED);
    expect(await caller.press(cashier.code())).toEqual([laneReadback(cashier.lane)]);

    expect(await cashier.reset()).toEqual(APPLIED);
    expect(await cashier.loadSample()).toEqual(APPLIED);
    expect(await caller.press('1')).toEqual([PAIRING_NOT_COMPLETED, WELCOME_CHOICES]);
    expect(cashier.offer()).toBeNull();
    expect(cashier.framesOf('PairingOffer')).toEqual([]);
    expect(world.services.pairing.linkOf(caller.handle)).toBeNull();
    expectUntouched(markOfB, { cashier, caller });
  });

  it('[T01] a caller waiting for the cashier when the lane is reset hears that pairing did not complete; the old offer can be neither accepted nor rejected, and links nobody to the new bill [EC-PAIR-24]', async () => {
    const world = await openWorld();
    const b = await openParty(world, NUMBER_B, [{ item: ITEMS.filterCoffee, quantity: 2 }]);
    const cashier = await world.openLane('sample');
    const caller = await world.dial(NUMBER_A);
    const markOfB = markLane(world, b);
    expect(await caller.press('2')).toEqual([CODE_PROMPT]);
    expect(await cashier.issueCode()).toEqual(APPLIED);
    expect(await caller.press(cashier.code())).toEqual([laneReadback(cashier.lane)]);
    expect(await caller.press('1')).toEqual([WAITING_FOR_CASHIER]);
    const kept = [cashier.commands.acceptPair(), cashier.commands.rejectPair()];

    expect(await cashier.reset()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([PAIRING_NOT_COMPLETED, WELCOME_CHOICES]);
    expect(cashier.offer()).toBeNull();
    for (const command of kept) {
      for (const sent of oldAndRestamped(command, cashier)) {
        expect(await cashier.act(sent), sent.type).toMatchObject({ outcome: 'rejected' });
      }
    }
    expect(caller.heard()).toEqual([]);
    expect(world.services.pairing.linkOf(caller.handle)).toBeNull();
    expectUntouched(markOfB, { cashier, caller });
    expectNothingCrossed(world, b, { cashier, caller });
  });
});
