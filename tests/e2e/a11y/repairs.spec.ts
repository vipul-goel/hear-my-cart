import {
  CashierCommandSchema,
  REGISTER_EVENTS_PATH,
  ServerEventSchema,
  type CashierCommand,
} from '@hear-my-cart/contracts';
import type { Locator, WebSocketRoute } from '@playwright/test';

import {
  ITEMS,
  PHASE_TEXT,
  RegisterPage,
  expect,
  test,
  type DemoItem,
} from '../register/fixtures.js';
import { CARD_STATUS, PAIRING_TEXT } from '../staffed/words.js';
import {
  expectAccessible,
  expectCardAnnounced,
  newCard,
  pressWithKeyboard,
  withdraw,
} from './support.js';

/*
 * What the register says and keeps when the connection, the feed or another command changes things
 * under the cashier (docs/TEST_PLAN.md T16, docs/FEATURES.md sections 7.1 and 7.3): a request that
 * closed while disconnected, the feed line, a refused command, before and after Reset, and the
 * quantity field.
 */

test.describe.configure({ mode: 'parallel' });

type Fields = Record<string, unknown>;

/** How the test treats what the page's register sockets carry. */
interface Wire {
  /** While set, a new socket gets no server: it opens and hears nothing. */
  hold: boolean;
  /** While set, the page's heartbeats are not passed on. */
  dropHeartbeats: boolean;
  /** Changes a command on its way to the server, keeping its action ID. */
  rewrite: (command: Fields) => Fields;
  readonly sockets: WebSocketRoute[];
}

/** Puts the test between the page and the register socket. Call it before the page loads. */
async function between(reg: RegisterPage): Promise<Wire> {
  const wire: Wire = {
    hold: false,
    dropHeartbeats: false,
    rewrite: (command) => command,
    sockets: [],
  };
  await reg.page.routeWebSocket(
    (url) => url.pathname === REGISTER_EVENTS_PATH,
    (socket) => {
      wire.sockets.push(socket);
      if (wire.hold) return;
      const server = socket.connectToServer();
      socket.onMessage((message) => {
        const command = JSON.parse(String(message)) as Fields;
        if (wire.dropHeartbeats && command.type === 'Heartbeat') return;
        server.send(JSON.stringify(wire.rewrite(command)));
      });
    },
  );
  return wire;
}

/** Closes the page's newest socket, as a lost connection closes it: the session goes on. */
async function drop(wire: Wire): Promise<void> {
  const socket = wire.sockets.at(-1);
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

/**
 * Loses the connection, runs `meanwhile` with no server to hear it, and lets the page reconnect.
 * The page's clock must be installed: the first retry meets a silent server and the second gets
 * through. Ends once the server has answered a heartbeat of the new connection.
 */
async function loseAndReturn(
  reg: RegisterPage,
  wire: Wire,
  meanwhile: () => Promise<void>,
): Promise<void> {
  const status = reg.section('Lane').getByRole('status');
  const before = wire.sockets.length;
  wire.hold = true;
  await drop(wire);
  await expect(status).toContainText(PHASE_TEXT.reconnecting);
  await meanwhile();
  await reg.page.clock.runFor(1_000);
  await expect.poll(() => wire.sockets.length).toBe(before + 1);
  wire.hold = false;
  await drop(wire);
  await reg.page.clock.runFor(2_000);
  await expect(status).toContainText(PHASE_TEXT.live);
  await reg.sync();
}

test('[T16] a request that closes while the connection is down is said once after the reconnect, with no word of how, focus is not moved and axe finds no violation', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const wire = await between(reg);
  await reg.page.clock.install();
  const lane = await reg.startLane('sample');
  const { created, card } = await newCard(reg, server, lane, ITEMS.bread, { kind: 'remove' });
  await expectCardAnnounced(reg, card, CARD_STATUS.delivered);
  const requests = reg.section('Requests');
  const notices = requests.locator('p.request-closed');
  const written = await textsWritten(reg.announcer());
  await reg.tabFromTopTo(reg.chimeCheckbox());

  // A request that is still open comes back as its card, and nothing is said of its closing.
  await loseAndReturn(reg, wire, () => Promise.resolve());
  await expect(card).toHaveCount(1);
  await expect(notices).toHaveCount(0);

  await loseAndReturn(reg, wire, async () => {
    await withdraw(server, created);
    // Nothing is known of it while the connection is down.
    await expect(notices).toHaveCount(0);
  });

  const sentence = `The request for ${ITEMS.bread.label} closed while the register was disconnected. This page was not told how. Check the basket.`;
  await expect(notices).toHaveText([sentence]);
  await expect(reg.announcer()).toContainText(sentence);
  await expect(requests).not.toContainText(/withdrawn/i);
  await expect(reg.cards()).toHaveCount(0);
  await expect(reg.chimeCheckbox()).toBeFocused();
  await expectAccessible(reg, 'a request that closed while disconnected');

  // It is no passing toast: a scan later, it is still there, and it is not said again.
  await pressWithKeyboard(reg, reg.scanButton(ITEMS.tea));
  await expect(reg.lineQuantity(ITEMS.tea)).toHaveText(String(ITEMS.tea.sampleQuantity + 1));
  await reg.sync();
  await expect(notices).toHaveText([sentence]);
  const said = (await written.jsonValue()).filter((text) => text.includes(sentence));
  expect(said, 'announced once').toHaveLength(1);
});

test('[T16] the feed line goes to Stale and back to Live with no reconnect, while a card stays open and a typed quantity stays', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const wire = await between(reg);
  const lane = await reg.startLane('sample');
  const code = await reg.issueCode();
  const { card } = await newCard(reg, server, lane, ITEMS.coffee, {
    kind: 'setQuantity',
    quantity: 1,
  });
  await expectCardAnnounced(reg, card, CARD_STATUS.delivered);
  const field = reg.quantityField(ITEMS.tea);
  await field.fill('7');
  const feed = reg
    .section('Total')
    .getByRole('status')
    .filter({ hasText: /^Register feed:/ });
  await expect(feed).toHaveText('Register feed: Live');
  const written = await textsWritten(reg.announcer());
  const sockets = wire.sockets.length;

  const unchanged = async (when: string) => {
    await expect(card, when).toHaveCount(1);
    await expect(reg.cardButton(card, 'Change to 1'), when).toBeEnabled();
    await expect(field, when).toHaveValue('7');
    await expect(field, when).toBeFocused();
    expect(await reg.pairingCode(), when).toBe(code);
    await expect(reg.section('Lane').getByRole('status'), when).toContainText(PHASE_TEXT.live);
    expect(wire.sockets, `${when}: no reconnect`).toHaveLength(sockets);
  };

  wire.dropHeartbeats = true;
  await server.advance(16_000);
  await expect(feed).toHaveText('Register feed: Stale: no recent heartbeat from the register');
  await unchanged('with the feed stale');
  await expectAccessible(reg, 'a feed gone stale on an open connection');

  wire.dropHeartbeats = false;
  await reg.sync();
  await expect(feed).toHaveText('Register feed: Live');
  await unchanged('with the feed live again');
  await expect(reg.section('Pairing')).not.toContainText(PAIRING_TEXT.confirmed);
  expect(await written.jsonValue(), 'nothing is announced again').toEqual([]);
});

test('[T16] each refused command is said once in a status region of its section, not by the card announcer, focus stays, and axe finds no violation', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const wire = await between(reg);
  const lane = await reg.startLane('sample');
  const { card } = await newCard(reg, server, lane, ITEMS.coffee, {
    kind: 'setQuantity',
    quantity: 1,
  });
  await expectCardAnnounced(reg, card, CARD_STATUS.delivered);
  const written = await textsWritten(reg.announcer());
  // Each command reaches the server bound to something it no longer holds, so it is refused.
  wire.rewrite = (command) => {
    if (command.type === 'Scan') return { ...command, generation: 999 };
    if (command.type === 'SetQuantity' || command.type === 'ApplyRiceOffer') {
      return { ...command, expectedLineVersion: Number(command.expectedLineVersion) + 50 };
    }
    if (command.type === 'Discuss') {
      return { ...command, requestVersion: Number(command.requestVersion) + 50 };
    }
    return command;
  };
  const refused = (section: 'Catalog' | 'Basket' | 'Discounts' | 'Requests') =>
    reg
      .section(section)
      .getByRole('status')
      .filter({ hasText: / was refused: / });
  const changedBasket = 'the basket changed before the register received it.';

  const scan = reg.scanButton(ITEMS.tea);
  await pressWithKeyboard(reg, scan);
  await expect(refused('Catalog')).toHaveText([
    `Scan ${ITEMS.tea.label} was refused: this basket was already replaced by a new one.`,
  ]);
  await expect(scan).toBeFocused();

  const field = reg.quantityField(ITEMS.coffee);
  await field.fill('5');
  await field.press('Enter');
  const quantitySentence = `Set quantity of ${ITEMS.coffee.label} to 5 was refused: ${changedBasket}`;
  await expect(refused('Basket')).toHaveText([quantitySentence]);
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('5');

  const remove = reg.removeButton(ITEMS.bread);
  await pressWithKeyboard(reg, remove);
  await expect(refused('Basket')).toHaveText([
    quantitySentence,
    `Remove ${ITEMS.bread.label} was refused: ${changedBasket}`,
  ]);
  await expect(remove).toBeFocused();

  const discount = reg.section('Discounts').getByRole('button', { name: /^Apply .* discount/ });
  await pressWithKeyboard(reg, discount);
  await expect(refused('Discounts')).toHaveText([
    `Apply discount to ${ITEMS.rice.label} was refused: ${changedBasket}`,
  ]);
  await expect(discount).toBeFocused();

  const check = reg.cardButton(card, 'Check with shopper');
  await pressWithKeyboard(reg, check);
  await expect(refused('Requests')).toHaveText([
    `Check with shopper about ${ITEMS.coffee.label} was refused: the request or its line changed before the register received it.`,
  ]);
  await expect(check).toBeFocused();
  await expectAccessible(reg, 'a refusal in each section');

  expect(await written.jsonValue(), 'the card announcer says nothing of a refusal').toEqual([]);

  // A later accepted command of one kind takes away that refusal and no other.
  wire.rewrite = (command) => command;
  await pressWithKeyboard(reg, scan);
  await expect(reg.lineQuantity(ITEMS.tea)).toHaveText(String(ITEMS.tea.sampleQuantity + 1));
  await expect(refused('Catalog')).toHaveCount(0);
  await expect(refused('Basket')).toHaveCount(2);
  await expect(refused('Discounts')).toHaveCount(1);
  await expect(refused('Requests')).toHaveCount(1);
});

test('[T16] Reset takes away the refusal of a scan for the old basket and leaves that of a card command, focus stays on Reset, and axe finds no violation', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const wire = await between(reg);
  const lane = await reg.startLane('sample');
  const { card } = await newCard(reg, server, lane, ITEMS.coffee, {
    kind: 'setQuantity',
    quantity: 1,
  });
  // Both reach the server bound to something it does not hold, so they are refused.
  wire.rewrite = (command) => {
    if (command.type === 'Scan') return { ...command, generation: 999 };
    if (command.type === 'Discuss') {
      return { ...command, requestVersion: Number(command.requestVersion) + 50 };
    }
    return command;
  };
  const refused = (section: 'Catalog' | 'Requests') =>
    reg
      .section(section)
      .getByRole('status')
      .filter({ hasText: / was refused: / });
  const cardSentence = `Check with shopper about ${ITEMS.coffee.label} was refused: the request or its line changed before the register received it.`;

  await pressWithKeyboard(reg, reg.scanButton(ITEMS.tea));
  await expect(refused('Catalog')).toHaveText([
    `Scan ${ITEMS.tea.label} was refused: this basket was already replaced by a new one.`,
  ]);
  await pressWithKeyboard(reg, reg.cardButton(card, 'Check with shopper'));
  await expect(refused('Requests')).toHaveText([cardSentence]);

  const reset = reg.checkoutButton('Reset');
  await pressWithKeyboard(reg, reset);
  await expect(reg.section('Basket').getByText('The basket is empty.')).toBeVisible();

  await expect(refused('Catalog'), 'the refusal of the old basket is gone').toHaveCount(0);
  await expect(card).toHaveCount(1);
  await expect(refused('Requests')).toHaveText([cardSentence]);
  await expect(reset).toBeFocused();
  await expectAccessible(reg, 'a card refusal left on a new basket');
});

test('[T16] a scan that Reset overtakes, so that the register refuses it after the new basket arrived, is said once in the Catalog section, focus stays on Reset, the page scans nothing again, and axe finds no violation', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  // The way to the server holds the scan back until the page was given the basket Reset started.
  // Nothing in it is changed: the register gets it after the Reset and refuses it by itself.
  const scans: CashierCommand[] = [];
  let held: CashierCommand | null = null;
  await reg.page.routeWebSocket(
    (url) => url.pathname === REGISTER_EVENTS_PATH,
    (socket) => {
      const register = socket.connectToServer();
      socket.onMessage((message) => {
        const command = CashierCommandSchema.parse(JSON.parse(String(message)));
        if (command.type === 'Scan') {
          scans.push(command);
          if (scans.length === 1) {
            held = command;
            return;
          }
        }
        register.send(message);
      });
      register.onMessage((message) => {
        socket.send(message);
        const event = ServerEventSchema.parse(JSON.parse(String(message)));
        if (held === null || event.type !== 'Snapshot') return;
        if (!('generation' in held) || event.basket.generation <= held.generation) return;
        register.send(JSON.stringify(held));
        held = null;
      });
    },
  );
  const lane = await reg.startLane('sample');
  const status = reg.section('Catalog').getByRole('status');
  await expect(status).toHaveText('');
  const written = await textsWritten(status);
  const announced = await textsWritten(reg.announcer());
  const since = reg.frames.mark();

  await pressWithKeyboard(reg, reg.scanButton(ITEMS.tea));
  await expect.poll(() => scans.length, 'the page sent the scan').toBe(1);
  const reset = reg.checkoutButton('Reset');
  await pressWithKeyboard(reg, reset);

  // The register read the Reset first and then the scan, which it refused.
  const scan = await reg.frames.waitForCommand('Scan', undefined, { since });
  expect(await reg.frames.ackOf(scan.actionId, { since })).toEqual({
    outcome: 'rejected',
    reason: 'staleGeneration',
  });
  const reached = reg.frames.commands(since).map(({ type }) => type);
  expect(reached.filter((type) => type === 'Reset' || type === 'Scan')).toEqual(['Reset', 'Scan']);
  const empty = reg.section('Basket').getByText('The basket is empty.');
  await expect(empty).toBeVisible();

  const sentence = `Scan ${ITEMS.tea.label} was refused: this basket was already replaced by a new one.`;
  await expect(status).toHaveText(sentence);
  await expect(reset).toBeFocused();
  await expectAccessible(reg, 'a scan of the old basket refused on the new one');

  // Another answer of the register later, it still stands, said once there and not by the card
  // announcer.
  await reg.sync();
  await expect(status).toHaveText(sentence);
  expect(await written.jsonValue(), 'written once').toEqual([sentence]);
  const elsewhere = (await announced.jsonValue()).filter((text) => text.includes('refused'));
  expect(elsewhere, 'the card announcer says nothing of it').toEqual([]);
  await expect(reset).toBeFocused();
  expect(scans, 'the page sent no other scan').toHaveLength(1);
  await expect(empty).toBeVisible();
  expect(server.basket(lane).lines, 'the new basket has no line').toEqual([]);
});

/** A second tab of the same session: another place the lane's lines are changed from. */
async function otherTab(reg: RegisterPage): Promise<RegisterPage> {
  const other = new RegisterPage(reg.context, await reg.context.newPage());
  await other.goto();
  await other.expectLive();
  return other;
}

/** The item's line is changed from the other tab, and the page under test shows it. */
async function changedElsewhere(
  reg: RegisterPage,
  other: RegisterPage,
  item: DemoItem,
  quantity: number,
): Promise<void> {
  await other.setLineQuantity(item, quantity);
  await expect(reg.lineQuantity(item)).toHaveText(String(quantity));
}

test('[T16] the quantity field keeps focus and follows its line until something is typed, and keeps the cashier place in the text, except that a caret moved to the start of an untouched field is at the end after the line changes', async ({
  openRegister,
}) => {
  const reg = await openRegister();
  await reg.startLane('sample');
  await reg.scanButton(ITEMS.filterCoffee).click();
  await expect(reg.lineQuantity(ITEMS.filterCoffee)).toHaveText('1');
  const other = await otherTab(reg);
  const type = (key: string) => reg.page.keyboard.press(key);

  // Reached by Tab, the field's whole text is selected, so typing replaces it.
  const tea = reg.quantityField(ITEMS.tea);
  await reg.tabFromTopTo(tea);
  await changedElsewhere(reg, other, ITEMS.tea, 3);
  await expect(tea).toHaveValue('3');
  await expect(tea).toBeFocused();
  await type('4');
  await expect(tea).toHaveValue('4');

  // The caret at the end of an untouched field.
  const rice = reg.quantityField(ITEMS.rice);
  await reg.tabFromTopTo(rice);
  await type('ArrowRight');
  await changedElsewhere(reg, other, ITEMS.rice, 3);
  await expect(rice).toHaveValue('3');
  await expect(rice).toBeFocused();
  await type('2');
  await expect(rice).toHaveValue('32');

  // Typed, with the caret at the start: the line changes and the text and caret stay.
  const coffee = reg.quantityField(ITEMS.coffee);
  await reg.tabFromTopTo(coffee);
  await type('1');
  await type('ArrowLeft');
  await changedElsewhere(reg, other, ITEMS.coffee, 6);
  await expect(coffee).toHaveValue('1');
  await expect(coffee).toBeFocused();
  await type('2');
  await expect(coffee).toHaveValue('21');

  // The one limit. The control: with no change of the line, the arrow key puts the caret before
  // the number of an untouched field.
  const filterCoffee = reg.quantityField(ITEMS.filterCoffee);
  await reg.tabFromTopTo(filterCoffee);
  await type('ArrowLeft');
  await type('9');
  await expect(filterCoffee).toHaveValue('91');

  const bread = reg.quantityField(ITEMS.bread);
  await reg.tabFromTopTo(bread);
  await type('ArrowLeft');
  await changedElsewhere(reg, other, ITEMS.bread, 3);
  await expect(bread).toHaveValue('3');
  await expect(bread).toBeFocused();
  // A number field neither tells nor takes a caret position: the browser puts the caret at the
  // end, so what is typed next follows the new number.
  await type('2');
  await expect(bread).toHaveValue('32');
});
