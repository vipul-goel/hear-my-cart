import type { LaneLabel, RequestStatus } from '@hear-my-cart/contracts';
import type { Locator } from '@playwright/test';

import { axeViolations } from './axe.js';
import {
  ITEMS,
  PHASE_TEXT,
  SAMPLE_ITEMS,
  SAMPLE_TOTAL_PAISE,
  expect,
  rupees,
  test,
  type CreatedRequest,
  type DemoItem,
  type RegisterPage,
  type SeamProposal,
  type SectionName,
  type ServerSide,
} from './fixtures.js';

/*
 * The register's keyboard and accessibility checks (docs/TEST_PLAN.md T16 and section 12;
 * docs/FEATURES.md F09 and section 7; docs/TRD.md section 12; docs/EDGE_CASES.md EC-A11Y), in a
 * real browser against the real server.
 *
 * Automation checks what it can see: each action reached with Tab and used with Enter, Space, the
 * arrow keys or typing alone; axe with the WCAG 2.2 AA rule set in each lane and card state; the
 * live region's markup and what it holds; that focus stays where it was; that each status is given
 * in words; and that a card still arrives with the chime off or failing. How a screen reader speaks
 * the page, and whether a person can use it, stay human checks (docs/TEST_PLAN.md sections 2 and 12).
 */

/** The label of the chime setting, which is in no section. */
const CHIME = 'Play a chime when a new request arrives';

/**
 * The register's sections in screen order, with the chime setting between Checkout and the earlier
 * requests (docs/FEATURES.md section 7.1, docs/TRD.md section 12).
 */
const SCREEN_ORDER: readonly (SectionName | typeof CHIME)[] = [
  'Lane',
  'Pairing',
  'Catalog',
  'Basket',
  'Discounts',
  'Total',
  'Requests',
  'Checkout',
  CHIME,
  'Earlier requests',
];

/**
 * How long the server holds a card's render receipt on its clock, so that the page can be seen with
 * the card QUEUED before the receipt goes through.
 */
const RECEIPT_HOLD_MS = 1_000;

/**
 * The longest step of the server's clock between two heartbeats from the page. A live register sends
 * one every 5 seconds, and the server judges the feed stale after 15 seconds without one
 * (docs/FEATURES.md section 7.5).
 */
const CLOCK_STEP_MS = 10_000;

/** The pre-approval expiry: 120 seconds after QUEUED (docs/FEATURES.md section 7.5). */
const EXPIRY_MS = 120_000;

/** An idle cashier session ends after 30 minutes, with a warning 2 minutes before (section 7.5). */
const IDLE_END_MS = 30 * 60_000;
const IDLE_WARNING_MS = IDLE_END_MS - 2 * 60_000;

/** How long a wait for the server's state lasts. */
const SETTLE_MS = 15_000;

/*
 * Helpers
 */

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The fixture's offer for an item; fails for an item that has none. */
function offerOf(item: DemoItem): number {
  if (item.offerDiscountPaise === null) {
    throw new Error(`The demo data has no offer for ${item.label}.`);
  }
  return item.offerDiscountPaise;
}

/** The running total line for an amount in paise. */
function totalLine(paise: number): string {
  return `Running total: ${rupees(paise)}`;
}

/**
 * A new card's visual indicator is given in words: an element of the card whose own text has the
 * word "new" is shown.
 */
async function expectMarkedNew(card: Locator): Promise<void> {
  await expect(card.getByText(/\bnew\b/i).first(), 'the card is marked new in words').toBeVisible();
}

/** Runs axe with the WCAG 2.2 AA rule set over the page as it is, and expects no violation. */
async function expectNoAxeViolations(reg: RegisterPage, state: string): Promise<void> {
  expect(await axeViolations(reg.page), `axe violations with ${state}`).toEqual([]);
}

/** Presses Tab from the top of the page until `target` has focus, then presses `key` on it. */
async function pressFromTop(
  reg: RegisterPage,
  target: Locator,
  key: 'Enter' | 'Space',
): Promise<void> {
  await reg.tabFromTopTo(target);
  await reg.page.keyboard.press(key);
}

/**
 * After the cashier's own action, focus is still on the control pressed, or falls to the page when
 * that control was switched off; it never moves to another control.
 */
async function expectFocusKept(pressed: Locator): Promise<void> {
  const kept = await pressed.evaluate(
    (element) => document.activeElement === element || document.activeElement === document.body,
  );
  expect(kept, 'focus moved to another element after the action').toBe(true);
}

/** Waits until the server holds the request in `status`. */
async function expectStatus(
  server: ServerSide,
  created: CreatedRequest,
  status: RequestStatus,
): Promise<void> {
  await expect
    .poll(() => server.request(created).status, {
      message: `the request becomes ${status}`,
      timeout: SETTLE_MS,
    })
    .toBe(status);
}

/** The words a card's status line shows now. */
async function statusWords(reg: RegisterPage, card: Locator): Promise<string> {
  return (await reg.cardStatus(card).innerText()).trim();
}

/**
 * Waits until the server holds the request in `status` and the card's status line no longer shows
 * `before`, and, when `words` is given, until the line matches it. Returns the words it shows then.
 */
async function shownChange(
  reg: RegisterPage,
  server: ServerSide,
  created: CreatedRequest,
  card: Locator,
  status: RequestStatus,
  before: string,
  words?: RegExp,
): Promise<string> {
  await expectStatus(server, created, status);
  const line = reg.cardStatus(card);
  await expect(line, `the card shows the change to ${status}`).not.toHaveText(before);
  if (words !== undefined) await expect(line, `the card says ${status} in words`).toHaveText(words);
  return statusWords(reg, card);
}

/** The live region gives a card's change: the card's item and the words its status line shows. */
async function expectAnnounced(reg: RegisterPage, item: DemoItem, words: string): Promise<void> {
  const message = `the change of the ${item.label} card is announced`;
  await expect(reg.announcer(), message).toContainText(item.label);
  await expect(reg.announcer(), message).toContainText(words);
}

/** A card on the page, with its request and the words its status line shows. */
interface ShownCard {
  readonly created: CreatedRequest;
  readonly card: Locator;
  readonly words: string;
}

/**
 * A request the seam creates on an item's line, and its card once the page shows it DELIVERED. The
 * server holds the card's render receipt until the page has shown the card QUEUED (`whileQueued`
 * runs then), and then lets it through, so the page is seen in both states and no control is pressed
 * before the page shows the request's current version.
 */
async function deliveredCard(
  reg: RegisterPage,
  server: ServerSide,
  lane: LaneLabel,
  item: DemoItem,
  proposal: SeamProposal,
  whileQueued: (card: Locator) => Promise<void> = () => Promise.resolve(),
): Promise<ShownCard> {
  await server.setReceiptFault(lane, { kind: 'delay', delayMs: RECEIPT_HOLD_MS });
  const created = await server.createRequest(lane, { sku: item.sku }, proposal);
  // A closed card of the same item has made room for the new one once the page has sent its receipt.
  const card = reg.card(item).last();
  await expect(card).toBeVisible();
  await reg.frames.waitForCommand(
    'CardRendered',
    (command) => command.requestId === created.requestId,
  );
  await reg.sync();
  expect(server.request(created).status, 'the receipt is still held').toBe('QUEUED');
  const queued = await statusWords(reg, card);
  await whileQueued(card);
  await server.advance(RECEIPT_HOLD_MS);
  await server.clearFaults(lane);
  const words = await shownChange(reg, server, created, card, 'DELIVERED', queued);
  return { created, card, words };
}

/**
 * Once the page has sent a card's render receipt while the server holds the lane's receipts on its
 * clock: shows that the server still holds it, with the request QUEUED, then lets it through and
 * clears the lane's faults.
 */
async function releaseReceipt(
  reg: RegisterPage,
  server: ServerSide,
  created: CreatedRequest,
): Promise<void> {
  await reg.sync();
  expect(server.request(created).status, 'the receipt is still held').toBe('QUEUED');
  await server.advance(RECEIPT_HOLD_MS);
  await server.clearFaults(created.lane);
}

/**
 * What the live region says of a card, in the card's own words: `opening`, then the card's title,
 * its request line and `status`.
 */
async function announcementOf(
  reg: RegisterPage,
  card: Locator,
  opening: 'New request' | 'Request updated',
  status: string,
): Promise<string> {
  const title = (await card.getByRole('heading', { level: 3 }).innerText()).trim();
  const request = (await reg.cardRequest(card).innerText()).trim();
  return `${opening}: ${title}. ${request}. Status: ${status}`;
}

/**
 * Moves the server's clock by `ms` in steps no longer than CLOCK_STEP_MS, with a heartbeat from the
 * page before each, as a live register sends them, so that the register feed stays live.
 */
async function advanceLive(reg: RegisterPage, server: ServerSide, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= CLOCK_STEP_MS) {
    await reg.sync();
    await server.advance(Math.min(CLOCK_STEP_MS, left));
  }
}

/** The shopper withdraws the request, through the request service, as a call's keypress would. */
async function shopperWithdraws(server: ServerSide, created: CreatedRequest): Promise<void> {
  const { version } = server.request(created);
  const result = await server.services.requests.withdraw(created.scope, created.requestId, version);
  expect(result.ok, 'the request service took the withdrawal').toBe(true);
}

/** Every control of a card. */
async function cardControls(card: Locator): Promise<Locator[]> {
  return card.getByRole('button').all();
}

/*
 * The chime probes. Each runs in the page before the page's own scripts. The chime plays through a
 * Web Audio context, so a count of the contexts the page tries to make shows whether it was tried.
 */

interface ChimeProbe {
  chimeTries?: number;
}

/** Counts each audio context the page makes, and changes nothing else about it. */
function countChimeTries(): void {
  const probe = window as Window & ChimeProbe;
  const Native = window.AudioContext;
  probe.chimeTries = 0;
  class CountedAudioContext extends Native {
    constructor(options?: AudioContextOptions) {
      probe.chimeTries = (probe.chimeTries ?? 0) + 1;
      super(options);
    }
  }
  window.AudioContext = CountedAudioContext;
}

/** Audio fails, as on a browser that has none or refuses to start it; each try is counted. */
function failChimeAudio(): void {
  const probe = window as Window & ChimeProbe;
  probe.chimeTries = 0;
  class FailingAudioContext {
    constructor() {
      probe.chimeTries = (probe.chimeTries ?? 0) + 1;
      throw new Error('No audio on this browser.');
    }
  }
  window.AudioContext = FailingAudioContext as unknown as typeof AudioContext;
}

async function chimeTries(reg: RegisterPage): Promise<number> {
  return reg.page.evaluate(() => (window as Window & ChimeProbe).chimeTries ?? 0);
}

/*
 * Tab stops, read in the page
 */

/** The main region's tab stops in document order, and where focus is. */
interface TabStops {
  /** Each stop's visible text or label, for failure messages. */
  readonly names: readonly string[];
  /** The heading of each stop's section. */
  readonly sections: readonly string[];
  /** The index of the stop that has focus, or -1. */
  readonly focused: number;
  /** Whether the element with focus shows an outline or a ring. */
  readonly focusShown: boolean;
}

function readTabStops(): TabStops {
  const main = document.querySelector('main');
  const candidates =
    main === null
      ? []
      : Array.from(
          main.querySelectorAll<HTMLElement>(
            'a[href], button, input, select, textarea, [tabindex]',
          ),
        );
  const stops = candidates.filter(
    (element) =>
      element.tabIndex >= 0 && !element.matches(':disabled') && element.checkVisibility(),
  );
  const active = document.activeElement;
  const style = active instanceof HTMLElement ? getComputedStyle(active) : null;
  return {
    names: stops.map((element) =>
      (element instanceof HTMLInputElement
        ? (element.labels?.[0]?.textContent ?? '')
        : (element.textContent ?? '')
      ).trim(),
    ),
    sections: stops.map(
      (element) => element.closest('section')?.querySelector('h2')?.textContent ?? '',
    ),
    focused: stops.findIndex((element) => element === active),
    focusShown:
      style !== null &&
      ((style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0) ||
        style.boxShadow !== 'none'),
  };
}

/*
 * The card table (docs/FEATURES.md section 7.2): each card's controls, primary action first.
 */

interface CardRow {
  readonly item: DemoItem;
  readonly proposal: SeamProposal;
  readonly controls: readonly RegExp[];
}

const CARD_TABLE: readonly CardRow[] = [
  {
    item: ITEMS.coffee,
    proposal: { kind: 'setQuantity', quantity: 1 },
    controls: [/^Change to 1\b/, /^Check with shopper\b/, /^Decline\b/],
  },
  {
    item: ITEMS.bread,
    proposal: { kind: 'remove' },
    controls: [/^Remove bread\b/i, /^Check with shopper\b/, /^Decline\b/],
  },
  {
    item: ITEMS.tea,
    proposal: { kind: 'priceReview' },
    controls: [/^Reviewed, no change\b/, /^Check with shopper\b/, /^Decline\b/],
  },
  {
    item: ITEMS.rice,
    proposal: { kind: 'discountReview' },
    controls: [
      new RegExp(`^Apply ${escapeRegExp(rupees(offerOf(ITEMS.rice)))} rice discount\\b`, 'i'),
      /^Reviewed, no change\b/,
      /^Check with shopper\b/,
      /^Decline\b/,
    ],
  },
];

/*
 * Every action by keyboard alone (docs/FEATURES.md F09 criterion 1, docs/EDGE_CASES.md EC-A11Y-02)
 */

test('[T16] Start empty and the Load sample of a new basket work from the keyboard, and axe finds no violation before a lane opens, on an empty lane or on a sample lane', async ({
  openRegister,
}) => {
  const reg = await openRegister();
  await reg.goto();
  await expectNoAxeViolations(reg, 'no lane open');

  const lane = reg.section('Lane');
  await pressFromTop(reg, lane.getByRole('button', { name: 'Start empty', exact: true }), 'Enter');
  await reg.expectLive();
  await expect(reg.section('Basket').getByText('The basket is empty.')).toBeVisible();
  await expectNoAxeViolations(reg, 'an empty lane');

  await pressFromTop(reg, lane.getByRole('button', { name: 'Load sample', exact: true }), 'Enter');
  for (const item of SAMPLE_ITEMS) {
    await expect(reg.lineQuantity(item)).toHaveText(String(item.sampleQuantity));
  }
  await expect(reg.runningTotal()).toHaveText(totalLine(SAMPLE_TOTAL_PAISE));
  await expectNoAxeViolations(reg, 'a sample lane');
});

test('[T16] Load sample opens a lane with the sample lines from the keyboard', async ({
  openRegister,
}) => {
  const reg = await openRegister();
  await reg.goto();

  const load = reg.section('Lane').getByRole('button', { name: 'Load sample', exact: true });
  await pressFromTop(reg, load, 'Space');
  await reg.expectLive();
  for (const item of SAMPLE_ITEMS) {
    await expect(reg.lineQuantity(item)).toHaveText(String(item.sampleQuantity));
  }
  await expect(reg.runningTotal()).toHaveText(totalLine(SAMPLE_TOTAL_PAISE));
});

test('[T16] scan, the quantity field, Set quantity, Remove and the rice discount work from the keyboard', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const { coffee, rice, bread, tea } = ITEMS;

  // Scan: Enter on the item's Scan button.
  await pressFromTop(reg, reg.scanButton(tea), 'Enter');
  await expect(reg.lineQuantity(tea)).toHaveText(String(tea.sampleQuantity + 1));

  // A quantity: the arrow key steps the number field, and Enter sends its form.
  await reg.tabFromTopTo(reg.quantityField(coffee));
  await reg.page.keyboard.press('ArrowUp');
  await expect(reg.quantityField(coffee)).toHaveValue(String(coffee.sampleQuantity + 1));
  await reg.page.keyboard.press('Enter');
  await expect(reg.lineQuantity(coffee)).toHaveText(String(coffee.sampleQuantity + 1));

  // Set quantity: a typed value, then the next Tab stop is the line's Set quantity, and Space.
  await reg.tabFromTopTo(reg.quantityField(tea));
  await reg.page.keyboard.press('ControlOrMeta+A');
  await reg.page.keyboard.type('4');
  await expect(reg.quantityField(tea)).toHaveValue('4');
  expect(await reg.tabTo(reg.setQuantityButton(tea)), 'Tab presses from the field').toBe(1);
  await reg.page.keyboard.press('Space');
  await expect(reg.lineQuantity(tea)).toHaveText('4');

  // Remove: Enter on the line's Remove button.
  await pressFromTop(reg, reg.removeButton(bread), 'Enter');
  await expect(reg.basketRow(bread)).toHaveCount(0);

  // The rice offer: Enter on the Discounts section's button.
  const offer = offerOf(rice);
  const apply = reg.section('Discounts').getByRole('button', {
    name: `Apply ${rupees(offer)} discount to ${rice.label}`,
  });
  await pressFromTop(reg, apply, 'Enter');
  const expected =
    (coffee.sampleQuantity + 1) * coffee.unitPricePaise +
    rice.unitPricePaise -
    offer +
    4 * tea.unitPricePaise;
  await expect(reg.runningTotal()).toHaveText(totalLine(expected));
  await expect(reg.basketRow(rice)).toContainText(rupees(offer));
  expect(server.basket(lane).totalPaise).toBe(expected);
});

test('[T16] EC-A11Y-09: Issue code, Reject caller and Issue new code work from the keyboard, a pending caller is announced while focus stays put, and axe finds no violation with a code issued, a pending caller or a void code', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  await reg.startLane('sample');
  const pairing = reg.section('Pairing');

  await pressFromTop(
    reg,
    pairing.getByRole('button', { name: 'Issue code', exact: true }),
    'Enter',
  );
  const code = await reg.pairingCode();
  await expectNoAxeViolations(reg, 'a code issued');

  // The pending caller is announced, and focus stays on the scan button the cashier was using.
  const scanTea = reg.scanButton(ITEMS.tea);
  await reg.tabFromTopTo(scanTea);
  await expect(reg.announcer()).not.toContainText(/caller/i);
  server.pendingCaller(code);
  const accept = pairing.getByRole('button', { name: 'Accept caller', exact: true });
  const reject = pairing.getByRole('button', { name: 'Reject caller', exact: true });
  await expect(accept).toBeVisible();
  await expect(reject).toBeVisible();
  await expect(reg.announcer()).toContainText(/caller/i);
  await expect(scanTea).toBeFocused();
  await expectNoAxeViolations(reg, 'a pending caller');

  // Accept caller is reachable too; Reject caller is used.
  await reg.tabFromTopTo(accept);
  const mark = reg.frames.mark();
  await pressFromTop(reg, reject, 'Space');
  const sent = await reg.frames.waitForCommand('RejectPair', () => true, { since: mark });
  expect(await reg.frames.ackOf(sent.actionId)).toEqual({ outcome: 'applied' });
  const issueNew = pairing.getByRole('button', { name: 'Issue new code', exact: true });
  await expect(issueNew).toBeEnabled();
  await expect(pairing).toContainText(/void/i);
  await expectNoAxeViolations(reg, 'a void code');

  await pressFromTop(reg, issueNew, 'Enter');
  expect(await reg.pairingCode()).toMatch(/^\d{6}$/);
});

test('[T16] EC-A11Y-09: Accept caller works from the keyboard and links the call, and axe finds no violation with the call linked', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  await reg.startLane('sample');
  const pairing = reg.section('Pairing');
  const code = await reg.issueCode();

  const scanTea = reg.scanButton(ITEMS.tea);
  await reg.tabFromTopTo(scanTea);
  server.pendingCaller(code);
  const accept = pairing.getByRole('button', { name: 'Accept caller', exact: true });
  await expect(accept).toBeVisible();
  await expect(reg.announcer()).toContainText(/caller/i);
  await expect(scanTea).toBeFocused();

  const mark = reg.frames.mark();
  await pressFromTop(reg, accept, 'Enter');
  const sent = await reg.frames.waitForCommand('AcceptPair', () => true, { since: mark });
  expect(await reg.frames.ackOf(sent.actionId)).toEqual({ outcome: 'applied' });
  await expect(pairing).toContainText(/linked/i);
  await expect(pairing.getByRole('button', { name: 'Issue new code', exact: true })).toBeDisabled();
  await expectNoAxeViolations(reg, 'a linked call');
});

test('[T16] every control of each card in the card table is reached by Tab, and Check with shopper and Decline work from the keyboard on each card, with each change announced', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');

  for (const row of CARD_TABLE) {
    const { created, card, words } = await deliveredCard(reg, server, lane, row.item, row.proposal);
    const controls = card.getByRole('button');
    await expect(controls).toHaveCount(row.controls.length);
    for (const [index, name] of row.controls.entries()) {
      const control = controls.nth(index);
      await expect(control).toHaveAccessibleName(name);
      await reg.tabFromTopTo(control);
    }

    // Check with shopper: the request stays open, and the change is announced.
    const check = reg.cardButton(card, 'Check with shopper');
    await pressFromTop(reg, check, 'Space');
    const discuss = await shownChange(reg, server, created, card, 'DISCUSS', words, /shopper/i);
    await expectFocusKept(check);
    await expect(reg.announcer()).toContainText(row.item.label);
    await expect(reg.announcer()).toContainText(discuss);
    await expect(reg.unresolvedMarkers().filter({ hasText: row.item.label })).toHaveCount(1);

    // Decline: the card's controls are off, and that is announced too.
    const decline = reg.cardButton(card, 'Decline');
    await pressFromTop(reg, decline, 'Enter');
    const declined = await shownChange(
      reg,
      server,
      created,
      card,
      'DECLINED',
      discuss,
      /declined/i,
    );
    await expectFocusKept(decline);
    for (const control of await cardControls(card)) await expect(control).toBeDisabled();
    await expect(reg.announcer()).toContainText(row.item.label);
    await expect(reg.announcer()).toContainText(declined);
    await expect(reg.announcer()).toContainText(/disabled/i);
  }
});

test('[T16] Change to 1 on a quantity card works from the keyboard', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const { created, card, words } = await deliveredCard(reg, server, lane, ITEMS.coffee, {
    kind: 'setQuantity',
    quantity: 1,
  });

  const change = reg.cardButton(card, 'Change to 1');
  await pressFromTop(reg, change, 'Enter');
  await shownChange(reg, server, created, card, 'VERIFIED', words, /verified/i);
  await expect(reg.lineQuantity(ITEMS.coffee)).toHaveText('1');
  await expect(reg.runningTotal()).toHaveText(
    totalLine(SAMPLE_TOTAL_PAISE - ITEMS.coffee.unitPricePaise),
  );
  await expect(change).toBeDisabled();
  await expectFocusKept(change);
  await expect(reg.announcer()).toContainText(ITEMS.coffee.label);
  await expect(reg.announcer()).toContainText(/verified/i);
});

test('[T16] Remove bread on a removal card works from the keyboard', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const { created, card, words } = await deliveredCard(reg, server, lane, ITEMS.bread, {
    kind: 'remove',
  });

  const remove = reg.cardButton(card, 'Remove');
  await expect(remove).toHaveAccessibleName(/^Remove bread\b/i);
  await pressFromTop(reg, remove, 'Enter');
  await shownChange(reg, server, created, card, 'VERIFIED', words, /verified/i);
  await expect(reg.basketRow(ITEMS.bread)).toHaveCount(0);
  await expect(reg.runningTotal()).toHaveText(
    totalLine(SAMPLE_TOTAL_PAISE - ITEMS.bread.unitPricePaise),
  );
  await expect(remove).toBeDisabled();
});

test('[T16] Reviewed, no change on a price review card works from the keyboard', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const { created, card, words } = await deliveredCard(reg, server, lane, ITEMS.tea, {
    kind: 'priceReview',
  });

  const reviewed = reg.cardButton(card, 'Reviewed, no change');
  await pressFromTop(reg, reviewed, 'Space');
  await shownChange(reg, server, created, card, 'REVIEWED_NO_CHANGE', words, /reviewed/i);
  await expect(reviewed).toBeDisabled();
  await expect(reg.runningTotal()).toHaveText(totalLine(SAMPLE_TOTAL_PAISE));
  expect(server.basket(lane).totalPaise).toBe(SAMPLE_TOTAL_PAISE);
});

test('[T16] Reviewed, no change and Apply ₹40 rice discount on rice discount review cards work from the keyboard', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const offer = offerOf(ITEMS.rice);

  const first = await deliveredCard(reg, server, lane, ITEMS.rice, { kind: 'discountReview' });
  await pressFromTop(reg, reg.cardButton(first.card, 'Reviewed, no change'), 'Enter');
  await shownChange(
    reg,
    server,
    first.created,
    first.card,
    'REVIEWED_NO_CHANGE',
    first.words,
    /reviewed/i,
  );
  await expect(reg.runningTotal()).toHaveText(totalLine(SAMPLE_TOTAL_PAISE));

  const second = await deliveredCard(reg, server, lane, ITEMS.rice, { kind: 'discountReview' });
  const apply = reg.cardButton(second.card, 'Apply');
  await expect(apply).toHaveAccessibleName(
    new RegExp(`^Apply ${escapeRegExp(rupees(offer))} rice discount\\b`, 'i'),
  );
  await pressFromTop(reg, apply, 'Space');
  await shownChange(
    reg,
    server,
    second.created,
    second.card,
    'VERIFIED',
    second.words,
    /verified/i,
  );
  await expect(reg.runningTotal()).toHaveText(totalLine(SAMPLE_TOTAL_PAISE - offer));
  await expect(reg.basketRow(ITEMS.rice)).toContainText(rupees(offer));
});

test('[T16] Ready, End and Reset work from the keyboard, with End both completing and cancelling, and axe finds no violation when READY or CLOSED', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const firstGeneration = server.scope(lane).generation;

  await pressFromTop(reg, reg.checkoutButton('Ready for review'), 'Enter');
  await expect(reg.basketState()).toContainText(/ready/i);
  expect(server.basket(lane).state).toBe('READY');
  await expectNoAxeViolations(reg, 'a READY basket');

  // End from READY completes the simulated checkout.
  await pressFromTop(reg, reg.checkoutButton('End'), 'Enter');
  await expect(reg.basketState()).toContainText(/closed/i);
  expect(server.basket(lane).state).toBe('CLOSED');
  await expectNoAxeViolations(reg, 'a CLOSED basket');

  await pressFromTop(reg, reg.checkoutButton('Reset'), 'Enter');
  await expect(reg.section('Basket').getByText('The basket is empty.')).toBeVisible();
  await expect(reg.basketState()).toContainText(/scanning/i);
  expect(server.scope(lane).generation).toBeGreaterThan(firstGeneration);

  // End from SCANNING cancels the lane.
  await pressFromTop(reg, reg.checkoutButton('End'), 'Space');
  await expect(reg.basketState()).toContainText(/closed/i);
  expect(server.basket(lane).state).toBe('CLOSED');
});

test('[T16] a refused Ready gives its reason in a polite status region while focus stays on Ready, and axe finds no violation', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  await deliveredCard(reg, server, lane, ITEMS.coffee, { kind: 'setQuantity', quantity: 1 });
  const status = reg.checkoutStatus();
  await expect(status).toHaveCount(1);
  await expect(status).toBeEmpty();

  const ready = reg.checkoutButton('Ready for review');
  const mark = reg.frames.mark();
  await pressFromTop(reg, ready, 'Enter');
  const sent = await reg.frames.waitForCommand('Ready', () => true, { since: mark });
  expect(await reg.frames.ackOf(sent.actionId)).toEqual({
    outcome: 'rejected',
    reason: 'requestOpen',
  });
  await expect(status).toContainText(/request/i);
  await expect(ready).toBeFocused();
  expect(server.basket(lane).state).toBe('SCANNING');
  await expectNoAxeViolations(reg, 'a refused Ready');
});

test('[T16] EC-A11Y-10: the idle warning is given in a polite status region while focus stays put, Stay signed in works from the keyboard, and axe finds no violation with the warning shown', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const laneStatus = reg.section('Lane').getByRole('status');
  await expect(laneStatus).toHaveCount(1);
  await expect(laneStatus).not.toContainText(/idle/i);

  const scanTea = reg.scanButton(ITEMS.tea);
  await reg.tabFromTopTo(scanTea);
  await server.advance(IDLE_WARNING_MS);
  const stay = reg.section('Lane').getByRole('button', { name: 'Stay signed in', exact: true });
  await expect(stay).toBeVisible();
  await expect(laneStatus).toContainText(/idle/i);
  await expect(scanTea).toBeFocused();
  await expectNoAxeViolations(reg, 'the idle warning');

  const mark = reg.frames.mark();
  await pressFromTop(reg, stay, 'Enter');
  const sent = await reg.frames.waitForCommand('ExtendSession', () => true, { since: mark });
  expect(await reg.frames.ackOf(sent.actionId)).toEqual({ outcome: 'applied' });
  await expect(stay).toHaveCount(0);
  await expect(laneStatus).not.toContainText(/idle/i);

  // The session was extended: the time it would have ended passes, and the lane stays live.
  await server.advance(IDLE_END_MS - IDLE_WARNING_MS);
  await reg.sync();
  await reg.expectLive();
  expect(server.hasLane(lane)).toBe(true);
});

test('[T16] a session that ends after 30 idle minutes says so in the Lane section, axe finds no violation, and a new lane opens from the keyboard', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  await reg.startLane('sample');
  const laneSection = reg.section('Lane');

  await server.advance(IDLE_END_MS);
  await expect(laneSection).toContainText(PHASE_TEXT.ended);
  await expectNoAxeViolations(reg, 'an ended session');

  const startEmpty = laneSection.getByRole('button', { name: 'Start empty', exact: true });
  await pressFromTop(reg, startEmpty, 'Enter');
  await reg.expectLive();
  await expect(reg.section('Basket').getByText('The basket is empty.')).toBeVisible();
});

test('[T16] Tab reaches every enabled control once, in screen order, each with a visible focus indicator', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const code = await reg.issueCode();
  server.pendingCaller(code);
  await expect(
    reg.section('Pairing').getByRole('button', { name: 'Accept caller', exact: true }),
  ).toBeVisible();
  await deliveredCard(reg, server, lane, ITEMS.coffee, { kind: 'setQuantity', quantity: 1 });

  const stops = await reg.page.evaluate(readTabStops);
  expect(stops.names.length).toBeGreaterThan(0);
  const places = stops.sections.map((name, index) => (stops.names[index] === CHIME ? CHIME : name));
  const order = places.map((name) => SCREEN_ORDER.findIndex((place) => place === name));
  expect(order, `the places of the tab stops: ${places.join(', ')}`).not.toContain(-1);
  expect(order, 'the tab stops follow the screen order').toEqual([...order].sort((a, b) => a - b));

  await reg.page.getByRole('link', { name: 'Skip to main content' }).focus();
  const reached: string[] = [];
  const unshown: string[] = [];
  for (let press = 0; press < stops.names.length; press += 1) {
    await reg.page.keyboard.press('Tab');
    const now = await reg.page.evaluate(readTabStops);
    const name = stops.names[now.focused] ?? 'outside the main region';
    reached.push(name);
    if (!now.focusShown) unshown.push(name);
  }
  expect(reached, 'the controls Tab reached, in order').toEqual(stops.names);
  expect(unshown, 'controls with no visible focus indicator').toEqual([]);
});

/*
 * The chime off or failing (docs/FEATURES.md F09 criterion 4 and section 7.1, docs/TRD.md section
 * 12)
 */

test('[T16] EC-A11Y-05: the chime setting works from the keyboard, and with the chime off a new card is still shown, marked new, announced and DELIVERED, with no chime tried', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  await reg.context.addInitScript(countChimeTries);
  const lane = await reg.startLane('sample');
  const chime = reg.chimeCheckbox();
  await expect(chime).toBeChecked();

  await pressFromTop(reg, chime, 'Space');
  await expect(chime).not.toBeChecked();

  await expect(reg.announcer()).not.toContainText(ITEMS.coffee.label);
  // The server holds the card's render receipt, so the card stays QUEUED and only its arrival
  // announcement can name it in the live region.
  await server.setReceiptFault(lane, { kind: 'delay', delayMs: RECEIPT_HOLD_MS });
  const created = await server.createRequest(
    lane,
    { sku: ITEMS.coffee.sku },
    { kind: 'setQuantity', quantity: 1 },
  );
  const card = reg.card(ITEMS.coffee);
  await expect(card).toBeVisible();
  await expectMarkedNew(card);
  await expect(reg.announcer()).toContainText(ITEMS.coffee.label);
  await reg.frames.waitForCommand(
    'CardRendered',
    (command) => command.requestId === created.requestId,
  );
  await releaseReceipt(reg, server, created);
  await expectStatus(server, created, 'DELIVERED');
  await expect(chime).toBeFocused();
  expect(await chimeTries(reg), 'chime tries with the chime off').toBe(0);

  // The setting goes back on from the keyboard, and the next new card tries the chime.
  await shopperWithdraws(server, created);
  await expectStatus(server, created, 'WITHDRAWN');
  await expect(chime).toBeFocused();
  await reg.page.keyboard.press('Space');
  await expect(chime).toBeChecked();
  const next = await server.createRequest(lane, { sku: ITEMS.bread.sku }, { kind: 'remove' });
  await expect(reg.card(ITEMS.bread)).toBeVisible();
  await reg.frames.waitForCommand(
    'CardRendered',
    (command) => command.requestId === next.requestId,
  );
  await expectStatus(server, next, 'DELIVERED');
  await expect
    .poll(() => chimeTries(reg), { message: 'the chime was tried with the setting on' })
    .toBeGreaterThan(0);
});

test('[T16] with audio failing, a new card is still shown, marked new, announced and DELIVERED', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  await reg.context.addInitScript(failChimeAudio);
  const lane = await reg.startLane('sample');
  await expect(reg.chimeCheckbox()).toBeChecked();

  await expect(reg.announcer()).not.toContainText(ITEMS.coffee.label);
  // The server holds the card's render receipt, so the card stays QUEUED and only its arrival
  // announcement can name it in the live region.
  await server.setReceiptFault(lane, { kind: 'delay', delayMs: RECEIPT_HOLD_MS });
  const created = await server.createRequest(
    lane,
    { sku: ITEMS.coffee.sku },
    { kind: 'setQuantity', quantity: 1 },
  );
  const card = reg.card(ITEMS.coffee);
  await expect(card).toBeVisible();
  await expectMarkedNew(card);
  await expect(reg.announcer()).toContainText(ITEMS.coffee.label);
  await reg.frames.waitForCommand(
    'CardRendered',
    (command) => command.requestId === created.requestId,
  );
  await releaseReceipt(reg, server, created);
  await expectStatus(server, created, 'DELIVERED');
  await expect
    .poll(() => chimeTries(reg), { message: 'the chime was tried, and its audio failed' })
    .toBeGreaterThan(0);
  await reg.expectLive();
  await expect(card).toBeVisible();
});

/*
 * Announcements without focus theft, and cards that stay until resolved (docs/FEATURES.md F09
 * criterion 2 and sections 7.1 and 7.3, docs/TRD.md section 12)
 */

test('[T16] EC-A11Y-01: a new card is shown, marked new in words and announced in the polite live region while focus stays on a scan button', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const announcer = reg.announcer();
  await expect(announcer).toHaveRole('status');
  expect([null, 'polite']).toContain(await announcer.getAttribute('aria-live'));
  await expect(announcer).not.toHaveAttribute('aria-hidden', 'true');
  await expect(announcer).not.toContainText(ITEMS.coffee.label);

  const scanTea = reg.scanButton(ITEMS.tea);
  await reg.tabFromTopTo(scanTea);
  const { card } = await deliveredCard(
    reg,
    server,
    lane,
    ITEMS.coffee,
    { kind: 'setQuantity', quantity: 1 },
    async (queued) => {
      await expectMarkedNew(queued);
      await expect(announcer).toContainText(ITEMS.coffee.label);
      await expect(announcer).toContainText(await reg.cardRequest(queued).innerText());
      await expect(
        reg.page.getByRole('status').filter({ hasText: ITEMS.coffee.label }),
        'the announcement is in the accessibility tree',
      ).toHaveCount(1);
      await expect(scanTea).toBeFocused();
    },
  );
  await expect(scanTea).toBeFocused();

  // A list item of the request panel, not a dialog or an alert; scanning goes on from the same place.
  await expect(reg.cards()).toHaveCount(1);
  await expect(reg.page.getByRole('dialog')).toHaveCount(0);
  await expect(reg.page.getByRole('alertdialog')).toHaveCount(0);
  await reg.page.keyboard.press('Enter');
  await expect(reg.lineQuantity(ITEMS.tea)).toHaveText(String(ITEMS.tea.sampleQuantity + 1));
  await expect(card).toBeVisible();
});

test('[T16] a new card is announced on arrival and, once its render receipt goes through, its move to DELIVERED is announced in the words its status line shows, while focus stays on a scan button', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  await expect(reg.announcer()).not.toContainText(ITEMS.coffee.label);

  const scanTea = reg.scanButton(ITEMS.tea);
  await reg.tabFromTopTo(scanTea);
  const { card, words } = await deliveredCard(
    reg,
    server,
    lane,
    ITEMS.coffee,
    { kind: 'setQuantity', quantity: 1 },
    async (queued) => {
      // While the receipt is held, the region holds the card's arrival.
      const status = await statusWords(reg, queued);
      const arrival = await announcementOf(reg, queued, 'New request', status);
      await expect
        .poll(() => reg.announcement(), { message: 'the live region holds the arrival' })
        .toBe(arrival);
      await expect(scanTea).toBeFocused();
    },
  );

  // Once the receipt goes through, the region holds the change, in the card's words for DELIVERED.
  const change = await announcementOf(reg, card, 'Request updated', words);
  await expect
    .poll(() => reg.announcement(), { message: 'the live region holds the move to DELIVERED' })
    .toBe(change);
  await expect(scanTea).toBeFocused();
});

test('[T16] EC-A11Y-08: a card that expires at 120 seconds while focus is on a scan button is announced with its controls disabled, focus stays, and axe finds no violation', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const { created, card, words } = await deliveredCard(reg, server, lane, ITEMS.coffee, {
    kind: 'setQuantity',
    quantity: 1,
  });
  const scanTea = reg.scanButton(ITEMS.tea);
  await reg.tabFromTopTo(scanTea);

  await advanceLive(reg, server, EXPIRY_MS);
  const expired = await shownChange(reg, server, created, card, 'EXPIRED', words, /expired/i);
  for (const control of await cardControls(card)) await expect(control).toBeDisabled();
  await expect(reg.announcer()).toContainText(ITEMS.coffee.label);
  await expect(reg.announcer()).toContainText(expired);
  await expect(reg.announcer()).toContainText(/disabled/i);
  await expect(scanTea).toBeFocused();
  await expect(card).toBeVisible();
  await expectNoAxeViolations(reg, 'an EXPIRED card');
});

test('[T16] EC-A11Y-03: a request the shopper withdraws is announced while focus stays on a scan button, its controls are disabled, and axe finds no violation', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const { created, card, words } = await deliveredCard(reg, server, lane, ITEMS.coffee, {
    kind: 'setQuantity',
    quantity: 1,
  });
  const scanTea = reg.scanButton(ITEMS.tea);
  await reg.tabFromTopTo(scanTea);

  await shopperWithdraws(server, created);
  const withdrawn = await shownChange(reg, server, created, card, 'WITHDRAWN', words, /withdrawn/i);
  for (const control of await cardControls(card)) await expect(control).toBeDisabled();
  await expect(reg.announcer()).toContainText(ITEMS.coffee.label);
  await expect(reg.announcer()).toContainText(withdrawn);
  await expect(scanTea).toBeFocused();
  await expect(card).toBeVisible();
  await expectNoAxeViolations(reg, 'a WITHDRAWN card');
});

test('[T16] EC-A11Y-06: an open card stays on screen, never a disappearing toast, while ten items are scanned over two minutes', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  // The page's own timers run on a clock the test moves, so two minutes pass in the browser.
  await reg.page.clock.install();
  const lane = await reg.startLane('sample');
  const { created, card } = await deliveredCard(reg, server, lane, ITEMS.coffee, {
    kind: 'setQuantity',
    quantity: 1,
  });
  const primary = reg.cardButton(card, 'Change to 1');

  // Ten scans of other items, twelve seconds apart in the browser; the server's clock moves ten
  // seconds a scan, so the request stays inside its 120 seconds.
  const { tea, rice, bread, filterCoffee } = ITEMS;
  const scans = [tea, rice, bread, filterCoffee, tea, rice, bread, filterCoffee, tea, rice];
  const quantities = new Map(
    scans.map((item): [string, number] => [item.sku, item.sampleQuantity]),
  );
  for (const item of scans) {
    await pressFromTop(reg, reg.scanButton(item), 'Enter');
    const quantity = (quantities.get(item.sku) ?? 0) + 1;
    quantities.set(item.sku, quantity);
    await expect(reg.lineQuantity(item)).toHaveText(String(quantity));
    await reg.page.clock.fastForward(12_000);
    await advanceLive(reg, server, CLOCK_STEP_MS);
    await expect(card).toBeVisible();
    await expect(primary).toBeEnabled();
    await expect(reg.unresolvedMarkers()).toHaveCount(1);
  }

  const scanned = scans.reduce((sum, item) => sum + item.unitPricePaise, 0);
  await expect(reg.runningTotal()).toHaveText(totalLine(SAMPLE_TOTAL_PAISE + scanned));
  expect(server.request(created).status).toBe('DELIVERED');
  await expect(reg.cards()).toHaveCount(1);
  await expect(card).toBeVisible();
});

test('[T16] EC-A11Y-07: scanning tea while a request is unresolved keeps focus, and the marker stays visible and exposed to assistive technology; the request was announced on arrival by the live region, the marker itself not being one', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const { created, card } = await deliveredCard(
    reg,
    server,
    lane,
    ITEMS.coffee,
    { kind: 'setQuantity', quantity: 1 },
    async () => {
      // While the receipt is held, only the card's arrival announcement can name it.
      await expect(reg.announcer()).toContainText(ITEMS.coffee.label);
    },
  );
  await expect(reg.announcer()).toContainText(ITEMS.coffee.label);

  const marker = reg.unresolvedMarkers();
  const exposed = reg
    .section('Requests')
    .getByRole('paragraph')
    .filter({ hasText: /^Unresolved request:/ });
  const expectMarker = async (): Promise<void> => {
    await expect(marker).toHaveCount(1);
    await expect(marker).toBeVisible();
    await expect(marker).toContainText(ITEMS.coffee.label);
    await expect(exposed, 'the marker is in the accessibility tree').toHaveCount(1);
    expect(await exposed.ariaSnapshot()).toContain(ITEMS.coffee.label);
  };
  await expectMarker();

  const scanTea = reg.scanButton(ITEMS.tea);
  await pressFromTop(reg, scanTea, 'Enter');
  await expect(reg.lineQuantity(ITEMS.tea)).toHaveText(String(ITEMS.tea.sampleQuantity + 1));
  await reg.sync();
  await expect(scanTea).toBeFocused();
  await expectMarker();
  await expect(card).toBeVisible();
  await expect(reg.cardButton(card, 'Change to 1')).toBeEnabled();
  expect(server.request(created).status, 'the unrelated scan leaves the request open').toBe(
    'DELIVERED',
  );
});

/*
 * Meaning in words, never colour alone (docs/FEATURES.md F09 criterion 3)
 */

/** What a card gives without colour: its status words, its visible text and its accessibility tree. */
interface CardReading {
  readonly status: string;
  readonly text: string;
  readonly tree: string;
}

async function readCard(reg: RegisterPage, card: Locator): Promise<CardReading> {
  return {
    status: await statusWords(reg, card),
    text: (await card.innerText()).trim(),
    tree: await card.ariaSnapshot(),
  };
}

/**
 * Takes one coffee card through QUEUED, DELIVERED, DISCUSS (Check with shopper, from the keyboard)
 * and EXPIRED, and calls `visit` once the page shows each.
 */
async function walkCardStates(
  reg: RegisterPage,
  server: ServerSide,
  lane: LaneLabel,
  visit: (status: RequestStatus, card: Locator) => Promise<void>,
): Promise<void> {
  const { created, card, words } = await deliveredCard(
    reg,
    server,
    lane,
    ITEMS.coffee,
    { kind: 'setQuantity', quantity: 1 },
    (queued) => visit('QUEUED', queued),
  );
  await visit('DELIVERED', card);

  await pressFromTop(reg, reg.cardButton(card, 'Check with shopper'), 'Enter');
  const discuss = await shownChange(reg, server, created, card, 'DISCUSS', words);
  await visit('DISCUSS', card);

  await advanceLive(reg, server, EXPIRY_MS);
  await shownChange(reg, server, created, card, 'EXPIRED', discuss, /expired/i);
  await visit('EXPIRED', card);
}

test('[T16] EC-A11Y-04: each card status is told in words that differ from state to state, on a greyscale screen and to assistive technology, never by colour alone', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  // A constructed style sheet: the page's content security policy refuses a style element.
  await reg.page.evaluate(() => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('html { filter: grayscale(100%); }');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  });
  expect(
    await reg.page.evaluate(() => getComputedStyle(document.documentElement).filter),
  ).toContain('grayscale');

  const readings = new Map<RequestStatus, CardReading>();
  await walkCardStates(reg, server, lane, async (status, card) => {
    readings.set(status, await readCard(reg, card));
  });

  expect([...readings.keys()]).toEqual(['QUEUED', 'DELIVERED', 'DISCUSS', 'EXPIRED']);
  const all = [...readings.values()];
  for (const reading of all) expect(reading.status).not.toBe('');
  expect(new Set(all.map((reading) => reading.status)).size, 'distinct status words').toBe(4);
  expect(new Set(all.map((reading) => reading.text)).size, 'distinct visible text').toBe(4);
  expect(new Set(all.map((reading) => reading.tree)).size, 'distinct accessibility trees').toBe(4);
  // The expired card's controls are off in the accessibility tree, not only drawn differently.
  expect(readings.get('EXPIRED')?.tree).toContain('[disabled]');
  expect(readings.get('DELIVERED')?.tree).not.toContain('[disabled]');
});

/*
 * axe with the WCAG 2.2 AA rule set in each card state (docs/TEST_PLAN.md T16), with each change the
 * cashier or the register makes announced in the live region (docs/TRD.md section 12)
 */

test('[T16] axe finds no WCAG 2.2 AA violation for a card that is QUEUED, DELIVERED, DISCUSS or EXPIRED', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  await walkCardStates(reg, server, lane, async (status) => {
    await expectNoAxeViolations(reg, `a ${status} card`);
  });
});

test('[T16] axe finds no WCAG 2.2 AA violation for a card that is APPROVED_PENDING, UNCERTAIN or VERIFIED, and each change is announced', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const { coffee } = ITEMS;
  const { created, card, words } = await deliveredCard(reg, server, lane, coffee, {
    kind: 'setQuantity',
    quantity: 1,
  });

  // The register write is held on the server's clock, so the approval waits for it.
  await server.setCommitFault(lane, { kind: 'delay', delayMs: 3 * CLOCK_STEP_MS });
  await pressFromTop(reg, reg.cardButton(card, 'Change to 1'), 'Enter');
  const pending = await shownChange(reg, server, created, card, 'APPROVED_PENDING', words);
  await expectAnnounced(reg, coffee, pending);
  await expectNoAxeViolations(reg, 'an APPROVED_PENDING card');

  await advanceLive(reg, server, CLOCK_STEP_MS);
  const uncertain = await shownChange(reg, server, created, card, 'UNCERTAIN', pending);
  await expectAnnounced(reg, coffee, uncertain);
  await expectNoAxeViolations(reg, 'an UNCERTAIN card');

  await advanceLive(reg, server, 2 * CLOCK_STEP_MS);
  const verified = await shownChange(
    reg,
    server,
    created,
    card,
    'VERIFIED',
    uncertain,
    /verified/i,
  );
  await server.clearFaults(lane);
  await expect(reg.lineQuantity(coffee)).toHaveText('1');
  await expectAnnounced(reg, coffee, verified);
  await expectNoAxeViolations(reg, 'a VERIFIED card');
});

test('[T16] axe finds no WCAG 2.2 AA violation for cards that are DECLINED, REVIEWED_NO_CHANGE, STALE or FAILED, and each change is announced', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const { bread, tea, coffee, rice } = ITEMS;

  const declined = await deliveredCard(reg, server, lane, bread, { kind: 'remove' });
  await pressFromTop(reg, reg.cardButton(declined.card, 'Decline'), 'Enter');
  const declinedWords = await shownChange(
    reg,
    server,
    declined.created,
    declined.card,
    'DECLINED',
    declined.words,
    /declined/i,
  );
  await expectAnnounced(reg, bread, declinedWords);
  await expectNoAxeViolations(reg, 'a DECLINED card');

  const reviewed = await deliveredCard(reg, server, lane, tea, { kind: 'priceReview' });
  await pressFromTop(reg, reg.cardButton(reviewed.card, 'Reviewed, no change'), 'Enter');
  const reviewedWords = await shownChange(
    reg,
    server,
    reviewed.created,
    reviewed.card,
    'REVIEWED_NO_CHANGE',
    reviewed.words,
    /reviewed/i,
  );
  await expectAnnounced(reg, tea, reviewedWords);
  await expectNoAxeViolations(reg, 'a REVIEWED_NO_CHANGE card');

  // The cashier sets the line to a third quantity by hand before approving.
  const stale = await deliveredCard(reg, server, lane, coffee, {
    kind: 'setQuantity',
    quantity: 1,
  });
  await reg.setLineQuantity(coffee, coffee.sampleQuantity + 1);
  const staleWords = await shownChange(
    reg,
    server,
    stale.created,
    stale.card,
    'STALE',
    stale.words,
    /stale/i,
  );
  await expectAnnounced(reg, coffee, staleWords);
  await expectNoAxeViolations(reg, 'a STALE card');

  // The register refuses the approved write.
  const failed = await deliveredCard(reg, server, lane, rice, { kind: 'discountReview' });
  await server.setCommitFault(lane, { kind: 'reject', rejection: 'offerNotApplicable' });
  await pressFromTop(reg, reg.cardButton(failed.card, 'Apply'), 'Enter');
  const failedWords = await shownChange(
    reg,
    server,
    failed.created,
    failed.card,
    'FAILED',
    failed.words,
    /failed/i,
  );
  await server.clearFaults(lane);
  await expectAnnounced(reg, rice, failedWords);
  await expectNoAxeViolations(reg, 'a FAILED card');
});
