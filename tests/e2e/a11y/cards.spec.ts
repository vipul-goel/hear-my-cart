import type { LaneLabel } from '@hear-my-cart/contracts';
import type { Locator } from '@playwright/test';

import {
  ITEMS,
  expect,
  test,
  type CreatedRequest,
  type DemoItem,
  type RegisterPage,
  type SeamProposal,
  type ServerSide,
} from '../register/fixtures.js';
import { CARD_STATUS, PAIRING_TEXT } from '../staffed/words.js';
import {
  advanceLive,
  cardStatusWords,
  expectAccessible,
  expectCardAnnounced,
  newCard,
  pressWithKeyboard,
  withdraw,
} from './support.js';

/*
 * The request cards of each type in each state they can reach (docs/TEST_PLAN.md T16,
 * docs/FEATURES.md sections 7.2 to 7.4): axe with the WCAG 2.2 AA rule set, the announcement of
 * each change, and the decisions taken from the keyboard. tests/e2e/register/a11y.spec.ts scans a
 * quantity card in most states and one other type in each of the rest; these tests scan the other
 * pairs of type and state.
 */

/** The receipt is held this long on the server's clock, so that a card is seen while QUEUED. */
const RECEIPT_HOLD_MS = 1_000;

/** The pre-approval expiry: 120 seconds after QUEUED (docs/FEATURES.md section 7.5). */
const EXPIRY_MS = 120_000;

/** The step of the server's clock that keeps a held register write inside the named state. */
const COMMIT_STEP_MS = 10_000;

interface CardType {
  readonly name: string;
  readonly item: DemoItem;
  readonly proposal: SeamProposal;
}

const QUANTITY: CardType = {
  name: 'quantity',
  item: ITEMS.coffee,
  proposal: { kind: 'setQuantity', quantity: 1 },
};
const REMOVAL: CardType = { name: 'removal', item: ITEMS.bread, proposal: { kind: 'remove' } };
const PRICE: CardType = {
  name: 'price review',
  item: ITEMS.tea,
  proposal: { kind: 'priceReview' },
};
const RICE: CardType = {
  name: 'rice discount review',
  item: ITEMS.rice,
  proposal: { kind: 'discountReview' },
};
/** A discount review of an item with no offer: the card offers no discount to apply. */
const NO_OFFER: CardType = {
  name: "another offer's review",
  item: ITEMS.filterCoffee,
  proposal: { kind: 'discountReview' },
};

type Ending =
  'declined' | 'withdrawn' | 'stale' | 'reviewed' | 'expired' | 'failed' | 'verifiedByHand';

// Each test opens a lane of its own, so the tests of this file can run side by side.
test.describe.configure({ mode: 'parallel' });

/** A lane with the sample lines, and the filter coffee the sample leaves out when it is needed. */
async function openLane(reg: RegisterPage, type: CardType): Promise<LaneLabel> {
  const lane = await reg.startLane('sample');
  if (type.item.sampleQuantity === 0) {
    await reg.scanButton(type.item).click();
    await expect(reg.lineQuantity(type.item)).toHaveText('1');
  }
  return lane;
}

/** The card's primary action: the first of its controls. */
function primaryOf(card: Locator): Locator {
  return card.getByRole('button').first();
}

async function expectControlsOff(card: Locator): Promise<void> {
  const controls = await card.getByRole('button').all();
  expect(controls.length, 'the card keeps its controls').toBeGreaterThan(0);
  for (const control of controls) await expect(control).toBeDisabled();
}

/** Brings the card's request to `ending`, and returns what its status line then has to match. */
async function close(
  reg: RegisterPage,
  server: ServerSide,
  type: CardType,
  ending: Ending,
  created: CreatedRequest,
  card: Locator,
): Promise<RegExp> {
  switch (ending) {
    case 'declined':
      await pressWithKeyboard(reg, reg.cardButton(card, 'Decline'));
      return /declined/i;
    case 'withdrawn':
      await withdraw(server, created);
      return /withdrawn/i;
    case 'stale': {
      const quantity = Number(await reg.lineQuantity(type.item).innerText());
      await reg.setLineQuantity(type.item, quantity + 1);
      return /stale/i;
    }
    case 'reviewed':
      await pressWithKeyboard(reg, reg.cardButton(card, 'Reviewed, no change'), 'Space');
      return /reviewed/i;
    case 'expired':
      await advanceLive(reg, server, EXPIRY_MS);
      return /expired/i;
    case 'failed':
      await server.setCommitFault(created.lane, {
        kind: 'reject',
        rejection: 'quantityOutOfRange',
      });
      await pressWithKeyboard(reg, primaryOf(card));
      return /failed/i;
    case 'verifiedByHand':
      if (type.proposal.kind === 'setQuantity') {
        await reg.setLineQuantity(type.item, type.proposal.quantity);
      } else if (type.proposal.kind === 'remove') {
        await reg.removeButton(type.item).click();
      } else {
        await reg
          .section('Discounts')
          .getByRole('button', { name: new RegExp(`discount to ${type.item.name}`) })
          .click();
      }
      return new RegExp(`^${CARD_STATUS.verifiedByHand.replace('.', '\\.')}$`);
  }
}

/** Scans and hears one card while QUEUED, DELIVERED and DISCUSS, and returns it in DISCUSS. */
async function walkOpenStates(
  reg: RegisterPage,
  server: ServerSide,
  lane: LaneLabel,
  type: CardType,
): Promise<{ readonly created: CreatedRequest; readonly card: Locator }> {
  await server.setReceiptFault(lane, { kind: 'delay', delayMs: RECEIPT_HOLD_MS });
  const created = await server.createRequest(lane, { sku: type.item.sku }, type.proposal);
  const card = reg.card(type.item);
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.queued);
  await expectCardAnnounced(reg, card, CARD_STATUS.queued);
  await expectAccessible(reg, `a QUEUED ${type.name} card`);
  await reg.frames.waitForCommand(
    'CardRendered',
    (command) => command.requestId === created.requestId,
  );
  await reg.sync();
  await server.advance(RECEIPT_HOLD_MS);
  await server.clearFaults(lane);

  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.delivered);
  await expectCardAnnounced(reg, card, CARD_STATUS.delivered);
  await expectAccessible(reg, `a DELIVERED ${type.name} card`);

  await pressWithKeyboard(reg, reg.cardButton(card, 'Check with shopper'), 'Space');
  const discuss = await cardStatusWords(reg, card, /shopper/i);
  await expectCardAnnounced(reg, card, discuss);
  await expectAccessible(reg, `a ${type.name} card being discussed`);
  return { created, card };
}

/**
 * Takes one card after another to each of `endings`: all controls off, the change and the switching
 * off announced, no unresolved marker left, and no axe violation. With `open`, the first card is
 * also scanned in each state before the cashier decides.
 */
async function walk(
  reg: RegisterPage,
  server: ServerSide,
  lane: LaneLabel,
  type: CardType,
  endings: readonly Ending[],
  { open }: { readonly open: boolean },
): Promise<void> {
  let current = open ? await walkOpenStates(reg, server, lane, type) : null;
  for (const ending of endings) {
    const { created, card } =
      current ?? (await newCard(reg, server, lane, type.item, type.proposal));
    current = null;
    const pattern = await close(reg, server, type, ending, created, card);
    const words = await cardStatusWords(reg, card, pattern);
    await expectControlsOff(card);
    await expectCardAnnounced(reg, card, words);
    // A failed card's controls went off at the approval, before the failure was known.
    if (ending !== 'failed') await expect(reg.announcer()).toContainText(/disabled/i);
    await expect(reg.unresolvedMarkers()).toHaveCount(0);
    await expectAccessible(reg, `a ${type.name} card ${ending}`);
    await server.clearFaults(lane);
  }
}

test('[T16] a quantity card that is declined, that fails or that a manual edit verifies keeps no axe violation and announces each change', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await openLane(reg, QUANTITY);
  await walk(reg, server, lane, QUANTITY, ['declined', 'failed', 'verifiedByHand'], {
    open: false,
  });
});

test('[T16] a removal card has no axe violation while it waits, is discussed, or is withdrawn, stale, expired or verified by a manual removal, and each change is announced', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await openLane(reg, REMOVAL);
  await walk(reg, server, lane, REMOVAL, ['withdrawn', 'stale', 'expired', 'verifiedByHand'], {
    open: true,
  });
});

test('[T16] a price review card has no axe violation while it waits, is discussed, or is declined, withdrawn, stale or expired, and each change is announced', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await openLane(reg, PRICE);
  await walk(reg, server, lane, PRICE, ['declined', 'withdrawn', 'stale', 'expired'], {
    open: true,
  });
});

test('[T16] a rice discount review card has no axe violation while it waits, is discussed, or is declined, withdrawn, stale, reviewed, expired or verified by hand, and each change is announced', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await openLane(reg, RICE);
  await walk(
    reg,
    server,
    lane,
    RICE,
    ['declined', 'withdrawn', 'stale', 'reviewed', 'expired', 'verifiedByHand'],
    { open: true },
  );
});

test("[T16] another offer's review card offers only keyboard controls that exist, has no axe violation in any state it can reach, and announces each change", async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await openLane(reg, NO_OFFER);
  const { created, card } = await newCard(reg, server, lane, NO_OFFER.item, NO_OFFER.proposal);
  const controls = card.getByRole('button');
  await expect(controls).toHaveCount(3);
  await expect(card.getByRole('button', { name: /^Apply/ })).toHaveCount(0);
  for (const [index, name] of [
    /^Reviewed, no change/,
    /^Check with shopper/,
    /^Decline/,
  ].entries()) {
    await expect(controls.nth(index)).toHaveAccessibleName(name);
    await reg.tabFromTopTo(controls.nth(index));
  }
  await withdraw(server, created);
  const withdrawn = await cardStatusWords(reg, card, /withdrawn/i);
  await expectCardAnnounced(reg, card, withdrawn);
  await expectAccessible(reg, `a WITHDRAWN ${NO_OFFER.name} card`);

  // A second review of the same line, now scanned in every state.
  await server.setReceiptFault(lane, { kind: 'delay', delayMs: RECEIPT_HOLD_MS });
  const queued = await server.createRequest(lane, { sku: NO_OFFER.item.sku }, NO_OFFER.proposal);
  const second = reg.card(NO_OFFER.item);
  await expect(reg.cardStatus(second)).toHaveText(CARD_STATUS.queued);
  await expectCardAnnounced(reg, second, CARD_STATUS.queued);
  await expectAccessible(reg, `a QUEUED ${NO_OFFER.name} card`);
  await reg.frames.waitForCommand(
    'CardRendered',
    (command) => command.requestId === queued.requestId,
  );
  await reg.sync();
  await server.advance(RECEIPT_HOLD_MS);
  await server.clearFaults(lane);
  await expect(reg.cardStatus(second)).toHaveText(CARD_STATUS.delivered);
  await expectAccessible(reg, `a DELIVERED ${NO_OFFER.name} card`);
  await pressWithKeyboard(reg, reg.cardButton(second, 'Check with shopper'), 'Space');
  const discuss = await cardStatusWords(reg, second, /shopper/i);
  await expectCardAnnounced(reg, second, discuss);
  await expectAccessible(reg, `a ${NO_OFFER.name} card being discussed`);
  await pressWithKeyboard(reg, reg.cardButton(second, 'Reviewed, no change'));
  const reviewed = await cardStatusWords(reg, second, /reviewed/i);
  await expectControlsOff(second);
  await expectCardAnnounced(reg, second, reviewed);
  await expectAccessible(reg, `a reviewed ${NO_OFFER.name} card`);

  await walk(reg, server, lane, NO_OFFER, ['declined', 'stale', 'expired'], { open: false });
});

/**
 * Approves the card's primary action from DISCUSS with the keyboard, with the register write held,
 * and follows it through APPROVED_PENDING, UNCERTAIN and VERIFIED.
 */
async function walkApproval(
  reg: RegisterPage,
  server: ServerSide,
  lane: LaneLabel,
  type: CardType,
  card: Locator,
): Promise<void> {
  await pressWithKeyboard(reg, reg.cardButton(card, 'Check with shopper'), 'Space');
  await cardStatusWords(reg, card, /shopper/i);
  await server.setCommitFault(lane, { kind: 'delay', delayMs: 3 * COMMIT_STEP_MS });
  await pressWithKeyboard(reg, primaryOf(card));
  for (const [state, pattern, step] of [
    ['APPROVED_PENDING', /waiting for the register/i, COMMIT_STEP_MS],
    ['UNCERTAIN', /may or may not/i, 2 * COMMIT_STEP_MS],
    ['VERIFIED', /verified/i, 0],
  ] as const) {
    const words = await cardStatusWords(reg, card, pattern);
    await expectControlsOff(card);
    await expectCardAnnounced(reg, card, words);
    await expectAccessible(reg, `a ${state} ${type.name} card`);
    await advanceLive(reg, server, step);
  }
  await server.clearFaults(lane);
}

test('[T16] a removal card that fails, or is approved from the discussion by keyboard and waits, is unconfirmed and is verified, has no axe violation and announces each change', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await openLane(reg, REMOVAL);
  await walk(reg, server, lane, REMOVAL, ['failed'], { open: false });
  const { card } = await newCard(reg, server, lane, REMOVAL.item, REMOVAL.proposal);
  await walkApproval(reg, server, lane, REMOVAL, card.last());
  await expect(reg.basketRow(REMOVAL.item)).toHaveCount(0);
});

test('[T16] a rice discount review card approved from the discussion by keyboard has no axe violation while it waits, is unconfirmed and is verified, and announces each change', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await openLane(reg, RICE);
  const { card } = await newCard(reg, server, lane, RICE.item, RICE.proposal);
  await walkApproval(reg, server, lane, RICE, card);
});

test('[T16] a card that expired because the call ended, and one that expired because the lane was cancelled, have their controls off, are announced and have no axe violation, the second on a closed basket', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await openLane(reg, RICE);
  const pairing = reg.section('Pairing');
  const caller = server.pendingCaller(await reg.issueCode());
  await pairing.getByRole('button', { name: 'Accept caller', exact: true }).click();
  await expect(pairing).toContainText(PAIRING_TEXT.linked);

  const first = await newCard(reg, server, lane, RICE.item, RICE.proposal);
  // The two reports a call that hangs up makes, in the order the server makes them.
  server.services.requests.callEnded(first.created.scope);
  server.services.pairing.callEnded(caller);
  const callEnded = await cardStatusWords(reg, first.card, /call ended/i);
  await expectControlsOff(first.card);
  await expectCardAnnounced(reg, first.card, callEnded);
  await expect(reg.announcer()).toContainText(/disabled/i);
  await expect(reg.unresolvedMarkers()).toHaveCount(0);
  await expectAccessible(reg, 'a card that expired because the call ended');

  const second = await newCard(reg, server, lane, QUANTITY.item, QUANTITY.proposal);
  await pressWithKeyboard(reg, reg.checkoutButton('End'));
  const cancelled = await cardStatusWords(reg, second.card, /lane was cancelled/i);
  await expect(reg.basketState()).toHaveText('Basket state: Closed');
  await expectControlsOff(second.card);
  await expectCardAnnounced(reg, second.card, cancelled);
  await expect(reg.announcer()).toContainText(/disabled/i);
  await expect(reg.cards()).toHaveCount(1);
  await expect(reg.earlierRequests()).toHaveText([
    `${RICE.item.label}. Check for a discount: the catalog offers ₹40.00 off. ${callEnded}`,
  ]);
  await expectAccessible(reg, 'a closed basket that still shows its last card');
});

test('[T16] an open card after earlier requests of the four other types: each control of the five has its own name, Tab reaches only the open card, one unresolved marker stays and axe finds no violation', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await openLane(reg, NO_OFFER);
  // A lane holds one open request at a time. Each closed card becomes an earlier request, in words
  // and without controls, when the next one arrives.
  const names: string[] = [];
  for (const [type, ending] of [
    [QUANTITY, 'withdrawn'],
    [REMOVAL, 'declined'],
    [PRICE, 'reviewed'],
    [RICE, 'withdrawn'],
  ] as const) {
    const { created, card } = await newCard(reg, server, lane, type.item, type.proposal);
    const pattern = await close(reg, server, type, ending, created, card);
    await expect(reg.cardStatus(card)).toHaveText(pattern);
    names.push(...(await card.getByRole('button').allTextContents()));
  }
  const { card: open } = await newCard(reg, server, lane, NO_OFFER.item, NO_OFFER.proposal);

  await expect(reg.cards()).toHaveCount(1);
  await expect(reg.cards().getByRole('heading', { level: 3 })).toHaveText([NO_OFFER.item.label]);
  await expect(reg.earlierRequests()).toHaveText([
    `${RICE.item.label}. Check for a discount: the catalog offers ₹40.00 off. Withdrawn by the shopper.`,
    `${PRICE.item.label}. Review the price against the catalog. Reviewed, no change.`,
    `${REMOVAL.item.label}. Remove the item: quantity from 1 to 0. Declined.`,
    `${QUANTITY.item.label}. Change the quantity from 2 to 1. Withdrawn by the shopper.`,
  ]);
  await expect(reg.unresolvedMarkers()).toHaveCount(1);
  await expect(reg.unresolvedMarkers()).toContainText(NO_OFFER.item.label);
  await expectCardAnnounced(reg, open, CARD_STATUS.delivered);

  names.push(...(await open.getByRole('button').allTextContents()));
  expect(names.length, 'the cards keep every control').toBe(16);
  expect(new Set(names).size, `control names: ${names.join(' | ')}`).toBe(names.length);

  const enabled = open.getByRole('button');
  await expect(reg.cards().getByRole('button', { disabled: false })).toHaveCount(3);
  await expect(reg.section('Requests').getByRole('button')).toHaveCount(3);
  // The stop before the open card's first control is outside the Requests section.
  await reg.tabFromTopTo(enabled.nth(0));
  await reg.page.keyboard.press('Shift+Tab');
  expect(
    await reg.page.evaluate(() => document.activeElement?.closest('section')?.id),
    'the section of the stop before the open card',
  ).not.toBe('panel-requests');
  await reg.page.keyboard.press('Tab');
  await expect(enabled.nth(0)).toBeFocused();
  for (const index of [1, 2]) {
    await reg.page.keyboard.press('Tab');
    await expect(enabled.nth(index)).toBeFocused();
  }
  await reg.page.keyboard.press('Tab');
  await expect(reg.checkoutButton('Ready for review')).toBeFocused();

  await expectAccessible(reg, 'an open card and four earlier requests on one screen');
});
