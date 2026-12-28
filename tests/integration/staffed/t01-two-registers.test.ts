import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  CODE_NOT_ACCEPTED,
  CODE_NOT_ACCEPTED_OR_TYPE,
  CODE_PROMPT,
  CONNECTED,
  ITEMS,
  NUMBER_A,
  NUMBER_B,
  NUMBER_C,
  ONE_COFFEE,
  ONE_FILTER_COFFEE,
  ON_SCREEN,
  RECEIPT_OUTSTANDING,
  RICE_DISCOUNT,
  TOTAL_B,
  WAITING_FOR_CASHIER,
  askAndSend,
  expectNothingCrossed,
  expectOutcomeOnce,
  expectUntouched,
  laneReadback,
  markLane,
  openParty,
  openTwoLanes,
  openWorld,
  riceDiscountApplied,
  type Cashier,
  type Party,
  type RegisterCommand,
  type World,
} from './helpers/index.js';

/*
 * Two cashiers on two register sockets and two calls at once (docs/TEST_PLAN.md T01;
 * docs/FEATURES.md F01 criteria 4, 9 and 10; docs/EDGE_CASES.md EC-PAIR and EC-DELIV-08): what one
 * caller hears, what one cashier does and what one code opens never reaches the other lane.
 */

const TOTAL_OF_A = 'Your current total is one thousand one hundred forty rupees.';
const TOTAL_OF_B = 'Your current total is five hundred twenty rupees.';
/** Lane B with one tea on top: 52000 and 16000 paise. */
const TOTAL_OF_B_WITH_TEA = 'Your current total is six hundred eighty rupees.';

/** A code is valid for 90 seconds from Issue code (docs/FEATURES.md, section 7.5). */
const CODE_VALIDITY_MS = 90_000;

/** How many frames the lane's register was sent so far, for `framesSince`. */
function frameCount(cashier: Cashier): number {
  return cashier.received().length;
}

/** What the lane's register was sent since, without the answers to heartbeats and commands. */
function framesSince(cashier: Cashier, count: number): string[] {
  return cashier
    .received()
    .slice(count)
    .map(({ frame }) => frame.type)
    .filter((type) => type !== 'Ack');
}

/** The only code the lane's register has shown in this test so far. */
function onlyCodeOf(cashier: Cashier): string {
  const codes = cashier
    .framesOf('PairingState')
    .flatMap(({ code }) => (code === null ? [] : [code]));
  expect(new Set(codes).size, 'codes shown so far').toBe(1);
  return codes[0] ?? '';
}

describe('[T01] two cashiers, two calls', () => {
  it('[T01] caller A asks for the total while cashier B scans tea: caller A hears the total of lane A alone, caller B hears nothing, and no event of lane B reaches call A or its register [EC-PAIR-21]', async () => {
    const { world, a, b } = await openTwoLanes();
    const delivered: unknown[] = [];
    world.services.bus.subscribeCall(a.caller.handle, (message) => delivered.push(message));
    const framesOfA = frameCount(a.cashier);

    a.caller.relay.press('3');
    const scan = b.cashier.post(b.cashier.commands.scan(ITEMS.tea));
    expect(await scan.done()).toEqual(APPLIED);
    await world.settle();
    expect(b.cashier.bill().totalPaise).toBe(68_000);
    expect(a.caller.heard()).toEqual([TOTAL_OF_A]);

    // Time for anything the scan could still bring about.
    await a.caller.hearOut();
    expect(a.caller.heard()).toEqual([]);
    expect(b.caller.heard(), 'a routine scan is not announced').toEqual([]);
    expect(delivered, 'events delivered to call A').toEqual([]);
    expect(framesSince(a.cashier, framesOfA)).toEqual([]);
    expect(a.cashier.bill().totalPaise).toBe(114_000);

    // Each asks again, at the same time, and hears its own lane as it is now.
    a.caller.relay.press('3');
    b.caller.relay.press('3');
    await world.settle();
    expect(a.caller.heard()).toEqual([TOTAL_OF_A]);
    expect(b.caller.heard()).toEqual([TOTAL_OF_B_WITH_TEA]);
    expectNothingCrossed(world, a, b);
    expectNothingCrossed(world, b, a);
  });

  it('[T01] a request sent from call A puts its card on lane A only, and one sent from call B puts its card on lane B only [EC-PAIR-21]', async () => {
    const { world, a, b } = await openTwoLanes();
    const markOfB = markLane(world, b);
    const cardA = await askAndSend(world, a, ONE_COFFEE);
    await a.caller.hearOut();
    expect(cardA).toMatchObject({ itemName: 'Instant coffee', requestedQuantity: 1 });
    expectUntouched(markOfB, a);

    const framesOfA = frameCount(a.cashier);
    const linesOfA = a.caller.lines().length;
    const cardB = await askAndSend(world, b, ONE_FILTER_COFFEE);
    await b.caller.hearOut();
    expect(cardB).toMatchObject({ itemName: 'Filter coffee', requestedQuantity: 1 });
    expect(framesSince(a.cashier, framesOfA)).toEqual([]);
    expect(a.caller.lines()).toHaveLength(linesOfA);

    expect(a.cashier.cards()).toEqual([cardA]);
    expect(b.cashier.cards()).toEqual([cardB]);
    expect(cardA.requestId).not.toBe(cardB.requestId);
    expectNothingCrossed(world, a, b);
    expectNothingCrossed(world, b, a);
  });
});

describe('[T01] codes that must not pair, beside a linked lane', () => {
  /** How a code comes about that a third caller may not pair with. No call is linked to lane A. */
  const refusedCodes: readonly {
    readonly code: string;
    readonly edge: string;
    readonly make: (world: World, laneA: Cashier, b: Party) => Promise<string>;
  }[] = [
    {
      code: 'a code one digit off that of lane A',
      edge: 'EC-PAIR-07',
      make: async (_world, laneA, b) => {
        expect(await laneA.issueCode()).toEqual(APPLIED);
        const shown = laneA.code();
        const others = [1, 2].map(
          (step) => shown.slice(0, -1) + String((Number(shown.at(-1)) + step) % 10),
        );
        const wrong = others.find((code) => code !== onlyCodeOf(b.cashier));
        if (wrong === undefined) throw new Error('There is no wrong code.');
        return wrong;
      },
    },
    {
      code: 'an expired code of lane A',
      edge: 'EC-PAIR-08',
      make: async (world, laneA) => {
        expect(await laneA.issueCode()).toEqual(APPLIED);
        const code = laneA.code();
        await world.pass(CODE_VALIDITY_MS);
        expect(laneA.pairing()).toMatchObject({ status: 'void', voidReason: 'expired' });
        return code;
      },
    },
    {
      // Its caller has hung up since, so the lane is free.
      code: 'the consumed code of lane A',
      edge: 'EC-PAIR-09',
      make: async (world, laneA) => {
        const first = await world.dial(NUMBER_A);
        await world.pair(laneA, first);
        await first.hangUp();
        return onlyCodeOf(laneA);
      },
    },
    {
      code: 'the consumed code of lane B itself',
      edge: 'EC-PAIR-09',
      make: (_world, _laneA, b) => Promise.resolve(onlyCodeOf(b.cashier)),
    },
    {
      code: 'an abandoned code of lane A',
      edge: 'EC-PAIR-10',
      make: async (world, laneA) => {
        expect(await laneA.issueCode()).toEqual(APPLIED);
        const code = laneA.code();
        const first = await world.dial(NUMBER_A);
        expect(await first.press('2')).toEqual([CODE_PROMPT]);
        expect(await first.press(code)).toEqual([laneReadback(laneA.lane)]);
        await first.hangUp();
        expect(laneA.pairing()).toMatchObject({ status: 'void', voidReason: 'abandoned' });
        return code;
      },
    },
    {
      // The other caller is at the lane readback, and stays there: lane A is sent nothing after.
      code: 'a code of lane A another caller holds',
      edge: 'EC-PAIR-16',
      make: async (world, laneA) => {
        expect(await laneA.issueCode()).toEqual(APPLIED);
        const code = laneA.code();
        const first = await world.dial(NUMBER_A);
        expect(await first.press('2')).toEqual([CODE_PROMPT]);
        expect(await first.press(code)).toEqual([laneReadback(laneA.lane)]);
        expect(laneA.pairing()).toMatchObject({ status: 'reserved' });
        return code;
      },
    },
  ];

  it.each(refusedCodes)(
    '[T01] $code is refused to a third caller with nothing disclosed; lane B hears and shows nothing of it, and its caller stays linked and hears its own total meanwhile [$edge]',
    async ({ make }) => {
      const world = await openWorld();
      const laneA = await world.openLane('sample');
      const b = await openParty(world, NUMBER_B, [{ item: ITEMS.filterCoffee, quantity: 2 }]);
      const code = await make(world, laneA, b);
      const third = await world.dial(NUMBER_C);
      expect(await third.press('2')).toEqual([CODE_PROMPT]);

      const markOfB = markLane(world, b);
      const linkOfB = world.services.pairing.linkOf(b.caller.handle);
      expect(linkOfB).toMatchObject({ lane: b.cashier.lane, basketId: b.cashier.bill().id });
      const framesOfA = frameCount(laneA);
      const billOfA = laneA.bill();
      expect(await third.press(code)).toEqual([CODE_NOT_ACCEPTED]);
      expectUntouched(markOfB, { cashier: laneA, caller: third });

      // Once more, while caller B is being told the total.
      b.caller.relay.press('3');
      third.relay.press(code);
      await world.settle();
      expect(third.heard()).toEqual([CODE_NOT_ACCEPTED_OR_TYPE]);
      expect(b.caller.heard()).toEqual([TOTAL_OF_B]);

      expect(world.services.pairing.linkOf(third.handle)).toBeNull();
      expect(world.services.pairing.linkOf(b.caller.handle)).toEqual(linkOfB);
      expect(b.cashier.pairing()?.status).toBe('linked');
      expect(b.cashier.bill().totalPaise).toBe(TOTAL_B);
      expect(framesSince(laneA, framesOfA), 'lane A shows no caller').toEqual([]);
      expect(laneA.bill()).toEqual(billOfA);
      expectNothingCrossed(world, { cashier: laneA, caller: third }, b);
    },
  );
});

describe('[T01] the cashier of one lane acts on the other', () => {
  it('[T01] every card command that cashier B sends with the card of lane A is rejected, the report that it was painted included: neither bill changes, the request of lane A keeps its status, and neither caller hears of it [EC-PAIR-22, EC-DELIV-08]', async () => {
    const { world, a, b } = await openTwoLanes();
    const markOfB = markLane(world, b);
    a.cashier.receipts = 'manual';
    // A discount review: the one kind of request that every card command fits.
    const queued = await askAndSend(world, a, RICE_DISCOUNT);
    expect(queued.status).toBe('QUEUED');
    // Nothing but the card itself can tell the server that it is not lane B's.
    expect(b.cashier.bill().generation).toBe(queued.generation);

    const billOfA = a.cashier.bill();
    const writesOfA = a.cashier.writes().length;
    const framesOfA = frameCount(a.cashier);
    const sendAllFromB = async (card: typeof queued): Promise<void> => {
      const { cardRendered, applyRequest, discuss, decline, closeReview } = b.cashier.commands;
      for (const command of [cardRendered, applyRequest, discuss, decline, closeReview]) {
        const sent = command(card);
        expect(await b.cashier.act(sent), sent.type).toMatchObject({ outcome: 'rejected' });
      }
    };
    await sendAllFromB(queued);
    expect(a.cashier.card()).toEqual(queued);
    // Five seconds after the request no screen of lane A has reported it: the report of B was none.
    await world.pass(5_000);
    expect(a.caller.heard()).toEqual([RECEIPT_OUTSTANDING]);
    expect(framesSince(a.cashier, framesOfA)).toEqual([]);

    expect(await a.cashier.rendered(queued)).toEqual(APPLIED);
    expect(a.caller.heard()).toEqual([ON_SCREEN]);
    await a.caller.hearOut();
    const delivered = a.cashier.card();
    expect(delivered.status).toBe('DELIVERED');
    await sendAllFromB(delivered);
    await world.pass(world.config.timing.coalesceMs + world.config.timing.alertQuietMs);
    expect(a.caller.heard()).toEqual([]);
    expect(a.cashier.card()).toEqual(delivered);
    expect(a.cashier.bill()).toEqual(billOfA);
    expect(a.cashier.writes()).toHaveLength(writesOfA);
    expectUntouched(markOfB, a);

    // The card still works on its own lane.
    expect(await a.cashier.approve(delivered)).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, riceDiscountApplied(110_000));
    expectUntouched(markOfB, a);
  });

  it('[T01] a quantity or the rice offer that cashier B sends for a line of lane A is rejected: neither bill changes and neither caller hears of it [EC-PAIR-22]', async () => {
    const { world, a, b } = await openTwoLanes();
    const marks = [markLane(world, a), markLane(world, b)];
    const commands: readonly RegisterCommand[] = [
      a.cashier.commands.setQuantity(ITEMS.coffee, 1),
      a.cashier.commands.setQuantity(ITEMS.bread, 0),
      a.cashier.commands.applyRiceOffer(),
    ];
    expect(b.cashier.bill().generation).toBe(a.cashier.bill().generation);
    for (const command of commands) {
      expect(await b.cashier.act(command), command.type).toMatchObject({ outcome: 'rejected' });
    }
    await world.pass(world.config.timing.coalesceMs + world.config.timing.alertQuietMs);
    for (const mark of marks) expectUntouched(mark);

    // The same commands take effect where they belong.
    const [oneCoffee] = commands;
    if (oneCoffee === undefined) throw new Error('There is no command.');
    expect(await a.cashier.act(oneCoffee)).toEqual(APPLIED);
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(1);
  });

  it('[T01] with a caller waiting at each lane, cashier B can neither accept nor reject the caller of lane A: nothing is said to either, both offers stand, and each cashier then links their own [EC-PAIR-22]', async () => {
    const world = await openWorld();
    const waiting = async (number: string, cashier: Cashier): Promise<Party> => {
      const caller = await world.dial(number);
      expect(await caller.press('2')).toEqual([CODE_PROMPT]);
      expect(await cashier.issueCode()).toEqual(APPLIED);
      expect(await caller.press(cashier.code())).toEqual([laneReadback(cashier.lane)]);
      expect(await caller.press('1')).toEqual([WAITING_FOR_CASHIER]);
      return { cashier, caller };
    };
    const a = await waiting(NUMBER_A, await world.openLane('sample'));
    const b = await waiting(
      NUMBER_B,
      await world.openLane([{ item: ITEMS.filterCoffee, quantity: 2 }]),
    );
    const offers = [a.cashier.offer(), b.cashier.offer()];
    expect(offers).not.toContain(null);
    // Nothing but the offer itself can tell the server that it is not lane B's.
    expect(b.cashier.bill().generation).toBe(a.cashier.bill().generation);
    const marks = [markLane(world, a), markLane(world, b)];

    for (const command of [a.cashier.commands.rejectPair(), a.cashier.commands.acceptPair()]) {
      expect(await b.cashier.act(command), command.type).toMatchObject({ outcome: 'rejected' });
    }
    for (const mark of marks) expectUntouched(mark);
    expect([a.cashier.offer(), b.cashier.offer()]).toEqual(offers);
    for (const { caller } of [a, b]) {
      expect(world.services.pairing.linkOf(caller.handle)).toBeNull();
    }

    expect(await a.cashier.acceptPair()).toEqual(APPLIED);
    expect(a.caller.heard()).toEqual([CONNECTED]);
    expect(b.caller.heard()).toEqual([]);
    expect(await b.cashier.acceptPair()).toEqual(APPLIED);
    expect(b.caller.heard()).toEqual([CONNECTED]);
    expect(await a.caller.press('3')).toEqual([TOTAL_OF_A]);
    expect(await b.caller.press('3')).toEqual([TOTAL_OF_B]);
    expectNothingCrossed(world, a, b);
    expectNothingCrossed(world, b, a);
  });
});
