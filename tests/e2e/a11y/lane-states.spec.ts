import { DEMO_LANES_PATH, REGISTER_EVENTS_PATH } from '@hear-my-cart/contracts';
import type { Locator, WebSocketRoute } from '@playwright/test';

import { ITEMS, PHASE_TEXT, expect, test, type RegisterPage } from '../register/fixtures.js';
import { CARD_STATUS, PAIRING_TEXT } from '../staffed/words.js';
import {
  advanceLive,
  expectAccessible,
  expectCardAnnounced,
  expectFocusNotMoved,
  newCard,
  pressWithKeyboard,
  withdraw,
} from './support.js';

/*
 * The lane states that tests/e2e/register/a11y.spec.ts does not reach (docs/TEST_PLAN.md T16,
 * docs/FEATURES.md sections 7.1 and 7.3): a lane that is being opened, is refused or is still
 * connecting; a lost connection and its return; a register feed the server judges stale; a caller
 * who has entered the code; a ready basket with an open card; a refused pairing command; and a
 * server error. Each is scanned with axe, and what changes is said in a status region.
 */

test.describe.configure({ mode: 'parallel' });

/** How the test treats the page's register sockets: passed to the server unless told otherwise. */
interface SocketControl {
  /** While set, a new socket gets no server: it opens and hears nothing. */
  hold: boolean;
  /** While set, a new socket passes on everything the page sends except its heartbeats. */
  withoutHeartbeats: boolean;
  /** The page's sockets, in the order they were made. */
  readonly sockets: WebSocketRoute[];
}

/** Puts the test between the page and the register socket. Call it before the page loads. */
async function controlSockets(reg: RegisterPage): Promise<SocketControl> {
  const control: SocketControl = { hold: false, withoutHeartbeats: false, sockets: [] };
  await reg.page.routeWebSocket(
    (url) => url.pathname === REGISTER_EVENTS_PATH,
    (socket) => {
      control.sockets.push(socket);
      if (control.hold) return;
      const server = socket.connectToServer();
      if (!control.withoutHeartbeats) return;
      socket.onMessage((message) => {
        if (!String(message).includes('"Heartbeat"')) server.send(message);
      });
    },
  );
  return control;
}

/** Closes the page's newest socket, as a lost connection closes it: the session goes on. */
async function drop(control: SocketControl): Promise<void> {
  const socket = control.sockets.at(-1);
  if (socket === undefined) throw new Error('The page has made no register socket.');
  await socket.close({ code: 1001 });
}

/** A list that gets each text `region` is given from now on, in order. */
function textsWritten(region: Locator) {
  return region.evaluateHandle((element) => {
    const texts: string[] = [];
    new MutationObserver(() => {
      texts.push(element.textContent ?? '');
    }).observe(element, { childList: true, characterData: true, subtree: true });
    return texts;
  });
}

test('[T16] a lost connection is told in the lane status region with every control but the chime off, axe finds no violation, and on its return the card is back, not announced again, and the keyboard works', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const control = await controlSockets(reg);
  await reg.page.clock.install();
  const lane = await reg.startLane('sample');
  const { created, card } = await newCard(reg, server, lane, ITEMS.bread, { kind: 'remove' });
  // The card's last announcement has to be in the region before the watch on it starts.
  await expectCardAnnounced(reg, card, CARD_STATUS.delivered);
  const written = await textsWritten(reg.announcer());
  const status = reg.section('Lane').getByRole('status');
  const scanTea = reg.scanButton(ITEMS.tea);
  await reg.tabFromTopTo(scanTea);

  const beforeLoss = control.sockets.length;
  control.hold = true;
  await drop(control);
  await expect(status).toContainText(PHASE_TEXT.reconnecting);
  await expectFocusNotMoved(scanTea);
  await expect(reg.page.locator('main button:enabled')).toHaveCount(0);
  await expect(reg.page.locator('main input:enabled')).toHaveCount(1);
  await expect(reg.cardButton(card, 'Remove')).toBeDisabled();
  await expect(reg.section('Requests')).toContainText('The lane is not live');
  await expect(reg.section('Total')).toContainText('may be out of date');
  await expect(reg.unresolvedMarkers()).toHaveCount(1);
  expect(await reg.tabFromTopTo(reg.chimeCheckbox()), 'Tab presses to the only control').toBe(1);
  await expectAccessible(reg, 'a lost connection with an open card');

  // The first retry, after a second, meets a server that says nothing; the next one gets through.
  // The page's clock also runs by itself, so that retry may have been made already.
  await reg.page.clock.runFor(1_000);
  await expect.poll(() => control.sockets.length).toBe(beforeLoss + 1);
  control.hold = false;
  await drop(control);
  await reg.page.clock.runFor(2_000);
  await expect(status).toContainText(PHASE_TEXT.live);

  await expect(reg.cards()).toHaveCount(1);
  await expect(reg.unresolvedMarkers()).toHaveCount(1);
  await expect(reg.cardButton(card, 'Remove')).toBeEnabled();
  await expect(reg.chimeCheckbox()).toBeFocused();
  await expectAccessible(reg, 'a connection that returned');
  await pressWithKeyboard(reg, scanTea);
  await expect(reg.lineQuantity(ITEMS.tea)).toHaveText(String(ITEMS.tea.sampleQuantity + 1));

  // The withdrawal is announced. Had the card been announced again on the connection's return,
  // that text would have been written first, however late, and would be in the list too.
  await withdraw(server, created);
  await expect(reg.announcer()).toContainText(/withdrawn/i);
  expect(await written.jsonValue(), 'the unchanged card is not announced again').toEqual([
    await reg.announcement(),
  ]);
});

test('[T16] a lane that is being opened, that is refused and that is still connecting is said in the lane status region, with no axe violation and no focus moved', async ({
  openRegister,
}) => {
  const reg = await openRegister();
  const control = await controlSockets(reg);
  await reg.goto();
  const status = reg.section('Lane').getByRole('status');
  const load = reg.section('Lane').getByRole('button', { name: 'Load sample', exact: true });
  await expect(status).toContainText(PHASE_TEXT.noLane);

  let answer: () => void = () => undefined;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await reg.page.route(`**${DEMO_LANES_PATH}`, async (route) => {
    await answered;
    await route.fulfill({ status: 429, contentType: 'application/json', body: '{}' });
  });
  await pressWithKeyboard(reg, load);
  await expect(status).toContainText(PHASE_TEXT.opening);
  await expect(load).toBeDisabled();
  await expectFocusNotMoved(load);
  await expectAccessible(reg, 'a lane being opened');

  answer();
  await expect(status).toContainText(/too many lanes/i);
  await expect(load).toBeEnabled();
  await expectFocusNotMoved(load);
  await expectAccessible(reg, 'a refused lane');

  await reg.page.unroute(`**${DEMO_LANES_PATH}`);
  control.hold = true;
  const beforeLane = control.sockets.length;
  await pressWithKeyboard(reg, load);
  await expect(status).toContainText(PHASE_TEXT.connecting);
  await expect(reg.page.locator('main button:enabled')).toHaveCount(0);
  await expectAccessible(reg, 'a lane still connecting');

  await expect.poll(() => control.sockets.length).toBe(beforeLane + 1);
  control.hold = false;
  await drop(control);
  await expect(status).toContainText(PHASE_TEXT.live);
});

test('[T16] a register feed the server judged stale is said in words in a status region of the Total section, with no axe violation', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const control = await controlSockets(reg);
  await reg.page.clock.install();
  const lane = await reg.startLane('sample');
  const feed = reg
    .section('Total')
    .getByRole('status')
    .filter({ hasText: /^Register feed:/ });
  await expect(feed).toHaveText('Register feed: Live');

  // The connection is gone for longer than the 15 seconds the server allows without a heartbeat,
  // so the snapshot of the next connection says that the feed is stale.
  const beforeLoss = control.sockets.length;
  control.hold = true;
  await drop(control);
  await expect(reg.section('Lane').getByRole('status')).toContainText(PHASE_TEXT.reconnecting);
  await server.advance(16_000);
  // The first retry meets a server that says nothing, whether the page's clock, which also runs by
  // itself, has made it already or makes it now. The one after it gets through.
  await reg.page.clock.runFor(1_000);
  await expect.poll(() => control.sockets.length).toBe(beforeLoss + 1);
  control.hold = false;
  // The next connection carries no heartbeat to the server, so the feed stays stale while it is read.
  control.withoutHeartbeats = true;
  await drop(control);
  await reg.page.clock.runFor(2_000);
  await expect(feed).toHaveText('Register feed: Stale: no recent heartbeat from the register');
  await expect(reg.section('Lane').getByRole('status')).toContainText(PHASE_TEXT.live);
  expect(
    server.services.store.current(lane)?.basket.sourceHealth,
    'the server judges the feed stale too',
  ).toBe('stale');
  await expectAccessible(reg, 'a stale register feed');
});

test('[T16] a caller who has entered the code, then a ready basket with an open card and a refused End, have no axe violation, and the reason is said while focus stays on End', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  server.callerEntersCode(await reg.issueCode());
  await expect(reg.section('Pairing')).toContainText('A caller entered the code');
  await expect(reg.section('Pairing')).not.toContainText(PAIRING_TEXT.confirmed);
  await expectAccessible(reg, 'a caller who has entered the code');

  await pressWithKeyboard(reg, reg.checkoutButton('Ready for review'));
  await expect(reg.basketState()).toHaveText('Basket state: Ready for review');
  await newCard(reg, server, lane, ITEMS.coffee, { kind: 'setQuantity', quantity: 1 });
  const end = reg.checkoutButton('End');
  await expect(reg.checkoutStatus()).toBeEmpty();
  await pressWithKeyboard(reg, end);
  await expect(reg.checkoutStatus()).toContainText(/End was refused.*request/);
  await expect(end).toBeFocused();
  await expect(reg.basketState()).toHaveText('Basket state: Ready for review');
  await expectAccessible(reg, 'a ready basket with an open card and a refused End');
});

test('[T16] a refused Issue code is said in a status region of the Pairing section and a message the server could not read in that of the Lane section, with no axe violation', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const pairing = reg.section('Pairing');
  const caller = server.pendingCaller(await reg.issueCode());
  await pairing.getByRole('button', { name: 'Accept caller', exact: true }).click();
  await expect(pairing).toContainText(PAIRING_TEXT.linked);

  // The call ends while the register has not confirmed an approved change: until that is settled,
  // no new code is issued.
  const { created, card } = await newCard(reg, server, lane, ITEMS.coffee, {
    kind: 'setQuantity',
    quantity: 1,
  });
  await server.setCommitFault(lane, { kind: 'lost' });
  await reg.cardButton(card, 'Change to 1').click();
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.approved);
  await advanceLive(reg, server, 10_000);
  await expect(reg.cardStatus(card)).toHaveText(/may or may not/i);
  server.services.requests.callEnded(created.scope);
  server.services.pairing.callEnded(caller);

  const issue = pairing.getByRole('button', { name: /^Issue (new )?code$/ });
  const refusal = pairing.getByRole('status');
  await expect(refusal).toBeEmpty();
  await pressWithKeyboard(reg, issue);
  await expect(refusal).toHaveText(
    'Issue code was refused: an approved request from the last call is still being settled.',
  );
  await expect(issue).toBeFocused();
  await expectAccessible(reg, 'a refused Issue code');

  // The page sends nothing unreadable of its own accord, so the test sends it on the page's socket.
  const status = reg.section('Lane').getByRole('status');
  await expect(status).not.toContainText('Server error');
  await reg.sendRaw('not a command');
  await expect(status).toContainText(
    'Server error: the server could not read a message from this register.',
  );
  await expect(issue).toBeFocused();
  await expectAccessible(reg, 'a server error in the Lane section');
});
