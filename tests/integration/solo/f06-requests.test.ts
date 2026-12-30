import { describe, expect, it } from 'vitest';

import { SAY_YES_OR_NO } from '../staffed/t06-spoken-support.js';
import {
  ASK_ANOTHER,
  BREAD_PRICE,
  BREAD_PRICE_REVIEWED,
  BRISK_WORD_MS,
  FIVE_COFFEES,
  FIVE_PACKETS,
  ITEMS,
  KEPT_OPEN,
  NOTHING_WAITING,
  NO_BREAD,
  NUMBER_A,
  NUMBER_B,
  ONE_COFFEE,
  RECEIVED,
  RECEIVED_ALONE,
  REVIEW_TOTAL_WAITS,
  RICE_DISCOUNT,
  SAMPLE,
  SENDING,
  TEA_DISCOUNT,
  TEA_REVIEWED,
  TOO_EARLY,
  TWO_PACKETS_SHOWN,
  askInDemo,
  billNowShows,
  expectTotal,
  expired,
  hearWithdrawOffer,
  offerReviewed,
  openShop,
  pressForReview,
  pressUntilSilent,
  removedFromBill,
  riceDiscountApplied,
  sendInDemo,
  startDemo,
  untilSilent,
  withdrawOffer,
  withdrawn,
  type Caller,
  type Shop,
  type SpokenRequest,
  type WatchedDemo,
} from './helpers/index.js';

/*
 * What 9, 8, 6 and time do to a request in a solo demo, over whole calls (docs/FEATURES.md, F06
 * "Solo mode" and sections 6.2, 6.5 and 7; docs/EDGE_CASES.md, EC-SOLO). The playback tracker is the
 * scripted one, which a fresh 1 needs; nothing here is evidence for a live call.
 */

interface Demo {
  readonly shop: Shop;
  readonly caller: Caller;
  readonly demo: WatchedDemo;
}

async function openDemo(): Promise<Demo> {
  const shop = await openShop();
  const caller = await startDemo(shop, NUMBER_A);
  return { shop, caller, demo: shop.demoOf(caller) };
}

/** The bill of a demo as text, with its revision: equal before and after means no write. */
const billOf = ({ demo }: Demo): string => JSON.stringify(demo.bill());

const statusOf = ({ demo }: Demo): string | undefined => demo.cards.at(-1)?.status;

/** The actions of the simulated cashier that decide something, without its receipts. */
const decisionsOf = ({ demo }: Demo): string[] =>
  demo.actions.filter((action) => action !== 'CardRendered');

/** The request was not sent: no card reached the simulated cashier, and the bill is as it was. */
function expectNothingSent(call: Demo, bill: string): void {
  expect(call.demo.cards, 'no card').toEqual([]);
  expect(call.demo.actions, 'the simulated cashier did nothing').toEqual([]);
  expect(billOf(call), 'the bill').toBe(bill);
}

/** Sends a request and has it reviewed with 9. Gives everything said of it. */
async function reviewed({ shop, caller }: Demo, request: SpokenRequest): Promise<string> {
  await sendInDemo(shop, caller, request);
  return (await pressUntilSilent(shop.world, caller, '9')).join(' ');
}

/**
 * Another caller sends a request: how long after the fresh 1 the simulated cashier receives it. No
 * document fixes the time. That call is then over.
 */
async function timeOfAReceipt(shop: Shop): Promise<number> {
  const { world } = shop;
  const other = await startDemo(shop, NUMBER_B);
  const { actions } = shop.demoOf(other);
  await askInDemo(world, other, ONE_COFFEE);
  await other.hearReadbackOut();
  expect(await other.press('1')).toEqual([SENDING]);
  let passed = 0;
  for (; actions.length === 0 && passed < 2_000; passed += 1) await world.pass(1);
  expect(actions, 'the receipt').toEqual(['CardRendered']);
  expect(other.heard()).toEqual([RECEIVED]);
  await other.hangUp();
  return passed;
}

/** A moment soon after the fresh 1 at which the caller was not yet told of a receipt. */
interface Moment {
  readonly when: string;
  /** Presses the fresh 1 and goes to the moment. What is said on the way is checked. */
  readonly reach: (call: Demo, receiptMs: number) => Promise<void>;
  readonly status: 'QUEUED' | 'DELIVERED';
  /** Every line said from the 9 on. */
  readonly after: readonly string[];
}

const ONE_PACKET = billNowShows('one packet', 90_000);
/** An offer to withdraw waits for its answer as long as a draft does (docs/FEATURES.md, section 7.5). */
const OFFER_LIFE_MS = 45_000;
/** The request closed while an offer to withdraw it waited for its key. As built. */
const OFFER_OVERTAKEN =
  'The status of your request changed, so it was not withdrawn. You can ask for its status.';

const MOMENTS: readonly Moment[] = [
  {
    when: 'before anything was said of it',
    // A line goes out only as the server's clock runs on, which it does as the world settles.
    reach: async ({ caller }) => {
      caller.relay.press('1');
      await caller.relay.sync();
    },
    status: 'QUEUED',
    // That it is being sent is not said any more: it has been received by the time a line goes out.
    after: [RECEIVED_ALONE, ONE_PACKET, ASK_ANOTHER],
  },
  {
    when: 'with the receipt not yet made',
    reach: async ({ shop, caller }, receiptMs) => {
      expect(await caller.press('1')).toEqual([SENDING]);
      await shop.world.pass(Math.floor(receiptMs / 2));
    },
    status: 'QUEUED',
    after: [RECEIVED_ALONE, ONE_PACKET, ASK_ANOTHER],
  },
  {
    when: 'with the receipt made and not yet said',
    // The line about the receipt goes out on a timer of its own, in the same millisecond. A timer set
    // here falls between the two, and the clock stops at it, because it throws.
    reach: async ({ shop, caller }, receiptMs) => {
      const { scheduler } = shop.world;
      expect(await caller.press('1')).toEqual([SENDING]);
      scheduler.schedule(receiptMs, () => {
        throw new Error('The clock stops here.');
      });
      await expect(scheduler.advanceByAsync(receiptMs)).rejects.toThrow('The clock stops here.');
      await caller.relay.sync();
    },
    status: 'DELIVERED',
    after: [RECEIVED_ALONE, ONE_PACKET, ASK_ANOTHER],
  },
];

describe('[F06] 9 and 8 at the wrong moment', () => {
  it('[F06] 8 while a request is open does not mark the checkout ready, the caller hears that the request is still open, and the call does not end; once 9 has resolved it, 8 gives the review total (EC-SOLO-17)', async () => {
    const call = await openDemo();
    const { shop, caller, demo } = call;
    await sendInDemo(shop, caller, ONE_COFFEE);
    const bill = billOf(call);

    expect(await caller.press('8'), 'why, and no review total').toEqual([REVIEW_TOTAL_WAITS]);
    expect(demo.bill()?.state).toBe('SCANNING');
    expect(decisionsOf(call), 'nothing was decided or marked').toEqual([]);
    expect(billOf(call)).toBe(bill);
    await caller.hearOut();
    // Within the five seconds before a review begins by itself.
    await shop.world.pass(4_000);
    expect(caller.heard()).toEqual([]);
    expect(statusOf(call)).toBe('DELIVERED');

    await pressUntilSilent(shop.world, caller, '9');
    await pressForReview(caller, '8', 90_000);
    expect(demo.bill()?.state).toBe('READY');
  });

  it('[F06] 8 while a request is open, and then nothing: the review begins by itself, no review total follows it and the call does not end, until 8 is pressed again (EC-SOLO-17)', async () => {
    const call = await openDemo();
    const { shop, caller, demo } = call;
    await sendInDemo(shop, caller, ONE_COFFEE);
    expect(await caller.press('8')).toEqual([REVIEW_TOTAL_WAITS]);
    await caller.hearOut();
    await shop.world.pass(6_000);
    expect(await untilSilent(shop.world, caller, caller.heard())).toEqual([
      ONE_PACKET,
      ASK_ANOTHER,
    ]);
    expect(decisionsOf(call)).toEqual(['ApplyRequest']);
    // Longer than any closing quiet.
    await shop.world.pass(60_000);
    expect(caller.ended(), 'no end follows').toBe(false);
    expect(caller.heard()).toEqual([]);
    expect(demo.bill()?.state).toBe('SCANNING');
    await pressForReview(caller, '8', 90_000);
    expect(demo.bill()?.state).toBe('READY');
  });

  it('[F06][T12] 9 with nothing submitted, before any request and after one was resolved, advances nothing, and the caller hears that nothing is waiting for the simulated cashier (EC-SOLO-05)', async () => {
    const call = await openDemo();
    const { shop, caller } = call;
    const bill = billOf(call);
    expect(await pressUntilSilent(shop.world, caller, '9')).toEqual([NOTHING_WAITING]);
    expectNothingSent(call, bill);

    await reviewed(call, ONE_COFFEE);
    const after = billOf(call);
    const decided = decisionsOf(call);
    expect(decided).toEqual(['ApplyRequest']);
    expect(await pressUntilSilent(shop.world, caller, '9')).toEqual([NOTHING_WAITING]);
    expect(billOf(call)).toBe(after);
    expect(decisionsOf(call)).toEqual(decided);
  });

  it('[F06][T06] 9 during a readback, and after it before consent, advances nothing: no card and no change; the request still waits for its fresh 1 (EC-SOLO-06)', async () => {
    const call = await openDemo();
    const { shop, caller } = call;
    const { world } = shop;
    const bill = billOf(call);
    caller.wordMs = BRISK_WORD_MS;
    await askInDemo(world, caller, ONE_COFFEE);
    const early = await caller.press('9');
    await caller.hearReadbackOut();
    early.push(...caller.heard());
    // The call may say, once, that the key came too early to count. It says nothing else of it.
    expect([[], [TOO_EARLY]]).toContainEqual(early);
    expectNothingSent(call, bill);
    await caller.hearEverythingOut();
    expect(caller.heard(), 'nobody answers after that line: the request again').toEqual([
      ONE_COFFEE.readback,
    ]);
    await world.pass(world.config.timing.consentGuardMs);
    expect(await caller.press('9'), 'once it was heard').toEqual([]);
    await world.pass(world.config.timing.alertQuietMs);
    expect(caller.heard()).toEqual([]);
    expectNothingSent(call, bill);

    const said = await pressUntilSilent(world, caller, '1');
    expect(said, 'the readback was alive all the while').toEqual([SENDING, RECEIVED]);
    expect(statusOf(call)).toBe('DELIVERED');
  });

  it('[T02][T06] 1 then 9 quickly while the readback plays sends nothing, then or later (EC-SOLO-21)', async () => {
    const call = await openDemo();
    const { shop, caller } = call;
    const { world } = shop;
    const bill = billOf(call);
    caller.wordMs = BRISK_WORD_MS;
    await askInDemo(world, caller, ONE_COFFEE);
    const said = await caller.press('19');
    await caller.hearReadbackOut();
    said.push(...caller.heard());
    expect(said, 'that the 1 did not count, and nothing else').toEqual([TOO_EARLY]);
    await caller.hearEverythingOut();
    expect(caller.heard(), 'nobody answers after that line: the request again').toEqual([
      ONE_COFFEE.readback,
    ]);
    await world.pass(world.config.timing.consentGuardMs);
    expect(await caller.press('9')).toEqual([]);
    await world.pass(world.config.timing.alertQuietMs);
    expect(caller.heard()).toEqual([]);
    expectNothingSent(call, bill);
    // The caller was at a live readback: the fresh 1 sends it.
    expect(await pressUntilSilent(world, caller, '1')).toEqual([SENDING, RECEIVED]);
  });

  it.each([
    { what: 'a coffee request', request: ONE_COFFEE, total: 90_000 },
    { what: 'a rice discount review', request: RICE_DISCOUNT, total: 110_000 },
  ])(
    '[F06] 9 twice in quick succession on $what gives one approval, and its outcome is told once (EC-SOLO-16)',
    async ({ request, total }) => {
      const call = await openDemo();
      const { shop, caller, demo } = call;
      await sendInDemo(shop, caller, request);
      const said = await pressUntilSilent(shop.world, caller, '99');
      expect(decisionsOf(call)).toEqual(['ApplyRequest']);
      expect(demo.cards.filter(({ status }) => status === 'VERIFIED')).toHaveLength(1);
      expect(demo.bill()?.totalPaise).toBe(total);
      const outcome =
        request === ONE_COFFEE ? billNowShows('one packet', total) : riceDiscountApplied(total);
      // The second 9 may be told, once, that nothing is waiting for it, which is true: as the answer
      // to a key before the outcome, or after everything the first 9 brought. Never in between.
      expect([
        [outcome, ASK_ANOTHER],
        [NOTHING_WAITING, outcome, ASK_ANOTHER],
        [outcome, ASK_ANOTHER, NOTHING_WAITING],
      ]).toContainEqual(said);
    },
  );

  it('[F06][T11] a request sent and left alone does not expire: the simulated cashier reviews it by itself, once, and nothing more comes of it 120 seconds after it was sent', async () => {
    const call = await openDemo();
    const { shop, caller } = call;
    const { world } = shop;
    const sentAt = await sendInDemo(shop, caller, ONE_COFFEE);
    await world.pass(6_000);
    expect(await untilSilent(world, caller, caller.heard())).toEqual([ONE_PACKET, ASK_ANOTHER]);
    await world.passUntil(sentAt + 130_000);
    expect(caller.heard()).toEqual([]);
    expect(statusOf(call)).toBe('VERIFIED');
    expect(decisionsOf(call)).toEqual(['ApplyRequest']);
    await expectTotal(caller, 90_000);
  });

  it('[F06][T11] a request whose review offers to withdraw hold back, one after the other, expires 120 seconds after it was sent, and not before; the caller hears so and what to do next, the bill is as it was, no review begins later, and 9 then finds nothing waiting (EC-SOLO-22)', async () => {
    const call = await openDemo();
    const { shop, caller } = call;
    const { world } = shop;
    const bill = billOf(call);
    caller.wordMs = 450;
    const sentAt = await sendInDemo(shop, caller, ONE_COFFEE);
    let offeredAt = world.scheduler.now();
    await hearWithdrawOffer(caller, 'instant coffee');
    // Each offer is refused and the next asked for in the same moment, before it could time out. The
    // last one still waits for its key as the request expires. The wait and the voice are such that this
    // one ends less than 5 seconds before that.
    for (let offers = 0; offeredAt + OFFER_LIFE_MS <= sentAt + 120_000; offers += 1) {
      expect(offers).toBeLessThan(20);
      await world.pass(6_500);
      expect(caller.heard(), 'asked for an answer, once for each offer').toEqual([SAY_YES_OR_NO]);
      offeredAt = world.scheduler.now();
      expect(await caller.press('26')).toEqual([
        KEPT_OPEN,
        RECEIVED,
        withdrawOffer('instant coffee'),
      ]);
      await caller.hearReadbackOut();
      const heardAfter = `${String(world.scheduler.now() - sentAt)} ms after the request was sent`;
      expect(caller.heard(), heardAfter).toEqual([]);
    }
    // The last offer was heard to its end less than 5 seconds ago: nobody is asked for an answer yet.
    await world.passUntil(sentAt + 119_999);
    expect(statusOf(call)).toBe('DELIVERED');
    expect(caller.heard()).toEqual([]);
    await world.pass(1);
    expect(statusOf(call)).toBe('EXPIRED');
    const said = await untilSilent(world, caller);
    expect(said).toEqual([expired('instant coffee'), ASK_ANOTHER, OFFER_OVERTAKEN]);
    expect(billOf(call)).toBe(bill);
    expect(await pressUntilSilent(world, caller, '9')).toEqual([NOTHING_WAITING]);
    expect(decisionsOf(call)).toEqual([]);
    await expectTotal(caller, SAMPLE);
  });
});

describe('[F06] what the simulated cashier decides', () => {
  it.each([
    {
      what: 'a bread price review',
      request: BREAD_PRICE,
      told: BREAD_PRICE_REVIEWED,
      row: 'EC-SOLO-11',
    },
    { what: 'a tea discount review', request: TEA_DISCOUNT, told: TEA_REVIEWED, row: 'EC-SOLO-12' },
  ])(
    '[T10][F06] $what, then 9: it was reviewed with no change, the bill is untouched, and the caller hears so and what to do next ($row)',
    async ({ request, told }) => {
      const call = await openDemo();
      const bill = billOf(call);
      expect(await reviewed(call, request)).toBe(`${told} ${ASK_ANOTHER}`);
      expect(statusOf(call)).toBe('REVIEWED_NO_CHANGE');
      expect(billOf(call)).toBe(bill);
      await expectTotal(call.caller, SAMPLE);
    },
  );

  it('[T10][F06] a second rice discount review once the offer is on: reviewed with no change, and the forty rupees are taken off once (EC-SOLO-08, -09)', async () => {
    const call = await openDemo();
    const { caller } = call;
    expect(await reviewed(call, RICE_DISCOUNT)).toBe(
      `${riceDiscountApplied(110_000)} ${ASK_ANOTHER}`,
    );
    const bill = billOf(call);
    expect(await reviewed(call, RICE_DISCOUNT)).toBe(`${offerReviewed('rice')} ${ASK_ANOTHER}`);
    expect(statusOf(call)).toBe('REVIEWED_NO_CHANGE');
    expect(billOf(call)).toBe(bill);
    await expectTotal(caller, 110_000);
  });

  /** Every status of a request that was approved and whose change the register made. */
  const APPROVED = ['QUEUED', 'DELIVERED', 'APPROVED_PENDING', 'VERIFIED'];

  it('[T10][F06] a bread removal sets the bread to zero once and keeps its line with quantity 0, every other line is as it was, and the caller hears the verified outcome and what to do next (EC-SOLO-13)', async () => {
    const call = await openDemo();
    const { demo } = call;
    const { sku } = ITEMS.bread;
    const before = demo.bill()?.lines ?? [];
    const [bread, ...others] = before.filter((line) => line.sku === sku);
    if (bread === undefined || others.length > 0) throw new Error('The bill has not one bread.');
    expect(bread.quantity).toBe(1);

    expect(await reviewed(call, NO_BREAD)).toBe(
      `${removedFromBill('Bread', 104_000)} ${ASK_ANOTHER}`,
    );
    expect(demo.cards.map(({ status }) => status)).toEqual(APPROVED);
    expect(decisionsOf(call)).toEqual(['ApplyRequest']);
    expect(demo.bill()?.totalPaise).toBe(104_000);
    // One version on: the line was written once.
    const removed = { ...bread, quantity: 0, extendedNetPaise: 0, version: bread.version + 1 };
    expect(demo.bill()?.lines).toEqual(before.map((line) => (line === bread ? removed : line)));
  });

  it('[F06] a request to set the coffee to five is approved, never declined, and the caller hears the verified outcome and what to do next (EC-SOLO-14)', async () => {
    const call = await openDemo();
    expect(await reviewed(call, FIVE_COFFEES)).toBe(`${FIVE_PACKETS} ${ASK_ANOTHER}`);
    expect(call.demo.cards.map(({ status }) => status)).toEqual(APPROVED);
    expect(call.demo.bill()?.totalPaise).toBe(186_000);
  });

  it('[F06] 6 and then a fresh 1 withdraws the open request: it ends as withdrawn, the caller hears so and what to do next, the bill is as it was, and 9 then finds nothing waiting (EC-SOLO-15)', async () => {
    const call = await openDemo();
    const { shop, caller } = call;
    const bill = billOf(call);
    await sendInDemo(shop, caller, ONE_COFFEE);
    await hearWithdrawOffer(caller, 'instant coffee');
    const said = await pressUntilSilent(shop.world, caller, '1');
    expect(statusOf(call)).toBe('WITHDRAWN');
    expect(said).toEqual([withdrawn('instant coffee', TWO_PACKETS_SHOWN), ASK_ANOTHER]);
    expect(billOf(call)).toBe(bill);
    expect(await pressUntilSilent(shop.world, caller, '9')).toEqual([NOTHING_WAITING]);
    expect(decisionsOf(call)).toEqual([]);
  });
});

describe('[F06] 9 while something else is still to come', () => {
  /*
   * An offer to withdraw is a confirmation that is pending (docs/TRD.md, section 9.4), and while one
   * is pending every digit but 1, 2 and 7 does nothing (docs/FEATURES.md, section 6.5).
   */
  it('[F06] 9 while an offer to withdraw waits does nothing: the request is neither reviewed nor withdrawn; once 2 has kept it, 9 has it reviewed', async () => {
    const call = await openDemo();
    const { shop, caller } = call;
    const { world } = shop;
    const bill = billOf(call);
    await sendInDemo(shop, caller, ONE_COFFEE);
    await hearWithdrawOffer(caller, 'instant coffee');
    expect(await caller.press('9')).toEqual([]);
    await world.pass(world.config.timing.alertQuietMs);
    expect(caller.heard()).toEqual([]);
    expect(decisionsOf(call)).toEqual([]);
    expect(statusOf(call)).toBe('DELIVERED');
    expect(billOf(call)).toBe(bill);

    const kept = await caller.press('2');
    expect(kept, 'the offer is answered').toEqual([KEPT_OPEN]);
    expect(statusOf(call)).toBe('DELIVERED');
    const said = await pressUntilSilent(world, caller, '9');
    expect(said.join(' ')).toBe(`${billNowShows('one packet', 90_000)} ${ASK_ANOTHER}`);
    expect(decisionsOf(call)).toEqual(['ApplyRequest']);
  });

  it.each(MOMENTS)(
    '[F06] 9 soon after the fresh 1, $when: the request is approved once, its outcome is told once, and the caller is never told to press 9 for it any more',
    async ({ reach, status, after }) => {
      const call = await openDemo();
      const { shop, caller, demo } = call;
      const { world } = shop;
      const receiptMs = await timeOfAReceipt(shop);
      await askInDemo(world, caller, ONE_COFFEE);
      await caller.hearReadbackOut();
      expect(caller.heard()).toEqual([]);

      await reach(call, receiptMs);
      expect(statusOf(call), 'where the request stands at the 9').toBe(status);
      expect(demo.actions, 'the receipt').toEqual(status === 'DELIVERED' ? ['CardRendered'] : []);
      expect(caller.unobserved(), 'it was not said').toEqual([]);
      caller.relay.press('9');
      await caller.relay.sync();

      const said = await untilSilent(world, caller);
      expect(demo.actions, 'one receipt, one approval').toEqual(['CardRendered', 'ApplyRequest']);
      expect(statusOf(call)).toBe('VERIFIED');
      expect(said, 'all that is said from the 9 on').toEqual(after);
      await expectTotal(caller, 90_000);
    },
  );
});
