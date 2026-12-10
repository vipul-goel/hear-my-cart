import type { CallHandle, LaneLabel, RequestStatus } from '@hear-my-cart/contracts';

import {
  ITEMS,
  SAMPLE_TOTAL_PAISE,
  expect,
  rupees,
  test,
  type CommandOf,
  type CreatedRequest,
  type RegisterPage,
  type ServerSide,
} from './fixtures.js';

/*
 * Render receipts and reconnects in a real browser (docs/TEST_PLAN.md T07; docs/FEATURES.md
 * sections 7.1 and 7.4 to 7.6; docs/EDGE_CASES.md EC-DELIV-03 to EC-DELIV-07 and EC-DELIV-11).
 *
 * A request becomes DELIVERED only when the register page that shows its card reports, with a
 * render receipt, that it painted that card. The shopper is told "Your request is on the cashier's
 * screen." on the strength of that status. So nothing may deliver a request early, a reconnect may
 * not show a card twice, a second receipt for the same card may not deliver it twice, and Check
 * with shopper keeps the request open without restarting its 120-second expiry.
 *
 * Evidence comes from three places: the request as the server holds it, the frames on the page's
 * own register socket, and what the page shows. Every test opens its own lane. The server's timers
 * run on the app's fake clock, which the tests of a worker share, so each test moves the clock
 * relative to its own request. The browser's own timers are real, so every wait is on a condition.
 */

/** How long the lane's receipt fault holds each render receipt: past the 5-second notice. */
const RECEIPT_DELAY_MS = 10_000;

/** The receipt notice: 5 seconds after QUEUED with no receipt (docs/FEATURES.md section 7.5). */
const RECEIPT_NOTICE_MS = 5_000;

/** The pre-approval expiry: 120 seconds from QUEUED, not reset by Check with shopper. */
const PRE_APPROVAL_EXPIRY_MS = 120_000;

/** A card's status as the register words it. */
const STATUS_WORDS = {
  queued: 'New, waiting for your decision.',
  delivered: 'Waiting for your decision.',
  discuss: 'Checking with the shopper. The request stays open.',
  expiredByTimeout: 'Expired: not approved within 2 minutes.',
} as const;

/** The Checkout section's reason when Ready is refused because a request is open. */
const READY_REFUSED_TEXT =
  'Ready was refused: a request is still open, so the basket cannot be marked ready or ended.';

/** The Pairing section's status once a call is linked to the lane. */
const LINKED_TEXT = 'A call is linked to this lane.';

/** The controls of the coffee card, by the start of their labels: the card table's three. */
const COFFEE_CARD_CONTROLS = ['Change to 1', 'Check with shopper', 'Decline'] as const;

/*
 * Helpers
 */

/** A Card or CardUpdate event of one request, cut down to what the tests compare. */
interface CardEventSummary {
  readonly type: 'Card' | 'CardUpdate';
  readonly status: RequestStatus;
  readonly version: number;
}

/** What the bus tells a call, as a call's listener receives it. */
type CallMessage = Parameters<Parameters<ServerSide['services']['bus']['subscribeCall']>[1]>[0];

/** A stand-in call linked to a lane, with everything it has been told since before the link. */
interface LinkedCall {
  readonly handle: CallHandle;
  readonly heard: readonly CallMessage[];
  /** Stops listening to the call. */
  readonly stop: () => void;
}

/** The request of every test: the shopper asks for the coffee line, 2 in the sample, to be 1. */
async function askCoffeeToOne(server: ServerSide, lane: LaneLabel): Promise<CreatedRequest> {
  const created = await server.createRequest(
    lane,
    { sku: ITEMS.coffee.sku },
    { kind: 'setQuantity', quantity: 1 },
  );
  expect(created.status, 'a confirmed request starts QUEUED').toBe('QUEUED');
  return created;
}

/** Waits for the render receipt the page sends for the request's card, from `since` on. */
function receiptOf(
  reg: RegisterPage,
  created: CreatedRequest,
  since: number,
): Promise<CommandOf<'CardRendered'>> {
  return reg.frames.waitForCommand(
    'CardRendered',
    (command) => command.requestId === created.requestId,
    { since, message: 'waiting for the page to send the render receipt of the card' },
  );
}

/** The Card and CardUpdate events of the request that the page received from `since` on. */
function cardEventsOf(
  reg: RegisterPage,
  created: CreatedRequest,
  since: number,
): CardEventSummary[] {
  return reg.frames
    .events(since)
    .flatMap((event): CardEventSummary[] =>
      (event.type === 'Card' || event.type === 'CardUpdate') &&
      event.card.requestId === created.requestId
        ? [{ type: event.type, status: event.card.status, version: event.card.requestVersion }]
        : [],
    );
}

/** Moves the app's clock to `target`, firing every server timer due on the way. */
async function advanceTo(server: ServerSide, target: number): Promise<void> {
  const now = server.now();
  expect(target, 'the clock only moves forward').toBeGreaterThanOrEqual(now);
  await server.advance(target - now);
}

/**
 * Closes the page's open register socket from inside the page, as a lost connection closes it:
 * the page sees a close that does not end its session, and reconnects by itself.
 */
async function dropConnection(reg: RegisterPage): Promise<void> {
  await reg.page.evaluate(() => {
    const open = (window.__registerSockets ?? []).filter(
      (socket) => socket.readyState === WebSocket.OPEN,
    );
    if (open.length === 0) throw new Error('The page has no open register socket.');
    for (const socket of open) socket.close();
  });
}

/**
 * Links a stand-in call to the lane as a cashier and a shopper would: Issue code on the page, the
 * caller enters the code and confirms the lane, and the cashier accepts the caller on the page.
 * Everything the call is told is kept from before the link on.
 */
async function linkStandInCall(reg: RegisterPage, server: ServerSide): Promise<LinkedCall> {
  const code = await reg.issueCode();
  const handle = server.callerEntersCode(code);
  const heard: CallMessage[] = [];
  const stop = server.services.bus.subscribeCall(handle, (message) => {
    heard.push(message);
  });
  let linked = false;
  try {
    server.callerConfirms(handle);
    const pairing = reg.section('Pairing');
    await pairing.getByRole('button', { name: 'Accept caller', exact: true }).click();
    await expect(pairing.getByText(LINKED_TEXT, { exact: true })).toBeVisible();
    expect(server.services.pairing.linkOf(handle), 'the call is linked to the lane').not.toBeNull();
    linked = true;
  } finally {
    if (!linked) stop();
  }
  return { handle, heard, stop };
}

/** The statuses of the request that the call was told of, in order. */
function statusesHeard(call: LinkedCall, created: CreatedRequest): RequestStatus[] {
  return call.heard.flatMap((message) =>
    message.kind === 'announcement' &&
    message.announcement.kind === 'requestStatus' &&
    message.announcement.request.requestId === created.requestId
      ? [message.announcement.request.status]
      : [],
  );
}

/** How often the call was told that the screen acknowledgement of the request is outstanding. */
function receiptNoticesHeard(call: LinkedCall, created: CreatedRequest): number {
  return call.heard.filter(
    (message) =>
      message.kind === 'announcement' &&
      message.announcement.kind === 'receiptOutstanding' &&
      message.announcement.requestId === created.requestId,
  ).length;
}

/**
 * The page reconnects, by `reconnect`, while the render receipt of its card is held: it shows the
 * same card once and sends a receipt for it again. The request stays QUEUED until a receipt is
 * processed, and is then delivered once: one Card on the new connection, one update to DELIVERED.
 */
async function reconnectWhileReceiptHeld(
  reg: RegisterPage,
  server: ServerSide,
  reconnect: () => Promise<void>,
): Promise<void> {
  const lane = await reg.startLane('sample');
  await server.setReceiptFault(lane, { kind: 'delay', delayMs: RECEIPT_DELAY_MS });
  const start = reg.frames.mark();
  const created = await askCoffeeToOne(server, lane);
  const first = await receiptOf(reg, created, start);
  await reg.sync();
  expect(server.request(created).status, 'the first receipt is held').toBe('QUEUED');

  const before = reg.frames.mark();
  await reconnect();
  await reg.frames.waitForEvent('Snapshot', () => true, {
    since: before,
    message: 'waiting for the snapshot of the new connection',
  });
  await reg.expectLive();
  const second = await receiptOf(reg, created, before);
  expect(second.actionId, 'the second receipt is a new action').not.toBe(first.actionId);
  expect(second.requestVersion).toBe(created.requestVersion);
  await reg.sync();

  // The same card came back once, and it still waits for a receipt to be processed.
  expect(cardEventsOf(reg, created, before)).toEqual([
    { type: 'Card', status: 'QUEUED', version: created.requestVersion },
  ]);
  const card = reg.card(ITEMS.coffee);
  await expect(reg.cards()).toHaveCount(1);
  await expect(reg.unresolvedMarkers()).toHaveCount(1);
  await expect(reg.cardStatus(card)).toHaveText(STATUS_WORDS.queued);
  expect(server.request(created)).toMatchObject({
    status: 'QUEUED',
    version: created.requestVersion,
  });

  // Both receipts are processed: one transition to DELIVERED, one update, one card.
  await server.advance(RECEIPT_DELAY_MS);
  await reg.frames.ackOf(second.actionId, { since: before });
  await reg.sync();
  const delivered = server.request(created);
  expect(delivered.status).toBe('DELIVERED');
  expect(cardEventsOf(reg, created, before)).toEqual([
    { type: 'Card', status: 'QUEUED', version: created.requestVersion },
    { type: 'CardUpdate', status: 'DELIVERED', version: delivered.version },
  ]);
  await expect(reg.cardStatus(card)).toHaveText(STATUS_WORDS.delivered);
  await expect(reg.cards()).toHaveCount(1);
  expect(server.openCards(lane).map((open) => open.requestId)).toEqual([created.requestId]);
}

/*
 * Delivery only on a processed receipt
 */

test('[T07] while the render receipt is held the request stays QUEUED and its card is not shown as delivered; once the receipt is processed it is DELIVERED', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  await server.setReceiptFault(lane, { kind: 'delay', delayMs: RECEIPT_DELAY_MS });

  const start = reg.frames.mark();
  const created = await askCoffeeToOne(server, lane);
  const card = reg.card(ITEMS.coffee);
  await expect(reg.cardStatus(card)).toHaveText(STATUS_WORDS.queued);
  const receipt = await receiptOf(reg, created, start);
  expect(receipt.requestVersion, 'the receipt names the version the card shows').toBe(
    created.requestVersion,
  );
  await reg.sync();

  // The page painted the card and said so, but the server has not processed the receipt yet.
  expect(server.request(created)).toMatchObject({
    status: 'QUEUED',
    version: created.requestVersion,
  });
  await expect(reg.cardStatus(card)).toHaveText(STATUS_WORDS.queued);

  // A moment before the receipt is processed, nothing has changed.
  await server.advance(RECEIPT_DELAY_MS - 1);
  await reg.sync();
  expect(server.request(created)).toMatchObject({
    status: 'QUEUED',
    version: created.requestVersion,
  });
  expect(cardEventsOf(reg, created, start)).toEqual([
    { type: 'Card', status: 'QUEUED', version: created.requestVersion },
  ]);
  await expect(reg.cardStatus(card)).toHaveText(STATUS_WORDS.queued);

  // The receipt is processed: now, and only now, the request is DELIVERED.
  await server.advance(1);
  expect(await reg.frames.ackOf(receipt.actionId, { since: start })).toEqual({
    outcome: 'applied',
  });
  const delivered = server.request(created);
  expect(delivered.status).toBe('DELIVERED');
  expect(delivered.version).toBeGreaterThan(created.requestVersion);
  expect(cardEventsOf(reg, created, start)).toEqual([
    { type: 'Card', status: 'QUEUED', version: created.requestVersion },
    { type: 'CardUpdate', status: 'DELIVERED', version: delivered.version },
  ]);
  await expect(reg.cardStatus(card)).toHaveText(STATUS_WORDS.delivered);
  await expect(reg.cards()).toHaveCount(1);
});

test('[T07] a card emitted while the register page is away stays QUEUED; the page that connects later shows the same card once and its receipt delivers it', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');

  // The cashier's page goes away. A page that has left can neither paint the card nor send a
  // receipt for it, whenever the server learns that its socket closed.
  await reg.page.goto('about:blank');

  // The card is emitted, and the page comes back 20 seconds later (docs/EDGE_CASES.md EC-DELIV-05).
  const created = await askCoffeeToOne(server, lane);
  await server.advance(20_000);
  expect(server.request(created)).toMatchObject({
    status: 'QUEUED',
    version: created.requestVersion,
  });
  expect(server.openCards(lane).map((open) => open.requestId)).toEqual([created.requestId]);
  expect(
    reg.frames.commandsOf('CardRendered').filter((each) => each.requestId === created.requestId),
  ).toEqual([]);

  // The page comes back: the server sends the same card, and its receipt delivers it.
  const back = reg.frames.mark();
  await reg.goto();
  await reg.expectLive();
  const resent = await reg.frames.waitForEvent(
    'Card',
    (event) => event.card.requestId === created.requestId,
    { since: back },
  );
  expect(resent.card).toMatchObject({ status: 'QUEUED', requestVersion: created.requestVersion });
  const receipt = await receiptOf(reg, created, back);
  expect(await reg.frames.ackOf(receipt.actionId, { since: back })).toEqual({
    outcome: 'applied',
  });
  await reg.sync();

  const delivered = server.request(created);
  expect(delivered.status).toBe('DELIVERED');
  expect(cardEventsOf(reg, created, back)).toEqual([
    { type: 'Card', status: 'QUEUED', version: created.requestVersion },
    { type: 'CardUpdate', status: 'DELIVERED', version: delivered.version },
  ]);
  const card = reg.card(ITEMS.coffee);
  await expect(reg.cardStatus(card)).toHaveText(STATUS_WORDS.delivered);
  await expect(reg.cards()).toHaveCount(1);
});

test('[T07] a linked call is told the request is on the cashier screen only after a render receipt is processed, and only once across a reload', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const call = await linkStandInCall(reg, server);
  try {
    await server.setReceiptFault(lane, { kind: 'delay', delayMs: RECEIPT_DELAY_MS });
    const start = reg.frames.mark();
    const created = await askCoffeeToOne(server, lane);
    const first = await receiptOf(reg, created, start);
    await reg.sync();
    expect(statusesHeard(call, created), 'the call hears that the request is sent').toEqual([
      'QUEUED',
    ]);

    // A reload while the receipt is held: the page shows the card again and sends a second receipt.
    const before = reg.frames.mark();
    await reg.reload();
    await reg.expectLive();
    const second = await receiptOf(reg, created, before);
    expect(second.actionId).not.toBe(first.actionId);
    await reg.sync();
    await expect(reg.cards()).toHaveCount(1);

    // Five seconds after QUEUED with no receipt processed, the call hears that the screen
    // acknowledgement is outstanding, and nothing says the card is on screen.
    await server.advance(RECEIPT_NOTICE_MS);
    expect(receiptNoticesHeard(call, created)).toBe(1);
    expect(statusesHeard(call, created)).toEqual(['QUEUED']);
    expect(server.request(created).status).toBe('QUEUED');

    // The receipts are processed: the call is told once that the request is on screen.
    await server.advance(RECEIPT_DELAY_MS - RECEIPT_NOTICE_MS);
    await reg.frames.ackOf(second.actionId, { since: before });
    await reg.sync();
    expect(server.request(created).status).toBe('DELIVERED');
    expect(statusesHeard(call, created)).toEqual(['QUEUED', 'DELIVERED']);
    expect(receiptNoticesHeard(call, created)).toBe(1);
    await expect(reg.cardStatus(reg.card(ITEMS.coffee))).toHaveText(STATUS_WORDS.delivered);
    await expect(reg.cards()).toHaveCount(1);
  } finally {
    call.stop();
  }
});

/*
 * Reconnects and second receipts
 */

test('[T07] a reload while the render receipt is held shows the same card once, and the request is delivered once', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  await reconnectWhileReceiptHeld(reg, server, () => reg.reload());
});

test('[T07] when the connection drops while the render receipt is held, the page reconnects by itself, shows the same card once, and the request is delivered once', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  await reconnectWhileReceiptHeld(reg, server, () => dropConnection(reg));
});

test('[T07] a reload after the card was delivered shows it once and does not deliver it again', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const start = reg.frames.mark();
  const created = await askCoffeeToOne(server, lane);
  const receipt = await receiptOf(reg, created, start);
  expect(await reg.frames.ackOf(receipt.actionId, { since: start })).toEqual({
    outcome: 'applied',
  });
  const delivered = server.request(created);
  expect(delivered.status).toBe('DELIVERED');

  const before = reg.frames.mark();
  await reg.reload();
  await reg.expectLive();
  const card = reg.card(ITEMS.coffee);
  await expect(reg.cardStatus(card)).toHaveText(STATUS_WORDS.delivered);
  await reg.sync();

  expect(cardEventsOf(reg, created, before)).toEqual([
    { type: 'Card', status: 'DELIVERED', version: delivered.version },
  ]);
  await expect(reg.cards()).toHaveCount(1);
  await expect(reg.unresolvedMarkers()).toHaveCount(1);
  expect(server.request(created)).toMatchObject({
    status: 'DELIVERED',
    version: delivered.version,
  });
});

test('[T07] a render receipt for a delivered card, delivered again with its own action ID or sent again with a new one, changes nothing', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const start = reg.frames.mark();
  const created = await askCoffeeToOne(server, lane);
  const receipt = await receiptOf(reg, created, start);
  const firstResult = await reg.frames.ackOf(receipt.actionId, { since: start });
  expect(firstResult).toEqual({ outcome: 'applied' });
  const card = reg.card(ITEMS.coffee);
  await expect(reg.cardStatus(card)).toHaveText(STATUS_WORDS.delivered);
  const delivered = server.request(created);
  expect(delivered.status).toBe('DELIVERED');

  // The network delivers the same receipt again: its action ID gets the first result again.
  const again = reg.frames.mark();
  await reg.sendUnchecked({ ...receipt });
  expect(await reg.frames.ackOf(receipt.actionId, { since: again })).toEqual(firstResult);

  // A second receipt for the same card, at the version the card showed, with a new action ID.
  const second = await reg.send({
    type: 'CardRendered',
    generation: receipt.generation,
    requestId: receipt.requestId,
    requestVersion: receipt.requestVersion,
  });
  await reg.frames.ackOf(second, { since: again });
  await reg.sync();

  expect(reg.frames.acksOf(receipt.actionId, again)).toHaveLength(1);
  expect(reg.frames.acksOf(second, again)).toHaveLength(1);
  expect(server.request(created)).toMatchObject({
    status: 'DELIVERED',
    version: delivered.version,
  });
  expect(cardEventsOf(reg, created, again)).toEqual([]);
  await expect(reg.cards()).toHaveCount(1);
  await expect(reg.cardStatus(card)).toHaveText(STATUS_WORDS.delivered);
});

/*
 * Check with shopper
 */

test('[T07] Check with shopper moves the card to DISCUSS and keeps the request open: the unresolved marker stays, nothing is approved and Ready is still refused', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const start = reg.frames.mark();
  const created = await askCoffeeToOne(server, lane);
  const receipt = await receiptOf(reg, created, start);
  expect(await reg.frames.ackOf(receipt.actionId, { since: start })).toEqual({
    outcome: 'applied',
  });
  const card = reg.card(ITEMS.coffee);
  await expect(reg.cardStatus(card)).toHaveText(STATUS_WORDS.delivered);
  const delivered = server.request(created);

  const asked = reg.frames.mark();
  await reg.cardButton(card, 'Check with shopper').click();
  const discuss = await reg.frames.waitForCommand(
    'Discuss',
    (command) => command.requestId === created.requestId,
    { since: asked },
  );
  expect(discuss.requestVersion, 'Check with shopper names the version shown').toBe(
    delivered.version,
  );
  expect(await reg.frames.ackOf(discuss.actionId, { since: asked })).toEqual({
    outcome: 'applied',
  });
  await expect(reg.cardStatus(card)).toHaveText(STATUS_WORDS.discuss);

  // The request is open and nothing was approved.
  expect(server.request(created)).toMatchObject({
    status: 'DISCUSS',
    decision: 'discuss',
    commandId: null,
  });
  expect(server.services.requests.openRequest(created.scope)?.requestId).toBe(created.requestId);
  const markers = reg.unresolvedMarkers();
  await expect(markers).toHaveCount(1);
  await expect(markers).toContainText(ITEMS.coffee.label);
  await expect(markers).toContainText(STATUS_WORDS.discuss);
  await expect(reg.cardButton(card, 'Change to 1')).toBeEnabled();
  await expect(reg.cardButton(card, 'Decline')).toBeEnabled();
  await expect(reg.lineQuantity(ITEMS.coffee)).toHaveText(String(ITEMS.coffee.sampleQuantity));
  await expect(reg.runningTotal()).toHaveText(`Running total: ${rupees(SAMPLE_TOTAL_PAISE)}`);

  // Ready is still refused while the request is open, and the reason is shown.
  const readying = reg.frames.mark();
  await reg.checkoutButton('Ready for review').click();
  const ready = await reg.frames.waitForCommand('Ready', () => true, { since: readying });
  expect(await reg.frames.ackOf(ready.actionId, { since: readying })).toEqual({
    outcome: 'rejected',
    reason: 'requestOpen',
  });
  await expect(reg.checkoutStatus()).toHaveText(READY_REFUSED_TEXT);
  await expect(reg.basketState()).toHaveText('Basket state: Scanning');
  expect(server.basket(lane).state).toBe('SCANNING');
  expect(server.request(created).status).toBe('DISCUSS');
  await expect(reg.cardStatus(card)).toHaveText(STATUS_WORDS.discuss);
  await expect(reg.unresolvedMarkers()).toHaveCount(1);
});

test('[T07] Check with shopper does not restart the 120-second expiry, which counts from QUEUED', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  // The receipt is held, so DELIVERED comes 10 seconds after QUEUED: an expiry counted from
  // DELIVERED rather than from QUEUED would show below.
  await server.setReceiptFault(lane, { kind: 'delay', delayMs: RECEIPT_DELAY_MS });
  const start = reg.frames.mark();
  const created = await askCoffeeToOne(server, lane);
  const queuedAt = server.request(created).timestamps.queuedAt;
  const receipt = await receiptOf(reg, created, start);
  await reg.sync();

  await advanceTo(server, queuedAt + RECEIPT_DELAY_MS);
  expect(await reg.frames.ackOf(receipt.actionId, { since: start })).toEqual({
    outcome: 'applied',
  });
  const card = reg.card(ITEMS.coffee);
  await expect(reg.cardStatus(card)).toHaveText(STATUS_WORDS.delivered);

  // Part of the window passes; then the cashier chooses Check with shopper.
  await advanceTo(server, queuedAt + 60_000);
  expect(server.request(created).status).toBe('DELIVERED');
  const asked = reg.frames.mark();
  await reg.cardButton(card, 'Check with shopper').click();
  const discuss = await reg.frames.waitForCommand(
    'Discuss',
    (command) => command.requestId === created.requestId,
    { since: asked },
  );
  expect(await reg.frames.ackOf(discuss.actionId, { since: asked })).toEqual({
    outcome: 'applied',
  });
  await expect(reg.cardStatus(card)).toHaveText(STATUS_WORDS.discuss);

  // A moment before 120 seconds from QUEUED, the request is still open.
  const late = reg.frames.mark();
  await advanceTo(server, queuedAt + PRE_APPROVAL_EXPIRY_MS - 1);
  await reg.sync();
  expect(server.request(created).status).toBe('DISCUSS');
  expect(cardEventsOf(reg, created, late)).toEqual([]);
  await expect(reg.cardStatus(card)).toHaveText(STATUS_WORDS.discuss);
  await expect(reg.unresolvedMarkers()).toHaveCount(1);

  // At 120 seconds from QUEUED it expires: Check with shopper did not restart the expiry.
  await advanceTo(server, queuedAt + PRE_APPROVAL_EXPIRY_MS);
  expect(server.request(created)).toMatchObject({
    status: 'EXPIRED',
    expiredReason: 'timeout',
    timestamps: { closedAt: queuedAt + PRE_APPROVAL_EXPIRY_MS },
  });
  await expect(reg.cardStatus(card)).toHaveText(STATUS_WORDS.expiredByTimeout);
  for (const control of COFFEE_CARD_CONTROLS) {
    await expect(reg.cardButton(card, control)).toBeDisabled();
  }
  await expect(reg.unresolvedMarkers()).toHaveCount(0);
});
