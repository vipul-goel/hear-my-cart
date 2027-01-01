import type { RequestCard } from '@hear-my-cart/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { lineChange } from '../../../apps/server/src/services/requests/test-support.js';
import {
  APPLIED,
  BREAD_PRICE,
  BREAD_PRICE_REVIEWED,
  DISCUSS_LINE,
  ITEMS,
  NOTHING_HERE,
  NO_BREAD,
  ONE_COFFEE,
  ON_SCREEN,
  REQUEST_ALREADY_OPEN_FOR_KEY,
  RICE_DISCOUNT,
  RICE_DISCOUNT_ALREADY,
  SPEECH_PAUSED,
  TEA_DISCOUNT_READBACK,
  TWO_PACKETS_SHOWN,
  aboutItem,
  askAndSend,
  declined,
  expectOutcomeOnce,
  expectUntouched,
  hearUntilSilent,
  markLane,
  menuActions,
  menuItem,
  menuOpened,
  offerReviewed,
  openTwoLanes,
  plainAnswer,
  removedFromBill,
  riceDiscountApplied,
  totalLine,
  withdrawOffer,
  type LaneMark,
  type Party,
  type SpokenRequest,
  type World,
} from './helpers/index.js';

/*
 * The kinds of request and how each ends, over whole calls (docs/TEST_PLAN.md, T10). The caller of
 * lane A asks; the call of lane B is linked all the while and must hear and show nothing of it.
 */

/** The one sentence of a call that may name payment: the warning in the welcome, its first line. */
const PAYMENT_WARNING = 'Please do not say personal or payment details on this call.';
const PAYMENT_WORDS =
  /\b(?:(?:un|pre)?paid|pay|pays|paying|payable|payments?|receipts?|cash|charged?|transactions?)\b/i;

/** No line of these calls, each given whole, names payment, but for the welcome's own warning. */
function expectNoPaymentNamed(calls: readonly (readonly string[])[]): void {
  for (const lines of calls) {
    expect(lines[0], 'a call starts with the welcome').toContain(PAYMENT_WARNING);
    const said = lines.map((line, index) =>
      index === 0 ? line.replace(PAYMENT_WARNING, '') : line,
    );
    expect(
      said.filter((line) => PAYMENT_WORDS.test(line)),
      'lines that name payment',
    ).toEqual([]);
  }
}

const opened: World[] = [];

afterEach(() => {
  const worlds = opened.splice(0);
  expect(worlds.length, 'the test opened its world with openShop').toBeGreaterThan(0);
  for (const world of worlds) {
    expectNoPaymentNamed(world.callers().map((caller) => caller.lines()));
  }
});

interface Shop {
  readonly world: World;
  readonly a: Party;
  /** Lane B and its linked call, marked before anything happened on lane A. */
  readonly bystander: LaneMark;
}

async function openShop(): Promise<Shop> {
  const { world, a, b } = await openTwoLanes();
  opened.push(world);
  return { world, a, bystander: markLane(world, b) };
}

/** On the sample bill: a discount review of the tea, for which the store has no offer. */
const TEA_DISCOUNT: SpokenRequest = {
  words: 'Ask them to check the discount on the tea.',
  answer: aboutItem('tea', (ref) => ({ kind: 'reviewDraft', ref, subject: 'discount' })),
  readback: TEA_DISCOUNT_READBACK,
};

/** Sends the request and hears out what is said of the sending. */
async function send(world: World, party: Party, request: SpokenRequest): Promise<RequestCard> {
  const card = await askAndSend(world, party, request);
  expect(card.status).toBe('DELIVERED');
  await party.caller.hearOut();
  expect(party.caller.heard()).toEqual([]);
  return card;
}

/** A decision that changes no line is told at once: this line alone, and nothing after it. */
async function expectToldOnce({ world, a }: Shop, line: string): Promise<void> {
  expect(a.caller.heard()).toEqual([line]);
  await expectSilence(world, a);
}

/** What is playing is heard out, and nothing follows it but what is read of the bill. */
async function expectSilence(world: World, { caller }: Party): Promise<void> {
  await hearUntilSilent(world, caller);
  expect(caller.heard(), 'nothing more is said').toEqual([]);
}

/** The controls a card offers, in no particular order. */
function controls(card: RequestCard): string[] {
  return [...card.actions].sort();
}

const REVIEW_ONLY = ['CloseReview', 'Decline', 'Discuss'];
const REVIEW_OR_APPLY = ['ApplyRequest', 'CloseReview', 'Decline', 'Discuss'];

describe('[T10] a removal', () => {
  it('[T10] an approved removal takes the bread off the bill with one write and is told once, and approving again changes nothing [EC-APPR-13]', async () => {
    const shop = await openShop();
    const { world, a, bystander } = shop;
    const { cashier, caller } = a;
    const { lineId } = cashier.line(ITEMS.bread);
    const card = await send(world, a, NO_BREAD);
    expect(card).toMatchObject({ kind: 'remove', existingQuantity: 1, requestedQuantity: 0 });
    const before = cashier.writes().length;

    const approval = cashier.post(cashier.commands.applyRequest(card));
    expect(await approval.done()).toEqual(APPLIED);
    await world.settle();
    await expectOutcomeOnce(world, a, removedFromBill('Bread', 104_000));
    expect(cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND', actions: [] });

    // The click again: as a new click on the old card, on the closed card, and sent a second time.
    expect((await cashier.approve(card)).outcome).toBe('rejected');
    expect((await cashier.approve()).outcome).toBe('rejected');
    const again = cashier.post(approval.command, { actionId: approval.actionId });
    expect(await again.done(), 'the same action gets its first answer').toEqual(APPLIED);
    await expectSilence(world, a);

    const writes = cashier.writes().slice(before);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      kind: 'lineChanged',
      payload: { before: { lineId, quantity: 1 }, after: { lineId, quantity: 0 } },
    });
    // The removed line stays on the register's bill, as the same line at zero.
    const breadLines = cashier.bill().lines.filter(({ sku }) => sku === ITEMS.bread.sku);
    expect(breadLines.map((line) => [line.lineId, line.quantity])).toEqual([[lineId, 0]]);
    expect(cashier.quantityOf(ITEMS.coffee)).toBe(2);
    expect(cashier.quantityOf(ITEMS.rice)).toBe(1);
    expect(cashier.quantityOf(ITEMS.tea)).toBe(1);
    expect(cashier.bill().totalPaise).toBe(104_000);
    expect(await caller.press('3')).toEqual([totalLine(104_000)]);
    expectUntouched(bystander, a);
  });
});

describe('[T10] a price review', () => {
  it('[T10] a price review offers no apply and takes no price, and closed with no change it leaves the bill as it was and is told as reviewed [EC-APPR-14]', async () => {
    const shop = await openShop();
    const { world, a, bystander } = shop;
    const { cashier } = a;
    const bill = cashier.bill();
    const writes = cashier.writes().length;
    const card = await send(world, a, BREAD_PRICE);
    expect(card).toMatchObject({
      kind: 'priceReview',
      unitPricePaise: 10_000,
      requestedQuantity: null,
      offerDiscountPaise: null,
    });
    expect(controls(card)).toEqual(REVIEW_ONLY);

    // Neither an approval nor a price sent with one does anything.
    expect((await cashier.approve(card)).outcome).toBe('rejected');
    const priced = { ...cashier.commands.applyRequest(card), actionId: 'a'.repeat(32) };
    cashier.sendRaw(JSON.stringify({ ...priced, unitPricePaise: 5_000 }));
    await world.settle();
    expect(cashier.framesOf('Error')).toHaveLength(1);
    expect(cashier.card()).toEqual(card);

    expect(await cashier.closeReview(card)).toEqual(APPLIED);
    await expectToldOnce(shop, BREAD_PRICE_REVIEWED);
    expect(cashier.card()).toMatchObject({
      status: 'REVIEWED_NO_CHANGE',
      origin: null,
      actions: [],
    });
    expect(cashier.bill()).toEqual(bill);
    expect(cashier.bill().totalPaise).toBe(114_000);
    expect(cashier.writes()).toHaveLength(writes);
    expectUntouched(bystander, a);
  });

  it('[T10] a total that changes through other items does not complete a price review: it stays open, unspoken, until the cashier closes it [EC-RACE-15]', async () => {
    const shop = await openShop();
    const { world, a, bystander } = shop;
    const { cashier } = a;
    const card = await send(world, a, BREAD_PRICE);

    expect(await cashier.scan(ITEMS.tea)).toEqual(APPLIED);
    expect(await cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
    expect(cashier.bill().totalPaise).toBe(106_000);
    await expectSilence(world, a);
    expect(cashier.card()).toEqual(card);

    expect(await cashier.closeReview(card)).toEqual(APPLIED);
    await expectToldOnce(shop, BREAD_PRICE_REVIEWED);
    expect(cashier.card().status).toBe('REVIEWED_NO_CHANGE');
    expect(cashier.bill().totalPaise).toBe(106_000);
    expectUntouched(bystander, a);
  });
});

describe('[T10] a discount review of the rice', () => {
  it('[T10] the approved rice offer takes forty rupees off the rice line once, and the outcome gives the new total [EC-APPR-15]', async () => {
    const { world, a, bystander } = await openShop();
    const { cashier } = a;
    const card = await send(world, a, RICE_DISCOUNT);
    expect(card).toMatchObject({ kind: 'discountReview', offerDiscountPaise: 4_000 });
    expect(controls(card)).toEqual(REVIEW_OR_APPLY);
    const before = cashier.writes().length;

    expect(await cashier.approve(card)).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, riceDiscountApplied(110_000));
    expect(cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND', actions: [] });

    expect((await cashier.approve(card)).outcome).toBe('rejected');
    expect((await cashier.applyRiceOffer()).outcome).toBe('rejected');
    await expectSilence(world, a);
    expect(cashier.writes().length - before).toBe(1);
    expect(cashier.line(ITEMS.rice).discountPaise).toBe(4_000);
    expect(cashier.bill().totalPaise).toBe(110_000);
    expectUntouched(bystander, a);
  });

  it('[T10] the rice offer applied by hand while its review is open is told as the discount the bill shows, and the card cannot add it again [EC-RACE-14]', async () => {
    const { world, a, bystander } = await openShop();
    const { cashier } = a;
    const card = await send(world, a, RICE_DISCOUNT);
    const before = cashier.writes().length;

    expect(await cashier.applyRiceOffer()).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, RICE_DISCOUNT_ALREADY);
    expect(cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'MANUAL', actions: [] });

    expect((await cashier.approve(card)).outcome).toBe('rejected');
    expect((await cashier.closeReview(card)).outcome).toBe('rejected');
    await expectSilence(world, a);
    expect(cashier.writes().length - before).toBe(1);
    expect(cashier.line(ITEMS.rice).discountPaise).toBe(4_000);
    expect(cashier.bill().totalPaise).toBe(110_000);
    expectUntouched(bystander, a);
  });

  it('[T10] a rice review closed with no change says that no discount was added, and none is on the bill (docs/FEATURES.md, section 7.4, REVIEWED_NO_CHANGE)', async () => {
    const shop = await openShop();
    const { world, a, bystander } = shop;
    const { cashier } = a;
    const bill = cashier.bill();
    const card = await send(world, a, RICE_DISCOUNT);

    expect(await cashier.closeReview(card)).toEqual(APPLIED);
    await expectToldOnce(shop, 'The cashier reviewed the rice offer. No discount was added.');
    expect(cashier.card()).toMatchObject({ status: 'REVIEWED_NO_CHANGE', actions: [] });
    expect(cashier.bill()).toEqual(bill);
    expect(cashier.line(ITEMS.rice).discountPaise).toBe(0);
    expectUntouched(bystander, a);
  });

  it('[T10] with the rice offer on the bill before the review, the card offers no apply, no second discount is given, and closing it says that none was added [EC-APPR-16]', async () => {
    const shop = await openShop();
    const { world, a, bystander } = shop;
    const { cashier } = a;
    expect(await cashier.applyRiceOffer()).toEqual(APPLIED);
    await expectSilence(world, a);
    const bill = cashier.bill();
    expect(bill.totalPaise).toBe(110_000);
    const writes = cashier.writes().length;

    const card = await send(world, a, RICE_DISCOUNT);
    expect(lineChange(card).offerDiscountPaise).toBeNull();
    expect(controls(card)).toEqual(REVIEW_ONLY);
    expect((await cashier.approve(card)).outcome).toBe('rejected');
    expect((await cashier.applyRiceOffer()).outcome).toBe('rejected');
    expect(cashier.card()).toEqual(card);

    expect(await cashier.closeReview(card)).toEqual(APPLIED);
    await expectToldOnce(shop, offerReviewed('rice'));
    expect(cashier.card().status).toBe('REVIEWED_NO_CHANGE');
    expect(cashier.bill()).toEqual(bill);
    expect(cashier.line(ITEMS.rice).discountPaise).toBe(4_000);
    expect(cashier.writes()).toHaveLength(writes);
    expectUntouched(bystander, a);
  });

  it('[T10] once the rice discount has changed, a review closed with no change is said again as the bill shows it, and no longer as "No discount was added." [EC-APPR-17]', async () => {
    const { world, a, bystander } = await openShop();
    const { cashier, caller } = a;
    const card = await send(world, a, RICE_DISCOUNT);

    // The caller cuts the outcome off, and the offer is applied by hand before it is said again.
    expect(await cashier.closeReview(card)).toEqual(APPLIED);
    expect(caller.heard()).toEqual([offerReviewed('rice')]);
    expect(await caller.interrupt()).toEqual([]);
    expect(await cashier.applyRiceOffer()).toEqual(APPLIED);
    await world.pass(world.config.timing.alertQuietMs);
    const observed =
      'The cashier reviewed the rice offer. The bill shows a discount of forty rupees on rice.';
    expect(caller.heard()).toEqual([observed]);
    expect(cashier.card().status).toBe('REVIEWED_NO_CHANGE');
    expect(cashier.line(ITEMS.rice).discountPaise).toBe(4_000);
    // Pressed over it: the new total is read right after it, and is what 7 says from then on.
    expect(await caller.press('7')).toEqual([observed]);
    caller.read();
    await expectSilence(world, a);
    expect(caller.read(), 'the new total, read by itself').toEqual([totalLine(110_000)]);
    const unchanged = caller.lines().filter((line) => line.includes('No discount was added.'));
    expect(unchanged, 'said once, before the change').toHaveLength(1);
    expectUntouched(bystander, a);
  });
});

describe('[T10] a decline, and how the outcomes differ', () => {
  it('[T10] a declined request is told as declined, with the quantity as it is, and the bill does not change [EC-APPR-12]', async () => {
    const shop = await openShop();
    const { world, a, bystander } = shop;
    const { cashier } = a;
    const bill = cashier.bill();
    const card = await send(world, a, ONE_COFFEE);

    expect(await cashier.decline(card)).toEqual(APPLIED);
    await expectToldOnce(shop, declined('instant coffee', TWO_PACKETS_SHOWN));
    expect(cashier.card()).toMatchObject({ status: 'DECLINED', origin: null, actions: [] });
    expect((await cashier.approve(card)).outcome).toBe('rejected');
    expect(cashier.bill()).toEqual(bill);
    expect(cashier.quantityOf(ITEMS.coffee)).toBe(2);
    expectUntouched(bystander, a);
  });

  it('[T10] the same request for the same item, declined, then reviewed, then approved, is told in three different sentences (docs/FEATURES.md, section 7.4, REVIEWED_NO_CHANGE) [EC-APPR-12, EC-APPR-15]', async () => {
    const shop = await openShop();
    const { world, a, bystander } = shop;
    const { cashier, caller } = a;
    const start = caller.lines().length;

    const first = await send(world, a, RICE_DISCOUNT);
    expect(await cashier.decline(first)).toEqual(APPLIED);
    const declinedLine = 'The cashier declined your request for rice. One bag is on the register.';
    await expectToldOnce(shop, declinedLine);

    const second = await send(world, a, RICE_DISCOUNT);
    expect(await cashier.closeReview(second)).toEqual(APPLIED);
    const reviewedLine = 'The cashier reviewed the rice offer. No discount was added.';
    await expectToldOnce(shop, reviewedLine);

    const third = await send(world, a, RICE_DISCOUNT);
    expect(await cashier.approve(third)).toEqual(APPLIED);
    const verifiedLine =
      'Your bill now shows a discount of forty rupees on rice. Your current total is one thousand one hundred rupees.';
    await expectOutcomeOnce(world, a, verifiedLine);

    expect(cashier.cards().map(({ status }) => status)).toEqual([
      'DECLINED',
      'REVIEWED_NO_CHANGE',
      'VERIFIED',
    ]);
    const sending = [
      RICE_DISCOUNT.readback,
      'Sending your request.',
      'Your request is on the cashier’s screen.',
    ];
    expect(caller.lines().slice(start)).toEqual([
      ...sending,
      declinedLine,
      ...sending,
      reviewedLine,
      ...sending,
      verifiedLine,
    ]);
    expectUntouched(bystander, a);
  });
});

describe('[T10] an item without an offer', () => {
  it('[T10] a discount review of the tea offers no apply, can be talked over and closed with no change, and no line claims a discount [EC-APPR-18]', async () => {
    const shop = await openShop();
    const { world, a, bystander } = shop;
    const { cashier, caller } = a;
    const bill = cashier.bill();
    const card = await send(world, a, TEA_DISCOUNT);
    expect(card).toMatchObject({ kind: 'discountReview', offerDiscountPaise: null });
    expect(controls(card)).toEqual(REVIEW_ONLY);
    expect((await cashier.approve(card)).outcome).toBe('rejected');

    expect(await cashier.discuss(card)).toEqual(APPLIED);
    await expectToldOnce(shop, DISCUSS_LINE);
    expect(controls(cashier.card())).not.toContain('ApplyRequest');
    expect(await cashier.closeReview()).toEqual(APPLIED);
    const reviewedLine =
      'The cashier reviewed your discount request for tea. No discount was added.';
    await expectToldOnce(shop, reviewedLine);
    expect(cashier.card().status).toBe('REVIEWED_NO_CHANGE');

    expect(cashier.bill()).toEqual(bill);
    // The one offer the store has is on the rice. The tea has none, and nothing is said of it.
    expect(await caller.press('5')).toEqual([
      'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
    ]);
    expect(caller.lines().filter((line) => /discount of|shows a discount/i.test(line))).toEqual([]);
    expectUntouched(bystander, a);
  });

  it('[T10] a discount review of the tea can be declined, and no discount is claimed [EC-APPR-18]', async () => {
    const shop = await openShop();
    const { world, a, bystander } = shop;
    const { cashier } = a;
    const bill = cashier.bill();
    const card = await send(world, a, TEA_DISCOUNT);
    expect(await cashier.decline(card)).toEqual(APPLIED);
    await expectToldOnce(shop, declined('tea', 'One box is on the register.'));
    expect(cashier.card().status).toBe('DECLINED');
    expect(cashier.bill()).toEqual(bill);
    expectUntouched(bystander, a);
  });
});

describe('[T10] requests that are not drafted', () => {
  it.each([
    { speech: 'on', paused: false },
    { speech: 'paused', paused: true },
  ])(
    '[T10] while a request is open, a change chosen with the keys is not drafted and the caller is told that 6 gives its status, speech $speech: no second card, and 3 still gives the total [EC-INT-21]',
    async ({ paused }) => {
      const { world, a, bystander } = await openShop();
      const { cashier, caller } = a;
      const bill = cashier.bill();
      const card = await send(world, a, ONE_COFFEE);
      if (paused) {
        expect(await caller.press('*')).toEqual([SPEECH_PAUSED]);
        await caller.hearOut();
      }
      for (const [key, line] of [
        ['#', menuOpened('Instant coffee, two packets')],
        ['2', menuItem('Rice, one bag')],
        ['1', menuActions('rice')],
        ['2', REQUEST_ALREADY_OPEN_FOR_KEY],
      ] as const) {
        expect(await caller.press(key), `the key ${key}`).toEqual([line]);
        await caller.hearOut();
      }
      await world.pass(world.config.timing.consentGuardMs);
      expect(await caller.press('1'), 'no draft waits for a 1').toEqual([NOTHING_HERE]);
      await expectSilence(world, a);
      expect(await caller.press('3')).toEqual([totalLine(114_000)]);
      await expectSilence(world, a);

      expect(cashier.framesOf('Card'), 'cards').toHaveLength(1);
      expect(cashier.cards()).toEqual([card]);
      expect(cashier.bill()).toEqual(bill);
      expectUntouched(bystander, a);
    },
  );

  it('[T10] while a request is open, a new change request in speech is not drafted and the caller is told that they can ask for its status, while a question is still answered [EC-INT-21]', async () => {
    const { world, a, bystander } = await openShop();
    const { cashier, caller } = a;
    const bill = cashier.bill();
    const card = await send(world, a, ONE_COFFEE);

    world.model.whenAsked(NO_BREAD.words, NO_BREAD.answer);
    expect(await caller.say(NO_BREAD.words)).toEqual([
      'A request is already open. You can ask for its status.',
    ]);
    await caller.hearReadbackOut();
    // With no draft waiting, a 1 is a key that does nothing here.
    expect(await caller.press('1')).toEqual([NOTHING_HERE]);
    await expectSilence(world, a);

    world.model.whenAsked('What is my total?', plainAnswer({ kind: 'query', field: 'total' }));
    expect(await caller.say('What is my total?')).toEqual([totalLine(114_000)]);
    await expectSilence(world, a);
    expect(await caller.press('6')).toEqual([ON_SCREEN, withdrawOffer('instant coffee')]);

    expect(cashier.cards()).toEqual([card]);
    expect(cashier.bill()).toEqual(bill);
    expectUntouched(bystander, a);
  });

  it('[T10] a request for filter coffee, which only the other lane has on its bill, is not drafted, and the caller is told that it is not on the bill [EC-INT-24]', async () => {
    const { world, a, bystander } = await openShop();
    const { cashier, caller } = a;
    const bill = cashier.bill();
    expect(bystander.party.cashier.quantityOf(ITEMS.filterCoffee)).toBe(2);

    // Only items of lane A's bill are offered to the model. Its worst answer is the other coffee.
    const words = 'Ask them to remove the filter coffee.';
    world.model.whenAsked(
      words,
      aboutItem('instant coffee', (ref) => ({ kind: 'removeDraft', ref })),
    );
    expect(await caller.say(words)).toEqual(['Filter coffee is not on the bill.']);
    await caller.hearReadbackOut();
    expect(await caller.press('1')).toEqual([NOTHING_HERE]);
    await expectSilence(world, a);

    expect(cashier.cards()).toEqual([]);
    expect(cashier.bill()).toEqual(bill);
    expectUntouched(bystander, a);
  });
});

describe('[T10] nothing claims payment', () => {
  it('[T10] the check that every test here ends with fails on a line that names payment, and on the warning of the welcome said later', async () => {
    const { world } = await openShop();
    const calls = world.callers().map((caller) => caller.lines());
    expectNoPaymentNamed(calls);
    for (const line of ['Your bill is paid.', 'Payment verified.', PAYMENT_WARNING]) {
      expect(() => {
        expectNoPaymentNamed(calls.map((lines) => [...lines, line]));
      }, line).toThrow(/lines that name payment/);
    }
  });
});
