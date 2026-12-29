import {
  CARD_STATUS,
  ITEMS,
  RICE_READBACK,
  expect,
  inWords,
  rupees,
  shownCode,
  test,
  type Checkout,
  type PhoneCall,
} from './checkout.js';
import {
  TOTALS,
  cardSent,
  expectBill,
  expectOutcomeOnce,
  link,
  press,
  requestOneCoffee,
  sendRequest,
  totalLine,
} from './steps.js';

/*
 * Two lanes at once (docs/FEATURES.md, F01; docs/TEST_PLAN.md, T01), each with a browser context
 * and a call of its own. Their steps are interleaved, and their changes differ, so that anything
 * of one lane that reached the other would show.
 */

const { coffee, rice } = ITEMS;
const CHECK_RICE = 'Ask them to check the rice discount.';
const HOW_MANY = 'How many coffees are on my bill?';

/** Every string and number in what the server sent the page, at any depth. */
function valuesReceived({ reg }: Checkout): ReadonlySet<unknown> {
  const values = new Set<unknown>();
  const collect = (value: unknown): void => {
    if (typeof value === 'object' && value !== null) Object.values(value).forEach(collect);
    else values.add(value);
  };
  for (const text of reg.frames.receivedTexts()) collect(JSON.parse(text));
  return values;
}

/** The ID of the offer this page was sent when its caller confirmed the lane. */
function offerSent({ reg }: Checkout): string {
  const [offer, ...more] = reg.frames.eventsOf('PairingOffer');
  if (offer === undefined || more.length > 0) throw new Error('The page was not sent one offer.');
  return offer.offerId;
}

/** This page shows its own lane's code and nowhere the other lane's. */
async function expectOwnCodeOnly({ reg }: Checkout, own: string, other: string): Promise<void> {
  const page = reg.page.locator('body');
  await expect(page).toContainText(shownCode(own));
  await expect(page).not.toContainText(shownCode(other));
}

interface Side {
  readonly checkout: Checkout;
  readonly call: PhoneCall;
  readonly code: string;
  readonly offerId: string;
  readonly requestId: string;
  /** The total only this lane reaches, in paise. */
  readonly total: number;
}

/** What only this side's page may be sent. */
function valuesOf({ checkout, code, offerId, requestId, total }: Side): unknown[] {
  return [checkout.lane, code, offerId, requestId, total];
}

/**
 * Nothing of `other` is in what this side's page was sent, what it shows or what its call said. The
 * page shows no code once its call is linked, so here the frames alone are searched for one;
 * `expectOwnCodeOnly` looks at the pages while both show a code.
 */
async function expectNothingOf(other: Side, side: Side): Promise<void> {
  const only = valuesOf(other);
  const own = valuesOf(side);
  const received = valuesReceived(side.checkout);
  expect(
    own.filter((value) => !received.has(value)),
    'its own values arrived',
  ).toEqual([]);
  expect(
    only.filter((value) => received.has(value)),
    'values of the other lane',
  ).toEqual([]);

  const page = side.checkout.reg.page.locator('body');
  await expect(page).toContainText(side.checkout.lane);
  await expect(page).toContainText(rupees(side.total));
  for (const text of [other.checkout.lane, rupees(other.total)]) {
    await expect(page).not.toContainText(text);
  }

  const said = side.call.lines().join('\n');
  expect(said).toContain(side.checkout.lane);
  expect(said).toContain(totalLine(side.total));
  for (const text of [other.checkout.lane, inWords(other.total)]) expect(said).not.toContain(text);
}

test('[T01] two lanes with a browser and a call each work at the same time: each reaches its own total, and no card, code, amount or caller of one appears in the other', async ({
  shop,
}) => {
  const a = await shop.openCheckout();
  const b = await shop.openCheckout();
  expect(a.lane).not.toBe(b.lane);

  // Both lanes show a code at the same time, each its own.
  const codeA = await a.reg.issueCode();
  await expect(b.reg.section('Pairing')).toContainText('No code has been issued for this lane.');
  const codeB = await b.reg.issueCode();
  expect(codeA).not.toBe(codeB);
  await expectOwnCodeOnly(a, codeA, codeB);
  await expectOwnCodeOnly(b, codeB, codeA);

  // The first caller is linked; the second lane still waits for its own.
  const first = await link(shop, a, '+14155550107', codeA);
  await expectOwnCodeOnly(b, codeB, codeA);
  expect(b.reg.frames.eventsOf('PairingOffer')).toEqual([]);
  const second = await link(shop, b, '+14155550108', codeB);
  expect(first.heard()).toEqual([]);

  // Both cards are open at once, each on its own page.
  const coffeeCard = await requestOneCoffee(shop, a, first);
  await expect(b.reg.cards()).toHaveCount(0);
  shop.whenAsked(CHECK_RICE, {
    item: 'rice',
    intent: (ref) => ({ kind: 'reviewDraft', ref, subject: 'discount' }),
  });
  expect(await second.say(CHECK_RICE)).toEqual([RICE_READBACK]);
  const riceCard = await sendRequest(shop, b, second, rice, RICE_READBACK);
  await expect(a.reg.cards()).toHaveCount(1);
  await expect(a.reg.card(rice)).toHaveCount(0);
  await expect(b.reg.card(coffee)).toHaveCount(0);

  // The second lane's change lands first and leaves the first lane as it was.
  await press(b, riceCard, `Apply ${rupees(rice.offerDiscountPaise ?? 0)} Rice discount`);
  await expect(b.reg.cardStatus(riceCard)).toHaveText(CARD_STATUS.verified);
  await expectOutcomeOnce(
    shop,
    second,
    `Your bill now shows a discount of ${inWords(rice.offerDiscountPaise ?? 0)} on rice. ${totalLine(TOTALS.riceOffer)}`,
  );
  expect(first.heard()).toEqual([]);
  await expect(a.reg.cardStatus(coffeeCard)).toHaveText(CARD_STATUS.delivered);
  await expectBill(shop, a, coffee, 2, TOTALS.sample);

  await press(a, coffeeCard, 'Change to 1');
  await expect(a.reg.cardStatus(coffeeCard)).toHaveText(CARD_STATUS.verified);
  await expectOutcomeOnce(
    shop,
    first,
    `Your bill now shows one packet. ${totalLine(TOTALS.coffeeOne)}`,
  );
  expect(second.heard()).toEqual([]);

  // Each lane has its own sums, and each caller is answered from their own bill.
  await expectBill(shop, a, coffee, 1, TOTALS.coffeeOne);
  await expectBill(shop, b, coffee, 2, TOTALS.riceOffer);
  shop.whenAsked(HOW_MANY, {
    item: 'instant coffee',
    intent: (ref) => ({ kind: 'query', field: 'quantity', ref }),
  });
  expect(await first.say(HOW_MANY)).toEqual(['Instant coffee. One packet is on the register.']);
  expect(await second.say(HOW_MANY)).toEqual(['Instant coffee. Two packets are on the register.']);
  expect(await first.press('3')).toEqual([totalLine(TOTALS.coffeeOne)]);
  expect(await second.press('3')).toEqual([totalLine(TOTALS.riceOffer)]);

  const sideA: Side = {
    checkout: a,
    call: first,
    code: codeA,
    offerId: offerSent(a),
    requestId: cardSent(a, coffee).requestId,
    total: TOTALS.coffeeOne,
  };
  const sideB: Side = {
    checkout: b,
    call: second,
    code: codeB,
    offerId: offerSent(b),
    requestId: cardSent(b, rice).requestId,
    total: TOTALS.riceOffer,
  };
  await expectNothingOf(sideB, sideA);
  await expectNothingOf(sideA, sideB);
});
