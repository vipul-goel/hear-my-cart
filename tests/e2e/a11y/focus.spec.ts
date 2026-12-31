import { ITEMS, PHASE_TEXT, expect, test } from '../register/fixtures.js';
import { CARD_STATUS } from '../staffed/words.js';
import {
  expectAccessible,
  expectCardAnnounced,
  expectFocusNotMoved,
  expectNextTab,
  newCard,
  pressWithKeyboard,
  withdraw,
} from './support.js';

/*
 * Where keyboard focus is when the control that has it is switched off or removed, and what is said
 * then (docs/TEST_PLAN.md T16, docs/FEATURES.md F09). The register never gives focus to another
 * control; the next press of Tab goes on from where the cashier was.
 */

test.describe.configure({ mode: 'parallel' });

/** An idle cashier session ends after 30 minutes, with a warning 2 minutes before (section 7.5). */
const IDLE_END_MS = 30 * 60_000;
const IDLE_WARNING_MS = IDLE_END_MS - 2 * 60_000;

test('[T16] a card that closes while focus is on its button is announced with its controls off, focus is not moved, and Tab goes on to the next control', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const { created, card } = await newCard(reg, server, lane, ITEMS.bread, { kind: 'remove' });
  const remove = reg.cardButton(card, 'Remove');
  await reg.tabFromTopTo(remove);

  await withdraw(server, created);
  await expect(reg.cardStatus(card)).toHaveText(/withdrawn/i);
  await expect(remove).toBeDisabled();
  await expectCardAnnounced(reg, card, (await reg.cardStatus(card).innerText()).trim());
  await expect(reg.announcer()).toContainText(/disabled/i);
  await expectFocusNotMoved(remove);
  await expectNextTab(reg, reg.checkoutButton('Ready for review'));
});

test('[T16] Issue code, Reject caller, Issue new code and Accept caller vanish when pressed: focus is not moved to another control and Tab goes on from the same place', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  await reg.startLane('sample');
  const pairing = reg.section('Pairing');
  const button = (name: string) => pairing.getByRole('button', { name, exact: true });
  const firstScan = reg.scanButton(ITEMS.coffee);

  await pressWithKeyboard(reg, button('Issue code'));
  await expect(button('Issue code')).toHaveCount(0);
  await expectFocusNotMoved(button('Issue code'));
  await expectNextTab(reg, firstScan);

  server.pendingCaller(await reg.pairingCode());
  await pressWithKeyboard(reg, button('Reject caller'));
  await expect(button('Reject caller')).toHaveCount(0);
  await expectFocusNotMoved(button('Reject caller'));
  await expectNextTab(reg, button('Issue new code'));
  await reg.page.keyboard.press('Enter');
  await expect(button('Issue new code')).toHaveCount(0);
  await expectFocusNotMoved(button('Issue new code'));
  await expectNextTab(reg, firstScan);

  server.pendingCaller(await reg.pairingCode());
  await pressWithKeyboard(reg, button('Accept caller'));
  await expect(button('Accept caller')).toHaveCount(0);
  await expectFocusNotMoved(button('Accept caller'));
  await expect(button('Issue new code')).toBeDisabled();
  await expectNextTab(reg, firstScan);
});

test('[T16] Start empty, the Load sample of a new basket and Stay signed in vanish when pressed: Tab goes on from the same place', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  await reg.goto();
  const lane = reg.section('Lane');
  const button = (name: string) => lane.getByRole('button', { name, exact: true });
  const issue = reg.section('Pairing').getByRole('button', { name: 'Issue code', exact: true });

  await pressWithKeyboard(reg, button('Start empty'));
  await reg.expectLive();
  await expect(button('Start empty')).toHaveCount(0);
  await expectFocusNotMoved(button('Start empty'));
  await expectNextTab(reg, button('Load sample'));

  await reg.page.keyboard.press('Enter');
  await expect(reg.lineQuantity(ITEMS.tea)).toHaveText(String(ITEMS.tea.sampleQuantity));
  await expect(button('Load sample')).toHaveCount(0);
  await expectFocusNotMoved(button('Load sample'));
  await expectNextTab(reg, issue);

  await server.advance(IDLE_WARNING_MS);
  await expect(lane.getByRole('status')).toContainText(/idle/i);
  await pressWithKeyboard(reg, button('Stay signed in'), 'Space');
  await expect(button('Stay signed in')).toHaveCount(0);
  await expectFocusNotMoved(button('Stay signed in'));
  await expectNextTab(reg, issue);
});

test('[T16] End switches itself off and Reset keeps focus, each new basket state is said in a status region, and axe finds no violation', async ({
  openRegister,
}) => {
  const reg = await openRegister();
  await reg.startLane('sample');
  const state = reg
    .section('Total')
    .getByRole('status')
    .filter({ hasText: /^Basket state:/ });
  const end = reg.checkoutButton('End');
  const reset = reg.checkoutButton('Reset');

  await pressWithKeyboard(reg, reg.checkoutButton('Ready for review'));
  await expect(state).toHaveText('Basket state: Ready for review');
  await expect(reg.checkoutButton('Ready for review')).toBeFocused();

  await pressWithKeyboard(reg, end);
  await expect(state).toHaveText('Basket state: Closed');
  await expect(end).toBeDisabled();
  await expectFocusNotMoved(end);
  await expectNextTab(reg, reset);

  await reg.page.keyboard.press('Enter');
  await expect(state).toHaveText('Basket state: Scanning');
  await expect(reg.section('Basket').getByText('The basket is empty.')).toBeVisible();
  await expect(reset).toBeFocused();
  await expectAccessible(reg, 'a new basket after Reset');
});

test('[T16] Reset while a request is open keeps focus on Reset, says that the card expired with the reset and its controls are off, and axe finds no violation with the old card on the new basket', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const { card } = await newCard(reg, server, lane, ITEMS.coffee, {
    kind: 'setQuantity',
    quantity: 1,
  });
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.delivered);
  const reset = reg.checkoutButton('Reset');
  await pressWithKeyboard(reg, reset);

  await expect(reg.cardStatus(card)).toHaveText(/lane was reset/i);
  await expectCardAnnounced(reg, card, (await reg.cardStatus(card).innerText()).trim());
  await expect(reg.announcer()).toContainText(/disabled/i);
  await expect(reg.section('Basket').getByText('The basket is empty.')).toBeVisible();
  await expect(reg.unresolvedMarkers()).toHaveCount(0);
  await expect(reset).toBeFocused();
  await expectAccessible(reg, 'an expired card of the earlier basket');
});

test('[T16] a session that ends while focus is on a scan button is said in the lane status region, focus is not moved, and Shift+Tab reaches the new lane buttons', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  await reg.startLane('sample');
  const scanTea = reg.scanButton(ITEMS.tea);
  await reg.tabFromTopTo(scanTea);

  await server.advance(IDLE_END_MS);
  const lane = reg.section('Lane');
  await expect(lane.getByRole('status')).toContainText(PHASE_TEXT.ended);
  await expect(scanTea).toHaveCount(0);
  await expectFocusNotMoved(scanTea);
  await reg.page.keyboard.press('Shift+Tab');
  await expect(lane.getByRole('button', { name: 'Load sample', exact: true })).toBeFocused();
});
