import { isPlainTopic, type RequestCard } from '@hear-my-cart/contracts';
import type { Locator } from '@playwright/test';

import {
  CARD_STATUS,
  CODE_PROMPT,
  COFFEE_READBACK,
  CONNECTED,
  ITEMS,
  ON_SCREEN,
  PAIRING_TEXT,
  SAMPLE_READ,
  SAMPLE_TOTAL_PAISE,
  SENDING,
  TOO_EARLY,
  WAITING_FOR_CASHIER,
  WELCOME,
  expect,
  inWords,
  laneReadback,
  rupees,
  type Checkout,
  type DemoItem,
  type PhoneCall,
  type Shop,
} from './checkout.js';

/*
 * The steps the staffed tests share (docs/FEATURES.md, section 3.1), each checked exactly on both
 * sides as it is taken: what the page shows, and every line the call says.
 */

/** The totals the tests expect, in paise (docs/DEMO_PLAN.md, section 3). */
export const TOTALS = Object.freeze({
  sample: 114_000,
  /** One coffee fewer. */
  coffeeOne: 90_000,
  /** One coffee fewer, then the rice offer. */
  coffeeOneRiceOffer: 86_000,
  /** One coffee fewer, then no bread. */
  coffeeOneNoBread: 80_000,
  /** The rice offer alone. */
  riceOffer: 110_000,
});

const { coffee, rice, bread } = ITEMS;
const MAKE_COFFEE_ONE = 'Ask them to make the instant coffee one.';
const offer = rice.offerDiscountPaise ?? 0;

/** A silence after a line that followed a request: the request is read again by the end of it. */
const SILENCE_MS = 5_000;

/** The totals above, against the sample data they follow from. */
const FROM_SAMPLE_DATA: Readonly<Record<keyof typeof TOTALS, number>> = {
  sample: SAMPLE_TOTAL_PAISE,
  coffeeOne: SAMPLE_TOTAL_PAISE - coffee.unitPricePaise,
  coffeeOneRiceOffer: SAMPLE_TOTAL_PAISE - coffee.unitPricePaise - offer,
  coffeeOneNoBread: SAMPLE_TOTAL_PAISE - coffee.unitPricePaise - bread.unitPricePaise,
  riceOffer: SAMPLE_TOTAL_PAISE - offer,
};

/** "Your current total is nine hundred rupees." */
export function totalLine(paise: number): string {
  return `Your current total is ${inWords(paise)}.`;
}

/** The page and the register's services agree on the bill: this item's quantity and the total. */
export async function expectBill(
  shop: Shop,
  { reg, lane }: Checkout,
  item: DemoItem,
  quantity: number,
  totalPaise: number,
): Promise<void> {
  if (quantity === 0) await expect(reg.basketRow(item)).toHaveCount(0);
  else await expect(reg.lineQuantity(item)).toHaveText(String(quantity));
  await expect(reg.runningTotal()).toHaveText(`Running total: ${rupees(totalPaise)}`);
  const bill = shop.bill(lane);
  const held = bill.lines
    .filter((line) => line.sku === item.sku && line.variant === item.variant)
    .reduce((sum, line) => sum + line.quantity, 0);
  expect({ quantity: held, totalPaise: bill.totalPaise }).toEqual({ quantity, totalPaise });
}

/** The cashier issues a code, and a caller links to the lane with it. */
export async function pair(shop: Shop, checkout: Checkout, number: string): Promise<PhoneCall> {
  return link(shop, checkout, number, await checkout.reg.issueCode());
}

/**
 * The caller types the code the page shows and confirms the lane, and the cashier accepts in the
 * page. Until both have confirmed, the call says the pairing lines and nothing else, so no
 * product and no amount; a question about the bill between the two confirmations is not answered.
 * After the link the call reads the sample bill by itself, which the caller hears to its end.
 */
export async function link(
  shop: Shop,
  checkout: Checkout,
  number: string,
  code: string,
): Promise<PhoneCall> {
  const { reg, lane } = checkout;
  expect(TOTALS, 'the totals follow from the sample data').toEqual(FROM_SAMPLE_DATA);

  const call = await shop.dial(number);
  expect(call.heard()).toEqual([WELCOME]);
  expect(await call.press('2')).toEqual([CODE_PROMPT]);
  expect(await call.press(code)).toEqual([laneReadback(lane)]);
  expect(await call.press('1')).toEqual([WAITING_FOR_CASHIER]);
  // No script answers this question, so it would also fail the test if it reached the model.
  expect(await call.say('What is my total?')).toEqual([WAITING_FOR_CASHIER]);

  const pairing = reg.section('Pairing');
  await expect(pairing.getByText(PAIRING_TEXT.confirmed, { exact: true })).toBeVisible();
  await pairing.getByRole('button', { name: 'Accept caller', exact: true }).click();
  await expect(pairing.getByText(PAIRING_TEXT.linked, { exact: true })).toBeVisible();
  await shop.settle();
  expect(call.heard()).toEqual([CONNECTED]);
  await hearUntilSilent(shop, call);
  expect(call.read(), 'the bill, read by itself').toEqual(SAMPLE_READ);
  expect(call.heard(), 'nothing else is said by itself after the link').toEqual([]);
  return call;
}

/** More turns than any reading here takes. */
const MOST_TURNS = 20;

/**
 * The caller hears out what is playing and what the call says by itself after it, until no line has
 * come for as long as one can be held back: an alert, or the total after the last change.
 */
async function hearUntilSilent(shop: Shop, call: PhoneCall): Promise<void> {
  const { coalesceMs, alertQuietMs, billTotalPauseMs } = shop.app.config.timing;
  for (let turn = 0; turn < MOST_TURNS; turn += 1) {
    await call.hearOut();
    if (call.playing()) continue;
    await shop.pass(Math.max(coalesceMs + alertQuietMs, billTotalPauseMs));
    if (!call.playing()) return;
  }
  throw new Error('The call does not stop talking.');
}

/** The caller presses a key of the keypad menu and hears this line, to its end. */
export async function menuKey(call: PhoneCall, key: string, line: string): Promise<void> {
  expect(await call.press(key)).toEqual([line]);
  await call.hearOut();
  expect(call.heard()).toEqual([]);
}

/** The last state of a card the page was sent, by item name. */
export function cardSent({ reg }: Checkout, item: DemoItem): RequestCard {
  const cards = reg.frames
    .events()
    .flatMap((event) => (event.type === 'Card' || event.type === 'CardUpdate' ? [event.card] : []))
    .filter((card) => !isPlainTopic(card) && card.itemName === item.name);
  const last = cards.at(-1);
  if (last === undefined) throw new Error(`The page was sent no card for ${item.label}.`);
  return last;
}

/**
 * The caller has just been read a request back, in these words. A 1 before the end of the readback
 * sends nothing, and the call says so. Nobody answers after that line, so the request is read again,
 * once. One fresh 1 after that has finished sends the request, as `confirmRequest` checks.
 */
export async function sendRequest(
  shop: Shop,
  checkout: Checkout,
  call: PhoneCall,
  item: DemoItem,
  readback: string,
): Promise<Locator> {
  const { reg, lane } = checkout;
  const before = await reg.cards().count();
  const { revision } = shop.bill(lane);

  // The early 1 is answered once the readback has played, and that 1 does not count later.
  expect(await call.press('1'), 'a 1 before the end of the readback').toEqual([]);
  await call.hearOut();
  expect(call.heard()).toEqual([TOO_EARLY]);
  await call.hearOut();
  await shop.pass(SILENCE_MS);
  expect(call.heard(), 'nobody answers after that line: the request again').toEqual([readback]);
  await call.hearReadbackOut();
  expect(call.heard(), 'nothing after the request').toEqual([]);
  await expect(reg.cards()).toHaveCount(before);
  expect(shop.app.services.requests.openCards(lane)).toEqual([]);
  expect(shop.bill(lane).revision, 'an early 1 changes nothing on the bill').toBe(revision);

  return confirmRequest(shop, checkout, call, item, () => call.press('1'));
}

/**
 * The caller confirms a request that has been read out to its end, with this answer: one card is
 * sent, which the page shows with the bill unchanged. The call says that the card is on the screen
 * only once the page's receipt has been processed. The new card is the only one: a closed one that
 * was there becomes one more earlier request.
 *
 * The receipt is held on the server's clock until the caller has heard "Sending your request.": the
 * page answers in its own time, and the call rightly drops that line once the card is on the screen.
 * journey.spec.ts has a request with no hold, whose receipt is taken as the page sends it.
 */
export async function confirmRequest(
  shop: Shop,
  checkout: Checkout,
  call: PhoneCall,
  item: DemoItem,
  answer: () => Promise<string[]>,
): Promise<Locator> {
  const { reg, lane } = checkout;
  const { faults } = shop.app.services;
  if (faults === null) throw new Error('The register has no fault switch.');
  expect(shop.app.services.requests.openCards(lane), 'no other request is open').toEqual([]);
  const closed = await reg.cards().count();
  const earlier = await reg.earlierRequests().count();
  const { revision } = shop.bill(lane);
  faults.setReceiptFault(lane, { kind: 'delay', delayMs: 1 });

  const since = reg.frames.mark();
  expect(await answer()).toEqual([SENDING]);
  const card = reg.card(item);
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.queued);
  await reg.frames.waitForCommand('CardRendered', () => true, { since });
  await shop.settle();
  expect(call.heard(), 'nothing is on the screen before the receipt').toEqual([]);

  await shop.pass(1);
  expect(call.heard()).toEqual([ON_SCREEN]);
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.delivered);
  await expect(reg.cards()).toHaveCount(1);
  await expect(reg.earlierRequests()).toHaveCount(earlier + closed);
  expect(reg.frames.eventsOf('Card', since), 'the page was sent one card').toHaveLength(1);
  expect(shop.bill(lane).revision, 'a request changes nothing on the bill').toBe(revision);
  await call.hearOut();
  return card;
}

/**
 * The caller asks by speech for one coffee instead of two, and the request is read back. Words that
 * say "it" need an item the caller has just asked about.
 */
export async function askForOneCoffee(
  shop: Shop,
  call: PhoneCall,
  words: string = MAKE_COFFEE_ONE,
): Promise<void> {
  shop.whenAsked(words, {
    item: 'instant coffee',
    intent: (ref) => ({ kind: 'quantityDraft', ref, absoluteQuantity: 1 }),
  });
  expect(await call.say(words)).toEqual([COFFEE_READBACK]);
}

/** The caller asks for one coffee as above and sends the request: one card reaches the page. */
export async function requestOneCoffee(
  shop: Shop,
  checkout: Checkout,
  call: PhoneCall,
  words?: string,
): Promise<Locator> {
  await askForOneCoffee(shop, call, words);
  const card = await sendRequest(shop, checkout, call, coffee, COFFEE_READBACK);
  await expect(checkout.reg.cardRequest(card)).toHaveText('Change the quantity from 2 to 1');
  return card;
}

/** The cashier presses a control of the card. */
export async function press(checkout: Checkout, card: Locator, label: string): Promise<void> {
  await checkout.reg.cardButton(card, label).click();
}

/**
 * The call says the outcome once: nothing until the coalescing window of the change has passed, then
 * this line alone, and nothing more after it has played. What the call then reads of the bill by
 * itself is `thenRead`: nothing after an outcome that gives the new total, and else that total.
 */
export async function expectOutcomeOnce(
  shop: Shop,
  call: PhoneCall,
  line: string,
  thenRead: readonly string[] = [],
): Promise<void> {
  const { coalesceMs } = shop.app.config.timing;
  await shop.settle();
  expect(call.heard()).toEqual([]);
  await shop.pass(coalesceMs);
  expect(call.heard()).toEqual([line]);
  expect(call.read(), 'nothing is read before the outcome').toEqual([]);
  await hearUntilSilent(shop, call);
  expect(call.heard()).toEqual([]);
  expect(call.read(), 'what is read after the outcome').toEqual(thenRead);
  expect(call.lines().filter((said) => said === line)).toHaveLength(1);
}
