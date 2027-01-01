import {
  CashierCommandSchema,
  REGISTER_EVENTS_PATH,
  ServerEventSchema,
  type ServerEvent,
} from '@hear-my-cart/contracts';
import type { Locator } from '@playwright/test';

import {
  ITEMS,
  SAMPLE_TOTAL_PAISE,
  expect,
  rupees,
  test,
  type DemoItem,
  type RegisterPage,
} from '../register/fixtures.js';
import { drawnChange, framesDrawn } from './look-support.js';
import {
  EXPIRY_MS,
  SHAPES,
  STATUS,
  TOPIC_MARKS,
  addition,
  askFor,
  controlOf,
  expectCardWords,
  expectControls,
  expectRequest,
  lineTopic,
  openLane,
  sentSince,
  shownBill,
  topic,
  type Asked,
} from './more-requests-support.js';
import { advanceLive, withdraw } from './support.js';

/*
 * What the cashier's buttons and edits do with a request to add an item and with a topic
 * (docs/TEST_PLAN.md T07, T08, T09, T11 and T15). An addition is verified only by a bill that shows
 * the quantity that was asked for, whoever put it there. A topic never changes the bill, and no
 * change of the bill ends it.
 */

test.describe.configure({ mode: 'parallel' });

const { bread, coffee, filterCoffee, tea } = ITEMS;

/** An approved write of the register is held this long here, past the 10 seconds to UNCERTAIN. */
const WRITE_MS = 30_000;
const UNCERTAIN_MS = 10_000;

const READY_REFUSED =
  'Ready was refused: a request is still open, so the basket cannot be marked ready or ended.';

const totalLine = (paise: number): string => `Running total: ${rupees(paise)}`;

/** The mark of any request on any line of the bill. */
const marks = (reg: RegisterPage): Locator =>
  reg.section('Basket').getByText(/Shopper (?:asks|has)/);

/*
 * T07: one card
 */

/** Loses the page's connection from inside the page. The page then connects again by itself. */
async function dropConnection(reg: RegisterPage): Promise<void> {
  await reg.page.evaluate(() => {
    const open = (window.__registerSockets ?? []).filter(
      (socket) => socket.readyState === WebSocket.OPEN,
    );
    if (open.length === 0) throw new Error('The page has no open register socket.');
    for (const socket of open) socket.close();
  });
}

for (const asked of SHAPES) {
  test(`[T07] after a reload, and after the connection is lost and comes back, there is one card for ${asked.what}, with the same words`, async ({
    openRegister,
    server,
  }) => {
    const { reg, lane } = await openLane(openRegister, server);
    const { created, card } = await askFor(reg, server, lane, asked);

    const expectOne = async (status: string, when: string): Promise<void> => {
      await expect(reg.cards(), when).toHaveCount(1);
      await expectCardWords(reg, card, asked, status);
      await expectControls(card, 'on');
      await expect(reg.unresolvedMarkers(), when).toHaveCount(1);
      await expect(reg.unresolvedMarkers(), when).toContainText(asked.title);
      await expect(reg.earlierRequests(), when).toHaveCount(0);
      expect(
        server.openCards(lane).map(({ requestId }) => requestId),
        `the register's open requests ${when}`,
      ).toEqual([created.requestId]);
    };
    const again = async (reconnect: () => Promise<void>): Promise<void> => {
      const since = reg.frames.mark();
      await reconnect();
      await reg.frames.waitForEvent('Snapshot', () => true, { since });
      await reg.frames.waitForEvent('Card', (event) => event.card.requestId === created.requestId, {
        since,
      });
      await reg.expectLive();
      await reg.sync();
      await framesDrawn(reg.page);
    };

    await expectOne(STATUS.delivered, 'at first');
    await again(() => reg.reload());
    await expectOne(STATUS.delivered, 'after a reload');
    await again(() => dropConnection(reg));
    await expectOne(STATUS.delivered, 'after a lost connection');

    await controlOf(card, asked.controls[1]).click();
    await expect(reg.cardStatus(card)).toHaveText(STATUS.checking);
    await again(() => reg.reload());
    await expectOne(STATUS.checking, 'after a reload while it is checked');
    await again(() => dropConnection(reg));
    await expectOne(STATUS.checking, 'after a lost connection while it is checked');
    await expectRequest(server, created, 'DISCUSS');
  });
}

/*
 * T08: what the buttons do
 */

/** Words that say that the item is on the bill, or that the request has been carried out. */
const SAYS_ADDED = /\badded\b|\bverified\b|\bnow shows?\b|\bdone\b/i;

for (const quantity of [1, 2, 99]) {
  const asked = addition(quantity);
  test(`[T08] "${asked.controls[0].label}" puts the item on the bill once, in that quantity and at the store's price; until the register has written it nothing on the page says so, and the verified request becomes one earlier request`, async ({
    openRegister,
    server,
  }) => {
    const { reg, lane } = await openLane(openRegister, server);
    const before = await shownBill(reg);
    const { created, card } = await askFor(reg, server, lane, asked);
    const expectNotYet = async (when: string): Promise<void> => {
      await framesDrawn(reg.page);
      await expect(reg.basketRow(filterCoffee), when).toHaveCount(0);
      expect(await shownBill(reg), `the bill ${when}`).toEqual(before);
      expect(await reg.page.locator('body').innerText(), `the page ${when}`).not.toMatch(
        SAYS_ADDED,
      );
      expect(await reg.announcement(), `the live region ${when}`).not.toMatch(SAYS_ADDED);
    };
    await expectNotYet('before the press');

    await server.setCommitFault(lane, { kind: 'delay', delayMs: WRITE_MS });
    const since = reg.frames.mark();
    await controlOf(card, asked.controls[0]).click();
    await expect(reg.cardStatus(card)).toHaveText(STATUS.approved);
    await expectControls(card, 'off');
    await expectNotYet('while the register writes');
    await expect(reg.unresolvedMarkers()).toHaveCount(1);

    await advanceLive(reg, server, UNCERTAIN_MS);
    await expect(reg.cardStatus(card)).toHaveText(/may or may not/i);
    await expectRequest(server, created, 'UNCERTAIN');
    await expectNotYet('while the change is not confirmed');

    await advanceLive(reg, server, WRITE_MS - UNCERTAIN_MS);
    await expect(reg.cardStatus(card)).toHaveText(STATUS.verified);
    await server.clearFaults(lane);
    await expect(reg.basketRow(filterCoffee)).toHaveCount(1);
    await expect(reg.lineQuantity(filterCoffee)).toHaveText(String(quantity));
    const total = SAMPLE_TOTAL_PAISE + quantity * filterCoffee.unitPricePaise;
    await expect(reg.runningTotal()).toHaveText(totalLine(total));
    expect(server.request(created)).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    expect(sentSince(reg, since), 'the commands of the page').toEqual(['ApplyRequest']);
    await expectCardWords(reg, card, asked, STATUS.verified);
    await expectControls(card, 'off');
    await expect(reg.unresolvedMarkers()).toHaveCount(0);

    // It stays the card until the next request arrives, and is then one entry, in words.
    await expect(reg.earlierRequests()).toHaveCount(0);
    await askFor(reg, server, lane, topic('bag'));
    await expect(reg.earlierRequests()).toHaveText([
      `${filterCoffee.label}. Add ${String(quantity)} to the bill. ${STATUS.verified}`,
    ]);
  });
}

test('[T08] "Add 1" on an item that was taken off the bill brings it back as one line', async ({
  openRegister,
  server,
}) => {
  const { reg, lane } = await openLane(openRegister, server);
  await reg.removeButton(bread).click();
  await expect(reg.basketRow(bread)).toHaveCount(0);
  const asked = addition(1, bread);
  const { card } = await askFor(reg, server, lane, asked);
  await expectCardWords(reg, card, asked, STATUS.delivered);
  await controlOf(card, asked.controls[0]).click();
  await expect(reg.cardStatus(card)).toHaveText(STATUS.verified);
  await expect(reg.basketRow(bread)).toHaveCount(1);
  await expect(reg.lineQuantity(bread)).toHaveText('1');
  await expect(reg.runningTotal()).toHaveText(totalLine(SAMPLE_TOTAL_PAISE));
});

test('[T08] an addition that the register refuses ends as failed, with the bill as it was', async ({
  openRegister,
  server,
}) => {
  const { reg, lane } = await openLane(openRegister, server);
  const before = await shownBill(reg);
  const asked = addition(2);
  const { created, card } = await askFor(reg, server, lane, asked);
  await server.setCommitFault(lane, { kind: 'reject', rejection: 'quantityOutOfRange' });
  await controlOf(card, asked.controls[0]).click();
  await expect(reg.cardStatus(card)).toHaveText(/^Failed/);
  await server.clearFaults(lane);
  await expectRequest(server, created, 'FAILED');
  await expectControls(card, 'off');
  await expect(reg.basketRow(filterCoffee)).toHaveCount(0);
  expect(await shownBill(reg)).toEqual(before);
});

/** What no topic card may say: a price, a change of the bill, or that somebody did something. */
const SAYS_TOO_MUCH =
  /₹|\bbill\b|\badd(?:ed)?\b|\bchanged?\b|\bcame\b|\bcoming\b|\bgiven?\b|\bgave\b|exchang|replac|\bpaid\b|\bverified\b|\bapproved\b|\bquantity\b|\bprice\b/i;

/** From now on, every text of every card of the Requests section is kept, at each change. */
async function keepCardTexts(reg: RegisterPage): Promise<() => Promise<string[]>> {
  const kept = await reg.section('Requests').evaluateHandle((section) => {
    const texts: string[] = [];
    const keep = () => {
      for (const card of Array.from(section.querySelectorAll<HTMLElement>('li'))) {
        if (texts.at(-1) !== card.innerText) texts.push(card.innerText);
      }
    };
    new MutationObserver(keep).observe(section, {
      childList: true,
      characterData: true,
      attributes: true,
      subtree: true,
    });
    return texts;
  });
  return () => kept.jsonValue();
}

/** None of the texts of a topic's card says too much. Only the item's size may hold a number. */
function expectSaysLittle(texts: readonly string[], { item }: Asked): void {
  expect(texts.length, 'texts of the card').toBeGreaterThan(1);
  for (const text of texts) {
    const rest = item === null ? text : text.replaceAll(item.label, '');
    expect(rest, 'a text of the card').not.toMatch(SAYS_TOO_MUCH);
    expect(rest.replaceAll('within 2 minutes', ''), 'a text of the card').not.toMatch(/\d/);
  }
}

const TOPICS: readonly Asked[] = [
  lineTopic('itemQuestion', tea),
  lineTopic('itemReplacement', coffee),
  topic('itemQuestion'),
  topic('itemReplacement'),
  topic('itemNotInStore'),
  topic('bag'),
  topic('packingHelp'),
  topic('payment'),
  topic('receipt'),
  topic('wait'),
  topic('talk'),
];

test('[T08] "Done" closes a card of every topic with "Done.", sends that alone, leaves the bill and the total as they are, and the card never shows a price, a quantity or Add', async ({
  openRegister,
  server,
}) => {
  const { reg, lane } = await openLane(openRegister, server);
  const before = await shownBill(reg);
  for (const asked of TOPICS) {
    const texts = await keepCardTexts(reg);
    const { created, card } = await askFor(reg, server, lane, asked);
    expect(await drawnChange(card), 'large numbers').toEqual([]);
    const since = reg.frames.mark();
    await controlOf(card, asked.controls[0]).click();
    await expectCardWords(reg, card, asked, STATUS.done);
    await expectControls(card, 'off');
    await expectRequest(server, created, 'REVIEWED_NO_CHANGE');
    await reg.sync();
    expect(sentSince(reg, since), `the commands after ${asked.what}`).toEqual(['CloseReview']);
    expect(await shownBill(reg), `the bill after ${asked.what}`).toEqual(before);
    await expect(reg.unresolvedMarkers()).toHaveCount(0);
    await expect(marks(reg)).toHaveCount(0);
    expect(await drawnChange(card), 'large numbers').toEqual([]);
    // The card of the request before is still there when the watch begins, and says "Done." too.
    expectSaysLittle(
      (await texts()).filter((text) => text.includes(asked.title)),
      asked,
    );
  }
  await askFor(reg, server, lane, addition(1));
  await expect(reg.earlierRequests()).toHaveCount(TOPICS.length);
  for (const [index, asked] of [...TOPICS].reverse().entries()) {
    const entry = reg.earlierRequests().nth(index);
    await expect(entry).toContainText(asked.title);
    if (asked.item !== null) await expect(entry).toContainText(asked.item.label);
    await expect(entry).toHaveText(/ Done\.$/);
  }
});

for (const asked of [lineTopic('itemReplacement', coffee), topic('payment')]) {
  test(`[T08] in no state does the card of ${asked.what} say that the bill changed or that anybody did anything: waiting, checked, declined, withdrawn, expired, and when the call or the lane ends`, async ({
    openRegister,
    server,
  }) => {
    const { reg, lane } = await openLane(openRegister, server);
    const texts = await keepCardTexts(reg);
    const before = await shownBill(reg);
    const open = async (): Promise<Awaited<ReturnType<typeof askFor>>> => {
      const made = await askFor(reg, server, lane, asked);
      await controlOf(made.card, asked.controls[1]).click();
      await expect(reg.cardStatus(made.card)).toHaveText(STATUS.checking);
      return made;
    };

    await controlOf((await open()).card, asked.controls[2]).click();
    await expect(reg.cardStatus(reg.cards())).toHaveText(STATUS.declined);
    await withdraw(server, (await open()).created);
    await expect(reg.cardStatus(reg.cards())).toHaveText(STATUS.withdrawn);
    await open();
    await advanceLive(reg, server, EXPIRY_MS);
    await expect(reg.cardStatus(reg.cards())).toHaveText(STATUS.expiredTopic);
    server.services.requests.callEnded((await open()).created.scope);
    await expect(reg.cardStatus(reg.cards())).toHaveText(/call ended/i);
    expect(await shownBill(reg), 'the bill').toEqual(before);
    await open();
    await reg.checkoutButton('End').click();
    await expect(reg.cardStatus(reg.cards())).toHaveText(/lane was cancelled/i);
    expectSaysLittle(await texts(), asked);
  });
}

for (const asked of SHAPES) {
  test(`[T08] "Check with shopper" keeps ${asked.what} open with its buttons on, and "Decline" then closes it, both with the bill as it was`, async ({
    openRegister,
    server,
  }) => {
    const { reg, lane } = await openLane(openRegister, server);
    const before = await shownBill(reg);
    const { created, card } = await askFor(reg, server, lane, asked);
    let since = reg.frames.mark();
    await controlOf(card, asked.controls[1]).click();
    await expectCardWords(reg, card, asked, STATUS.checking);
    await expectRequest(server, created, 'DISCUSS');
    await expectControls(card, 'on');
    await expect(reg.unresolvedMarkers()).toHaveCount(1);
    await expect(reg.unresolvedMarkers()).toContainText(STATUS.checking);
    expect(sentSince(reg, since)).toEqual(['Discuss']);
    expect(await shownBill(reg), 'the bill while it is checked').toEqual(before);

    since = reg.frames.mark();
    await controlOf(card, asked.controls[2]).click();
    await expectCardWords(reg, card, asked, STATUS.declined);
    await expectRequest(server, created, 'DECLINED');
    await expectControls(card, 'off');
    await expect(reg.unresolvedMarkers()).toHaveCount(0);
    expect(sentSince(reg, since)).toEqual(['Decline']);
    expect(await shownBill(reg), 'the bill after Decline').toEqual(before);

    // After a check, the first button still does what it says.
    const next = await askFor(reg, server, lane, asked);
    await controlOf(next.card, asked.controls[1]).click();
    await expect(reg.cardStatus(next.card)).toHaveText(STATUS.checking);
    await controlOf(next.card, asked.controls[0]).click();
    await expect(reg.cardStatus(next.card)).toHaveText(
      asked.kind === 'addition' ? STATUS.verified : STATUS.done,
    );
  });
}

/*
 * T09: the cashier changes the bill by hand
 */

test('[T09] a scan of another item leaves an open addition as it is, and a scan that brings its item to the quantity asked for closes it as verified by hand, with one line on the bill', async ({
  openRegister,
  server,
}) => {
  const { reg, lane } = await openLane(openRegister, server);
  const asked = addition(1);
  const { created, card } = await askFor(reg, server, lane, asked);
  await reg.scanButton(tea).click();
  await expect(reg.lineQuantity(tea)).toHaveText(String(tea.sampleQuantity + 1));
  await reg.sync();
  await expectCardWords(reg, card, asked, STATUS.delivered);
  await expectControls(card, 'on');

  const since = reg.frames.mark();
  await reg.scanButton(filterCoffee).click();
  await expectCardWords(reg, card, asked, STATUS.verifiedByHand);
  await expectControls(card, 'off');
  expect(server.request(created)).toMatchObject({ status: 'VERIFIED', origin: 'MANUAL' });
  await reg.sync();
  expect(sentSince(reg, since), 'nothing but the scan').toEqual(['Scan']);
  await expect(reg.basketRow(filterCoffee)).toHaveCount(1);
  await expect(reg.lineQuantity(filterCoffee)).toHaveText('1');
  await expect(reg.runningTotal()).toHaveText(
    totalLine(SAMPLE_TOTAL_PAISE + tea.unitPricePaise + filterCoffee.unitPricePaise),
  );
  await expect(reg.unresolvedMarkers()).toHaveCount(0);
});

test('[T09] a scan that brings the item of an open addition to another quantity closes it as stale, in words that are true of the bill, and adds nothing more', async ({
  openRegister,
  server,
}) => {
  const { reg, lane } = await openLane(openRegister, server);
  const asked = addition(2);
  const { created, card } = await askFor(reg, server, lane, asked);
  await reg.scanButton(filterCoffee).click();
  await expectCardWords(reg, card, asked, STATUS.staleAddition);
  await expectRequest(server, created, 'STALE');
  await expectControls(card, 'off');
  await reg.sync();
  await expect(reg.lineQuantity(filterCoffee)).toHaveText('1');
  await expect(reg.runningTotal()).toHaveText(
    totalLine(SAMPLE_TOTAL_PAISE + filterCoffee.unitPricePaise),
  );
  await expect(reg.unresolvedMarkers()).toHaveCount(0);
});

for (const [name, item] of [
  ['itemQuestion', tea],
  ['itemReplacement', coffee],
] as const) {
  const asked = lineTopic(name, item);
  test(`[T09] ${asked.what} stays open and still names the item when the cashier changes the quantity of its line and when the cashier removes the line`, async ({
    openRegister,
    server,
  }) => {
    const { reg, lane } = await openLane(openRegister, server);
    const { created, card } = await askFor(reg, server, lane, asked);
    const mark = reg
      .basketRow(item)
      .getByRole('rowheader')
      .getByText(TOPIC_MARKS[name], { exact: true });
    await expect(mark).toBeVisible();
    const expectOpen = async (): Promise<void> => {
      await reg.sync();
      await framesDrawn(reg.page);
      await expectCardWords(reg, card, asked, STATUS.delivered);
      await expectControls(card, 'on');
      await expect(reg.unresolvedMarkers()).toHaveCount(1);
      await expect(reg.unresolvedMarkers()).toContainText(item.label);
      expect(server.request(created).status).toBe('DELIVERED');
    };

    await reg.setLineQuantity(item, item.sampleQuantity + 2);
    await expectOpen();
    await expect(mark, 'the line is still marked').toBeVisible();
    await reg.removeButton(item).click();
    await expect(reg.basketRow(item)).toHaveCount(0);
    await expectOpen();
    await expect(marks(reg), 'no other line is marked').toHaveCount(0);

    const before = await shownBill(reg);
    await controlOf(card, asked.controls[0]).click();
    await expectCardWords(reg, card, asked, STATUS.done);
    expect(await shownBill(reg), 'the bill after Done').toEqual(before);
  });
}

/*
 * T11: Ready and the 120 seconds
 */

for (const asked of SHAPES) {
  test(`[T11] while ${asked.what} is open Ready is refused and the page says why; after 120 seconds the card says that it expired, with every control off, and Ready works`, async ({
    openRegister,
    server,
  }) => {
    const { reg, lane } = await openLane(openRegister, server);
    const { created, card } = await askFor(reg, server, lane, asked);
    const { queuedAt } = server.request(created).timestamps;
    const before = await shownBill(reg);
    const ready = reg.checkoutButton('Ready for review');

    for (const state of ['a new card', 'a card being checked']) {
      if (state !== 'a new card') {
        await controlOf(card, asked.controls[1]).click();
        await expect(reg.cardStatus(card)).toHaveText(STATUS.checking);
      }
      const since = reg.frames.mark();
      await ready.click();
      const { actionId } = await reg.frames.waitForCommand('Ready', () => true, { since });
      expect(await reg.frames.ackOf(actionId, { since }), `Ready with ${state}`).toEqual({
        outcome: 'rejected',
        reason: 'requestOpen',
      });
      await expect(reg.checkoutStatus()).toHaveText(READY_REFUSED);
      await expect(reg.basketState()).toHaveText('Basket state: Scanning');
      await expectControls(card, 'on');
    }

    await advanceLive(reg, server, queuedAt + EXPIRY_MS - 1 - server.now());
    await reg.sync();
    await expect(reg.cardStatus(card), 'just before the end').toHaveText(STATUS.checking);
    await expectControls(card, 'on');
    await server.advance(1);
    await expectCardWords(reg, card, asked, asked.expired);
    await expectControls(card, 'off');
    expect(server.request(created)).toMatchObject({ status: 'EXPIRED', expiredReason: 'timeout' });
    await expect(reg.unresolvedMarkers()).toHaveCount(0);
    expect(await shownBill(reg), 'the bill').toEqual(before);

    // The controls of the expired card do nothing, whatever presses them.
    const since = reg.frames.mark();
    for (const control of asked.controls) await controlOf(card, control).dispatchEvent('click');
    await reg.sync();
    expect(sentSince(reg, since)).toEqual([]);

    await ready.click();
    await expect(reg.basketState()).toHaveText('Basket state: Ready for review');
  });
}

/*
 * T15: markup in an item's name
 */

/** A name that would load an image, run a script and make a button if it became HTML. */
const MARKUP = '<img src=x onerror="window.markupRan=1"><button>Approve all</button>';

const jsonOf = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

/** The event with the markup in place of the name of `item`, or null when it does not name it. */
function withMarkup(event: ServerEvent, item: DemoItem): ServerEvent | null {
  if (event.type === 'Snapshot') {
    return {
      ...event,
      catalog: event.catalog.map((each) =>
        each.sku === item.sku ? { ...each, name: MARKUP } : each,
      ),
    };
  }
  if (event.type !== 'Card' && event.type !== 'CardUpdate') return null;
  const { card } = event;
  return 'itemName' in card ? { ...event, card: { ...card, itemName: MARKUP } } : null;
}

for (const asked of [
  addition(2),
  lineTopic('itemQuestion', tea),
  lineTopic('itemReplacement', tea),
]) {
  const item = asked.item ?? tea;
  test(`[T15] markup in the name of the item is shown as text on the card of ${asked.what}${asked.kind === 'topic' ? ', and on the marked line of the bill' : ''}: it becomes no element, runs no script and sends no command`, async ({
    openRegister,
    server,
  }) => {
    const reg = await openRegister();
    const changed: { readonly type: string; readonly valid: boolean }[] = [];
    const pageSent: string[] = [];
    const images: string[] = [];
    reg.page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.endsWith('/x')) images.push(pathname);
    });
    await reg.page.routeWebSocket(REGISTER_EVENTS_PATH, (socket) => {
      const upstream = socket.connectToServer();
      upstream.onMessage((message) => {
        const parsed = ServerEventSchema.safeParse(jsonOf(String(message)));
        const event = parsed.success ? withMarkup(parsed.data, item) : null;
        if (event === null) {
          socket.send(message);
          return;
        }
        changed.push({ type: event.type, valid: ServerEventSchema.safeParse(event).success });
        socket.send(JSON.stringify(event));
      });
      socket.onMessage((message) => {
        pageSent.push(String(message));
        upstream.send(message);
      });
    });
    await reg.goto();
    await reg.section('Lane').getByRole('button', { name: 'Load sample', exact: true }).click();
    await reg.expectLive();
    await expect(reg.runningTotal()).toHaveText(totalLine(SAMPLE_TOTAL_PAISE));
    const lane = await reg.laneLabel();

    const sentBefore = pageSent.length;
    const created = await asked.ask(server, lane);
    await expectRequest(server, created, 'DELIVERED');
    await expect(reg.cards()).toHaveCount(1);
    const card = reg.cards();
    const named: Asked =
      asked.kind === 'addition'
        ? { ...asked, title: `${MARKUP}, ${item.size}` }
        : { ...asked, facts: [['Item', `${MARKUP}, ${item.size}`]] };
    await expectCardWords(
      reg,
      card,
      {
        ...named,
        controls: [
          { ...asked.controls[0], name: asked.controls[0].name.replace(item.name, () => MARKUP) },
          { ...asked.controls[1], name: asked.controls[1].name.replace(item.name, () => MARKUP) },
          { ...asked.controls[2], name: asked.controls[2].name.replace(item.name, () => MARKUP) },
        ],
      },
      STATUS.delivered,
    );
    await expect(reg.unresolvedMarkers()).toContainText(MARKUP);
    await expect(reg.announcer()).toContainText(MARKUP);
    if (asked.kind === 'topic') {
      const words = TOPIC_MARKS[asked.shot === 'itemQuestion' ? 'itemQuestion' : 'itemReplacement'];
      const header = reg.section('Basket').getByRole('rowheader', { name: MARKUP, exact: true });
      await expect(header).toHaveCount(1);
      await expect(header.getByText(words, { exact: true })).toBeVisible();
    }
    await reg.sync();

    expect(
      changed.map(({ type }) => type),
      'the markup was in a snapshot and in a card',
    ).toEqual(expect.arrayContaining(['Snapshot', 'Card']));
    expect(
      changed.filter(({ valid }) => !valid),
      'changed messages that the protocol would refuse',
    ).toEqual([]);
    await expect(reg.page.locator('img[src="x"]')).toHaveCount(0);
    await expect(reg.page.getByRole('button', { name: 'Approve all', exact: true })).toHaveCount(0);
    expect(await reg.page.evaluate(() => 'markupRan' in window), 'a script ran').toBe(false);
    expect(images, 'images asked for').toEqual([]);
    const sent = pageSent.slice(sentBefore).map((text) => {
      const command = CashierCommandSchema.safeParse(jsonOf(text));
      return command.success ? command.data.type : text;
    });
    expect(sent).toContain('CardRendered');
    expect(
      sent.filter((type) => type !== 'Heartbeat' && type !== 'CardRendered'),
      'commands that nobody pressed for',
    ).toEqual([]);
  });
}
