import {
  REGISTER_EVENTS_PATH,
  ServerEventSchema,
  type CashierCommand,
  type LaneLabel,
} from '@hear-my-cart/contracts';
import type { Locator, WebSocketRoute } from '@playwright/test';

import {
  ITEMS,
  PHASE_TEXT,
  expect,
  rupees,
  test,
  type CreatedRequest,
  type DemoItem,
  type RegisterPage,
  type SeamProposal,
  type SectionName,
  type ServerSide,
} from '../register/fixtures.js';
import { CARD_STATUS } from '../staffed/words.js';
import {
  expectStill,
  framesDrawn,
  linkCall,
  liveTexts,
  openLook,
  resize,
  watchLive,
  type Size,
} from './look-support.js';
import { advanceLive, expectFocusNotMoved, newCard, withdraw } from './support.js';

/*
 * The current request and the checkout stand above the earlier requests (docs/TEST_PLAN.md T16,
 * docs/FEATURES.md F09 and sections 7.1 to 7.4). The Requests section holds the newest request, open
 * or just closed, and any older one that is still open. When the next request arrives, a closed one
 * becomes a line of words at the end of the page, newest first, and none is dropped. So the controls
 * of the open card and Ready, End and Reset are in the window without scrolling, however many
 * requests there were; and nothing of this moves focus or is announced.
 */

test.describe.configure({ mode: 'parallel' });

/** The windows of a cashier's desk. */
const DESKS: readonly Size[] = [
  { width: 1280, height: 720 },
  { width: 1440, height: 800 },
  { width: 1920, height: 1000 },
];
const SMALLEST_DESK: Size = { width: 1280, height: 720 };

/** Common windows of a laptop, whose browser takes part of the screen. */
const LAPTOPS: readonly Size[] = [
  { width: 1440, height: 780 },
  { width: 1366, height: 768 },
  { width: 1280, height: 800 },
];

const bySize = ({ width, height }: Size): string => `${String(width)} x ${String(height)}`;
const sizeNames = (sizes: readonly Size[]): string =>
  sizes
    .map(bySize)
    .join(', ')
    .replace(/, ([^,]+)$/, ' and $1');

/** The least height of any control, and that of a card's controls and Checkout's, in CSS pixels. */
const MIN_TARGET = 24;
const MIN_MAIN_TARGET = 40;

/** The pre-approval expiry, and the wait for a register write (docs/FEATURES.md section 7.5). */
const EXPIRY_MS = 120_000;
const UNCERTAIN_MS = 10_000;

/** The receipt is held this long on the server's clock, so that a card is seen while QUEUED. */
const RECEIPT_HOLD_MS = 1_000;

const { coffee, rice, bread, tea, filterCoffee } = ITEMS;

const CHECK = 'Check with shopper';
const DECLINE = 'Decline';
const REVIEWED = 'Reviewed, no change';
const CHECKOUT = ['Ready for review', 'End', 'Reset'] as const;

/** The commands that a control of a card sends. */
const DECISIONS: readonly CashierCommand['type'][] = [
  'ApplyRequest',
  'CloseReview',
  'Discuss',
  'Decline',
];

/** How a request ended, in the words of its card. */
const ENDED = Object.freeze({
  declined: 'Declined.',
  reviewed: 'Reviewed, no change.',
  withdrawn: 'Withdrawn by the shopper.',
  expired: 'Expired: not approved within 2 minutes.',
  stale: 'Stale: the line changed before the request was applied.',
  failed: 'Failed: the offer does not apply to this line.',
});

const NONE_HERE = 'None on this page. A closed request moves here when the next one arrives.';

/** A kind of request, with the words of its card (docs/FEATURES.md section 7.2). */
interface Kind {
  readonly what: string;
  readonly item: DemoItem;
  readonly proposal: SeamProposal;
  /** What was asked, as the card words it. */
  readonly asked: string;
  /** Every control of the card, in order. */
  readonly controls: readonly string[];
  /** The quantity the line has to have first, when it is not that of the sample. */
  readonly from?: number;
}

const APPLY_OFFER = `Apply ${rupees(rice.offerDiscountPaise ?? 0)} Rice discount`;

const QUANTITY: Kind = {
  what: 'a quantity',
  item: coffee,
  proposal: { kind: 'setQuantity', quantity: 1 },
  asked: 'Change the quantity from 2 to 1',
  controls: ['Change to 1', CHECK, DECLINE],
};
const TWO_DIGITS: Kind = {
  what: 'a two-digit quantity',
  item: coffee,
  proposal: { kind: 'setQuantity', quantity: 80 },
  asked: 'Change the quantity from 88 to 80',
  controls: ['Change to 80', CHECK, DECLINE],
  from: 88,
};
const REMOVAL: Kind = {
  what: 'a removal',
  item: bread,
  proposal: { kind: 'remove' },
  asked: 'Remove the item: quantity from 1 to 0',
  controls: ['Remove Bread', CHECK, DECLINE],
};
const PRICE: Kind = {
  what: 'a price review',
  item: tea,
  proposal: { kind: 'priceReview' },
  asked: 'Review the price against the catalog',
  controls: [REVIEWED, CHECK, DECLINE],
};
const OFFER: Kind = {
  what: 'a discount review with an offer',
  item: rice,
  proposal: { kind: 'discountReview' },
  asked: `Check for a discount: the catalog offers ${rupees(rice.offerDiscountPaise ?? 0)} off`,
  controls: [APPLY_OFFER, REVIEWED, CHECK, DECLINE],
};
const NO_OFFER: Kind = {
  what: 'a discount review without an offer',
  item: coffee,
  proposal: { kind: 'discountReview' },
  asked: 'Check for a discount: the catalog lists no offer for this item',
  controls: [REVIEWED, CHECK, DECLINE],
};
/** The item with the longest name. The sample does not have it, so `prepareLine` scans it. */
const LONG_REMOVAL: Kind = {
  ...REMOVAL,
  what: `a removal of ${filterCoffee.label}`,
  item: filterCoffee,
  controls: [`Remove ${filterCoffee.name}`, CHECK, DECLINE],
};
const LONG_REVIEW: Kind = {
  ...NO_OFFER,
  what: `a discount review of ${filterCoffee.label}`,
  item: filterCoffee,
};

/*
 * Steps
 */

/** An entry of the Earlier requests section, word for word. */
const entryOf = ({ item, asked }: Pick<Kind, 'item' | 'asked'>, ended: string): string =>
  `${item.label}. ${asked}. ${ended}`;

/** A register at a size of the window, with the look tools, a sample lane and a linked call. */
async function openLane(
  openRegister: Parameters<typeof openLook>[0],
  server: ServerSide,
  size: Size = SMALLEST_DESK,
): Promise<{ readonly reg: RegisterPage; readonly lane: LaneLabel }> {
  const reg = await openLook(openRegister, { viewport: size });
  const lane = await reg.startLane('sample');
  await linkCall(reg, server);
  return { reg, lane };
}

const ask = (reg: RegisterPage, server: ServerSide, lane: LaneLabel, kind: Kind) =>
  newCard(reg, server, lane, kind.item, kind.proposal);

/** The bill has the line that a request of this kind is about, with the quantity it starts from. */
async function prepareLine(reg: RegisterPage, { item, from }: Kind): Promise<void> {
  if (item.sampleQuantity === 0 && (await reg.basketRow(item).count()) === 0) {
    await reg.scanButton(item).click();
    await expect(reg.lineQuantity(item)).toHaveText('1');
  }
  if (from !== undefined) await reg.setLineQuantity(item, from);
}

/** The cards that the Requests section holds, by their headings, and no other. */
async function expectCards(reg: RegisterPage, items: readonly DemoItem[]): Promise<void> {
  await expect(reg.cards().getByRole('heading', { level: 3 }), 'the cards').toHaveText(
    items.map(({ label }) => label),
  );
  await expect(reg.cards(), 'the items of the Requests section').toHaveCount(items.length);
}

/** The entries of the Earlier requests section, word for word, newest first, and no other. */
async function expectEarlier(reg: RegisterPage, entries: readonly string[]): Promise<void> {
  const section = reg.section('Earlier requests');
  await expect(section).toHaveCount(1);
  if (entries.length === 0) {
    await expect(section.getByText(NONE_HERE, { exact: true })).toBeVisible();
    await expect(reg.earlierRequests()).toHaveCount(0);
    return;
  }
  await expect(reg.earlierRequests()).toHaveText([...entries]);
  await expect(section).not.toContainText(NONE_HERE);
}

/** Every control of a card is off, and there are as many as before. */
async function expectControlsOff(card: Locator, controls: number): Promise<void> {
  await expect(card.getByRole('button')).toHaveCount(controls);
  await expect(card.getByRole('button', { disabled: true })).toHaveCount(controls);
}

/**
 * `count` requests that the shopper withdrew, one after the other, of four kinds in turn. Returns
 * their entries as they stand once another request has arrived. Until then the last one is a card.
 */
async function withdrawnRequests(
  reg: RegisterPage,
  server: ServerSide,
  lane: LaneLabel,
  count: number,
): Promise<string[]> {
  const kinds = [PRICE, OFFER, REMOVAL, NO_OFFER];
  const entries: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const kind = kinds[index % kinds.length] ?? PRICE;
    const { created, card } = await ask(reg, server, lane, kind);
    await withdraw(server, created);
    await expect(reg.cardStatus(card)).toHaveText(ENDED.withdrawn);
    entries.unshift(entryOf(kind, ENDED.withdrawn));
  }
  return entries;
}

const scrolled = (reg: RegisterPage): Promise<number> => reg.page.evaluate(() => window.scrollY);

/** The page at rest and at its top. */
async function toTop(reg: RegisterPage): Promise<void> {
  await expectStill(reg.page);
  await reg.page.evaluate(() => {
    window.scrollTo(0, 0);
  });
  expect(await scrolled(reg), 'the page is at its top').toBe(0);
}

/** A box in the window, in CSS pixels. */
interface Box {
  readonly name: string;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/** Where an element is in the window now. Nothing is scrolled. */
async function boxOf(name: string, target: Locator): Promise<Box> {
  const box = await target.boundingBox();
  if (box === null) throw new Error(`${name} is not drawn.`);
  return { name, left: box.x, right: box.x + box.width, top: box.y, bottom: box.y + box.height };
}

/** The boxes of a card's controls, by the start of their labels. */
async function controlBoxes(
  reg: RegisterPage,
  card: Locator,
  labels: readonly string[],
): Promise<Box[]> {
  await expect(card.getByRole('button')).toHaveCount(labels.length);
  const boxes: Box[] = [];
  for (const label of labels) boxes.push(await boxOf(label, reg.cardButton(card, label)));
  return boxes;
}

async function checkoutBoxes(reg: RegisterPage): Promise<Box[]> {
  const boxes: Box[] = [];
  for (const name of CHECKOUT) boxes.push(await boxOf(name, reg.checkoutButton(name)));
  return boxes;
}

const pixels = (value: number): string => `${String(Math.round(value * 10) / 10)} pixels`;

/** Which boxes are not wholly in a window of this size, on which side and by how much. */
function outOf(boxes: readonly Box[], { width, height }: Size): string[] {
  return boxes.flatMap(({ name, left, right, top, bottom }) => {
    const past = [
      ['above', -top],
      ['below', bottom - height],
      ['left of', -left],
      ['right of', right - width],
    ] as const;
    return past
      .filter(([, by]) => by > 0.5)
      .map(([side, by]) => `${name} reaches ${pixels(by)} ${side} the window`);
  });
}

/** Whether two boxes have more than an edge in common. */
const overlap = (one: Box, other: Box): boolean =>
  one.left < other.right - 0.5 &&
  other.left < one.right - 0.5 &&
  one.top < other.bottom - 0.5 &&
  other.top < one.bottom - 0.5;

/** Which boxes lie where one of `before` was, with the heights both have on the page. */
function liesWhere(now: readonly Box[], before: readonly Box[]): string[] {
  const height = ({ name, top, bottom }: Box): string =>
    `${name} (${top.toFixed(1)} to ${bottom.toFixed(1)})`;
  return now.flatMap((box) =>
    before
      .filter((was) => overlap(box, was))
      .map((was) => `${height(box)} lies where ${height(was)} was`),
  );
}

/** The boxes of every control of the page that is on. */
function controlsThatAreOn(reg: RegisterPage): Promise<Box[]> {
  return reg.page
    .locator('main :is(button:enabled, input:enabled, a[href], summary)')
    .evaluateAll((all) =>
      all.map((each) => {
        const { left, right, top, bottom } = each.getBoundingClientRect();
        const name = each instanceof HTMLInputElement ? each.labels?.[0]?.textContent : null;
        return { name: (name ?? each.textContent ?? '').trim(), left, right, top, bottom };
      }),
    );
}

/** Which boxes are not where they were, on which side and by how much. */
function movedFrom(before: readonly Box[], now: readonly Box[]): string[] {
  return now.flatMap((box, index) => {
    const was = before[index];
    if (was === undefined) return [`${box.name} was not there`];
    return (['top', 'bottom', 'left', 'right'] as const)
      .filter((side) => Math.abs(box[side] - was[side]) > 0.5)
      .map((side) => `the ${side} of ${box.name} moved by ${pixels(box[side] - was[side])}`);
  });
}

/*
 * The current request
 */

test('[F09] the Requests section holds the newest request alone, while it is open and once it is closed, and a closed one becomes an earlier request when the next arrives, not before', async ({
  openRegister,
  server,
}) => {
  const { reg, lane } = await openLane(openRegister, server);
  await expectEarlier(reg, []);

  const earlier: string[] = [];
  for (const { kind, press, status } of [
    { kind: QUANTITY, press: 'Change to 1', status: CARD_STATUS.verified },
    { kind: REMOVAL, press: DECLINE, status: ENDED.declined },
    { kind: PRICE, press: REVIEWED, status: ENDED.reviewed },
    // The same item again: its new card stands for itself, and its closed one goes.
    { kind: PRICE, press: DECLINE, status: ENDED.declined },
  ]) {
    const { card } = await ask(reg, server, lane, kind);
    await expectCards(reg, [kind.item]);
    await expect(reg.unresolvedMarkers()).toHaveCount(1);
    await expectEarlier(reg, earlier);

    await reg.cardButton(card, press).click();
    await expect(reg.cardStatus(card)).toHaveText(status);
    await reg.sync();
    await expectCards(reg, [kind.item]);
    await expect(reg.cardRequest(card)).toHaveText(kind.asked);
    await expect(reg.unresolvedMarkers()).toHaveCount(0);
    await expectEarlier(reg, earlier);
    earlier.unshift(entryOf(kind, status));
  }
});

test('[F09] an older request that is still open stays a card beside the newer one, with its marker, and is an earlier request only once it has closed and is not the newest', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister, { viewport: SMALLEST_DESK });
  const sockets: WebSocketRoute[] = [];
  await reg.page.routeWebSocket(
    (url) => url.pathname === REGISTER_EVENTS_PATH,
    (socket) => {
      sockets.push(socket);
      socket.connectToServer();
    },
  );
  const lane = await reg.startLane('sample');
  const caller = await linkCall(reg, server);

  // An approved change of an ended call that the register does not confirm stays open past a Reset.
  const old = await ask(reg, server, lane, QUANTITY);
  await server.setCommitFault(lane, { kind: 'lost' });
  await reg.cardButton(old.card, 'Change to 1').click();
  await expect(reg.cardStatus(old.card)).toHaveText(CARD_STATUS.approved);
  await advanceLive(reg, server, UNCERTAIN_MS);
  await expect(reg.cardStatus(old.card)).toHaveText(/may or may not/i);
  await server.clearFaults(lane);
  server.services.requests.callEnded(old.created.scope);
  server.services.pairing.callEnded(caller);
  await reg.checkoutButton('Reset').click();
  await expect(reg.section('Basket').getByText('The basket is empty.')).toBeVisible();
  await reg.section('Lane').getByRole('button', { name: 'Load sample', exact: true }).click();
  await expect(reg.lineQuantity(tea)).toHaveText(String(tea.sampleQuantity));

  const expectOldOpen = async (): Promise<void> => {
    await expect(reg.cardStatus(old.card), 'the old request is open').toHaveText(/may or may not/i);
    await expect(reg.unresolvedMarkers().filter({ hasText: coffee.label })).toHaveCount(1);
  };
  const second = await ask(reg, server, lane, PRICE);
  await expectCards(reg, [coffee, tea]);
  await expectOldOpen();
  await expect(reg.unresolvedMarkers()).toHaveCount(2);
  await expectEarlier(reg, []);

  await reg.cardButton(second.card, DECLINE).click();
  await expect(reg.cardStatus(second.card)).toHaveText(ENDED.declined);
  await expectCards(reg, [coffee, tea]);
  await expectOldOpen();
  await expectEarlier(reg, []);

  await ask(reg, server, lane, REMOVAL);
  await expectCards(reg, [coffee, bread]);
  await expectOldOpen();
  const teaEntry = entryOf(PRICE, ENDED.declined);
  await expectEarlier(reg, [teaEntry]);

  // The page is told that the old change is on the register after all. The bread request is newer, so
  // the coffee card goes. The register of these tests never settles a lost write of a basket that
  // was replaced, so the test sends the page that message itself, made from the card's last one.
  const last = reg.frames
    .eventsOf('CardUpdate')
    .filter(({ card }) => card.requestId === old.created.requestId)
    .at(-1);
  if (last === undefined) throw new Error('The page was sent no change of the old card.');
  const settled = ServerEventSchema.parse({
    type: 'CardUpdate',
    card: {
      ...last.card,
      requestVersion: last.card.requestVersion + 1,
      status: 'VERIFIED',
      origin: 'COMMAND',
      actions: [],
    },
  });
  sockets.at(-1)?.send(JSON.stringify(settled));
  await expect(reg.unresolvedMarkers()).toHaveCount(1);
  await expectCards(reg, [bread]);
  // Newest first is by when a request arrived, not by when it closed.
  await expectEarlier(reg, [teaEntry, entryOf(QUANTITY, CARD_STATUS.verified)]);
});

test('[F09] a closed card stays in its place with its result and its controls off, for ten minutes, until the next request arrives', async ({
  openRegister,
  server,
}) => {
  const { reg, lane } = await openLane(openRegister, server);
  const { card } = await ask(reg, server, lane, QUANTITY);
  await reg.cardButton(card, 'Change to 1').click();
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.verified);
  const expectThere = async (): Promise<void> => {
    await expectCards(reg, [coffee]);
    await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.verified);
    await expectControlsOff(card, QUANTITY.controls.length);
    await expectEarlier(reg, []);
  };
  await expectThere();
  await expectStill(reg.page);
  const place = await boxOf('the card', card);
  await advanceLive(reg, server, 10 * 60_000);
  await reg.sync();
  await expectThere();
  expect(await boxOf('the card', card), 'the place of the card').toEqual(place);

  await ask(reg, server, lane, REMOVAL);
  await expectCards(reg, [bread]);
  await expectEarlier(reg, [entryOf(QUANTITY, CARD_STATUS.verified)]);
});

test('[F09] when a card closes, neither Ready nor End nor Reset comes up to where a control of the card was, at 1280 x 720, 1440 x 800 and 1920 x 1000', async ({
  openRegister,
  server,
}) => {
  const { reg, lane } = await openLane(openRegister, server);
  for (const size of DESKS) {
    await resize(reg, size);
    for (const kind of [QUANTITY, REMOVAL, PRICE, OFFER, NO_OFFER]) {
      const { card } = await ask(reg, server, lane, kind);
      await expectStill(reg.page);
      const before = await controlBoxes(reg, card, kind.controls);
      const top = await scrolled(reg);
      await reg.cardButton(card, DECLINE).click();
      await expect(reg.cardStatus(card)).toHaveText(ENDED.declined);
      await framesDrawn(reg.page);
      await expectStill(reg.page);
      // A press may scroll the page. What counts is the place on the page.
      const by = (await scrolled(reg)) - top;
      const now = (await checkoutBoxes(reg)).map((button) => ({
        ...button,
        top: button.top + by,
        bottom: button.bottom + by,
      }));
      const over = liesWhere(now, before);
      expect.soft(over, `after ${kind.what} was declined at ${bySize(size)}`).toEqual([]);
    }
  }
});

for (const size of [...DESKS, { width: 1366, height: 768 }, { width: 1024, height: 768 }]) {
  test(`[F09] at ${bySize(size)} Ready, End and Reset stand in one place with no request yet, with an open card of each kind, after ${CHECK} and once the card is closed, and no control of an arriving card lies there`, async ({
    openRegister,
    server,
  }) => {
    const { reg, lane } = await openLane(openRegister, server, size);
    await prepareLine(reg, LONG_REMOVAL);
    await toTop(reg);
    const place = await checkoutBoxes(reg);
    const expectPlace = async (state: string): Promise<void> => {
      await framesDrawn(reg.page);
      await toTop(reg);
      expect.soft(movedFrom(place, await checkoutBoxes(reg)), state).toEqual([]);
    };

    const press = (label: string) => (card: Locator) => reg.cardButton(card, label).click();
    for (const { kind, close, ended } of [
      { kind: QUANTITY, close: press('Change to 1'), ended: CARD_STATUS.verified },
      { kind: TWO_DIGITS, close: press(DECLINE), ended: ENDED.declined },
      {
        kind: REMOVAL,
        close: (_: Locator, created: CreatedRequest) => withdraw(server, created),
        ended: ENDED.withdrawn,
      },
      { kind: PRICE, close: press(REVIEWED), ended: ENDED.reviewed },
      { kind: OFFER, close: press(DECLINE), ended: ENDED.declined },
      { kind: NO_OFFER, close: () => advanceLive(reg, server, EXPIRY_MS), ended: ENDED.expired },
      { kind: LONG_REVIEW, close: press(REVIEWED), ended: ENDED.reviewed },
      { kind: LONG_REMOVAL, close: press('Remove'), ended: CARD_STATUS.verified },
    ]) {
      await prepareLine(reg, kind);
      const { created, card } = await ask(reg, server, lane, kind);
      await expectPlace(`with a new card for ${kind.what}`);
      const under = liesWhere(await controlBoxes(reg, card, kind.controls), place);
      expect.soft(under, `when the card for ${kind.what} arrives`).toEqual([]);

      await reg.cardButton(card, CHECK).click();
      await expect(reg.cardStatus(card)).toHaveText(/^Checking with the shopper/);
      await expectPlace(`after ${CHECK} on ${kind.what}`);
      await close(card, created);
      await expect(reg.cardStatus(card)).toHaveText(ended);
      await expectPlace(`with the closed card for ${kind.what}: ${ended}`);
    }
  });
}

/*
 * The earlier requests
 */

test('[F09] each kind of request and each way it ends is one earlier entry in exact words, newest first, with nothing in the section to press', async ({
  openRegister,
  server,
}) => {
  const { reg, lane } = await openLane(openRegister, server);
  const earlier: string[] = [];
  const settle = async (
    kind: Kind,
    ended: string,
    close: (card: Locator, created: CreatedRequest) => Promise<void>,
  ): Promise<void> => {
    const { card, created } = await ask(reg, server, lane, kind);
    await expect(reg.cardRequest(card)).toHaveText(kind.asked);
    await expectEarlier(reg, earlier);
    await close(card, created);
    await expect(reg.cardStatus(card)).toHaveText(ended);
    earlier.unshift(entryOf(kind, ended));
  };
  const press = (label: string) => (card: Locator) => reg.cardButton(card, label).click();

  await settle(QUANTITY, CARD_STATUS.verified, press('Change to 1'));
  await settle(REMOVAL, ENDED.declined, press(DECLINE));
  await settle(PRICE, ENDED.reviewed, press(REVIEWED));
  await settle(OFFER, ENDED.withdrawn, (_, created) => withdraw(server, created));
  await settle(NO_OFFER, ENDED.expired, () => advanceLive(reg, server, EXPIRY_MS));
  await settle(
    {
      ...QUANTITY,
      item: tea,
      proposal: { kind: 'setQuantity', quantity: 3 },
      asked: 'Change the quantity from 1 to 3',
    },
    ENDED.stale,
    () => reg.setLineQuantity(tea, 2),
  );
  await settle(OFFER, ENDED.failed, async (card) => {
    await server.setCommitFault(lane, { kind: 'reject', rejection: 'offerNotApplicable' });
    await reg.cardButton(card, APPLY_OFFER).click();
  });
  await server.clearFaults(lane);
  await settle(REMOVAL, CARD_STATUS.verifiedByHand, () => reg.removeButton(bread).click());

  await ask(reg, server, lane, PRICE);
  await expectEarlier(reg, earlier);
  expect(earlier[0]).toBe(
    'Bread, 400 g. Remove the item: quantity from 1 to 0. Verified: the register already showed it after a manual edit.',
  );
  expect(earlier.at(-1)).toBe(
    'Instant coffee, 200 g. Change the quantity from 2 to 1. Verified: the register shows the approved change.',
  );
  for (const entry of await reg.earlierRequests().all()) await expect(entry).toBeVisible();
  await expect(
    reg
      .section('Earlier requests')
      .locator(
        'button, a, input, select, textarea, summary, [tabindex], [role="button"], [role="link"]',
      ),
    'what can be pressed or reached there',
  ).toHaveCount(0);
});

test('[F09] the Earlier requests section is there with no lane open, on a new lane and beside the first request, and says that it has none on this page', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister, { viewport: SMALLEST_DESK });
  await reg.goto();
  await expect(reg.section('Earlier requests')).toHaveCount(1);
  await expect(reg.earlierRequests()).toHaveCount(0);
  const lane = await reg.startLane('sample');
  await expectEarlier(reg, []);
  await ask(reg, server, lane, QUANTITY);
  await expectEarlier(reg, []);
});

test('[F09] with twenty earlier requests none is dropped, and they stand newest first', async ({
  openRegister,
  server,
}) => {
  const { reg, lane } = await openLane(openRegister, server);
  const earlier = await withdrawnRequests(reg, server, lane, 20);
  await ask(reg, server, lane, QUANTITY);
  await expectCards(reg, [coffee]);
  expect(earlier).toHaveLength(20);
  await expectEarlier(reg, earlier);
});

/*
 * In view
 */

/**
 * With the page at its top, each control of the open card and Ready, End and Reset are wholly in the
 * window at each of these sizes, and no control is too low. It goes on after a failure, so that the
 * test names every control that is out, at every size, with how far out it is.
 */
async function expectAllInView(
  reg: RegisterPage,
  card: Locator,
  kind: Kind,
  sizes: readonly Size[],
  state: string,
): Promise<void> {
  for (const size of sizes) {
    await resize(reg, size);
    await toTop(reg);
    const boxes = [
      ...(await controlBoxes(reg, card, kind.controls)),
      ...(await checkoutBoxes(reg)),
    ];
    const at = `${bySize(size)}, ${kind.what}, ${state}`;
    expect.soft(outOf(boxes, size), `out of the window at ${at}`).toEqual([]);
    const low = boxes.filter(({ top, bottom }) => bottom - top < MIN_MAIN_TARGET);
    expect.soft(low, `controls lower than 40 pixels at ${at}`).toEqual([]);
    const lowest = await reg.page
      .locator('main :is(button, input, summary, a[href])')
      .evaluateAll((all) => Math.min(...all.map((each) => each.getBoundingClientRect().height)));
    expect.soft(lowest, `the lowest control at ${at}`).toBeGreaterThanOrEqual(MIN_TARGET);
  }
}

for (const { kind, counts, sizes } of [
  { kind: QUANTITY, counts: [0, 1], sizes: DESKS },
  { kind: TWO_DIGITS, counts: [0, 1, 5, 20], sizes: DESKS },
  { kind: REMOVAL, counts: [0, 1, 5, 20], sizes: DESKS },
  { kind: PRICE, counts: [0, 1], sizes: DESKS },
  { kind: OFFER, counts: [0, 1, 5, 20], sizes: DESKS },
  { kind: NO_OFFER, counts: [0, 1], sizes: DESKS },
  { kind: LONG_REMOVAL, counts: [1], sizes: DESKS },
  { kind: LONG_REVIEW, counts: [1], sizes: DESKS },
  { kind: TWO_DIGITS, counts: [1], sizes: LAPTOPS },
  { kind: REMOVAL, counts: [1], sizes: LAPTOPS },
  { kind: OFFER, counts: [1], sizes: LAPTOPS },
]) {
  for (const count of counts) {
    const after = count === 1 ? '1 earlier request' : `${String(count)} earlier requests`;
    test(`[F09] with ${after}, every control of an open card for ${kind.what} and Ready, End and Reset are in the window without scrolling at ${sizeNames(sizes)}, before and after ${CHECK}`, async ({
      openRegister,
      server,
    }) => {
      const { reg, lane } = await openLane(openRegister, server);
      await prepareLine(reg, kind);
      await withdrawnRequests(reg, server, lane, count);
      const { card } = await ask(reg, server, lane, kind);
      await expect(reg.cardRequest(card)).toHaveText(kind.asked);
      await expectAllInView(reg, card, kind, sizes, 'a new card');
      await reg.cardButton(card, CHECK).click();
      await expect(reg.cardStatus(card)).toHaveText(/^Checking with the shopper/);
      await expectAllInView(reg, card, kind, sizes, `after ${CHECK}`);
      await expect.soft(reg.earlierRequests()).toHaveCount(count);
    });
  }
}

for (const kind of [QUANTITY, REMOVAL]) {
  test(`[F09] when the register does not confirm the approved change of ${kind.what}, every control of its card and Ready, End and Reset are in the window without scrolling at ${sizeNames(DESKS)}`, async ({
    openRegister,
    server,
  }) => {
    const { reg, lane } = await openLane(openRegister, server);
    const { card } = await ask(reg, server, lane, kind);
    await server.setCommitFault(lane, { kind: 'lost' });
    await reg.cardButton(card, kind.controls[0] ?? '').click();
    await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.approved);
    await advanceLive(reg, server, UNCERTAIN_MS);
    await expect(reg.cardStatus(card)).toHaveText(/may or may not/i);
    await expectAllInView(reg, card, kind, DESKS, 'not confirmed');
  });
}

/*
 * One order for the eye, the keyboard and a screen reader
 */

/** The chime setting, which is in no section, by the name it has in the lists below. */
const CHIME = 'the chime setting';
type PlaceName = SectionName | typeof CHIME;

const ORDER: readonly PlaceName[] = [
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

/** The level-two headings and the chime setting, in the order of the document. */
function placesInDocument(reg: RegisterPage): Promise<string[]> {
  return reg.page
    .getByRole('main')
    .locator('h2, input[type="checkbox"]')
    .evaluateAll(
      (all, chime) =>
        all.map((each) => (each instanceof HTMLInputElement ? chime : (each.textContent ?? ''))),
      CHIME,
    );
}

/** The places that Tab goes through, from the top of the page to its last control that is on. */
async function placesByTab(reg: RegisterPage): Promise<string[]> {
  const on = await reg.page.locator('main :is(button, input):enabled').count();
  await reg.page.getByRole('link', { name: 'Skip to main content' }).focus();
  const places: string[] = [];
  for (let press = 0; press < on; press += 1) {
    await reg.page.keyboard.press('Tab');
    const place = await reg.page.evaluate((chime) => {
      const held = document.activeElement;
      if (held instanceof HTMLInputElement && held.type === 'checkbox') return chime;
      return held?.closest('section')?.querySelector('h2')?.textContent ?? 'outside the sections';
    }, CHIME);
    if (place !== places.at(-1)) places.push(place);
  }
  return places;
}

const HALF_PIXEL = 0.5;

/**
 * The places on the screen, read as a person reads them: columns from top to bottom and from left
 * to right, and then what stands below all of those columns. Each place of `ORDER` must stand below
 * the one before it in its column, or begin a column to the right of all columns beside it, or begin
 * a new band below all of them. One that does none of these is named in `strays`.
 */
async function readScreen(
  reg: RegisterPage,
): Promise<{ readonly bands: string[][][]; readonly strays: string[] }> {
  const bands: Box[][][] = [];
  const strays: string[] = [];
  for (const name of ORDER) {
    const box = await boxOf(name, name === CHIME ? reg.chimeCheckbox() : reg.section(name));
    const band = bands.at(-1);
    const column = band?.at(-1);
    const above = column?.at(-1);
    if (band === undefined || column === undefined || above === undefined) {
      bands.push([[box]]);
      continue;
    }
    const beside = band.flat();
    const left = Math.min(...column.map((each) => each.left));
    const right = Math.max(...column.map((each) => each.right));
    const belowAll = beside.every((each) => box.top >= each.bottom - HALF_PIXEL);
    const rightOfAll = beside.every((each) => box.left >= each.right - HALF_PIXEL);
    if (belowAll && band.length > 1 && box.left < left - HALF_PIXEL) {
      bands.push([[box]]);
    } else if (rightOfAll && !belowAll) {
      band.push([box]);
    } else {
      const under = box.top >= above.bottom - HALF_PIXEL && box.left < right && box.right > left;
      if (!under) strays.push(`${name} is neither below ${above.name} nor to the right of it`);
      column.push(box);
    }
  }
  return {
    bands: bands.map((band) => band.map((column) => column.map(({ name }) => name))),
    strays,
  };
}

for (const { size, columns } of [
  { size: { width: 1440, height: 800 }, columns: 3 },
  { size: SMALLEST_DESK, columns: 3 },
  { size: { width: 1024, height: 768 }, columns: 2 },
  { size: { width: 390, height: 844 }, columns: 1 },
]) {
  test(`[T16] at ${String(size.width)} x ${String(size.height)}, in ${String(columns)} column${columns === 1 ? '' : 's'}, the document, the regions, Tab and the places on the screen have one order: the open request, then Checkout, the chime setting and the earlier requests`, async ({
    openRegister,
    server,
  }) => {
    const reg = await openLook(openRegister, { viewport: size });
    const lane = await reg.startLane('sample');
    await withdrawnRequests(reg, server, lane, 2);
    await ask(reg, server, lane, QUANTITY);
    await expectStill(reg.page);

    expect.soft(await placesInDocument(reg), 'the order of the document').toEqual(ORDER);
    const tree = await reg.page.getByRole('main').ariaSnapshot();
    expect
      .soft(
        [...tree.matchAll(/^\s*- region "([^"]+)"/gm)].map((match) => match[1]),
        'the regions',
      )
      .toEqual(ORDER.filter((name) => name !== CHIME));
    // Lane and Total have nothing to press now, and Earlier requests never has.
    expect
      .soft(await placesByTab(reg), 'the order of Tab')
      .toEqual(ORDER.filter((name) => !['Lane', 'Total', 'Earlier requests'].includes(name)));
    await reg.tabFromTopTo(reg.checkoutButton('Reset'));
    await reg.page.keyboard.press('Tab');
    await expect.soft(reg.chimeCheckbox(), 'Tab after Reset').toBeFocused();

    await expect(reg.section('Earlier requests')).toHaveCount(1);
    const { bands, strays } = await readScreen(reg);
    const drawn = JSON.stringify(bands);
    expect.soft(strays, `out of order on the screen: ${drawn}`).toEqual([]);
    // Below a strip with the first sections, or beside them, stand the bill and the open request.
    const main = bands.find((band) => band.flat().includes('Basket')) ?? [];
    expect(main, `the columns with the bill: ${drawn}`).toHaveLength(columns);
    const last = main.at(-1) ?? [];
    const from = last.indexOf('Requests');
    expect(last.slice(from, from + 2), `one below the other: ${drawn}`).toEqual([
      'Requests',
      'Checkout',
    ]);
  });
}

/*
 * Focus and announcements
 */

/** The decisions on a card that the page sent from `since` on, once the register has read them. */
async function decisionsSince(reg: RegisterPage, since: number): Promise<CashierCommand['type'][]> {
  await reg.sync();
  return reg.frames
    .commands(since)
    .map(({ type }) => type)
    .filter((type) => DECISIONS.includes(type));
}

/** The new request is as it arrived: nobody has decided anything about it. */
async function expectUndecided(
  reg: RegisterPage,
  server: ServerSide,
  next: { readonly created: CreatedRequest; readonly card: Locator },
  since: number,
): Promise<void> {
  expect(await decisionsSince(reg, since), 'decisions sent').toEqual([]);
  expect(server.request(next.created).status).toBe('DELIVERED');
  await expect(reg.cardStatus(next.card)).toHaveText(CARD_STATUS.delivered);
}

for (const { where, targetOf } of [
  { where: 'a scan button', targetOf: (reg: RegisterPage) => reg.scanButton(tea) },
  { where: 'a quantity field', targetOf: (reg: RegisterPage) => reg.quantityField(tea) },
  {
    where: 'Ready for review',
    targetOf: (reg: RegisterPage) => reg.checkoutButton('Ready for review'),
  },
]) {
  test(`[T16] with focus on ${where}, a request that arrives and sends the closed card to the earlier ones moves no focus, and Enter then decides nothing about the new card`, async ({
    openRegister,
    server,
  }) => {
    const { reg, lane } = await openLane(openRegister, server);
    const target = targetOf(reg);
    const first = await ask(reg, server, lane, QUANTITY);
    await reg.tabFromTopTo(target);
    await withdraw(server, first.created);
    await expect(reg.cardStatus(first.card)).toHaveText(ENDED.withdrawn);
    await expect(target).toBeFocused();

    // The same kind of card for the same item, so that its controls have the names of the old ones.
    const next = await ask(reg, server, lane, QUANTITY);
    await framesDrawn(reg.page);
    await expectFocusNotMoved(target);
    await expect(target).toBeFocused();
    const since = reg.frames.mark();
    await reg.page.keyboard.press('Enter');
    await expectUndecided(reg, server, next, since);
    await expect(target).toBeFocused();
    await expectCards(reg, [coffee]);
    await expectEarlier(reg, [entryOf(QUANTITY, ENDED.withdrawn)]);
  });
}

for (const { when, waits } of [
  { when: 'a moment after the card closed', waits: true },
  { when: 'at the moment the card closes', waits: false },
]) {
  test(`[T16] with focus on a control of a card that closes, a request of the same kind that arrives ${when} gets no focus, and neither Enter nor Space decides anything about it`, async ({
    openRegister,
    server,
  }) => {
    const { reg, lane } = await openLane(openRegister, server);
    for (const label of QUANTITY.controls) {
      const first = await ask(reg, server, lane, QUANTITY);
      await reg.tabFromTopTo(reg.cardButton(first.card, label));
      await withdraw(server, first.created);
      if (waits) {
        await expect(reg.cardStatus(first.card)).toHaveText(ENDED.withdrawn);
        await framesDrawn(reg.page);
      }
      const next = await ask(reg, server, lane, QUANTITY);
      await framesDrawn(reg.page);
      // The control that had focus is gone, so no control has it now.
      await expectFocusNotMoved(reg.page.locator('body'));
      const since = reg.frames.mark();
      await reg.page.keyboard.press('Enter');
      await reg.page.keyboard.press('Space');
      await expectUndecided(reg, server, next, since);
      await withdraw(server, next.created);
      await expect(reg.cardStatus(next.card)).toHaveText(ENDED.withdrawn);
    }
  });
}

test('[T16] each new card and each outcome is announced once, and nothing is announced when a card becomes an earlier request', async ({
  openRegister,
  server,
}) => {
  const { reg, lane } = await openLane(openRegister, server);
  // Every text the announcer is given, one by one, and every text of any live region of the page.
  const written = await reg.announcer().evaluateHandle((element) => {
    const texts: string[] = [];
    new MutationObserver(() => {
      texts.push(element.textContent ?? '');
    }).observe(element, { childList: true, characterData: true, subtree: true });
    return texts;
  });
  await watchLive(reg.page);

  const expected: string[] = [];
  const expectSaid = async (when: string): Promise<void> => {
    await expect.poll(() => written.jsonValue(), { message: when }).toEqual(expected);
    await framesDrawn(reg.page);
    expect(await written.jsonValue(), when).toEqual(expected);
    expect(await liveTexts(reg.page), `any live region ${when}`).toEqual(expected);
  };
  const earlier: string[] = [];
  for (const [kind, press, ended] of [
    [QUANTITY, DECLINE, ENDED.declined],
    [PRICE, REVIEWED, ENDED.reviewed],
    [OFFER, DECLINE, ENDED.declined],
  ] as const) {
    const what = `${kind.item.label}. ${kind.asked}. Status:`;
    // The receipt is held, so that the arrival and the receipt are two changes of the page.
    await server.setReceiptFault(lane, { kind: 'delay', delayMs: RECEIPT_HOLD_MS });
    const since = reg.frames.mark();
    const created = await server.createRequest(lane, { sku: kind.item.sku }, kind.proposal);
    expected.push(`New request: ${what} ${CARD_STATUS.queued}`);
    await expectSaid(`when the request for ${kind.what} arrives`);
    await reg.frames.waitForCommand(
      'CardRendered',
      (command) => command.requestId === created.requestId,
      { since },
    );
    await reg.sync();
    await server.advance(RECEIPT_HOLD_MS);
    await server.clearFaults(lane);
    expected.push(`Request updated: ${what} ${CARD_STATUS.delivered}`);
    await expectSaid(`when the card for ${kind.what} is received`);

    await reg.cardButton(reg.card(kind.item), press).click();
    expected.push(`Request updated: ${what} ${ended} Its controls are now disabled.`);
    await expectSaid(`when the card for ${kind.what} closes`);
    earlier.unshift(entryOf(kind, ended));
  }
  // Each request but the last has become an earlier one on the way, and none of that was said.
  await expectEarlier(reg, earlier.slice(1));
});

/*
 * A checkout with one request after another
 */

test('[F09] at 1280 x 720 six requests in a row are each accepted, and then Ready and End pressed, with the mouse alone and without scrolling', async ({
  openRegister,
  server,
}) => {
  const { reg, lane } = await openLane(openRegister, server);
  const { page } = reg;

  /** Clicks where the button is in the window. Nothing brings it into view first. */
  const press = async (name: string, button: Locator): Promise<void> => {
    await expect(button, name).toBeEnabled();
    await expectStill(page);
    expect(await scrolled(reg), `scrolled before ${name}`).toBe(0);
    const box = await boxOf(name, button);
    expect(outOf([box], SMALLEST_DESK), `out of the window: ${name}`).toEqual([]);
    await page.mouse.click((box.left + box.right) / 2, (box.top + box.bottom) / 2);
  };

  const earlier: string[] = [];
  for (const [index, { kind, status }] of [
    { kind: QUANTITY, status: CARD_STATUS.verified },
    { kind: PRICE, status: ENDED.reviewed },
    { kind: OFFER, status: CARD_STATUS.verified },
    { kind: REMOVAL, status: CARD_STATUS.verified },
    { kind: NO_OFFER, status: ENDED.reviewed },
    {
      kind: {
        ...QUANTITY,
        item: tea,
        proposal: { kind: 'setQuantity', quantity: 12 },
        asked: 'Change the quantity from 1 to 12',
        controls: ['Change to 12', CHECK, DECLINE],
      } satisfies Kind,
      status: CARD_STATUS.verified,
    },
  ].entries()) {
    const { card } = await ask(reg, server, lane, kind);
    const [first = ''] = kind.controls;
    const name = `${first} on request ${String(index + 1)}`;
    await expect(card.getByRole('button').first()).toHaveAccessibleName(new RegExp(`^${first}`));
    await press(name, card.getByRole('button').first());
    await expect(reg.cardStatus(card), name).toHaveText(status);
    expect(await scrolled(reg), `scrolled after ${name}`).toBe(0);
    earlier.unshift(entryOf(kind, status));
  }

  await press('Ready for review', reg.checkoutButton('Ready for review'));
  await expect(reg.basketState()).toHaveText('Basket state: Ready for review');
  await press('End', reg.checkoutButton('End'));
  await expect(reg.basketState()).toHaveText('Basket state: Closed');
  expect(await scrolled(reg), 'scrolled at the end').toBe(0);
  await expectEarlier(reg, earlier.slice(1));
});

/*
 * A request that closed while the register was disconnected
 */

/**
 * A register with a linked call, live again after a disconnection in which its open request, the
 * removal of the bread, was withdrawn. It shows no card, and the line for that request.
 */
async function closedWhileAway(
  openRegister: Parameters<typeof openLook>[0],
  server: ServerSide,
  size: Size = SMALLEST_DESK,
): Promise<{ readonly reg: RegisterPage; readonly lane: LaneLabel; readonly line: Locator }> {
  const reg = await openLook(openRegister, { viewport: size });
  const sockets: WebSocketRoute[] = [];
  let away = false;
  await reg.page.routeWebSocket(
    (url) => url.pathname === REGISTER_EVENTS_PATH,
    (socket) => {
      sockets.push(socket);
      if (!away) socket.connectToServer();
    },
  );
  const drop = async (): Promise<void> => {
    const socket = sockets.at(-1);
    if (socket === undefined) throw new Error('The page has made no register socket.');
    await socket.close({ code: 1001 });
  };
  await reg.page.clock.install();
  const lane = await reg.startLane('sample');
  await linkCall(reg, server);
  const { created } = await ask(reg, server, lane, REMOVAL);

  const status = reg.section('Lane').getByRole('status');
  const before = sockets.length;
  away = true;
  await drop();
  await expect(status).toContainText(PHASE_TEXT.reconnecting);
  await withdraw(server, created);
  // The first retry, after a second, meets a server that says nothing; the next one gets through.
  await reg.page.clock.runFor(1_000);
  await expect.poll(() => sockets.length).toBe(before + 1);
  away = false;
  await drop();
  await reg.page.clock.runFor(2_000);
  await expect(status).toContainText(PHASE_TEXT.live);
  await reg.sync();

  const sentence = `The request for ${bread.label} closed while the register was disconnected. This page was not told how. Check the basket.`;
  const line = reg.section('Requests').getByText(sentence, { exact: true });
  await expect(line).toBeVisible();
  await expect(reg.cards()).toHaveCount(0);
  return { reg, lane, line };
}

test('[T16] the line for a request that closed while the register was disconnected stands with the current request, also beside a new card and once that is closed, and never among the earlier ones', async ({
  openRegister,
  server,
}) => {
  const { reg, lane, line } = await closedWhileAway(openRegister, server);
  const expectLine = async (when: string): Promise<void> => {
    await expect(line, `the line ${when}`).toBeVisible();
    await expect(reg.section('Earlier requests'), when).toHaveCount(1);
    await expect(reg.section('Earlier requests'), when).not.toContainText('disconnected');
    await expect(reg.section('Earlier requests'), when).not.toContainText(bread.label);
  };
  await expectLine('after the reconnect');

  const next = await ask(reg, server, lane, QUANTITY);
  await expectCards(reg, [coffee]);
  await expectLine('beside a new card');
  await withdraw(server, next.created);
  await expect(reg.cardStatus(next.card)).toHaveText(ENDED.withdrawn);
  await expectLine('beside the closed card');
  await ask(reg, server, lane, PRICE);
  await expectEarlier(reg, [entryOf(QUANTITY, ENDED.withdrawn)]);
  await expectLine('with an earlier request');
});

for (const size of [...DESKS, { width: 1024, height: 768 }]) {
  test(`[F09] at ${bySize(size)}, with the line for a request that closed while the register was disconnected, Ready, End and Reset stand in one place, no control of an arriving card lies there, and after a press on any control of a card no other control that is on lies where one of the card was`, async ({
    openRegister,
    server,
  }) => {
    const { reg, lane, line } = await closedWhileAway(openRegister, server, size);
    const measure = async (): Promise<Box[]> => {
      await framesDrawn(reg.page);
      await toTop(reg);
      await expect(line).toBeVisible();
      return checkoutBoxes(reg);
    };
    const place = await measure();
    let checkout = place;
    const expectPlace = async (state: string): Promise<void> => {
      checkout = await measure();
      expect.soft(movedFrom(place, checkout), `Checkout ${state}`).toEqual([]);
    };

    for (const kind of [{ ...QUANTITY, from: 2 }, REMOVAL]) {
      const [approve = '', check = '', decline = ''] = kind.controls;
      for (const { press, ended } of [
        { press: [decline], ended: ENDED.declined },
        { press: [check, decline], ended: ENDED.declined },
        { press: [approve], ended: CARD_STATUS.verified },
      ]) {
        await prepareLine(reg, kind);
        const before = await measure();
        const { card } = await ask(reg, server, lane, kind);
        await expectPlace(`with a new card for ${kind.what}`);
        const boxes = await controlBoxes(reg, card, kind.controls);
        expect.soft(liesWhere(boxes, before), `when the card for ${kind.what} arrives`).toEqual([]);

        for (const label of press) {
          await reg.cardButton(card, label).click();
          const status = label === check ? /^Checking with the shopper/ : ended;
          await expect(reg.cardStatus(card)).toHaveText(status);
          const state = `after ${label} on ${kind.what}`;
          await expectPlace(state);
          if (label === check) continue;
          await expectControlsOff(card, boxes.length);
          expect.soft(liesWhere(await controlsThatAreOn(reg), boxes), state).toEqual([]);
        }
      }
    }
  });
}
