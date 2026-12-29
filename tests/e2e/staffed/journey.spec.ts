import { WINDOW_AT_LEAST_MS } from '../../../apps/server/src/voice/session/call/certainly-after.js';
import {
  BREAD_READBACK,
  CARD_STATUS,
  ITEMS,
  NOTHING_HERE,
  ON_SCREEN,
  RICE_READBACK,
  SENDING,
  expect,
  inWords,
  menuActions,
  menuItem,
  menuOpened,
  rupees,
  test,
  type Checkout,
  type PhoneCall,
  type Shop,
} from './checkout.js';
import {
  TOTALS,
  askForOneCoffee,
  confirmRequest,
  expectBill,
  expectOutcomeOnce,
  menuKey,
  pair,
  press,
  requestOneCoffee,
  sendRequest,
  totalLine,
} from './steps.js';

/*
 * The staffed journey (docs/FEATURES.md, section 3.1; docs/DEMO_PLAN.md, section 3), from the
 * cashier's page and from the phone at once: pairing, the total, a correction by speech, and a
 * second request from the keypad menu. The bill goes from 1,140 to 900 rupees with the coffee, then
 * to 860 with the rice offer or to 800 without the bread.
 */

const { coffee, rice, bread } = ITEMS;
const HOW_MANY = 'How many coffees?';
const MAKE_IT_ONE = 'Ask them to make it one.';

/** A commit this slow shows the time between the approval and the register's confirmation. */
const COMMIT_MS = 1_000;

/** Time in which a late answer to a second yes, or a second card, would show. */
const AFTER_SECOND_YES_MS = 5_000;

/** The caller asks for one coffee by speech; the cashier's approval brings the bill to 900. */
async function coffeeToOne(shop: Shop, checkout: Checkout, call: PhoneCall): Promise<void> {
  const { reg, lane } = checkout;
  shop.whenAsked(HOW_MANY, {
    item: 'instant coffee',
    intent: (ref) => ({ kind: 'query', field: 'quantity', ref }),
  });
  expect(await call.say(HOW_MANY)).toEqual(['Instant coffee. Two packets are on the register.']);
  await call.hearOut();
  const card = await requestOneCoffee(shop, checkout, call, MAKE_IT_ONE);
  await expectBill(shop, checkout, coffee, 2, TOTALS.sample);

  // Another 1 sends nothing more: in the conversation it is a key with no action.
  expect(await call.press('1')).toEqual([NOTHING_HERE]);
  await call.hearOut();
  await expect(reg.cards()).toHaveCount(1);

  // Approved, and the register has not confirmed yet: the bill and the call stay as they are.
  shop.app.services.faults?.setCommitFault(lane, { kind: 'delay', delayMs: COMMIT_MS });
  await press(checkout, card, 'Change to 1');
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.approved);
  await shop.settle();
  expect(call.heard()).toEqual([]);
  await shop.pass(COMMIT_MS - 1);
  expect(call.heard(), 'no success while the change is pending').toEqual([]);
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.approved);
  await expectBill(shop, checkout, coffee, 2, TOTALS.sample);

  // The register confirms.
  await shop.pass(1);
  shop.app.services.faults?.setCommitFault(lane, { kind: 'none' });
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.verified);
  await expectBill(shop, checkout, coffee, 1, TOTALS.coffeeOne);
  await expectOutcomeOnce(
    shop,
    call,
    `Your bill now shows one packet. ${totalLine(TOTALS.coffeeOne)}`,
  );
  expect(await call.press('3')).toEqual([totalLine(TOTALS.coffeeOne)]);
  await call.hearOut();
}

test('[T01] [T06] [T08] [T10] a cashier in the browser and a caller on the phone pair, correct the coffee and add the rice offer: 1,140 to 900 to 860 rupees, one card for each fresh 1 and no success before the register shows it', async ({
  shop,
}) => {
  const checkout = await shop.openCheckout();
  const { reg } = checkout;
  await expectBill(shop, checkout, coffee, 2, TOTALS.sample);
  const call = await pair(shop, checkout, '+14155550101');

  expect(await call.press('3')).toEqual([totalLine(TOTALS.sample)]);
  await call.hearOut();
  await coffeeToOne(shop, checkout, call);

  // The rice offer, from the keypad menu.
  await menuKey(call, '#', menuOpened('Instant coffee, one packet'));
  await menuKey(call, '2', menuItem('Rice, one bag'));
  await menuKey(call, '1', menuActions('rice'));
  expect(await call.press('4')).toEqual([RICE_READBACK]);
  const card = await sendRequest(shop, checkout, call, rice, RICE_READBACK);
  await expectBill(shop, checkout, rice, 1, TOTALS.coffeeOne);
  await press(checkout, card, `Apply ${rupees(rice.offerDiscountPaise ?? 0)} Rice discount`);
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.verified);
  await expectBill(shop, checkout, rice, 1, TOTALS.coffeeOneRiceOffer);
  await expectOutcomeOnce(
    shop,
    call,
    `Your bill now shows a discount of ${inWords(rice.offerDiscountPaise ?? 0)} on rice. ${totalLine(TOTALS.coffeeOneRiceOffer)}`,
  );
  expect(await call.press('3')).toEqual([totalLine(TOTALS.coffeeOneRiceOffer)]);
});

test('[T06] [T07] a request with nothing held back: the page reports its card in its own time, the caller hears once that the request is being sent, once that it is on the screen and nothing else, and then the outcome once', async ({
  shop,
}) => {
  const checkout = await shop.openCheckout();
  const { reg, lane } = checkout;
  const call = await pair(shop, checkout, '+14155550109');
  await askForOneCoffee(shop, call);
  await call.hearReadbackOut();
  expect(call.heard()).toEqual([]);

  call.call.press('1');
  await shop.runUntil(() => call.lines().includes(ON_SCREEN), 'the line that the card is shown');
  await shop.settle();
  expect(shop.app.services.faults?.receiptFault(lane)).toEqual({ kind: 'none' });
  // Both lines and no other, in this order: the first is said only of a request still being sent,
  // the second only of one on the screen, and a request never goes back.
  expect(call.heard()).toEqual([SENDING, ON_SCREEN]);
  const card = reg.card(coffee);
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.delivered);
  await expect(reg.cards()).toHaveCount(1);
  expect(reg.frames.eventsOf('Card')).toHaveLength(1);
  await expectBill(shop, checkout, coffee, 2, TOTALS.sample);
  await call.hearOut();

  await press(checkout, card, 'Change to 1');
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.verified);
  await expectBill(shop, checkout, coffee, 1, TOTALS.coffeeOne);
  await expectOutcomeOnce(
    shop,
    call,
    `Your bill now shows one packet. ${totalLine(TOTALS.coffeeOne)}`,
  );
});

test('[T06] a spoken yes that begins after the readback and its guard window puts one card on the page and changes nothing on the bill, and a second yes adds no card and gets no answer', async ({
  shop,
}) => {
  const checkout = await shop.openCheckout();
  const { reg, lane } = checkout;
  const call = await pair(shop, checkout, '+14155550110');
  const { revision } = shop.bill(lane);
  await askForOneCoffee(shop, call);
  await call.hearReadbackOut();
  await shop.pass(WINDOW_AT_LEAST_MS);
  expect(call.heard()).toEqual([]);
  await expect(reg.cards()).toHaveCount(0);

  const card = await confirmRequest(shop, checkout, call, coffee, () => call.speak('Yes.'));
  await expect(reg.cardRequest(card)).toHaveText('Change the quantity from 2 to 1');
  await expectBill(shop, checkout, coffee, 2, TOTALS.sample);

  // No script answers these words, so a second yes put to the model would fail the test as well.
  expect(await call.speak('Yes.'), 'a second yes').toEqual([]);
  await shop.pass(AFTER_SECOND_YES_MS);
  expect(call.heard(), 'nothing more by itself').toEqual([]);
  await expect(reg.cards()).toHaveCount(1);
  expect(reg.frames.eventsOf('Card'), 'the page was sent one card').toHaveLength(1);
  expect(shop.app.services.requests.openCards(lane)).toHaveLength(1);
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.delivered);
  await expectBill(shop, checkout, coffee, 2, TOTALS.sample);
  expect(shop.bill(lane).revision, 'speech changes nothing on the bill').toBe(revision);
});

test('[T06] [T08] [T10] after the coffee, the caller has the bread removed the same way: 900 to 800 rupees, the price of one loaf, and the line leaves the bill once', async ({
  shop,
}) => {
  const checkout = await shop.openCheckout();
  const { reg } = checkout;
  const call = await pair(shop, checkout, '+14155550102');
  await coffeeToOne(shop, checkout, call);

  await menuKey(call, '#', menuOpened('Instant coffee, one packet'));
  await menuKey(call, '2', menuItem('Rice, one bag'));
  await menuKey(call, '2', menuItem('Bread, one loaf'));
  await menuKey(call, '1', menuActions('bread'));
  expect(await call.press('2')).toEqual([BREAD_READBACK]);
  const card = await sendRequest(shop, checkout, call, bread, BREAD_READBACK);
  await expect(reg.cardRequest(card)).toHaveText('Remove the item: quantity from 1 to 0');
  await expectBill(shop, checkout, bread, 1, TOTALS.coffeeOne);

  await press(checkout, card, 'Remove Bread');
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.verified);
  await expectBill(shop, checkout, bread, 0, TOTALS.coffeeOneNoBread);
  await expectOutcomeOnce(
    shop,
    call,
    `Bread is no longer on your bill. ${totalLine(TOTALS.coffeeOneNoBread)}`,
  );
  expect(await call.press('3')).toEqual([totalLine(TOTALS.coffeeOneNoBread)]);
});
