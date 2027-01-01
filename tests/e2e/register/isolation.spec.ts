import {
  isLineBound,
  type Basket,
  type CommandResult,
  type LaneLabel,
  type Line,
  type REGISTER_CLOSE_CODES,
  type RequestId,
} from '@hear-my-cart/contracts';
import type { Locator } from '@playwright/test';

import {
  FRAME_WAIT_MS,
  ITEMS,
  PHASE_TEXT,
  SAMPLE_ITEMS,
  SAMPLE_TOTAL_PAISE,
  expect,
  rupees,
  test,
  type CommandDraft,
  type DemoItem,
  type RegisterPage,
  type ServerSide,
} from './fixtures.js';

/*
 * T01 in a real browser against the real server (docs/TEST_PLAN.md, T01; docs/FEATURES.md, F01
 * and section 8, "Sessions and lanes"). Two cashier browsers get different lanes, and neither page
 * shows, is sent or can change anything of the other lane: its label, basket lines, pairing code,
 * pending caller or cards (docs/EDGE_CASES.md EC-PAIR-13, EC-PAIR-17, EC-PAIR-21, EC-PAIR-22).
 *
 * "Old tokens cannot reconnect to the next shopper" is read here in two parts.
 * - Reset keeps the browser's session and its lane, and starts a new basket generation on them
 *   (docs/TRD.md section 6.8). What Reset makes old is the generation, to which the link, cards and
 *   action versions are bound (docs/TRD.md section 6.7): its code, a reservation, a pending caller
 *   and a linked call, its open request and card, and the generation its commands carry. After
 *   Reset none of them works (docs/FEATURES.md F01, F08 and sections 7.6 and 7.7; EC-PAIR-24,
 *   EC-READY-10).
 * - When the session itself ends, its cookie is the old token: a register socket that presents it
 *   is refused before any lane data (docs/TRD.md section 7.1; EC-PAIR-30, EC-SEC-10), and the
 *   browser's next lane is a new session with a basket of its own. Lane labels are unique among
 *   active lanes, so a label is compared only with lanes that are still open.
 *
 * Six digits can occur by chance inside a timestamp, so a pairing code is compared as the field
 * that carries it, never looked for in raw frame text. Lane labels and the server's opaque IDs are
 * safe to look for as text.
 */

/** The close code of a register socket whose request names no live session. */
const SESSION_ENDED_CLOSE: (typeof REGISTER_CLOSE_CODES)['sessionEnded'] = 4001;

/** How long a cashier session with no call linked may stay idle before it ends. */
const SESSION_IDLE_MS = 30 * 60_000;

/*
 * Lanes and baskets
 */

/** Opens a lane with an empty basket and scans one filter coffee: a line no sample lane has. */
async function startFilterCoffeeLane(reg: RegisterPage): Promise<LaneLabel> {
  const lane = await reg.startLane('empty');
  await reg.scanButton(ITEMS.filterCoffee).click();
  await expect(reg.lineQuantity(ITEMS.filterCoffee)).toHaveText('1');
  return lane;
}

/** The active line of an item in a basket. */
function lineOf(basket: Basket, item: DemoItem): Line {
  const line = basket.lines.find(
    (each) => each.sku === item.sku && each.variant === item.variant && each.quantity > 0,
  );
  if (line === undefined) throw new Error(`The basket has no active line of ${item.label}.`);
  return line;
}

/** What a basket holds. Its source health follows the register's heartbeats and is left out. */
function contentsOf(basket: Basket) {
  const { id, generation, revision, state, lines, totalPaise } = basket;
  return { id, generation, revision, state, lines, totalPaise };
}

/** A basket generation the server still holds: the current one, or one kept after Reset. */
function heldBasket(server: ServerSide, scope: ReturnType<ServerSide['scope']>): Basket {
  const held = server.services.store.snapshot(scope);
  if (held === null) throw new Error('The server no longer holds that basket generation.');
  return held.basket;
}

/**
 * Presses Reset on the page and waits until the page holds the generation Reset started. Returns
 * the frame mark taken before the press.
 */
async function resetFromPage(reg: RegisterPage): Promise<number> {
  const since = reg.frames.mark();
  await reg.checkoutButton('Reset').click();
  const reset = await reg.frames.waitForCommand('Reset', () => true, { since });
  expect(await reg.frames.ackOf(reset.actionId), 'Reset was not applied').toEqual({
    outcome: 'applied',
  });
  await reg.frames.waitForEvent('Snapshot', (event) => event.basket.generation > reset.generation, {
    since,
  });
  await expect(reg.section('Basket').getByText('The basket is empty.')).toBeVisible();
  return since;
}

/*
 * Controls and page text
 */

/** The controls inside `scope` that are on. */
function enabledControls(scope: Locator): Locator {
  return scope.getByRole('button', { disabled: false });
}

/** The Pairing section's Accept caller button. */
function acceptCallerButton(reg: RegisterPage): Locator {
  return reg.section('Pairing').getByRole('button', { name: 'Accept caller', exact: true });
}

/** The Pairing section's Issue code or Issue new code button. */
function issueButton(reg: RegisterPage): Locator {
  return reg.section('Pairing').getByRole('button', { name: /^Issue (new )?code$/ });
}

/** The line of the Pairing section that shows a code. */
function codeLine(reg: RegisterPage): Locator {
  return reg.section('Pairing').getByText(/^Code:/);
}

/** The lane label line of the Lane section. */
function laneLabelLine(reg: RegisterPage): Locator {
  return reg.section('Lane').getByText(/^Lane label:/);
}

/** Everything the page shows now, as text. */
function pageText(reg: RegisterPage): Promise<string> {
  return reg.page.locator('body').innerText();
}

/** Whether text shows a code: its six digits in a row, or one apart as the Pairing section does. */
function showsCode(text: string, code: string): boolean {
  const inARow = new RegExp(`(?:^|\\D)${code}(?:\\D|$)`);
  return inARow.test(text) || text.includes(code.split('').join(' '));
}

/*
 * Frames
 */

/** The lanes of every Snapshot the page received, each once. */
function snapshotLanes(reg: RegisterPage): (LaneLabel | null)[] {
  return [...new Set(reg.frames.eventsOf('Snapshot').map((event) => event.basket.lane))];
}

/** The request IDs of every card the page received, each once. */
function cardIdsReceived(reg: RegisterPage): RequestId[] {
  const ids = reg.frames
    .events()
    .flatMap((event) =>
      event.type === 'Card' || event.type === 'CardUpdate' ? [event.card.requestId] : [],
    );
  return [...new Set(ids)];
}

/** The request IDs of every render receipt the page sent, each once. */
function receiptIdsSent(reg: RegisterPage): RequestId[] {
  return [...new Set(reg.frames.commandsOf('CardRendered').map((command) => command.requestId))];
}

/** The server events the page received from `since` on, other than answers to actions. */
function eventsBesidesAcks(reg: RegisterPage, since: number) {
  return reg.frames.events(since).filter((event) => event.type !== 'Ack');
}

/** The text of every frame the page received from `since` on, other than an Error event. */
function receivedBesidesErrors(reg: RegisterPage, since = 0): string[] {
  return reg.frames
    .since(since)
    .filter((frame) => frame.direction === 'received' && frame.event?.type !== 'Error')
    .map((frame) => frame.text);
}

/**
 * What identifies one lane in the frames its register received: the lane label (not looked for
 * when null), every opaque ID (basket, line, request and pairing offer) and every pairing code.
 */
interface LaneTraces {
  readonly label: LaneLabel | null;
  readonly ids: ReadonlySet<string>;
  readonly codes: ReadonlySet<string>;
}

/** The traces of a lane in everything its register received, with more IDs the test knows. */
function tracesOf(reg: RegisterPage, label: LaneLabel, more: readonly string[] = []): LaneTraces {
  const ids = new Set<string>(more);
  const codes = new Set<string>();
  for (const event of reg.frames.events()) {
    switch (event.type) {
      case 'Snapshot':
        ids.add(event.basket.id);
        for (const line of event.basket.lines) ids.add(line.lineId);
        break;
      case 'Delta':
        ids.add(event.basketId);
        for (const line of event.lines) ids.add(line.lineId);
        break;
      case 'Card':
      case 'CardUpdate':
        ids.add(event.card.requestId);
        if (isLineBound(event.card)) ids.add(event.card.lineId);
        break;
      case 'PairingOffer':
        ids.add(event.offerId);
        break;
      case 'PairingState':
        if (event.code !== null) codes.add(event.code);
        break;
      default:
        break;
    }
  }
  return { label, ids, codes };
}

/**
 * Every place where a frame the page received from `since` on carries a trace of another lane;
 * empty when there is none. A label or an ID is looked for in the frame text, a code in the field
 * that carries it.
 */
function foreignTraces(reg: RegisterPage, other: LaneTraces, since = 0): string[] {
  const found: string[] = [];
  reg.frames.since(since).forEach((frame, offset) => {
    if (frame.direction !== 'received') return;
    const where = `received frame ${String(since + offset)}`;
    if (other.label !== null && frame.text.includes(other.label)) {
      found.push(`${where} names ${other.label}`);
    }
    for (const id of other.ids) {
      if (frame.text.includes(id)) found.push(`${where} carries ${id}`);
    }
    const event = frame.event;
    if (event?.type === 'PairingState' && event.code !== null && other.codes.has(event.code)) {
      found.push(`${where} carries a pairing code of the other lane`);
    }
  });
  return found;
}

/*
 * Commands sent on a page's own socket
 */

/** One command sent and the server's answer to it. */
interface Answer {
  readonly type: CommandDraft['type'];
  readonly result: CommandResult;
}

/** Sends each command on the page's own socket, one after another, and returns each answer. */
async function answersTo(reg: RegisterPage, commands: readonly CommandDraft[]): Promise<Answer[]> {
  const answers: Answer[] = [];
  for (const command of commands) {
    const actionId = await reg.send(command);
    answers.push({ type: command.type, result: await reg.frames.ackOf(actionId) });
  }
  return answers;
}

/** The answers that were not a refusal. */
function notRefused(answers: readonly Answer[]): Answer[] {
  return answers.filter((answer) => answer.result.outcome !== 'rejected');
}

/** What a card's controls bind a command to: its generation, request ID and version shown. */
interface CardBinding {
  readonly generation: number;
  readonly requestId: RequestId;
  readonly requestVersion: number;
}

/** Every cashier decision a card can carry, bound as a card's controls bind it. */
function decisions(binding: CardBinding): CommandDraft[] {
  return [
    { type: 'ApplyRequest', ...binding },
    { type: 'Discuss', ...binding },
    { type: 'Decline', ...binding },
    { type: 'CloseReview', ...binding },
  ];
}

/*
 * Two browsers at once
 */

test('[T01] two browsers get different lanes, and each page shows and is sent only its own lane label, basket and code', async ({
  openRegister,
  server,
}) => {
  const a = await openRegister();
  const b = await openRegister();
  const laneA = await a.startLane('sample');
  const laneB = await startFilterCoffeeLane(b);

  expect(laneB).not.toBe(laneA);
  const basketA = server.basket(laneA);
  const basketB = server.basket(laneB);
  expect(basketB.id).not.toBe(basketA.id);
  const lineIdsA = new Set(basketA.lines.map((line) => line.lineId));
  expect(basketB.lines.filter((line) => lineIdsA.has(line.lineId))).toEqual([]);

  // Open codes differ, and each is shown only on the register that issued it (EC-PAIR-17).
  const codeA = await a.issueCode();
  const codeB = await b.issueCode();
  expect(codeB).not.toBe(codeA);
  await a.sync();
  await b.sync();

  // Each page shows its own lane label, code, basket and total.
  expect(await a.laneLabel()).toBe(laneA);
  expect(await b.laneLabel()).toBe(laneB);
  expect(await a.pairingCode()).toBe(codeA);
  expect(await b.pairingCode()).toBe(codeB);
  await expect(a.basketRow(ITEMS.filterCoffee)).toHaveCount(0);
  for (const item of SAMPLE_ITEMS) await expect(b.basketRow(item)).toHaveCount(0);
  await expect(b.lineQuantity(ITEMS.filterCoffee)).toHaveText('1');
  await expect(a.runningTotal()).toHaveText(`Running total: ${rupees(SAMPLE_TOTAL_PAISE)}`);
  await expect(b.runningTotal()).toHaveText(
    `Running total: ${rupees(ITEMS.filterCoffee.unitPricePaise)}`,
  );

  // Neither page shows the other lane's label or code anywhere.
  const textA = await pageText(a);
  const textB = await pageText(b);
  expect(textA).not.toContain(laneB);
  expect(textB).not.toContain(laneA);
  expect(showsCode(textA, codeB), 'page A shows the code of lane B').toBe(false);
  expect(showsCode(textB, codeA), 'page B shows the code of lane A').toBe(false);

  // Every basket each page was sent is its own lane's, and no frame carries the other lane.
  expect(snapshotLanes(a)).toEqual([laneA]);
  expect(snapshotLanes(b)).toEqual([laneB]);
  const tracesA = tracesOf(a, laneA);
  const tracesB = tracesOf(b, laneB);
  expect([tracesA.ids.has(basketA.id), tracesA.codes.has(codeA)]).toEqual([true, true]);
  expect([tracesB.ids.has(basketB.id), tracesB.codes.has(codeB)]).toEqual([true, true]);
  expect(foreignTraces(a, tracesB)).toEqual([]);
  expect(foreignTraces(b, tracesA)).toEqual([]);
});

test("[T01] a card created on one lane is shown on and sent to that lane's register only, also after a reconnect", async ({
  openRegister,
  server,
}) => {
  const a = await openRegister();
  const b = await openRegister();
  const laneA = await a.startLane('sample');
  const laneB = await startFilterCoffeeLane(b);

  const requestA = await server.createRequest(
    laneA,
    { sku: ITEMS.coffee.sku },
    { kind: 'setQuantity', quantity: 1 },
  );
  const requestB = await server.createRequest(
    laneB,
    { sku: ITEMS.filterCoffee.sku },
    { kind: 'priceReview' },
  );
  await expect(a.card(ITEMS.coffee)).toHaveCount(1);
  await expect(b.card(ITEMS.filterCoffee)).toHaveCount(1);
  // Each register's own render receipt delivers its own card.
  await expect
    .poll(() => server.request(requestA).status, { timeout: FRAME_WAIT_MS })
    .toBe('DELIVERED');
  await expect
    .poll(() => server.request(requestB).status, { timeout: FRAME_WAIT_MS })
    .toBe('DELIVERED');
  await a.sync();
  await b.sync();

  // Each page shows its own card and unresolved marker, and not the other lane's.
  await expect(a.cards()).toHaveCount(1);
  await expect(b.cards()).toHaveCount(1);
  await expect(a.card(ITEMS.filterCoffee)).toHaveCount(0);
  await expect(b.card(ITEMS.coffee)).toHaveCount(0);
  await expect(a.unresolvedMarkers()).toHaveCount(1);
  await expect(b.unresolvedMarkers()).toHaveCount(1);
  expect(server.openCards(laneA).map((card) => card.requestId)).toEqual([requestA.requestId]);
  expect(server.openCards(laneB).map((card) => card.requestId)).toEqual([requestB.requestId]);

  // Each page was sent its own card alone, and sent a render receipt for it alone.
  expect(cardIdsReceived(a)).toEqual([requestA.requestId]);
  expect(cardIdsReceived(b)).toEqual([requestB.requestId]);
  expect(receiptIdsSent(a)).toEqual([requestA.requestId]);
  expect(receiptIdsSent(b)).toEqual([requestB.requestId]);

  // After a reconnect a register is sent its own open card again, and no other.
  const beforeReload = b.frames.mark();
  await b.reload();
  await b.expectLive();
  await expect(b.card(ITEMS.filterCoffee)).toHaveCount(1);
  await b.sync();
  expect(b.frames.eventsOf('Card', beforeReload).map((event) => event.card.requestId)).toEqual([
    requestB.requestId,
  ]);
  await expect(b.card(ITEMS.coffee)).toHaveCount(0);

  expect(foreignTraces(a, tracesOf(b, laneB, [requestB.requestId]))).toEqual([]);
  expect(foreignTraces(b, tracesOf(a, laneA, [requestA.requestId]))).toEqual([]);
});

test("[T01] card actions sent from one lane's page for the other lane's request are refused and change neither lane", async ({
  openRegister,
  server,
}) => {
  const a = await openRegister();
  const b = await openRegister();
  const laneA = await a.startLane('sample');
  const laneB = await startFilterCoffeeLane(b);

  // Lane A's own render receipts are dropped for now, so its request stays QUEUED: there a receipt
  // from any register able to reach the request would deliver it (EC-DELIV-08).
  await server.setReceiptFault(laneA, { kind: 'drop' });
  const requestA = await server.createRequest(
    laneA,
    { sku: ITEMS.rice.sku },
    { kind: 'discountReview' },
  );
  const card = a.card(ITEMS.rice);
  await expect(card).toHaveCount(1);
  const dropped = await a.frames.waitForCommand(
    'CardRendered',
    (command) => command.requestId === requestA.requestId,
  );
  await a.frames.ackOf(dropped.actionId);
  await a.sync();
  await b.sync();
  const queued = server.request(requestA);
  expect(queued.status).toBe('QUEUED');
  const basketA = contentsOf(server.basket(laneA));
  const basketB = contentsOf(server.basket(laneB));
  const beforeReceipt = a.frames.mark();

  // Page B sends a render receipt for lane A's card, bound exactly as lane A's register binds it.
  const queuedBinding: CardBinding = {
    generation: queued.generation,
    requestId: queued.requestId,
    requestVersion: queued.version,
  };
  expect(notRefused(await answersTo(b, [{ type: 'CardRendered', ...queuedBinding }]))).toEqual([]);
  await a.sync();
  expect(server.request(requestA)).toEqual(queued);
  expect(eventsBesidesAcks(a, beforeReceipt)).toEqual([]);

  // Lane A's own receipt, bound the same way, delivers the card: the refusal came from the lane.
  await server.clearFaults(laneA);
  expect(await answersTo(a, [{ type: 'CardRendered', ...queuedBinding }])).toEqual([
    { type: 'CardRendered', result: { outcome: 'applied' } },
  ]);
  await expect.poll(() => server.request(requestA).status).toBe('DELIVERED');
  await expect(a.cardStatus(card)).toHaveText('Waiting for your decision.');
  await a.sync();
  const delivered = server.request(requestA);
  const beforeDecisions = a.frames.mark();

  // Page B sends every decision a card can carry, at the version lane A's card now shows.
  const binding: CardBinding = {
    generation: delivered.generation,
    requestId: delivered.requestId,
    requestVersion: delivered.version,
  };
  expect(notRefused(await answersTo(b, decisions(binding)))).toEqual([]);

  // Nothing changed on either lane, and lane A's register was sent nothing.
  await a.sync();
  expect(server.request(requestA)).toEqual(delivered);
  expect(contentsOf(server.basket(laneA))).toEqual(basketA);
  expect(contentsOf(server.basket(laneB))).toEqual(basketB);
  expect(eventsBesidesAcks(a, beforeDecisions)).toEqual([]);
  await expect(enabledControls(card)).not.toHaveCount(0);
  await expect(a.runningTotal()).toHaveText(`Running total: ${rupees(SAMPLE_TOTAL_PAISE)}`);

  // Lane A's cashier checks with the shopper on the same binding: the refusals came from the lane.
  expect(await answersTo(a, [{ type: 'Discuss', ...binding }])).toEqual([
    { type: 'Discuss', result: { outcome: 'applied' } },
  ]);
  await expect(a.cardStatus(card)).toHaveText('Checking with the shopper. The request stays open.');
  expect(server.request(requestA).status).toBe('DISCUSS');
  await b.sync();
  expect(contentsOf(server.basket(laneB))).toEqual(basketB);
  expect(foreignTraces(b, tracesOf(a, laneA, [requestA.requestId]))).toEqual([]);
});

test("[T01] basket edits sent from one lane's page for the other lane's lines are refused and change neither basket", async ({
  openRegister,
  server,
}) => {
  const a = await openRegister();
  const b = await openRegister();
  const laneA = await a.startLane('sample');
  const laneB = await startFilterCoffeeLane(b);
  await a.sync();
  await b.sync();
  const basketA = server.basket(laneA);
  const basketB = server.basket(laneB);
  const coffee = lineOf(basketA, ITEMS.coffee);
  const rice = lineOf(basketA, ITEMS.rice);
  const markA = a.frames.mark();

  // Page B names lane A's lines at their current versions.
  const answers = await answersTo(b, [
    {
      type: 'SetQuantity',
      generation: basketB.generation,
      lineId: coffee.lineId,
      expectedLineVersion: coffee.version,
      absoluteQuantity: 1,
    },
    {
      type: 'SetQuantity',
      generation: basketB.generation,
      lineId: coffee.lineId,
      expectedLineVersion: coffee.version,
      absoluteQuantity: 0,
    },
    {
      type: 'ApplyRiceOffer',
      generation: basketB.generation,
      lineId: rice.lineId,
      expectedLineVersion: rice.version,
    },
  ]);
  expect(notRefused(answers)).toEqual([]);

  // Neither basket changed, and lane A's register was sent nothing.
  await a.sync();
  expect(contentsOf(server.basket(laneA))).toEqual(contentsOf(basketA));
  expect(contentsOf(server.basket(laneB))).toEqual(contentsOf(basketB));
  expect(eventsBesidesAcks(a, markA)).toEqual([]);
  await expect(a.lineQuantity(ITEMS.coffee)).toHaveText(String(ITEMS.coffee.sampleQuantity));
  await expect(a.runningTotal()).toHaveText(`Running total: ${rupees(SAMPLE_TOTAL_PAISE)}`);

  // The same edit from lane A's own page is applied: the refusals came from the lane alone.
  expect(
    await answersTo(a, [
      {
        type: 'SetQuantity',
        generation: basketA.generation,
        lineId: coffee.lineId,
        expectedLineVersion: coffee.version,
        absoluteQuantity: 1,
      },
    ]),
  ).toEqual([{ type: 'SetQuantity', result: { outcome: 'applied' } }]);
  await expect(a.lineQuantity(ITEMS.coffee)).toHaveText('1');
  await b.sync();
  expect(contentsOf(server.basket(laneB))).toEqual(contentsOf(basketB));
  expect(foreignTraces(b, tracesOf(a, laneA))).toEqual([]);
});

test("[T01] a caller who enters one lane's code is offered to that lane only, and the other lane's page can neither accept nor reject the caller", async ({
  openRegister,
  server,
}) => {
  const { pairing } = server.services;
  const a = await openRegister();
  const b = await openRegister();
  const laneA = await a.startLane('sample');
  const laneB = await startFilterCoffeeLane(b);
  const codeA = await a.issueCode();
  const codeB = await b.issueCode();
  await b.sync();
  const markB = b.frames.mark();

  const since = a.frames.mark();
  const call = server.pendingCaller(codeA);
  const offer = await a.frames.waitForEvent('PairingOffer', () => true, { since });
  await expect(acceptCallerButton(a)).toBeEnabled();

  // The pending caller appears only on the lane whose code was entered (EC-PAIR-13).
  await b.sync();
  await expect(acceptCallerButton(b)).toHaveCount(0);
  expect(b.frames.eventsOf('PairingOffer')).toEqual([]);
  expect(await b.pairingCode()).toBe(codeB);

  // Page B tries to accept, then to reject, lane A's pending caller.
  const answers = await answersTo(b, [
    { type: 'AcceptPair', generation: offer.generation, offerId: offer.offerId },
    { type: 'RejectPair', generation: offer.generation, offerId: offer.offerId },
  ]);
  expect(notRefused(answers)).toEqual([]);
  expect(pairing.linkOf(call)).toBeNull();
  expect(pairing.laneView(laneA)?.offer?.offerId).toBe(offer.offerId);
  expect(pairing.laneView(laneB)?.state).toMatchObject({ status: 'issued', code: codeB });
  await expect(acceptCallerButton(a)).toBeEnabled();

  // Lane A's cashier accepts: the caller is linked to lane A's basket, and lane B is told nothing.
  await acceptCallerButton(a).click();
  await expect
    .poll(() => pairing.linkOf(call))
    .toMatchObject({ lane: laneA, ...server.scope(laneA) });
  expect(pairing.callPairing(call)).toMatchObject({ state: 'linked', lane: laneA });
  await b.sync();
  expect(eventsBesidesAcks(b, markB)).toEqual([]);
  expect(await b.pairingCode()).toBe(codeB);
  expect(foreignTraces(b, tracesOf(a, laneA))).toEqual([]);
  expect(foreignTraces(a, tracesOf(b, laneB))).toEqual([]);
});

/*
 * Reset: the lane and its session stay, and the old generation stops working
 */

test('[T01] Reset keeps the lane and its session but voids the old code: it leaves the page, no later frame carries it, and pairing refuses it', async ({
  openRegister,
  server,
}) => {
  const a = await openRegister();
  const lane = await a.startLane('sample');
  const oldCode = await a.issueCode();
  const oldGeneration = server.scope(lane).generation;

  const since = await resetFromPage(a);

  // The lane and its session stay; a new generation starts on them.
  expect(await a.laneLabel()).toBe(lane);
  await a.expectLive();
  expect(server.hasLane(lane)).toBe(true);
  expect(server.scope(lane).generation).toBeGreaterThan(oldGeneration);

  // The old code is gone from the page and from every later frame; no code is issued by itself;
  // and pairing refuses the old code.
  await expect(codeLine(a)).toHaveCount(0);
  expect(showsCode(await pageText(a), oldCode), 'the page still shows the old code').toBe(false);
  expect(
    a.frames.eventsOf('PairingState', since).filter((event) => event.code === oldCode),
  ).toEqual([]);
  expect(server.services.pairing.laneView(lane)?.state).toMatchObject({ code: null });
  expect(server.enterCode(server.newCaller(), oldCode).ok).toBe(false);

  // A reconnect is sent the new generation's pairing only, never the old code.
  const beforeReload = a.frames.mark();
  await a.reload();
  await a.expectLive();
  await a.frames.waitForEvent('PairingState', () => true, { since: beforeReload });
  expect(
    a.frames
      .eventsOf('PairingState', beforeReload)
      .filter((event) => event.generation === oldGeneration || event.code === oldCode),
  ).toEqual([]);
  await expect(codeLine(a)).toHaveCount(0);
  expect(server.enterCode(server.newCaller(), oldCode).ok).toBe(false);
});

test('[T01] Reset keeps the lane but expires its open request: the card is disabled, its actions are refused, a reconnect does not revive it, and the other lane is untouched', async ({
  openRegister,
  server,
}) => {
  const a = await openRegister();
  const b = await openRegister();
  const laneA = await a.startLane('sample');
  const laneB = await startFilterCoffeeLane(b);
  const requestA = await server.createRequest(
    laneA,
    { sku: ITEMS.coffee.sku },
    { kind: 'setQuantity', quantity: 1 },
  );
  const requestB = await server.createRequest(
    laneB,
    { sku: ITEMS.filterCoffee.sku },
    { kind: 'priceReview' },
  );
  await expect
    .poll(() => server.request(requestA).status, { timeout: FRAME_WAIT_MS })
    .toBe('DELIVERED');
  await expect
    .poll(() => server.request(requestB).status, { timeout: FRAME_WAIT_MS })
    .toBe('DELIVERED');
  const cardA = a.card(ITEMS.coffee);
  const cardB = b.card(ITEMS.filterCoffee);
  await expect(enabledControls(cardA)).not.toHaveCount(0);
  await expect(enabledControls(cardB)).not.toHaveCount(0);
  await a.sync();
  await b.sync();
  const shown = server.request(requestA);
  const oldScope = server.scope(laneA);
  const requestBBefore = server.request(requestB);
  const basketBBefore = contentsOf(server.basket(laneB));
  const markB = b.frames.mark();

  await resetFromPage(a);

  // The lane and its session stay; the old generation's open request expires with its reason.
  expect(await a.laneLabel()).toBe(laneA);
  await a.expectLive();
  const newGeneration = server.scope(laneA).generation;
  expect(newGeneration).toBeGreaterThan(oldScope.generation);
  const expired = server.request(requestA);
  expect(expired).toMatchObject({ status: 'EXPIRED', expiredReason: 'laneReset' });
  expect(server.openCards(laneA)).toEqual([]);
  await expect(a.cardStatus(cardA)).toHaveText('Expired: the lane was reset.');
  await expect(cardA.getByRole('button')).not.toHaveCount(0);
  await expect(enabledControls(cardA)).toHaveCount(0);
  await expect(a.unresolvedMarkers()).toHaveCount(0);

  // Its decisions and a late receipt are refused, at the version shown before Reset and after it,
  // and change neither generation.
  const newBasket = contentsOf(server.basket(laneA));
  const keptOld = contentsOf(heldBasket(server, oldScope));
  const { requestId } = requestA;
  const answers = await answersTo(a, [
    ...decisions({ generation: oldScope.generation, requestId, requestVersion: shown.version }),
    ...decisions({ generation: oldScope.generation, requestId, requestVersion: expired.version }),
    ...decisions({ generation: newGeneration, requestId, requestVersion: expired.version }),
    {
      type: 'CardRendered',
      generation: oldScope.generation,
      requestId,
      requestVersion: shown.version,
    },
  ]);
  expect(notRefused(answers)).toEqual([]);
  expect(server.request(requestA)).toEqual(expired);
  expect(contentsOf(server.basket(laneA))).toEqual(newBasket);
  expect(contentsOf(heldBasket(server, oldScope))).toEqual(keptOld);

  // Lane B was sent nothing of lane A's Reset, and its request and card are as they were.
  await b.sync();
  expect(eventsBesidesAcks(b, markB)).toEqual([]);
  expect(server.request(requestB)).toEqual(requestBBefore);
  expect(contentsOf(server.basket(laneB))).toEqual(basketBBefore);
  await expect(enabledControls(cardB)).not.toHaveCount(0);

  // A reconnect is sent the new generation only, and no control of the old card comes back on.
  const beforeReload = a.frames.mark();
  await a.reload();
  await a.expectLive();
  await a.sync();
  expect(
    a.frames.eventsOf('Snapshot', beforeReload).map((event) => event.basket.generation),
  ).toEqual([newGeneration]);
  expect(
    a.frames
      .events(beforeReload)
      .filter(
        (event) =>
          (event.type === 'Card' || event.type === 'CardUpdate') && event.card.actions.length > 0,
      ),
  ).toEqual([]);
  await expect(enabledControls(a.card(ITEMS.coffee))).toHaveCount(0);
  expect(foreignTraces(a, tracesOf(b, laneB, [requestB.requestId]))).toEqual([]);
  expect(foreignTraces(b, tracesOf(a, laneA, [requestA.requestId]))).toEqual([]);
});

test('[T01] after Reset, commands carrying the old generation are refused and change neither generation', async ({
  openRegister,
  server,
}) => {
  const a = await openRegister();
  const lane = await a.startLane('sample');
  const oldScope = server.scope(lane);
  const oldCoffee = lineOf(server.basket(lane), ITEMS.coffee);
  const old = oldScope.generation;

  await resetFromPage(a);
  await a.sync();
  const emptyBasket = contentsOf(server.basket(lane));
  expect(emptyBasket.revision).toBe(0);

  // At revision 0 of the new generation, the old generation's Load sample loads nothing.
  expect(notRefused(await answersTo(a, [{ type: 'LoadSample', generation: old }]))).toEqual([]);
  expect(contentsOf(server.basket(lane))).toEqual(emptyBasket);

  // The new generation takes the sample lines from its own Load sample (EC-DATA-07), so the old
  // commands below name lines that exist now.
  await a.section('Lane').getByRole('button', { name: 'Load sample', exact: true }).click();
  for (const item of SAMPLE_ITEMS) {
    await expect(a.lineQuantity(item)).toHaveText(String(item.sampleQuantity));
  }
  await a.sync();
  const newBasket = server.basket(lane);
  const newCoffee = lineOf(newBasket, ITEMS.coffee);
  const newRice = lineOf(newBasket, ITEMS.rice);
  const keptOld = contentsOf(heldBasket(server, oldScope));
  const pairingBefore = server.services.pairing.laneView(lane);
  const mark = a.frames.mark();

  const answers = await answersTo(a, [
    { type: 'Scan', generation: old, sku: ITEMS.tea.sku },
    {
      type: 'SetQuantity',
      generation: old,
      lineId: newCoffee.lineId,
      expectedLineVersion: newCoffee.version,
      absoluteQuantity: 1,
    },
    {
      type: 'SetQuantity',
      generation: old,
      lineId: oldCoffee.lineId,
      expectedLineVersion: oldCoffee.version,
      absoluteQuantity: 1,
    },
    {
      type: 'ApplyRiceOffer',
      generation: old,
      lineId: newRice.lineId,
      expectedLineVersion: newRice.version,
    },
    { type: 'IssueCode', generation: old },
    { type: 'Ready', generation: old },
    { type: 'End', generation: old, state: 'SCANNING' },
    { type: 'Reset', generation: old },
  ]);
  expect(notRefused(answers)).toEqual([]);

  // Neither generation changed, no generation started, no code was issued, and the page was sent
  // nothing.
  await a.sync();
  expect(contentsOf(server.basket(lane))).toEqual(contentsOf(newBasket));
  expect(contentsOf(heldBasket(server, oldScope))).toEqual(keptOld);
  expect(server.services.pairing.laneView(lane)).toEqual(pairingBefore);
  expect(eventsBesidesAcks(a, mark)).toEqual([]);
  await expect(codeLine(a)).toHaveCount(0);
  await expect(a.runningTotal()).toHaveText(`Running total: ${rupees(SAMPLE_TOTAL_PAISE)}`);

  // The same scan on the current generation is applied: the refusals came from the old generation.
  expect(
    await answersTo(a, [{ type: 'Scan', generation: newBasket.generation, sku: ITEMS.tea.sku }]),
  ).toEqual([{ type: 'Scan', result: { outcome: 'applied' } }]);
  await expect(a.lineQuantity(ITEMS.tea)).toHaveText(String(ITEMS.tea.sampleQuantity + 1));
});

test('[T01] Reset revokes the pairing of a call linked to the old generation, so it reaches no basket, while the other lane keeps its code', async ({
  openRegister,
  server,
}) => {
  const { pairing } = server.services;
  const a = await openRegister();
  const b = await openRegister();
  const laneA = await a.startLane('sample');
  const laneB = await startFilterCoffeeLane(b);
  const codeA = await a.issueCode();
  const codeB = await b.issueCode();

  const call = server.pendingCaller(codeA);
  await acceptCallerButton(a).click();
  await a.frames.waitForEvent('PairingState', (event) => event.status === 'linked');
  expect(pairing.linkOf(call)).toMatchObject({ lane: laneA, ...server.scope(laneA) });
  await b.sync();
  const markB = b.frames.mark();

  const since = await resetFromPage(a);

  // The link and the call's pairing are gone, so the call reaches no basket of the lane.
  expect(pairing.linkOf(call)).toBeNull();
  expect(pairing.callPairing(call)).toMatchObject({ state: 'unpaired', lane: null });
  const latest = a.frames.eventsOf('PairingState', since).at(-1);
  expect(latest).toMatchObject({ generation: server.scope(laneA).generation });
  expect(latest?.status).not.toBe('linked');
  // A code can be issued for the new generation, which no lane allows while a call is linked.
  await expect(issueButton(a)).toBeEnabled();
  expect(await a.issueCode()).toMatch(/^\d{6}$/);
  expect(pairing.linkOf(call)).toBeNull();

  // Lane B was sent nothing of lane A's Reset, and its code still pairs.
  await b.sync();
  expect(eventsBesidesAcks(b, markB)).toEqual([]);
  expect(await b.pairingCode()).toBe(codeB);
  expect(server.enterCode(server.newCaller(), codeB).ok).toBe(true);
  expect(foreignTraces(b, tracesOf(a, laneA))).toEqual([]);
  expect(foreignTraces(a, tracesOf(b, laneB))).toEqual([]);
});

test('[T01] after Reset, a code reservation from the old generation cannot be confirmed', async ({
  openRegister,
  server,
}) => {
  const { pairing } = server.services;
  const a = await openRegister();
  const lane = await a.startLane('empty');
  const code = await a.issueCode();
  const caller = server.newCaller();
  expect(server.enterCode(caller, code).ok).toBe(true);
  await a.frames.waitForEvent('PairingState', (event) => event.status === 'reserved');

  const since = await resetFromPage(a);

  // The caller's 1 after the readback confirms nothing: no pending caller, no link.
  expect(pairing.shopperConfirm(caller.handle).ok).toBe(false);
  expect(pairing.callPairing(caller.handle)).toMatchObject({ state: 'unpaired', lane: null });
  expect(pairing.linkOf(caller.handle)).toBeNull();
  expect(pairing.laneView(lane)?.offer).toBeNull();
  await a.sync();
  expect(a.frames.eventsOf('PairingOffer', since)).toEqual([]);
  await expect(acceptCallerButton(a)).toHaveCount(0);
  // Nor can the call enter the old code again.
  expect(server.enterCode(caller, code).ok).toBe(false);
});

test('[T01] after Reset, a pending caller from the old generation cannot be accepted', async ({
  openRegister,
  server,
}) => {
  const { pairing } = server.services;
  const a = await openRegister();
  const lane = await a.startLane('empty');
  const code = await a.issueCode();
  const since = a.frames.mark();
  const call = server.pendingCaller(code);
  const offer = await a.frames.waitForEvent('PairingOffer', () => true, { since });
  await expect(acceptCallerButton(a)).toBeEnabled();

  await resetFromPage(a);
  await expect(acceptCallerButton(a)).toHaveCount(0);

  // Accepting the old offer, on its own generation or on the new one, links nothing.
  const current = server.scope(lane).generation;
  const answers = await answersTo(a, [
    { type: 'AcceptPair', generation: offer.generation, offerId: offer.offerId },
    { type: 'AcceptPair', generation: current, offerId: offer.offerId },
  ]);
  expect(notRefused(answers)).toEqual([]);
  expect(pairing.linkOf(call)).toBeNull();
  expect(pairing.callPairing(call)).toMatchObject({ state: 'unpaired', lane: null });
  expect(pairing.laneView(lane)).toMatchObject({ generation: current, offer: null });
  expect(pairing.laneView(lane)?.state.status).not.toBe('linked');
});

/*
 * The end of a session: its cookie is the old token
 */

test('[T01] when a session ends its cookie cannot reconnect: the socket is closed before any lane data, and the next lane is a new basket with nothing of the old one', async ({
  openRegister,
  server,
}) => {
  const a = await openRegister();
  const oldLane = await a.startLane('sample');
  const oldBasketId = server.scope(oldLane).basketId;
  const oldCode = await a.issueCode();
  const oldRequest = await server.createRequest(
    oldLane,
    { sku: ITEMS.coffee.sku },
    { kind: 'setQuantity', quantity: 1 },
  );
  await expect(a.card(ITEMS.coffee)).toHaveCount(1);
  await a.sync();
  const closesBefore = (await a.socketCloses()).length;

  // No call is linked and the cashier does nothing for the idle period: the session ends.
  await server.advance(SESSION_IDLE_MS);
  await expect(a.section('Lane').getByText(PHASE_TEXT.ended, { exact: true })).toBeVisible();
  expect(server.hasLane(oldLane)).toBe(false);
  await expect
    .poll(async () => (await a.socketCloses()).slice(closesBefore).map((close) => close.code))
    .toEqual([SESSION_ENDED_CLOSE]);
  const oldTraces = tracesOf(a, oldLane, [oldBasketId, oldRequest.requestId]);
  expect(oldTraces.codes.has(oldCode)).toBe(true);

  // The old tab keeps no working control and offers a new lane (EC-PAIR-30).
  for (const name of ['Pairing', 'Catalog', 'Basket', 'Requests', 'Checkout'] as const) {
    await expect(enabledControls(a.section(name))).toHaveCount(0);
  }
  for (const name of ['Start empty', 'Load sample']) {
    await expect(a.section('Lane').getByRole('button', { name, exact: true })).toBeEnabled();
  }

  // A reload presents the old cookie again: its socket is closed with nothing sent on it.
  const beforeReload = a.frames.mark();
  await a.reload();
  await expect(a.section('Lane').getByText(PHASE_TEXT.noLane, { exact: true })).toBeVisible();
  await expect
    .poll(async () => (await a.socketCloses()).map((close) => close.code))
    .toEqual([SESSION_ENDED_CLOSE]);
  expect(receivedBesidesErrors(a, beforeReload)).toEqual([]);
  await expect(laneLabelLine(a)).toHaveCount(0);

  // The next lane is a new session with a new basket, and nothing of the old lane comes back. A
  // closed lane's label may be drawn again, so it is looked for only if the new label differs.
  const beforeNewLane = a.frames.mark();
  const newLane = await a.startLane('sample');
  const newBasket = server.basket(newLane);
  expect(newBasket.id).not.toBe(oldBasketId);
  expect(newBasket.lines.filter((line) => oldTraces.ids.has(line.lineId))).toEqual([]);
  await a.sync();
  const label = newLane === oldLane ? null : oldLane;
  expect(foreignTraces(a, { ...oldTraces, label }, beforeNewLane)).toEqual([]);
  await expect(a.cards()).toHaveCount(0);
  await expect(codeLine(a)).toHaveCount(0);
  expect(server.openCards(newLane)).toEqual([]);
  expect(showsCode(await pageText(a), oldCode), 'the new lane shows the old code').toBe(false);
});

test("[T01] after one browser's session ends, its old cookie reaches neither its next lane nor the other browser's lane, which stays live", async ({
  openRegister,
  server,
}) => {
  const a = await openRegister();
  const b = await openRegister();
  const laneA = await a.startLane('sample');
  const laneB = await startFilterCoffeeLane(b);
  const basketIdA = server.scope(laneA).basketId;
  const basketIdB = server.scope(laneB).basketId;
  const oldStorage = await a.context.storageState();
  expect(oldStorage.cookies.length, 'the browser holds no session cookie').toBeGreaterThan(0);
  await b.sync();
  const closesB = await b.socketCloses();

  // Lane B's cashier scans 10 minutes before lane A's idle period runs out; lane A's does nothing.
  await server.advance(SESSION_IDLE_MS - 10 * 60_000);
  await b.scanButton(ITEMS.tea).click();
  await expect(b.lineQuantity(ITEMS.tea)).toHaveText('1');
  await server.advance(10 * 60_000);

  // Lane A's session ends. Lane B stays open and connected, and is told nothing of it.
  await expect(a.section('Lane').getByText(PHASE_TEXT.ended, { exact: true })).toBeVisible();
  expect(server.hasLane(laneA)).toBe(false);
  expect(server.hasLane(laneB)).toBe(true);
  await b.sync();
  await b.expectLive();
  expect(await b.socketCloses()).toEqual(closesB);
  await expect
    .poll(() => a.frames.eventsOf('SessionWarning').some((event) => event.expiresAt !== null))
    .toBe(true);
  expect(b.frames.eventsOf('SessionWarning').filter((event) => event.expiresAt !== null)).toEqual(
    [],
  );
  expect(b.frames.eventsOf('Error')).toEqual([]);
  const tracesA = tracesOf(a, laneA, [basketIdA]);

  // Browser A's next lane is unique among the open lanes, with a basket of its own.
  const nextLane = await a.startLane('empty');
  expect(nextLane).not.toBe(laneB);
  const nextBasketId = server.scope(nextLane).basketId;
  expect([basketIdA, basketIdB]).not.toContain(nextBasketId);

  // The old cookie, presented from a browser of its own, is closed out before any lane data.
  const old = await openRegister({ contextOptions: { storageState: oldStorage } });
  await old.goto();
  await expect(old.section('Lane').getByText(PHASE_TEXT.noLane, { exact: true })).toBeVisible();
  await expect
    .poll(async () => (await old.socketCloses()).map((close) => close.code))
    .toEqual([SESSION_ENDED_CLOSE]);
  expect(receivedBesidesErrors(old)).toEqual([]);
  await expect(laneLabelLine(old)).toHaveCount(0);

  // Both open lanes are unaffected, and neither register was ever sent the other browser's lanes.
  await a.expectLive();
  await b.expectLive();
  await a.sync();
  await b.sync();
  expect(foreignTraces(b, tracesA)).toEqual([]);
  expect(foreignTraces(b, tracesOf(a, nextLane, [nextBasketId]))).toEqual([]);
  expect(foreignTraces(a, tracesOf(b, laneB, [basketIdB]))).toEqual([]);
});
