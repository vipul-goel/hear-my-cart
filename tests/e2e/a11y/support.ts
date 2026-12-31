import type { LaneLabel } from '@hear-my-cart/contracts';
import type { Locator, Page } from '@playwright/test';

import { axeViolations } from '../register/axe.js';
import {
  expect,
  type CreatedRequest,
  type DemoItem,
  type RegisterPage,
  type SeamProposal,
  type ServerSide,
} from '../register/fixtures.js';
import { CARD_STATUS } from '../staffed/words.js';

/*
 * What the accessibility specs in this folder share, beside the register and staffed helpers.
 */

/** The longest step of the server's clock between two heartbeats from the page. */
const CLOCK_STEP_MS = 10_000;

/** Runs axe with the WCAG 2.2 AA rule set over the page as it is, and expects no violation. */
export async function expectAccessible(reg: RegisterPage, state: string): Promise<void> {
  expect(await axeViolations(reg.page), `axe violations with ${state}`).toEqual([]);
}

/** Adds a style sheet of the reader's own to the page, as a browser setting or an add-on would. */
export async function addReaderStyle(page: Page, css: string): Promise<void> {
  await page.evaluate((text) => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(text);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }, css);
}

/** Spaces all text as widely as WCAG 2.2 success criterion 1.4.12 says a page has to bear. */
export async function widenSpacing(page: Page): Promise<void> {
  await addReaderStyle(
    page,
    '* { line-height: 1.5 !important; letter-spacing: 0.12em !important; ' +
      'word-spacing: 0.16em !important; } p { margin-bottom: 2em !important; }',
  );
  expect(
    await page.evaluate(() => getComputedStyle(document.body).letterSpacing),
    'the wider spacing is in force',
  ).not.toBe('normal');
}

/**
 * A request on an item's line, and its card once the page shows it waiting for a decision. The card
 * is the item's newest in the Requests section: once another request arrives and this one has
 * closed, it is no card any more but one of `reg.earlierRequests()`.
 */
export async function newCard(
  reg: RegisterPage,
  server: ServerSide,
  lane: LaneLabel,
  item: DemoItem,
  proposal: SeamProposal,
): Promise<{ readonly created: CreatedRequest; readonly card: Locator }> {
  const created = await server.createRequest(lane, { sku: item.sku }, proposal);
  const card = reg.card(item).last();
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.delivered);
  return { created, card };
}

/** Moves the server's clock by `ms`, with a heartbeat of the page before each step. */
export async function advanceLive(
  reg: RegisterPage,
  server: ServerSide,
  ms: number,
): Promise<void> {
  for (let left = ms; left > 0; left -= CLOCK_STEP_MS) {
    await reg.sync();
    await server.advance(Math.min(CLOCK_STEP_MS, left));
  }
}

/** The shopper withdraws the request, through the request service, as a call's keypress would. */
export async function withdraw(server: ServerSide, created: CreatedRequest): Promise<void> {
  const { version } = server.request(created);
  const result = await server.services.requests.withdraw(created.scope, created.requestId, version);
  expect(result.ok, 'the request service took the withdrawal').toBe(true);
}

/** Reaches `target` with Tab from the top of the page and presses `key` on it. */
export async function pressWithKeyboard(
  reg: RegisterPage,
  target: Locator,
  key: 'Enter' | 'Space' = 'Enter',
): Promise<void> {
  await reg.tabFromTopTo(target);
  await reg.page.keyboard.press(key);
}

/** What the live region says of a card: its item and size, what was asked and its status words. */
export async function expectCardAnnounced(
  reg: RegisterPage,
  card: Locator,
  status: string,
): Promise<void> {
  const title = (await card.getByRole('heading', { level: 3 }).innerText()).trim();
  const request = (await reg.cardRequest(card).innerText()).trim();
  const announcer = reg.announcer();
  await expect(announcer).toContainText(title);
  await expect(announcer).toContainText(request);
  await expect(announcer).toContainText(status);
}

/** The words a card's status line shows, once they match `pattern`. */
export async function cardStatusWords(
  reg: RegisterPage,
  card: Locator,
  pattern: RegExp,
): Promise<string> {
  const line = reg.cardStatus(card);
  await expect(line).toHaveText(pattern);
  return (await line.innerText()).trim();
}

/**
 * Focus is still on `pressed`, or has fallen to the page because that control was switched off or
 * removed. It is on no other control.
 *
 * Both allowed places are judged in one read: the browser takes focus from a switched-off control a
 * moment after it is switched off, so what two reads see need not agree. The read waits for no
 * element, since `pressed` may be gone, and for no frame or timer of the page.
 */
export async function expectFocusNotMoved(pressed: Locator): Promise<void> {
  const movedTo = await pressed.evaluateAll((controls) => {
    const held = document.activeElement;
    if (held === null || held === document.body) return null;
    if (controls.some((control) => control === held)) return null;
    return `${held.tagName.toLowerCase()} "${(held.textContent ?? '').trim()}"`;
  });
  expect(movedTo, 'focus moved to another control').toBeNull();
}

/** One press of Tab from where focus is, or was before its control went, reaches `next`. */
export async function expectNextTab(reg: RegisterPage, next: Locator): Promise<void> {
  await reg.page.keyboard.press('Tab');
  await expect(next).toBeFocused();
}
