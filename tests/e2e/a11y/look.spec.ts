import { DEMO_LANES_PATH, type LaneLabel } from '@hear-my-cart/contracts';
import type { Locator } from '@playwright/test';

import {
  CATALOG,
  ITEMS,
  PHASE_TEXT,
  SAMPLE_ITEMS,
  SAMPLE_TOTAL_PAISE,
  expect,
  rupees,
  test,
  type DemoItem,
  type RegisterPage,
  type SectionName,
  type ServerSide,
} from '../register/fixtures.js';
import { CARD_STATUS, PAIRING_TEXT } from '../staffed/words.js';
import {
  DESK,
  GREEN,
  GREY,
  LARGE_TEXT_PX,
  MIN_CONTRAST,
  WHITE,
  YELLOW,
  connectionToHold,
  connectionToLose,
  doubleText,
  drawnBill,
  drawnChange,
  drawnRow,
  edgesOf,
  expectSolid,
  expectStill,
  framesDrawn,
  greenPlaces,
  legibilityOf,
  linkCall,
  measured,
  movedButtons,
  openLook,
  placedButtons,
  resize,
  ringOf,
  shapeOf,
  shapeOfList,
  wordsOf,
  yellowPlaces,
  type ButtonShape,
  type HeldConnection,
  type PlacedButton,
  type Size,
} from './look-support.js';
import { advanceLive, expectAccessible, newCard, widenSpacing, withdraw } from './support.js';

/*
 * The look of the register, as the browser draws it (docs/TEST_PLAN.md T16, docs/FEATURES.md F09 and
 * section 7.1, docs/TRD.md section 12): one solid button at most, on the cashier's next step; two
 * colours that each mean one thing and say it in words too; the bill's total and the open card in
 * view together; contrast of edges, focus rings and large numbers; and forced colours. What
 * layout.spec.ts checks on one busy register is not repeated here.
 */

test.describe.configure({ mode: 'parallel' });

/** The register's sections in the order they are read, by eye, by keyboard and by screen reader. */
const ORDER: readonly SectionName[] = [
  'Lane',
  'Pairing',
  'Catalog',
  'Basket',
  'Discounts',
  'Total',
  'Requests',
  'Checkout',
  'Earlier requests',
];

/** The chime setting, which is in no section: between Checkout and the earlier requests. */
const CHIME = 'the chime setting';

/** The widths the page is laid out for, from a wide desk to a phone and to 400% zoom. */
const SIZES: readonly Size[] = [
  DESK,
  { width: 1280, height: 720 },
  { width: 1024, height: 768 },
  { width: 768, height: 1024 },
  { width: 390, height: 844 },
  { width: 320, height: 640 },
];

/** How long a register write takes before the request is unconfirmed (docs/FEATURES.md 7.5). */
const UNCERTAIN_MS = 10_000;

/** An idle cashier session ends after 30 minutes, with a warning 2 minutes before (section 7.5). */
const IDLE_END_MS = 30 * 60_000;
const IDLE_WARNING_MS = IDLE_END_MS - 2 * 60_000;

const { coffee, rice, bread, tea, filterCoffee } = ITEMS;
const ONE_COFFEE = { kind: 'setQuantity', quantity: 1 } as const;

const laneButton = (reg: RegisterPage, name: string): Locator =>
  reg.section('Lane').getByRole('button', { name, exact: true });
const pairingButton = (reg: RegisterPage, name: string): Locator =>
  reg.section('Pairing').getByRole('button', { name, exact: true });
const issueButton = (reg: RegisterPage): Locator =>
  reg.section('Pairing').getByRole('button', { name: /^Issue (new )?code$/ });
const discountButton = (reg: RegisterPage): Locator =>
  reg.section('Discounts').getByRole('button', { name: /^Apply .* discount/ });
/** The card's next step: the first of its controls. */
const firstOf = (card: Locator): Locator => card.getByRole('button').first();

/** The coffee request of a linked call is approved, verified and at rest. */
async function verifyCoffee(reg: RegisterPage, card: Locator): Promise<void> {
  await reg.cardButton(card, 'Change to 1').click();
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.verified);
  await expect(reg.lineQuantity(coffee)).toHaveText('1');
  await expectStill(reg.page);
}

/** A sample lane with a linked call and an open coffee request. */
async function openRequest(
  reg: RegisterPage,
  server: ServerSide,
): Promise<{ readonly lane: LaneLabel; readonly card: Locator }> {
  const lane = await reg.startLane('sample');
  await linkCall(reg, server);
  const { card } = await newCard(reg, server, lane, coffee, ONE_COFFEE);
  return { lane, card };
}

/*
 * One solid button at most: the next step
 */

test('[F09] the solid button leads from opening a lane to ending the checkout: Load sample, Issue code, none, Accept caller, Issue new code, Ready for review, End', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  await reg.goto();
  await expectSolid(reg, laneButton(reg, 'Load sample'), 'no lane');

  let answer: () => void = () => undefined;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await reg.page.route(`**${DEMO_LANES_PATH}`, async (route) => {
    await answered;
    await route.continue();
  });
  await laneButton(reg, 'Load sample').click();
  await expect(reg.section('Lane')).toContainText(PHASE_TEXT.opening);
  await expect(reg.page.locator('main button:enabled')).toHaveCount(0);
  await expectSolid(reg, null, 'a lane being opened');
  answer();
  await reg.expectLive();
  await expect(reg.lineQuantity(coffee)).toHaveText('2');
  await expectSolid(reg, pairingButton(reg, 'Issue code'), 'a sample bill and no code');

  const code = await reg.issueCode();
  await expectSolid(reg, null, 'a code to read out');
  const first = server.callerEntersCode(code);
  await expect(reg.section('Pairing')).toContainText('A caller entered the code');
  await expectSolid(reg, null, 'a caller who has entered the code');
  server.callerConfirms(first);
  await expect(reg.section('Pairing')).toContainText(PAIRING_TEXT.confirmed);
  await expectSolid(reg, pairingButton(reg, 'Accept caller'), 'a pending caller');

  await pairingButton(reg, 'Reject caller').click();
  await expectSolid(reg, pairingButton(reg, 'Issue new code'), 'a void code');
  await linkCall(reg, server);
  await expect(pairingButton(reg, 'Issue new code')).toBeDisabled();
  await expectSolid(reg, reg.checkoutButton('Ready for review'), 'a linked call and no request');

  await reg.checkoutButton('Ready for review').click();
  await expect(reg.basketState()).toHaveText('Basket state: Ready for review');
  await expectSolid(reg, reg.checkoutButton('End'), 'a ready basket');

  // The register issues no code on a closed basket (docs/TRD.md section 6.7) and has no next step.
  await reg.checkoutButton('End').click();
  await expect(reg.basketState()).toHaveText('Basket state: Closed');
  await expectSolid(reg, null, 'a closed basket');
});

test('[F09] the solid button on an empty basket is Issue code and never its Load sample; on a ready basket without a call it is End, and none while a code waits to be read out', async ({
  openRegister,
}) => {
  const reg = await openLook(openRegister);
  await reg.startLane('empty');
  await expect(laneButton(reg, 'Load sample')).toBeEnabled();
  await expectSolid(reg, pairingButton(reg, 'Issue code'), 'an empty basket');
  await laneButton(reg, 'Load sample').click();
  await expect(reg.lineQuantity(coffee)).toHaveText('2');

  await reg.checkoutButton('Ready for review').click();
  await expect(reg.basketState()).toHaveText('Basket state: Ready for review');
  await expectSolid(reg, reg.checkoutButton('End'), 'a ready basket and no code');
  await reg.issueCode();
  await expectSolid(reg, null, 'a ready basket and a code to read out');

  // Reset revokes the pairing (docs/TRD.md section 6.6), so a code can be issued again.
  await reg.checkoutButton('Reset').click();
  await expect(reg.section('Basket').getByText('The basket is empty.')).toBeVisible();
  await expect(laneButton(reg, 'Load sample')).toBeEnabled();
  await expectSolid(reg, issueButton(reg), 'the empty basket that Reset started');
});

test('[F09] on a ready basket the solid button is none while a caller hears the lane read back, Accept caller for a pending caller, Issue new code after a void code, and End while a call is linked and after it hangs up', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  await reg.startLane('sample');
  await reg.checkoutButton('Ready for review').click();
  await expect(reg.basketState()).toHaveText('Basket state: Ready for review');

  const caller = server.callerEntersCode(await reg.issueCode());
  await expect(reg.section('Pairing')).toContainText(
    'A caller entered the code and is hearing the store and lane read back.',
  );
  // End is on, and would close the basket under this caller.
  await expect(reg.checkoutButton('End')).toBeEnabled();
  await framesDrawn(reg.page);
  await expectSolid(reg, null, 'a ready basket and a caller who hears the lane read back');
  server.callerConfirms(caller);
  await expect(reg.section('Pairing')).toContainText(PAIRING_TEXT.confirmed);
  await expectSolid(reg, pairingButton(reg, 'Accept caller'), 'a ready basket, a pending caller');

  await pairingButton(reg, 'Reject caller').click();
  await expectSolid(reg, pairingButton(reg, 'Issue new code'), 'a ready basket and a void code');

  const linked = await linkCall(reg, server);
  await expectSolid(reg, reg.checkoutButton('End'), 'a ready basket and a linked call');
  server.services.pairing.callEnded(linked);
  await expect(pairingButton(reg, 'Issue code')).toBeEnabled();
  await expect(reg.section('Pairing')).not.toContainText(PAIRING_TEXT.linked);
  await framesDrawn(reg.page);
  await expectSolid(reg, reg.checkoutButton('End'), 'a ready basket whose caller hung up');
  await expect(reg.basketState()).toHaveText('Basket state: Ready for review');
});

test('[F09] while a request is open its first control is the solid button, also on a ready basket, and from the approval until the register answers there is none', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  const { lane, card } = await openRequest(reg, server);
  await expectSolid(reg, reg.cardButton(card, 'Change to 1'), 'a request to decide');
  await reg.cardButton(card, 'Check with shopper').click();
  await expect(reg.cardStatus(card)).toHaveText(/shopper/i);
  await expectSolid(reg, reg.cardButton(card, 'Change to 1'), 'a request being discussed');

  await server.setCommitFault(lane, { kind: 'delay', delayMs: 3 * UNCERTAIN_MS });
  await reg.cardButton(card, 'Change to 1').click();
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.approved);
  await expectSolid(reg, null, 'an approved change on its way to the register');
  await advanceLive(reg, server, UNCERTAIN_MS);
  await expect(reg.cardStatus(card)).toHaveText(/may or may not/i);
  await expectSolid(reg, null, 'an unconfirmed change');
  await advanceLive(reg, server, 2 * UNCERTAIN_MS);
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.verified);
  await server.clearFaults(lane);
  await expectSolid(reg, reg.checkoutButton('Ready for review'), 'a verified change');

  await reg.checkoutButton('Ready for review').click();
  await expectSolid(reg, reg.checkoutButton('End'), 'a ready basket');
  for (const [item, proposal, first] of [
    [bread, { kind: 'remove' }, 'Remove'],
    [tea, { kind: 'priceReview' }, 'Reviewed, no change'],
    [rice, { kind: 'discountReview' }, 'Apply'],
  ] as const) {
    const asked = await newCard(reg, server, lane, item, proposal);
    const state = `a ready basket and an open ${proposal.kind} request`;
    await expect(reg.basketState()).toHaveText('Basket state: Ready for review');
    await expect(reg.checkoutButton('End')).toBeEnabled();
    await expectSolid(reg, reg.cardButton(asked.card, first), state);
    await reg.cardButton(asked.card, 'Decline').click();
    await expect(reg.cardStatus(asked.card)).toHaveText(/declined/i);
    await expectSolid(reg, reg.checkoutButton('End'), 'a ready basket after a declined request');
  }

  // An approval on a ready basket: End is refused until the register has answered.
  const last = await newCard(reg, server, lane, rice, { kind: 'discountReview' });
  await server.setCommitFault(lane, { kind: 'delay', delayMs: UNCERTAIN_MS / 2 });
  await reg.cardButton(last.card, 'Apply').click();
  await expect(reg.cardStatus(last.card)).toHaveText(CARD_STATUS.approved);
  await expectSolid(reg, null, 'an approved change on a ready basket');
  await advanceLive(reg, server, UNCERTAIN_MS / 2);
  await expect(reg.cardStatus(last.card)).toHaveText(CARD_STATUS.verified);
  await expect(reg.basketState()).toHaveText('Basket state: Scanning');
  await expectSolid(reg, reg.checkoutButton('Ready for review'), 'a changed bill to review');
});

test('[F09] a pending caller comes before an open request, and moving the solid button changes no word, name, role or state of any button', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  const lane = await reg.startLane('sample');
  const code = await reg.issueCode();
  const { card } = await newCard(reg, server, lane, coffee, ONE_COFFEE);
  await expectSolid(reg, firstOf(card), 'an open request and a code to read out');

  // Everything about the card but its style, while its first control is solid and while it is not.
  const told = async () => ({
    tree: await card.ariaSnapshot(),
    attributes: await card.getByRole('button').evaluateAll((buttons) =>
      buttons.map((button) => ({
        text: button.textContent,
        attributes: button
          .getAttributeNames()
          .filter((name) => /^(?:aria-|role$|title$|tabindex$|disabled$)/.test(name))
          .map((name) => `${name}=${button.getAttribute(name) ?? ''}`),
      })),
    ),
  });
  const solid = await told();
  server.pendingCaller(code);
  await expect(reg.section('Pairing')).toContainText(PAIRING_TEXT.confirmed);
  await expectSolid(reg, pairingButton(reg, 'Accept caller'), 'a pending caller and a request');
  expect(await told(), 'the card with its first control outlined').toEqual(solid);

  await pairingButton(reg, 'Reject caller').click();
  await expect(issueButton(reg)).toBeEnabled();
  await expectSolid(reg, firstOf(card), 'an open request and a void code');
  expect(await told(), 'the card with its first control solid again').toEqual(solid);
});

test('[F09] while an approved change of an ended call is unsettled no button is solid, and after Reset the old card no longer counts: Issue code, then the first control of the new request', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  const lane = await reg.startLane('sample');
  const caller = await linkCall(reg, server);
  const { created, card } = await newCard(reg, server, lane, coffee, ONE_COFFEE);
  await server.setCommitFault(lane, { kind: 'lost' });
  await reg.cardButton(card, 'Change to 1').click();
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.approved);
  await advanceLive(reg, server, UNCERTAIN_MS);
  await expect(reg.cardStatus(card)).toHaveText(/may or may not/i);
  await server.clearFaults(lane);
  server.services.requests.callEnded(created.scope);
  server.services.pairing.callEnded(caller);
  await expect(issueButton(reg), 'the register would refuse it now').toBeEnabled();
  await expectSolid(reg, null, 'an unsettled change of an ended call');

  await reg.checkoutButton('Reset').click();
  await expect(reg.section('Basket').getByText('The basket is empty.')).toBeVisible();
  await expect(reg.cardStatus(card), 'the old request is still open').toHaveText(/may or may not/i);
  await expectSolid(reg, issueButton(reg), 'a new basket beside an unsettled old card');

  await laneButton(reg, 'Load sample').click();
  await expect(reg.lineQuantity(tea)).toHaveText(String(tea.sampleQuantity));
  const next = await newCard(reg, server, lane, tea, { kind: 'priceReview' });
  await expectSolid(reg, firstOf(next.card), 'a request on the new basket');
  await reg.cardButton(next.card, 'Decline').click();
  await expect(reg.cardStatus(next.card)).toHaveText(/declined/i);

  // Issue code is solid because the register takes it on the new basket.
  await expectSolid(reg, issueButton(reg), 'the new basket without a request');
  await linkCall(reg, server);
  await expectSolid(reg, reg.checkoutButton('Ready for review'), 'a call on the new basket');
  await expect(reg.cardStatus(card), 'the old request is still open').toHaveText(/may or may not/i);
});

for (const caller of ['pending', 'linked'] as const) {
  test(`[F09] End with a request open and a caller ${caller} leaves a closed basket with no solid button`, async ({
    openRegister,
    server,
  }) => {
    const reg = await openLook(openRegister);
    const lane = await reg.startLane('sample');
    if (caller === 'linked') await linkCall(reg, server);
    else server.pendingCaller(await reg.issueCode());
    const { card } = await newCard(reg, server, lane, coffee, ONE_COFFEE);
    const accept = pairingButton(reg, 'Accept caller');
    await expectSolid(reg, caller === 'linked' ? firstOf(card) : accept, 'an open request');

    await reg.checkoutButton('End').click();
    await expect(reg.basketState()).toHaveText('Basket state: Closed');
    await expect(reg.cardStatus(card)).toHaveText(/lane was cancelled/i);
    await expect(firstOf(card)).toBeDisabled();
    await expect(accept).toHaveCount(0);
    await expect(reg.section('Pairing')).not.toContainText(PAIRING_TEXT.linked);
    await reg.sync();
    await expectStill(reg.page);
    await expectSolid(reg, null, `a closed basket after a ${caller} caller`);
  });
}

test('[F09] with the connection lost every button is off and none is solid', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  const lose = await connectionToLose(reg);
  const { card } = await openRequest(reg, server);
  await expectSolid(reg, firstOf(card), 'an open request');
  await lose();
  await expect(reg.section('Lane')).toContainText(PHASE_TEXT.reconnecting);
  await expect(reg.page.locator('main button:enabled')).toHaveCount(0);
  await expectSolid(reg, null, 'a lost connection');
});

for (const waiting of ['an open request', 'a pending caller'] as const) {
  test(`[F09] when a lost connection is back on a ready basket with ${waiting}, no button is solid until the register has answered the page, though the buttons are on`, async ({
    openRegister,
    server,
  }) => {
    const reg = await openLook(openRegister);
    const connection = await connectionToHold(reg);
    const lane = await reg.startLane('sample');
    const request = waiting === 'an open request';
    if (request) await linkCall(reg, server);
    await reg.checkoutButton('Ready for review').click();
    await expect(reg.basketState()).toHaveText('Basket state: Ready for review');
    if (request) await newCard(reg, server, lane, coffee, ONE_COFFEE);
    else server.pendingCaller(await reg.issueCode());
    const next = request ? firstOf(reg.card(coffee)) : pairingButton(reg, 'Accept caller');
    await expectSolid(reg, next, waiting);
    const buttonsOn = reg.page.locator('main button:enabled');
    const before = await buttonsOn.allTextContents();

    await connection.lose();
    await expect(reg.section('Lane')).toContainText(PHASE_TEXT.reconnecting);
    await expect(buttonsOn).toHaveCount(0);

    // The bill is back. What waits for the cashier is not told yet.
    await connection.passBefore(request ? 'Card' : 'PairingOffer');
    await reg.expectLive();
    await expect(reg.basketState()).toHaveText('Basket state: Ready for review');
    await expect(next).toHaveCount(0);
    await expect(reg.checkoutButton('End')).toBeEnabled();
    await framesDrawn(reg.page);
    await expectSolid(reg, null, `the bill back and ${waiting} not told yet`);

    // All is told but the register's first answer to the page, which shows that nothing is missing.
    await connection.passBefore('Ack');
    await expect(next).toBeEnabled();
    await framesDrawn(reg.page);
    expect(await buttonsOn.allTextContents(), 'the buttons that are on').toEqual(before);
    await expectSolid(reg, null, `${waiting} told and no answer yet`);

    connection.passAll();
    await expectSolid(reg, next, `${waiting} and the first answer`);
    expect(await buttonsOn.allTextContents(), 'the buttons that are on').toEqual(before);
  });
}

test('[F09] the idle warning leaves the solid button where it was, and an ended session offers Load sample again', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  await reg.startLane('sample');
  await server.advance(IDLE_WARNING_MS);
  await expect(laneButton(reg, 'Stay signed in')).toBeVisible();
  await expectSolid(reg, pairingButton(reg, 'Issue code'), 'the idle warning');
  await server.advance(IDLE_END_MS - IDLE_WARNING_MS);
  await expect(reg.section('Lane')).toContainText(PHASE_TEXT.ended);
  await expectSolid(reg, laneButton(reg, 'Load sample'), 'an ended session');
});

/*
 * The solid button moves nothing: a press meant for one button never lands on another because the
 * emphasis came or went under the cashier's hand
 */

/** What `measure` finds without a solid button and with one, and nothing else changed between. */
interface AroundFill<T> {
  readonly without: T;
  readonly with: T;
}

/**
 * Loses the page's connection and gives it back, and measures twice: when all is told but the
 * register's first answer, so that `next` is on and not solid, and after that answer, when it is.
 */
async function aroundFirstAnswer<T>(
  reg: RegisterPage,
  connection: HeldConnection,
  next: Locator,
  measure: () => Promise<T>,
  expectNextSolid: (solid: boolean, state: string) => Promise<void> = (solid, state) =>
    expectSolid(reg, solid ? next : null, state),
): Promise<AroundFill<T>> {
  await connection.lose();
  await expect(reg.section('Lane')).toContainText(PHASE_TEXT.reconnecting);
  await expect(reg.page.locator('main button:enabled')).toHaveCount(0);
  // The page asks for its first answer once it has the bill, which is sent before the pairing.
  await connection.passBefore('PairingState');
  await reg.expectLive();
  await connection.passBefore('Ack');
  await expect(next).toBeEnabled();
  await framesDrawn(reg.page);
  await expectStill(reg.page);
  await expectNextSolid(false, 'all told and no answer yet');
  const without = await measure();
  connection.passAll();
  await expectNextSolid(true, 'the first answer');
  await expectStill(reg.page);
  return { without, with: await measure() };
}

/** The buttons of a card by their place in the card, and all buttons by their place on the page. */
const cardAndPage = async (reg: RegisterPage, card: Locator) => ({
  card: await placedButtons(card),
  page: await placedButtons(reg.page.locator('body')),
});

/** The first answer after a reconnect moved no button, in the card or on the page. */
function expectNoneMoved(around: AroundFill<Awaited<ReturnType<typeof cardAndPage>>>): void {
  for (const place of ['card', 'page'] as const) {
    expect
      .soft(
        movedButtons(around.with[place], around.without[place]),
        `moved in the ${place}: with its first control solid, then before the first answer`,
      )
      .toEqual([]);
  }
}

for (const size of [DESK, { width: 1280, height: 720 }]) {
  for (const { kind, item, proposal, buttons } of [
    { kind: 'a quantity', item: coffee, proposal: ONE_COFFEE, buttons: 3 },
    { kind: 'a review', item: rice, proposal: { kind: 'discountReview' }, buttons: 4 },
  ] as const) {
    test(`[F09] on a ${String(size.width)} x ${String(size.height)} screen no button of an open card for ${kind} moves or changes its size when a pending caller takes the emphasis from its first control and gives it back, or when it comes after a reconnect`, async ({
      openRegister,
      server,
    }) => {
      const reg = await openLook(openRegister, { viewport: size });
      const connection = await connectionToHold(reg);
      const lane = await reg.startLane('sample');
      const code = await reg.issueCode();
      const { card } = await newCard(reg, server, lane, item, proposal);
      const measure = async (solid: Locator, state: string) => {
        await expectSolid(reg, solid, state);
        await expectStill(reg.page);
        return placedButtons(card);
      };
      const before = await measure(firstOf(card), 'an open request');
      expect(before).toHaveLength(buttons);

      // The Pairing section grows with a caller, and may move the card: only places in it count.
      server.pendingCaller(code);
      const accept = pairingButton(reg, 'Accept caller');
      const during = await measure(accept, 'a pending caller and an open request');
      expect
        .soft(movedButtons(before, during), 'moved: before a caller, then while one waits')
        .toEqual([]);
      await pairingButton(reg, 'Reject caller').click();
      await expect(accept).toHaveCount(0);
      const after = await measure(firstOf(card), 'an open request and the caller gone');
      expect
        .soft(movedButtons(before, after), 'moved: before a caller, then after one')
        .toEqual([]);

      expectNoneMoved(
        await aroundFirstAnswer(reg, connection, firstOf(card), () => cardAndPage(reg, card)),
      );
    });
  }
}

test('[F09] with forced colours no button of an open card moves or changes its size when its first control gets its heavier edge after a reconnect', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister, { forcedColors: 'active' });
  const connection = await connectionToHold(reg);
  const lane = await reg.startLane('sample');
  const { card } = await newCard(reg, server, lane, coffee, ONE_COFFEE);
  // The ground of a solid button is not drawn here. Its edge says which one it is.
  const extraEdge = async () => {
    const first = await shapeOf(firstOf(card));
    const beside = await shapeOf(reg.cardButton(card, 'Decline'));
    return Math.min(...first.edge) - Math.max(...beside.edge);
  };
  const around = await aroundFirstAnswer(
    reg,
    connection,
    firstOf(card),
    () => cardAndPage(reg, card),
    async (solid, state) => {
      const edge = expect.poll(extraEdge, { message: `the heavier edge with ${state}` });
      if (solid) await edge.toBeGreaterThanOrEqual(1);
      else await edge.toBe(0);
    },
  );
  expectNoneMoved(around);
});

test('[F09] no button of the page moves or changes its size when Load sample, Issue code, Accept caller, Ready for review or End becomes the solid button', async ({
  openRegister,
  server,
}) => {
  const expectSteady = (name: string, around: AroundFill<PlacedButton[]>) => {
    expect
      .soft(movedButtons(around.with, around.without), `moved: with ${name} solid, then without`)
      .toEqual([]);
  };

  // Load sample is solid whenever it can open a lane. While a lane is being opened it is not solid,
  // but off as well. So the test itself takes the emphasis off: every class that not all buttons of
  // the section have.
  const start = await openLook(openRegister);
  await start.goto();
  await expectSolid(start, laneButton(start, 'Load sample'), 'no lane');
  await expectStill(start.page);
  const solid = await placedButtons(start.page.locator('body'));
  await start
    .section('Lane')
    .getByRole('button')
    .evaluateAll((all) => {
      const shared = (name: string) => all.every((button) => button.classList.contains(name));
      const extra = all.flatMap((button) => Array.from(button.classList)).filter((n) => !shared(n));
      for (const button of all) button.classList.remove(...extra);
    });
  await framesDrawn(start.page);
  await expectSolid(start, null, 'the emphasis taken off by the test');
  const outlined = await placedButtons(start.page.locator('body'));
  expectSteady('Load sample', { with: solid, without: outlined });

  // For the others a reconnect gives a moment where nothing but the emphasis changes.
  for (const { name, prepare, button } of [
    {
      name: 'Issue code',
      prepare: () => Promise.resolve(),
      button: (reg: RegisterPage) => pairingButton(reg, 'Issue code'),
    },
    {
      name: 'Accept caller',
      prepare: async (reg: RegisterPage) => {
        server.pendingCaller(await reg.issueCode());
      },
      button: (reg: RegisterPage) => pairingButton(reg, 'Accept caller'),
    },
    {
      name: 'Ready for review',
      prepare: async (reg: RegisterPage) => {
        await linkCall(reg, server);
      },
      button: (reg: RegisterPage) => reg.checkoutButton('Ready for review'),
    },
    {
      name: 'End',
      prepare: async (reg: RegisterPage) => {
        await reg.checkoutButton('Ready for review').click();
        await expect(reg.basketState()).toHaveText('Basket state: Ready for review');
      },
      button: (reg: RegisterPage) => reg.checkoutButton('End'),
    },
  ]) {
    const reg = await openLook(openRegister);
    const connection = await connectionToHold(reg);
    await reg.startLane('sample');
    await prepare(reg);
    await expectSolid(reg, button(reg), name);
    const measure = () => placedButtons(reg.page.locator('body'));
    expectSteady(name, await aroundFirstAnswer(reg, connection, button(reg), measure));
  }
});

/*
 * Two colours, each with one meaning
 */

/** What may be yellow or green on the page: the kind of place, and words it has to have. */
interface ExpectedPlace {
  readonly kind: 'caller' | 'card' | 'line';
  readonly words: readonly (string | RegExp)[];
}

const CALLER: ExpectedPlace = { kind: 'caller', words: [/caller/i, /accept/i] };
const COFFEE_LINE: ExpectedPlace = { kind: 'line', words: [coffee.name, 'Shopper asks for 1'] };

/** The page is yellow in these places and green in these, and nowhere else. */
async function expectColours(
  reg: RegisterPage,
  yellow: readonly ExpectedPlace[],
  green: readonly RegExp[],
  state: string,
): Promise<void> {
  await expectStill(reg.page);
  const places = await yellowPlaces(reg.page);
  expect(
    places.map(({ kind }) => kind),
    `yellow places with ${state}: ${JSON.stringify(places)}`,
  ).toEqual(yellow.map(({ kind }) => kind));
  for (const [index, { words }] of yellow.entries()) {
    const place = places[index];
    for (const word of words) expect(place?.words, `yellow in words with ${state}`).toMatch(word);
    for (const value of place?.values ?? []) expect(value).toContain(YELLOW);
    expect(place?.values, 'yellow is its ground').toContain(`background ${YELLOW}`);
  }
  const verified = await greenPlaces(reg.page);
  const found = `green places with ${state}: ${JSON.stringify(verified)}`;
  expect(verified.length > 0, found).toBe(green.length > 0);
  for (const { kind, words, values } of verified) {
    expect(kind, found).toBe('card');
    expect(
      green.some((each) => each.test(words)),
      found,
    ).toBe(true);
    for (const value of values) expect(value, found).toContain(GREEN);
  }
}

test('[F09] yellow is the ground of a pending caller, an open card and its bill line alone, green is on "Verified" alone, and each of them says in words what it is', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  await reg.goto();
  await expectColours(reg, [], [], 'no lane');
  const lane = await reg.startLane('sample');
  await expectColours(reg, [], [], 'a sample bill');
  const code = await reg.issueCode();
  await expectColours(reg, [], [], 'a code to read out');
  server.pendingCaller(code);
  await expect(reg.section('Pairing')).toContainText(PAIRING_TEXT.confirmed);
  await expectColours(reg, [CALLER], [], 'a pending caller');

  const { card } = await newCard(reg, server, lane, coffee, ONE_COFFEE);
  const open = (status: string | RegExp): ExpectedPlace => ({
    kind: 'card',
    words: [coffee.label, status],
  });
  const waiting = open(CARD_STATUS.delivered);
  await expectColours(reg, [CALLER, COFFEE_LINE, waiting], [], 'a pending caller and a request');
  await pairingButton(reg, 'Accept caller').click();
  await expect(reg.section('Pairing')).toContainText(PAIRING_TEXT.linked);
  await expectColours(reg, [COFFEE_LINE, waiting], [], 'an open request');

  await reg.cardButton(card, 'Check with shopper').click();
  await expect(reg.cardStatus(card)).toHaveText(/shopper/i);
  await expectColours(reg, [COFFEE_LINE, open(/shopper/i)], [], 'a request being discussed');
  await server.setCommitFault(lane, { kind: 'delay', delayMs: UNCERTAIN_MS / 2 });
  await reg.cardButton(card, 'Change to 1').click();
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.approved);
  await expectColours(reg, [COFFEE_LINE, open(CARD_STATUS.approved)], [], 'an approved request');
  await advanceLive(reg, server, UNCERTAIN_MS / 2);
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.verified);
  await server.clearFaults(lane);
  await expectColours(reg, [], [/^Verified/], 'a verified change');

  const { created, card: review } = await newCard(reg, server, lane, rice, {
    kind: 'discountReview',
  });
  await expectColours(
    reg,
    [
      { kind: 'line', words: [rice.name, 'Shopper asks for a discount review'] },
      { kind: 'card', words: [rice.label, CARD_STATUS.delivered] },
    ],
    [],
    'an earlier verified change and an open review',
  );
  await withdraw(server, created);
  await expect(reg.cardStatus(review)).toHaveText(/withdrawn/i);
  await expectColours(reg, [], [], 'a withdrawn review');
  const removal = await newCard(reg, server, lane, bread, { kind: 'remove' });
  await reg.cardButton(removal.card, 'Remove').click();
  await expect(reg.cardStatus(removal.card)).toHaveText(CARD_STATUS.verified);
  await expectColours(reg, [], [/^Verified/], 'a second verified change');
  await reg.checkoutButton('Ready for review').click();
  await expect(reg.basketState()).toHaveText('Basket state: Ready for review');
  await expectColours(reg, [], [/^Verified/], 'a ready basket');
});

test('[F09] a card that was declined, reviewed without change, failed or expired with the lane is neither yellow nor green', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  const lane = await reg.startLane('sample');
  const declined = await newCard(reg, server, lane, bread, { kind: 'remove' });
  await reg.cardButton(declined.card, 'Decline').click();
  await expect(reg.cardStatus(declined.card)).toHaveText(/declined/i);
  await expectColours(reg, [], [], 'a declined request');
  const reviewed = await newCard(reg, server, lane, tea, { kind: 'priceReview' });
  await reg.cardButton(reviewed.card, 'Reviewed, no change').click();
  await expect(reg.cardStatus(reviewed.card)).toHaveText(/reviewed/i);
  await expectColours(reg, [], [], 'a review without change');
  const failed = await newCard(reg, server, lane, rice, { kind: 'discountReview' });
  await server.setCommitFault(lane, { kind: 'reject', rejection: 'offerNotApplicable' });
  await reg.cardButton(failed.card, 'Apply').click();
  await expect(reg.cardStatus(failed.card)).toHaveText(/failed/i);
  await server.clearFaults(lane);
  await expectColours(reg, [], [], 'a failed change');
  const expired = await newCard(reg, server, lane, coffee, ONE_COFFEE);
  await reg.checkoutButton('End').click();
  await expect(reg.cardStatus(expired.card)).toHaveText(/lane was cancelled/i);
  await expectColours(reg, [], [], 'a closed basket');
});

/*
 * Layout
 */

interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

async function boxOf(target: Locator): Promise<Box> {
  const box = await target.boundingBox();
  if (box === null) throw new Error('The element is not drawn.');
  return box;
}

/** All of `target` is in the window with the page at its top. */
async function expectInView(reg: RegisterPage, target: Locator, name: string): Promise<Box> {
  await expect(target, `${name} is in view`).toBeInViewport({ ratio: 0.99 });
  const box = await boxOf(target);
  const window = reg.page.viewportSize();
  if (window === null) throw new Error('The page has no window size.');
  expect(box.y, `the top of ${name}`).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height, `the bottom of ${name}`).toBeLessThanOrEqual(window.height + 0.5);
  expect(box.x, `the left side of ${name}`).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, `the right side of ${name}`).toBeLessThanOrEqual(window.width + 0.5);
  return box;
}

/** The whole Total section and the whole card with each of its buttons are in view, side by side. */
async function expectTotalAndCard(
  reg: RegisterPage,
  card: Locator,
  buttons: number,
): Promise<void> {
  await expectStill(reg.page);
  await reg.page.evaluate(() => {
    window.scrollTo(0, 0);
  });
  const total = await expectInView(reg, reg.section('Total'), 'the Total section');
  const shown = await expectInView(reg, card, 'the open card');
  const controls = await card.getByRole('button').all();
  expect(controls).toHaveLength(buttons);
  for (const control of controls) {
    await expectInView(reg, control, `the card's button "${await control.innerText()}"`);
  }
  const apart =
    total.x + total.width <= shown.x ||
    shown.x + shown.width <= total.x ||
    total.y + total.height <= shown.y ||
    shown.y + shown.height <= total.y;
  expect(apart, 'the total and the card do not overlap').toBe(true);
  expect((await measured(reg.page)).overlapping).toEqual([]);
}

/** The rice review is the only card, and the verified coffee change is an earlier request. */
async function expectReviewAlone(reg: RegisterPage): Promise<void> {
  await expect(reg.cards()).toHaveCount(1);
  await expect(reg.earlierRequests()).toHaveText([
    `${coffee.label}. Change the quantity from 2 to 1. ${CARD_STATUS.verified}`,
  ]);
}

test('[F09] on a 1440 x 800 screen the whole total and the whole open card with its buttons are in view without scrolling, for the coffee request and for the rice review after the verified coffee', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  const { lane, card } = await openRequest(reg, server);
  await expect(reg.runningTotal()).toHaveText(`Running total: ${rupees(SAMPLE_TOTAL_PAISE)}`);
  await expectTotalAndCard(reg, card, 3);

  await verifyCoffee(reg, card);
  const review = await newCard(reg, server, lane, rice, { kind: 'discountReview' });
  await expectReviewAlone(reg);
  await expectTotalAndCard(reg, review.card, 4);
});

test('[F09] on a 1280 x 720 screen the whole total and the whole open card are in view without scrolling, for the coffee request and for the rice review after the verified coffee', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister, { viewport: { width: 1280, height: 720 } });
  const { lane, card } = await openRequest(reg, server);
  await expectTotalAndCard(reg, card, 3);

  await verifyCoffee(reg, card);
  const review = await newCard(reg, server, lane, rice, { kind: 'discountReview' });
  await expectReviewAlone(reg);
  await expectTotalAndCard(reg, review.card, 4);
});

test('[F09] at 1440 pixels wide the sections stand in three columns, each read from top to bottom, with nothing between the bill, its discounts and the total', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  await openRequest(reg, server);
  await expectStill(reg.page);
  const columns: readonly (readonly SectionName[])[] = [
    ['Lane', 'Pairing', 'Catalog'],
    ['Basket', 'Discounts', 'Total'],
    ['Requests', 'Checkout', 'Earlier requests'],
  ];
  let edge = 0;
  for (const names of columns) {
    const boxes: Box[] = [];
    for (const name of names) boxes.push(await boxOf(reg.section(name)));
    const left = Math.min(...boxes.map(({ x }) => x));
    expect(left, `${names.join(', ')} stand right of the column before`).toBeGreaterThanOrEqual(
      edge - 0.5,
    );
    edge = Math.max(...boxes.map(({ x, width }) => x + width));
    boxes.slice(1).forEach((box, index) => {
      const above = boxes[index];
      expect(box.y, `${names[index + 1] ?? ''} is below ${names[index] ?? ''}`).toBeGreaterThan(
        above === undefined ? 0 : above.y + above.height - 1,
      );
    });
    expect(boxes[0]?.y, `${names[0] ?? ''} starts in the upper part`).toBeLessThan(DESK.height / 3);
  }

  // The sheet of the bill goes on from one section to the next: no gap, and so nothing in one.
  const [bill, discounts, total] = [
    await boxOf(reg.section('Basket')),
    await boxOf(reg.section('Discounts')),
    await boxOf(reg.section('Total')),
  ];
  expect(discounts.y - (bill.y + bill.height), 'from the bill to its discounts').toBeLessThan(1);
  expect(total.y - (discounts.y + discounts.height), 'from there to the total').toBeLessThan(1);
});

/**
 * Nothing scrolls sideways, is cut off or lies on top of something else. The test goes on after a
 * failure and fails at its end, so that it names every state and width that is wrong.
 */
async function expectSound(reg: RegisterPage, state: string): Promise<void> {
  const layout = await measured(reg.page);
  expect(layout.items, 'controls and texts looked at').toBeGreaterThan(40);
  expect
    .soft(layout, state)
    .toMatchObject({ sideways: 0, clipped: [], outside: [], overlapping: [] });
}

const named = ({ width }: Size, state: string): string =>
  `${state} at ${String(width)} pixels wide`;

test('[T16] nothing scrolls sideways, is cut off or overlaps from 1440 to 320 pixels wide, with a code, a pending caller, an open request, and an open review after a verified change', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  const lane = await reg.startLane('sample');
  const everywhere = async (state: string) => {
    await expectStill(reg.page);
    for (const size of SIZES) {
      await resize(reg, size);
      await expectSound(reg, named(size, state));
    }
  };
  const code = await reg.issueCode();
  await everywhere('a code to read out');
  server.pendingCaller(code);
  await expect(reg.section('Pairing')).toContainText(PAIRING_TEXT.confirmed);
  await everywhere('a pending caller');
  await pairingButton(reg, 'Accept caller').click();
  await expect(reg.section('Pairing')).toContainText(PAIRING_TEXT.linked);
  const { card } = await newCard(reg, server, lane, coffee, ONE_COFFEE);
  await everywhere('an open request');
  await resize(reg, DESK);
  await verifyCoffee(reg, card);
  await everywhere('the closed card of a verified change');
  await expect(card.getByRole('button', { disabled: true })).toHaveCount(3);
  await newCard(reg, server, lane, rice, { kind: 'discountReview' });
  await everywhere('a verified change and an open review');
});

for (const size of [
  { width: 1280, height: 720 },
  { width: 390, height: 844 },
  { width: 320, height: 640 },
]) {
  test(`[T16] with text at twice its size at ${String(size.width)} pixels wide, nothing scrolls sideways, is cut off or overlaps, with a pending caller, an open request, and an open review after a verified change`, async ({
    openRegister,
    server,
  }) => {
    const reg = await openLook(openRegister, { viewport: size });
    const lane = await reg.startLane('sample');
    await doubleText(reg.page);
    server.pendingCaller(await reg.issueCode());
    await expect(reg.section('Pairing')).toContainText(PAIRING_TEXT.confirmed);
    await expectStill(reg.page);
    await expectSound(reg, 'a pending caller');
    await pairingButton(reg, 'Accept caller').click();
    await expect(reg.section('Pairing')).toContainText(PAIRING_TEXT.linked);
    const { card } = await newCard(reg, server, lane, coffee, ONE_COFFEE);
    await expectStill(reg.page);
    await expectSound(reg, 'an open request');
    await verifyCoffee(reg, card);
    await expect(card.getByRole('button', { disabled: true })).toHaveCount(3);
    await expectSound(reg, 'the closed card of a verified change');
    await newCard(reg, server, lane, rice, { kind: 'discountReview' });
    await expectStill(reg.page);
    await expectSound(reg, 'a verified change and an open review');
  });
}

/** The most a bill can come to by hand: 99 of each item of the catalog. */
const MOST = 99;
const LARGEST_TOTAL_PAISE = CATALOG.reduce((sum, item) => sum + MOST * item.unitPricePaise, 0);

for (const size of [
  { width: 390, height: 844 },
  { width: 320, height: 640 },
]) {
  test(`[T16] with text at twice its size at ${String(size.width)} pixels wide, the total of the sample and the largest total a bill can have stand on one line inside the sheet, and no word or price of a scan tile is broken`, async ({
    openRegister,
  }) => {
    const reg = await openLook(openRegister, { viewport: size });
    await reg.startLane('sample');
    await doubleText(reg.page);
    const expectWhole = async (paise: number, name: string) => {
      await expectStill(reg.page);
      const amount = reg.section('Total').getByText(rupees(paise));
      const { all, broken } = await wordsOf(amount);
      expect(all, name).toEqual([rupees(paise)]);
      expect.soft(broken, `${name} is broken`).toEqual([]);
      const sheet = await boxOf(reg.section('Total'));
      const figure = await amount.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const { left, right } = range.getBoundingClientRect();
        return { left, right };
      });
      expect.soft(figure.left, `the left end of ${name}`).toBeGreaterThanOrEqual(sheet.x);
      expect
        .soft(figure.right, `the right end of ${name}`)
        .toBeLessThanOrEqual(sheet.x + sheet.width);
      expect((await legibilityOf(amount)).size, `${name} is large`).toBeGreaterThanOrEqual(
        LARGE_TEXT_PX,
      );
    };
    await expectWhole(SAMPLE_TOTAL_PAISE, 'the total of the sample');
    for (const item of CATALOG) {
      const { all, broken } = await wordsOf(reg.scanButton(item));
      expect(all, `the scan tile of ${item.label}`).toEqual(
        expect.arrayContaining(['Scan', rupees(item.unitPricePaise)]),
      );
      expect.soft(broken, `broken on the scan tile of ${item.label}`).toEqual([]);
    }

    await reg.scanButton(filterCoffee).click();
    await expect(reg.lineQuantity(filterCoffee)).toHaveText('1');
    for (const item of CATALOG) await reg.setLineQuantity(item, MOST);
    await expect(reg.runningTotal()).toHaveText(`Running total: ${rupees(LARGEST_TOTAL_PAISE)}`);
    await expectWhole(LARGEST_TOTAL_PAISE, 'the largest total');
    await expectSound(reg, 'the largest bill');
  });
}

/**
 * The bill is a table with columns, inside its sheet, and each word and amount of its lines and of
 * the total is on one line. Like `expectSound`, it goes on after a failure.
 */
async function expectWholeTable(
  reg: RegisterPage,
  items: readonly DemoItem[],
  state: string,
): Promise<void> {
  expect.soft(await drawnBill(reg), `the bill with ${state}`).toEqual({
    table: 'table',
    headings: 'table-header-group',
    row: 'table-row',
    name: 'table-cell',
    cell: 'table-cell',
  });
  const sheet = await boxOf(reg.section('Basket'));
  const table = await boxOf(reg.section('Basket').getByRole('table'));
  expect.soft(table.x, `the left side of the bill with ${state}`).toBeGreaterThanOrEqual(sheet.x);
  expect
    .soft(table.x + table.width, `the right side of the bill with ${state}`)
    .toBeLessThanOrEqual(sheet.x + sheet.width);
  for (const item of items) {
    const { all, broken } = await wordsOf(reg.basketRow(item));
    expect(all, `the line of ${item.label}`).toContain(rupees(item.unitPricePaise));
    expect.soft(broken, `broken on the line of ${item.label} with ${state}`).toEqual([]);
  }
  const { broken } = await wordsOf(reg.section('Total'));
  expect.soft(broken, `broken in the total with ${state}`).toEqual([]);
}

for (const size of [DESK, { width: 1280, height: 720 }]) {
  test(`[T16] with wider text spacing at ${String(size.width)} pixels wide and an open request, the bill stays a table and nothing scrolls sideways, is cut off or overlaps`, async ({
    openRegister,
    server,
  }) => {
    const reg = await openLook(openRegister, { viewport: size });
    await openRequest(reg, server);
    await widenSpacing(reg.page);
    await expectStill(reg.page);
    await framesDrawn(reg.page);
    await expectWholeTable(reg, SAMPLE_ITEMS, 'wider text spacing');
    await expectSound(reg, 'wider text spacing');
  });
}

test('[T16] the largest bill at 992, 1000, 1252 and 1270 pixels wide, where the sheet has the least room for columns, is a table with whole amounts, and nothing scrolls sideways, is cut off or overlaps', async ({
  openRegister,
}) => {
  const reg = await openLook(openRegister);
  await reg.startLane('sample');
  await reg.scanButton(filterCoffee).click();
  await expect(reg.lineQuantity(filterCoffee)).toHaveText('1');
  for (const item of CATALOG) await reg.setLineQuantity(item, MOST);
  await expect(reg.runningTotal()).toHaveText(`Running total: ${rupees(LARGEST_TOTAL_PAISE)}`);
  await expectStill(reg.page);
  for (const width of [992, 1000, 1252, 1270]) {
    const size = { width, height: DESK.height };
    await resize(reg, size);
    for (const item of CATALOG) {
      await expect(reg.basketRow(item)).toContainText(rupees(MOST * item.unitPricePaise));
    }
    await expectWholeTable(reg, CATALOG, named(size, 'the largest bill'));
    await expectSound(reg, named(size, 'the largest bill'));
  }
});

test('[F09] the lists of scan buttons, offers, requests and applied discounts have an empty marker that takes no room, and no role written out', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  await openRequest(reg, server);
  const expectList = async (section: SectionName, items: number, holds: string) => {
    const list = reg.section(section).getByRole('list');
    await expect(list, `the list in ${section}`).toHaveCount(1);
    await expect(list).toBeVisible();
    await expect(list.getByRole('listitem')).toHaveCount(items);
    await expect(list).toContainText(holds);
    await expectStill(reg.page);
    const { marker, roleAttribute, ...room } = await shapeOfList(list);
    // An empty text, not `none`: some browsers take the role from a list without a list style.
    expect.soft(marker, `the marker of the list in ${section}`).toBe('""');
    expect.soft(roleAttribute, `the role attribute of the list in ${section}`).toBeNull();
    for (const [name, pixels] of Object.entries(room)) {
      expect.soft(Math.abs(pixels), `${name} of the list in ${section}`).toBeLessThan(1);
    }
  };
  await expectList('Catalog', CATALOG.length, 'Scan');
  await expectList('Discounts', 1, 'Apply');
  await expectList('Requests', 1, coffee.label);
  await discountButton(reg).click();
  await expect(discountButton(reg)).toHaveCount(0);
  await expectList('Discounts', 1, `${rice.label}: ${rupees(rice.offerDiscountPaise ?? 0)} off`);
});

test('[F09] a discount on the bill stands in the Discounts section as a list with one item', async ({
  openRegister,
}) => {
  const reg = await openLook(openRegister);
  await reg.startLane('sample');
  await discountButton(reg).click();
  await expect(reg.basketRow(rice)).toContainText(rupees(rice.offerDiscountPaise ?? 0));
  const list = reg.section('Discounts').getByRole('list');
  await expect(list).toHaveCount(1);
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list.getByRole('listitem')).toContainText(rice.label);
  // This browser keeps the role whatever the style; another takes it from a list with no marker.
  expect(await list.evaluate((element) => getComputedStyle(element).listStyleType)).not.toBe(
    'none',
  );
});

/** The sections, and the chime setting, that Tab goes through from the top of the page, in order. */
async function tabbedSections(reg: RegisterPage): Promise<string[]> {
  const on = await reg.page.locator('main button:enabled, main input:enabled').count();
  await reg.page.getByRole('link', { name: 'Skip to main content' }).focus();
  const sections: string[] = [];
  for (let press = 0; press < on; press += 1) {
    await reg.page.keyboard.press('Tab');
    const section = await reg.page.evaluate((chime) => {
      const held = document.activeElement;
      if (held instanceof HTMLInputElement && held.type === 'checkbox') return chime;
      return held?.closest('section')?.querySelector('h2')?.textContent ?? 'outside the sections';
    }, CHIME);
    if (section !== sections.at(-1)) sections.push(section);
  }
  return sections;
}

/** The sections in the tree of roles and names that the test tool works out from the page, in order. */
async function readSections(reg: RegisterPage): Promise<string[]> {
  const tree = await reg.page.getByRole('main').ariaSnapshot();
  return [...tree.matchAll(/^\s*- region "([^"]+)"/gm)].map((match) => match[1] ?? '');
}

test('[T16] at every width Tab and the tree of roles and names that the test tool works out from the page go through the sections in one order: lane, pairing, catalog, basket, discounts, total, requests, checkout, earlier requests', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  // An empty basket has a control in the Lane section, and no line or discount to press.
  await reg.startLane('empty');
  for (const size of SIZES) {
    await resize(reg, size);
    expect(await readSections(reg), named(size, 'the tree of an empty lane')).toEqual(ORDER);
    expect(await tabbedSections(reg), named(size, 'Tab on an empty lane')).toEqual([
      'Lane',
      'Pairing',
      'Catalog',
      'Checkout',
      CHIME,
    ]);
  }

  // With a bill, a pending caller and an open card, every section has controls but Lane, Total and
  // Earlier requests.
  await laneButton(reg, 'Load sample').click();
  await expect(reg.lineQuantity(coffee)).toHaveText('2');
  const lane = await reg.laneLabel();
  server.pendingCaller(await reg.issueCode());
  await expect(pairingButton(reg, 'Accept caller')).toBeVisible();
  await newCard(reg, server, lane, coffee, ONE_COFFEE);
  for (const size of SIZES) {
    await resize(reg, size);
    expect(await readSections(reg), named(size, 'the tree of a busy lane')).toEqual(ORDER);
    expect(await tabbedSections(reg), named(size, 'Tab on a busy lane')).toEqual([
      ...ORDER.filter((name) => !['Lane', 'Total', 'Earlier requests'].includes(name)),
      CHIME,
    ]);
  }
});

/*
 * axe on the five moments of a checkout
 */

for (const size of [DESK, { width: 390, height: 844 }]) {
  test(`[T16] axe finds no violation at ${String(size.width)} pixels wide with no lane, a code issued, a pending caller, an open request and a verified request`, async ({
    openRegister,
    server,
  }) => {
    const reg = await openLook(openRegister, { viewport: size });
    const check = async (state: string) => {
      await expectStill(reg.page);
      await expectAccessible(reg, named(size, state));
    };
    await reg.goto();
    await check('no lane');
    const lane = await reg.startLane('sample');
    const code = await reg.issueCode();
    await check('a code issued');
    server.pendingCaller(code);
    await expect(pairingButton(reg, 'Accept caller')).toBeVisible();
    await check('a pending caller');
    await pairingButton(reg, 'Accept caller').click();
    await expect(reg.section('Pairing')).toContainText(PAIRING_TEXT.linked);
    const { card } = await newCard(reg, server, lane, coffee, ONE_COFFEE);
    await check('an open request');
    await verifyCoffee(reg, card);
    await check('a verified request');
  });
}

/*
 * Contrast
 */

test('[T16] the focus ring has a line of 3:1 against yellow, white and grey, and one that touches a solid button has 3:1 against it', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  /** Reaches the control by Tab, as only a keyboard shows the ring, and measures its ring. */
  const expectRing = async (target: Locator, ground: string, name: string, solid = false) => {
    await reg.tabFromTopTo(target);
    await expectStill(reg.page);
    const ring = await ringOf(target);
    expect(ring.ground, `the ground of ${name}`).toBe(ground);
    expect(ring.width, `the width of the ring of ${name}`).toBeGreaterThanOrEqual(2);
    expect(ring.onGround, `the ring of ${name} on its ground`).toBeGreaterThanOrEqual(MIN_CONTRAST);
    // Any other control has a light face, and its ring is told from it by the line measured above.
    if (solid && ring.onControl !== null) {
      expect(ring.onControl, `the ring of ${name} on the control`).toBeGreaterThanOrEqual(
        MIN_CONTRAST,
      );
    }
  };
  await reg.goto();
  await expectSolid(reg, laneButton(reg, 'Load sample'), 'no lane');
  await expectRing(laneButton(reg, 'Load sample'), GREY, 'a solid button on grey', true);
  await expectRing(laneButton(reg, 'Start empty'), GREY, 'an outlined button on grey');

  const lane = await reg.startLane('sample');
  const code = await reg.issueCode();
  const { card } = await newCard(reg, server, lane, coffee, ONE_COFFEE);
  await expectSolid(reg, firstOf(card), 'an open request');
  await expectRing(firstOf(card), YELLOW, 'a solid button on yellow', true);
  await expectRing(reg.cardButton(card, 'Decline'), YELLOW, 'an outlined button on yellow');
  await expectRing(reg.quantityField(coffee), YELLOW, 'the field of the marked line');
  await expectRing(reg.removeButton(coffee), YELLOW, 'a button of the marked line');
  await expectRing(reg.quantityField(rice), WHITE, 'a field on white');
  await expectRing(reg.setQuantityButton(rice), WHITE, 'a button on white');
  await expectRing(discountButton(reg), WHITE, 'the discount button');
  await expectRing(reg.scanButton(tea), GREY, 'a scan tile');
  await expectRing(reg.chimeCheckbox(), GREY, 'the chime setting');
  await expectRing(reg.checkoutButton('End'), GREY, 'a checkout button');

  server.pendingCaller(code);
  await expectSolid(reg, pairingButton(reg, 'Accept caller'), 'a pending caller');
  await expectRing(pairingButton(reg, 'Accept caller'), YELLOW, 'Accept caller', true);
  await expectRing(pairingButton(reg, 'Reject caller'), YELLOW, 'Reject caller');
});

test('[T16] fields, scan tiles and outlined buttons have an edge of 3:1 on all four sides, and the large numbers 3:1 against what is behind them', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  const expectEdge = async (target: Locator, name: string) => {
    const sides = await edgesOf(target);
    expect(sides, name).toHaveLength(4);
    for (const side of sides) {
      expect(side, `the edge of ${name}`).toBeGreaterThanOrEqual(MIN_CONTRAST);
    }
  };
  const expectLegible = async (target: Locator, name: string) => {
    const { contrast, size } = await legibilityOf(target);
    expect(size, `${name} is large`).toBeGreaterThanOrEqual(LARGE_TEXT_PX);
    expect(contrast, `the contrast of ${name}`).toBeGreaterThanOrEqual(MIN_CONTRAST);
  };
  await reg.goto();
  await expectEdge(laneButton(reg, 'Start empty'), 'Start empty');
  const lane = await reg.startLane('sample');
  const code = await reg.issueCode();
  const digits = reg.section('Pairing').getByText([...code].join(' '));
  await expectLegible(digits, 'the pairing code');
  server.pendingCaller(code);
  await expect(pairingButton(reg, 'Reject caller')).toBeVisible();
  await expectEdge(pairingButton(reg, 'Reject caller'), 'Reject caller');

  const { card } = await newCard(reg, server, lane, coffee, ONE_COFFEE);
  for (const item of SAMPLE_ITEMS) {
    await expectEdge(reg.scanButton(item), `the scan tile of ${item.label}`);
    await expectEdge(reg.quantityField(item), `the field of ${item.label}`);
    await expectLegible(reg.lineQuantity(item), `the quantity of ${item.label}`);
  }
  await expectEdge(discountButton(reg), 'the discount button');
  await expectEdge(reg.cardButton(card, 'Check with shopper'), 'Check with shopper');
  await expectEdge(reg.cardButton(card, 'Decline'), 'Decline');
  await expectEdge(reg.checkoutButton('End'), 'End');
  await expectEdge(reg.checkoutButton('Reset'), 'Reset');
  await expectLegible(
    reg.section('Total').getByText(rupees(SAMPLE_TOTAL_PAISE)),
    'the running total',
  );
  // The numbers of the change, and its arrow, whose size is that of the text it stands in.
  const drawn = await drawnChange(card);
  expect(drawn.map(({ part }) => part)).toEqual(['2', 'arrow', '1']);
  for (const { part, size, contrast } of drawn) {
    expect(size, `${part} of the change is large`).toBeGreaterThanOrEqual(LARGE_TEXT_PX);
    expect(contrast, `the contrast of ${part} of the change`).toBeGreaterThanOrEqual(MIN_CONTRAST);
  }
});

/*
 * Forced colours
 */

/** The lines drawn at and in a bill line, each as its place, style and width: no colour. */
async function linesOf(row: Locator): Promise<string[]> {
  return row.evaluate((element) => {
    const found: string[] = [];
    [element, ...Array.from(element.querySelectorAll('th, td, th *, td *'))]
      .filter((each) => each.closest('button, input') === null)
      .forEach((each) => {
        for (const pseudo of [null, '::before', '::after']) {
          const style = getComputedStyle(each, pseudo);
          if (pseudo !== null && (style.content === 'none' || style.content === 'normal')) continue;
          const add = (place: string, kind: string, width: string) => {
            if (kind === 'none' || kind === 'hidden' || Number.parseFloat(width) === 0) return;
            found.push(`${each.tagName.toLowerCase()}${pseudo ?? ''} ${place} ${kind} ${width}`);
          };
          add('top', style.borderTopStyle, style.borderTopWidth);
          add('right', style.borderRightStyle, style.borderRightWidth);
          add('bottom', style.borderBottomStyle, style.borderBottomWidth);
          add('left', style.borderLeftStyle, style.borderLeftWidth);
          add('outline', style.outlineStyle, style.outlineWidth);
        }
      });
    return found.sort();
  });
}

test('[T16] with forced colours the marked line has a line the others lack, and a solid button and an outlined one are buttons with an edge', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister, { forcedColors: 'active' });
  const { page } = reg;
  await reg.goto();
  expect(await page.evaluate(() => matchMedia('(forced-colors: active)').matches)).toBe(true);
  const expectButton = async (button: Locator, name: string) => {
    await expect(button).toHaveRole('button');
    for (const side of await edgesOf(button)) {
      expect(side, `the edge of ${name}`).toBeGreaterThanOrEqual(MIN_CONTRAST);
    }
  };
  await expectButton(laneButton(reg, 'Load sample'), 'the solid Load sample');
  await expectButton(laneButton(reg, 'Start empty'), 'the outlined Start empty');

  const lane = await reg.startLane('sample');
  const before = new Map<string, string[]>();
  for (const item of SAMPLE_ITEMS) before.set(item.sku, await linesOf(reg.basketRow(item)));
  const { card } = await newCard(reg, server, lane, coffee, ONE_COFFEE);
  await expect(reg.basketRow(coffee)).toContainText('Shopper asks for 1');
  for (const item of SAMPLE_ITEMS) {
    const lines = await linesOf(reg.basketRow(item));
    const plain = before.get(item.sku);
    if (item.sku === coffee.sku) {
      expect(lines, 'the marked line has a line of its own').not.toEqual(plain);
      expect(lines.length, 'a line more, not one fewer').toBeGreaterThanOrEqual(plain?.length ?? 0);
    } else {
      expect(lines, `the ${item.name} line is as it was`).toEqual(plain);
    }
  }
  await expectButton(reg.cardButton(card, 'Change to 1'), 'the solid Change to 1');
  await expectButton(reg.cardButton(card, 'Decline'), 'the outlined Decline');

  // On a phone each line of the bill is a block, and the marked one still differs by a line.
  await resize(reg, { width: 390, height: 844 });
  const plain = await linesOf(reg.basketRow(rice));
  expect(await linesOf(reg.basketRow(bread)), 'two lines without a request').toEqual(plain);
  const marked = await linesOf(reg.basketRow(coffee));
  expect(marked, 'the marked line has a line of its own').not.toEqual(plain);
  expect(marked.length, 'a line more, not one fewer').toBeGreaterThanOrEqual(plain.length);
});

// With the text at twice its size on a narrow screen the words, and not the least height of a button,
// say how large it is: there an edge that takes room of its own shows.
for (const { size, doubled } of [
  { size: DESK, doubled: false },
  { size: { width: 1280, height: 720 }, doubled: false },
  { size: { width: 320, height: 640 }, doubled: true },
]) {
  test(`[T16] with forced colours at ${String(size.width)} pixels wide${doubled ? ' and text at twice its size' : ''} each solid button has a heavier edge than the outlined one beside it, and keeps its size and the place of its words`, async ({
    openRegister,
    server,
  }) => {
    /** The shape of each solid button, and of the outlined button beside it, along a checkout. */
    const shapes = async (forcedColors: 'active' | 'none') => {
      const reg = await openLook(openRegister, { viewport: size, forcedColors });
      const found: { name: string; solid: ButtonShape; outlined: ButtonShape }[] = [];
      const add = async (name: string, solid: Locator, outlined: Locator) => {
        await expectStill(reg.page);
        if (forcedColors === 'none') await expectSolid(reg, solid, name);
        found.push({ name, solid: await shapeOf(solid), outlined: await shapeOf(outlined) });
      };
      await reg.goto();
      if (doubled) await doubleText(reg.page);
      await add('Load sample', laneButton(reg, 'Load sample'), laneButton(reg, 'Start empty'));
      const lane = await reg.startLane('sample');
      server.pendingCaller(await reg.issueCode());
      const accept = pairingButton(reg, 'Accept caller');
      await expect(accept).toBeVisible();
      await add('Accept caller', accept, pairingButton(reg, 'Reject caller'));
      await accept.click();
      await expect(reg.section('Pairing')).toContainText(PAIRING_TEXT.linked);
      const { card } = await newCard(reg, server, lane, coffee, ONE_COFFEE);
      await add('Change to 1', firstOf(card), reg.cardButton(card, 'Decline'));
      await verifyCoffee(reg, card);
      await add('Ready', reg.checkoutButton('Ready for review'), reg.checkoutButton('End'));
      const review = await newCard(reg, server, lane, rice, { kind: 'discountReview' });
      await add('Apply', firstOf(review.card), reg.cardButton(review.card, 'Decline'));
      return found;
    };
    const usual = await shapes('none');
    const forced = await shapes('active');
    expect(forced.map(({ name }) => name)).toEqual(usual.map(({ name }) => name));
    for (const [index, { name, solid, outlined }] of forced.entries()) {
      // A whole pixel more on every side, so that it is seen on any screen.
      expect
        .soft(Math.min(...solid.edge), `the edge of ${name}`)
        .toBeGreaterThanOrEqual(Math.max(...outlined.edge) + 1);
      const same = usual[index]?.solid;
      for (const part of ['width', 'height', 'wordsLeft', 'wordsTop'] as const) {
        expect.soft(solid[part], `${part} of ${name}`).toBeCloseTo(same?.[part] ?? Number.NaN, 1);
      }
    }
  });
}

test('[T16] with two-digit quantities the numbers of a change stay whole, in one row and inside their card, from 1440 to 320 pixels wide', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  const lane = await reg.startLane('sample');
  await reg.setLineQuantity(coffee, 88);
  const { card } = await newCard(reg, server, lane, coffee, { kind: 'setQuantity', quantity: 80 });
  expect((await drawnChange(card)).map(({ part }) => part)).toEqual(['88', 'arrow', '80']);
  await expectStill(reg.page);
  for (const size of SIZES) {
    await resize(reg, size);
    await expectSound(reg, named(size, 'a change of two-digit quantities'));
    const { height, line, past } = await drawnRow(card);
    expect.soft(past, named(size, 'pixels past the card')).toBeLessThanOrEqual(0);
    // One pixel is for the browser's rounding of a height to whole pixels.
    expect
      .soft(height, named(size, 'the height of the numbers, with none broken into its digits'))
      .toBeLessThanOrEqual(line + 1);
  }
});
