import {
  ALREADY_ONE,
  APPROVED_WAITING,
  CARD_STATUS,
  ITEMS,
  expect,
  test,
  type Checkout,
  type PhoneCall,
  type Shop,
} from './checkout.js';
import {
  TOTALS,
  cardSent,
  expectBill,
  expectOutcomeOnce,
  pair,
  press,
  requestOneCoffee,
  totalLine,
} from './steps.js';

/*
 * What can go wrong between a card and the bill, with the cashier in the browser and the caller on
 * the phone (docs/FEATURES.md, F06 and F07; docs/TEST_PLAN.md, T08 and T09): the cashier corrects
 * the line by hand, presses the approving control twice, or approves while the register is slow.
 */

const { coffee } = ITEMS;
const ONE_PACKET = `Your bill now shows one packet. ${totalLine(TOTALS.coffeeOne)}`;

/** Longer than the notice of a slow register and its playing time, and shorter than the give-up. */
const SLOW_COMMIT_MS = 8_000;
const APPROVED_NOTICE_MS = 2_000;

interface OpenCard {
  readonly checkout: Checkout;
  readonly call: PhoneCall;
  readonly card: Awaited<ReturnType<typeof requestOneCoffee>>;
}

/** A linked caller whose request for one coffee is an open card on the page. */
async function openCoffeeCard(shop: Shop, number: string): Promise<OpenCard> {
  const checkout = await shop.openCheckout();
  const call = await pair(shop, checkout, number);
  const card = await requestOneCoffee(shop, checkout, call);
  return { checkout, call, card };
}

/** An approval of this card, as the page's own control sends it. */
function approvalOf(checkout: Checkout) {
  const { generation, requestId, requestVersion } = cardSent(checkout, coffee);
  return { type: 'ApplyRequest', generation, requestId, requestVersion } as const;
}

test('[T09] the cashier sets coffee to one by hand while the card is open: the caller hears that the bill already shows one, the card can no longer be applied, and coffee stays at one', async ({
  shop,
}) => {
  const { checkout, call, card } = await openCoffeeCard(shop, '+14155550103');
  const { reg, lane } = checkout;
  // The approval a cashier could have pressed a moment before the line changed.
  const approval = approvalOf(checkout);
  const { revision } = shop.bill(lane);

  await reg.setLineQuantity(coffee, 1);
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.verifiedByHand);
  await expectBill(shop, checkout, coffee, 1, TOTALS.coffeeOne);
  expect(shop.bill(lane).revision).toBe(revision + 1);
  // The outcome of a change made by hand gives no total, so the call reads the new one by itself.
  await expectOutcomeOnce(shop, call, ALREADY_ONE, [totalLine(TOTALS.coffeeOne)]);

  // No control of the card is left, and an approval already on its way changes nothing.
  await expect(card.getByRole('button', { disabled: false })).toHaveCount(0);
  const late = await reg.send(approval);
  expect(await reg.frames.ackOf(late)).toMatchObject({ outcome: 'rejected' });
  await shop.settle();
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.verifiedByHand);
  await expectBill(shop, checkout, coffee, 1, TOTALS.coffeeOne);
  expect(shop.bill(lane).revision, 'the bill changed once, by hand').toBe(revision + 1);
  expect(reg.frames.commandsOf('ApplyRequest')).toHaveLength(1);
  expect(await call.press('3')).toEqual([totalLine(TOTALS.coffeeOne)]);
});

/**
 * The outcomes of every approval the page sent. The answer is `applied` exactly when the approval
 * gave the register its one command (docs/TRD.md, sections 6.2 and 6.3); any other is refused.
 */
async function approvalOutcomes({ reg }: Checkout): Promise<string[]> {
  const sent = reg.frames.commandsOf('ApplyRequest');
  const results = await Promise.all(sent.map(({ actionId }) => reg.frames.ackOf(actionId)));
  return results.map(({ outcome }) => outcome);
}

test('[T09] a double click on Change to 1 gives the register one command and changes the bill once: coffee is one, not zero, and the outcome is heard once', async ({
  shop,
}) => {
  const { checkout, call, card } = await openCoffeeCard(shop, '+14155550104');
  const { reg, lane } = checkout;
  const { revision } = shop.bill(lane);

  await reg.cardButton(card, 'Change to 1').dblclick();
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.verified);
  await shop.settle();
  const [first, ...rest] = await approvalOutcomes(checkout);
  expect(first).toBe('applied');
  expect(rest.filter((outcome) => outcome !== 'rejected')).toEqual([]);
  await expectBill(shop, checkout, coffee, 1, TOTALS.coffeeOne);
  expect(shop.bill(lane).revision).toBe(revision + 1);
  await expectOutcomeOnce(shop, call, ONE_PACKET);
});

test('[T09] two clicks in one turn of the page, and an approval delivered again, still change the bill once', async ({
  shop,
}) => {
  const { checkout, call, card } = await openCoffeeCard(shop, '+14155550105');
  const { reg, lane } = checkout;
  const { revision } = shop.bill(lane);

  // Both clicks land before the page can draw anything: closer together than a person can press.
  await reg.cardButton(card, 'Change to 1').evaluate((button: HTMLElement) => {
    button.click();
    button.click();
  });
  const first = await reg.frames.waitForCommand('ApplyRequest');
  await shop.settle();
  expect(await approvalOutcomes(checkout), 'both clicks were sent').toEqual([
    'applied',
    'rejected',
  ]);
  await reg.sendRaw(JSON.stringify(first));
  await expect.poll(() => reg.frames.acksOf(first.actionId).length).toBe(2);
  const again = await reg.send(approvalOf(checkout));
  expect(await reg.frames.ackOf(again)).toMatchObject({ outcome: 'rejected' });

  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.verified);
  await expectBill(shop, checkout, coffee, 1, TOTALS.coffeeOne);
  expect(shop.bill(lane).revision).toBe(revision + 1);
  await expectOutcomeOnce(shop, call, ONE_PACKET);
});

test('[T08] while the register holds an approved change the caller hears only that the call is waiting for it, and the outcome once the change is on the bill', async ({
  shop,
}) => {
  const { checkout, call, card } = await openCoffeeCard(shop, '+14155550106');
  const { reg, lane } = checkout;
  const { scheduler, services } = shop.app;
  services.faults?.setCommitFault(lane, { kind: 'delay', delayMs: SLOW_COMMIT_MS });

  const approvedAt = scheduler.now();
  await press(checkout, card, 'Change to 1');
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.approved);
  await shop.passUntil(approvedAt + APPROVED_NOTICE_MS - 1);
  expect(call.heard()).toEqual([]);
  await shop.passUntil(approvedAt + APPROVED_NOTICE_MS);
  expect(call.heard()).toEqual([APPROVED_WAITING]);
  await call.hearOut();

  await shop.passUntil(approvedAt + SLOW_COMMIT_MS - 1);
  expect(call.heard(), 'nothing more while the change is pending').toEqual([]);
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.approved);
  await expectBill(shop, checkout, coffee, 2, TOTALS.sample);

  await shop.passUntil(approvedAt + SLOW_COMMIT_MS);
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.verified);
  await expectBill(shop, checkout, coffee, 1, TOTALS.coffeeOne);
  await expectOutcomeOnce(shop, call, ONE_PACKET);
});
