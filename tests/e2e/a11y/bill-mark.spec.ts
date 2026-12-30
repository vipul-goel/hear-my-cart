import type { LaneLabel } from '@hear-my-cart/contracts';
import type { Locator } from '@playwright/test';

import {
  ITEMS,
  SAMPLE_ITEMS,
  expect,
  test,
  type DemoItem,
  type RegisterPage,
  type SeamProposal,
} from '../register/fixtures.js';
import { CARD_STATUS } from '../staffed/words.js';
import {
  DESK,
  LARGE_TEXT_PX,
  WHITE,
  YELLOW,
  drawnBill,
  drawnChange,
  expectStill,
  exposedAs,
  exposedText,
  exposedTree,
  framesDrawn,
  groundOf,
  liveTexts,
  motionEndsOf,
  motionsOf,
  openLook,
  resize,
  watchLive,
} from './look-support.js';
import { advanceLive, newCard, withdraw } from './support.js';

/*
 * What the bill and the cards show of a request (docs/TEST_PLAN.md T16, docs/FEATURES.md F09 and
 * sections 7.2 to 7.4): the bill line a request is about says in words what the shopper asks, for as
 * long as the request is open; the line of a verified change fades once; and a card shows the change
 * as large numbers, for the eye alone, since the sentence of the card says the same.
 */

test.describe.configure({ mode: 'parallel' });

/** The receipt is held this long on the server's clock, so that a card is seen while QUEUED. */
const RECEIPT_HOLD_MS = 1_000;

/** The pre-approval expiry, and the wait for a register write (docs/FEATURES.md section 7.5). */
const EXPIRY_MS = 120_000;
const UNCERTAIN_MS = 10_000;

const { coffee, rice, bread, tea, filterCoffee } = ITEMS;

/** Every element of the page with the words of a mark, for the eye or for a screen reader. */
const marks = (reg: RegisterPage): Locator => reg.page.getByText(/Shopper asks/);

/** Where the words of a mark stand, and who gets them. */
interface MarkText {
  readonly text: string;
  /** The role of the cell it is in, as the table gives it. */
  readonly cell: 'header' | 'cell' | 'none';
  /** Whether it is drawn, not kept in a box of one pixel. */
  readonly drawn: boolean;
  readonly forScreenReaders: boolean;
  readonly inLiveRegion: boolean;
}

function readMarks(elements: Element[]): MarkText[] {
  return elements.map((element) => {
    const box = element.getBoundingClientRect();
    const cell = element.closest('th, td');
    let kind: MarkText['cell'] = 'none';
    if (cell !== null) kind = cell.tagName === 'TH' ? 'header' : 'cell';
    return {
      text: (element.textContent ?? '').trim(),
      cell: kind,
      drawn: element.checkVisibility() && box.width > 1 && box.height > 1,
      forScreenReaders: element.closest('[aria-hidden="true"]') === null,
      inLiveRegion:
        element.closest('[aria-live], [role="status"], [role="alert"], [role="log"], output') !==
        null,
    };
  });
}

/**
 * The page has one mark, on the bill line of `item`: once for the eye, under the item's name, and
 * once for a screen reader, with the size in the next cell. The row header's name is still the
 * item's name alone, no live region holds the words, and they are nowhere else on the page.
 */
async function expectMark(reg: RegisterPage, item: DemoItem, words: string): Promise<void> {
  const row = reg.basketRow(item);
  await expect(
    row.getByRole('rowheader').getByText(words, { exact: true }),
    `the ${item.name} line`,
  ).toBeVisible();
  const expected = [
    { text: words, cell: 'header', drawn: true, forScreenReaders: false, inLiveRegion: false },
    {
      text: `(${words})`,
      cell: 'cell',
      drawn: false,
      forScreenReaders: true,
      inLiveRegion: false,
    },
  ];
  expect(await marks(reg).evaluateAll(readMarks), 'the words on the whole page').toEqual(expected);
  expect(
    await row.getByText(/Shopper asks/).evaluateAll(readMarks),
    `the words on the ${item.name} line`,
  ).toEqual(expected);
  await expect(row.getByRole('rowheader')).toHaveAccessibleName(item.name);
  await expect(row.getByRole('cell').first()).toHaveAccessibleName(`${item.size} (${words})`);
  await expect(
    reg.page.getByRole('cell', { name: /Shopper asks/ }),
    'the cells that say it to a screen reader',
  ).toHaveCount(1);
}

async function expectNoMark(reg: RegisterPage, when: string): Promise<void> {
  await expect(marks(reg), `marks on the page ${when}`).toHaveCount(0);
}

/** The sample bill and one filter coffee, so that two lines are a coffee of 200 g. */
async function openBill(reg: RegisterPage): Promise<LaneLabel> {
  const lane = await reg.startLane('sample');
  await reg.scanButton(filterCoffee).click();
  await expect(reg.lineQuantity(filterCoffee)).toHaveText('1');
  return lane;
}

/*
 * The mark
 */

const ASKS: readonly {
  readonly kind: string;
  readonly item: DemoItem;
  readonly proposal: SeamProposal;
  readonly words: string;
}[] = [
  {
    kind: 'a smaller quantity',
    item: coffee,
    proposal: { kind: 'setQuantity', quantity: 1 },
    words: 'Shopper asks for 1',
  },
  {
    kind: 'a larger quantity',
    item: tea,
    proposal: { kind: 'setQuantity', quantity: 3 },
    words: 'Shopper asks for 3',
  },
  {
    kind: 'a removal',
    item: bread,
    proposal: { kind: 'remove' },
    words: 'Shopper asks to remove this',
  },
  {
    kind: 'a price review',
    item: filterCoffee,
    proposal: { kind: 'priceReview' },
    words: 'Shopper asks for a price review',
  },
  {
    kind: 'a discount review',
    item: rice,
    proposal: { kind: 'discountReview' },
    words: 'Shopper asks for a discount review',
  },
];

for (const { kind, item, proposal, words } of ASKS) {
  test(`[F09] a request for ${kind} marks its own bill line, and no other, with "${words}", found in the row by a screen reader and announced by nothing but the card`, async ({
    openRegister,
    server,
  }) => {
    const reg = await openLook(openRegister);
    const lane = await openBill(reg);
    await expectNoMark(reg, 'before a request');
    await watchLive(reg.page);

    // The receipt is held, so the card is seen as it arrives and as it is once received.
    await server.setReceiptFault(lane, { kind: 'delay', delayMs: RECEIPT_HOLD_MS });
    const created = await server.createRequest(lane, { sku: item.sku }, proposal);
    const card = reg.card(item);
    await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.queued);
    await expectMark(reg, item, words);
    const what = `${item.label}. ${(await reg.cardRequest(card).innerText()).trim()}. Status:`;
    const arrival = `New request: ${what} ${CARD_STATUS.queued}`;
    await expect.poll(() => liveTexts(reg.page)).toEqual([arrival]);

    await reg.frames.waitForCommand(
      'CardRendered',
      (command) => command.requestId === created.requestId,
    );
    await reg.sync();
    await server.advance(RECEIPT_HOLD_MS);
    await server.clearFaults(lane);
    await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.delivered);
    await expectMark(reg, item, words);
    // Every text of every live region since the request: the card's two, and none of the mark.
    await expect
      .poll(() => liveTexts(reg.page))
      .toEqual([arrival, `Request updated: ${what} ${CARD_STATUS.delivered}`]);
  });
}

test('[T16] at 390 pixels wide, where each bill line is a block, the browser still gives a screen reader a table with rows, row headers and cells, and the words of the mark once, in the row of their item', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister, { viewport: { width: 390, height: 844 } });
  const lane = await reg.startLane('sample');
  await newCard(reg, server, lane, coffee, { kind: 'setQuantity', quantity: 1 });
  await expect(marks(reg)).toHaveCount(2);
  await expectStill(reg.page);
  expect((await drawnBill(reg)).row, 'the bill is not drawn as a table').toBe('block');

  const tree = await exposedTree(reg.page);
  const tables = exposedAs(tree, 'table');
  expect(tables.map(({ name }) => name)).toEqual(['Items in the basket']);
  const rows = tables.flatMap((table) => exposedAs(table, 'row'));
  expect(
    rows.map((row) => exposedAs(row, 'rowheader').map(({ name }) => name)),
    'each row with its one row header',
  ).toEqual(SAMPLE_ITEMS.map(({ name }) => [name]));
  for (const [index, item] of SAMPLE_ITEMS.entries()) {
    const row = rows[index];
    if (row === undefined) throw new Error(`The browser gives no row of ${item.name}.`);
    const cells = await reg.basketRow(item).locator('td').count();
    expect(
      row.children.map(({ role }) => role),
      `the ${item.name} row`,
    ).toEqual(['rowheader', ...Array.from({ length: cells }, () => 'cell')]);
    const asked = item.sku === coffee.sku;
    expect(row.children[1]?.name, `the size of ${item.name}`).toContain(
      asked ? `${item.size} (Shopper asks for 1)` : item.size,
    );
    expect(exposedText(row).match(/Shopper asks/g) ?? [], `the ${item.name} row`).toHaveLength(
      asked ? 1 : 0,
    );
  }
  expect(exposedText(tree).match(/Shopper asks/g), 'on the whole page').toHaveLength(1);
});

test('[F09] the mark stays while a request is discussed, approved and unconfirmed, and goes when the change is verified', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  const lane = await openBill(reg);
  const { card } = await newCard(reg, server, lane, coffee, { kind: 'setQuantity', quantity: 1 });
  const words = 'Shopper asks for 1';
  await expectMark(reg, coffee, words);

  await reg.cardButton(card, 'Check with shopper').click();
  await expect(reg.cardStatus(card)).toHaveText(/shopper/i);
  await expectMark(reg, coffee, words);

  // The register write is held on the server's clock.
  await server.setCommitFault(lane, { kind: 'delay', delayMs: 3 * UNCERTAIN_MS });
  await reg.cardButton(card, 'Change to 1').click();
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.approved);
  await expectMark(reg, coffee, words);

  await advanceLive(reg, server, UNCERTAIN_MS);
  await expect(reg.cardStatus(card)).toHaveText(/may or may not/i);
  await expectMark(reg, coffee, words);

  await advanceLive(reg, server, 2 * UNCERTAIN_MS);
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.verified);
  await expect(reg.lineQuantity(coffee)).toHaveText('1');
  await expectNoMark(reg, 'once the change is verified');
});

test('[F09] the mark goes when a request is declined, withdrawn, expired, stale, failed or verified, and each new request brings it back', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  const lane = await openBill(reg);
  const ask = async () => {
    const shown = await newCard(reg, server, lane, coffee, { kind: 'setQuantity', quantity: 1 });
    await expectMark(reg, coffee, 'Shopper asks for 1');
    return shown;
  };
  const closed = async (card: Locator, status: RegExp) => {
    await expect(reg.cardStatus(card)).toHaveText(status);
    await expectNoMark(reg, `after ${String(status)}`);
    await expect(reg.basketRow(coffee), 'the line itself stays').toHaveCount(1);
  };

  const declined = await ask();
  await reg.cardButton(declined.card, 'Decline').click();
  await closed(declined.card, /declined/i);

  const withdrawn = await ask();
  await withdraw(server, withdrawn.created);
  await closed(withdrawn.card, /withdrawn/i);

  const expired = await ask();
  await advanceLive(reg, server, EXPIRY_MS);
  await closed(expired.card, /expired/i);

  const stale = await ask();
  await reg.setLineQuantity(coffee, 3);
  await closed(stale.card, /stale/i);

  const failed = await ask();
  await server.setCommitFault(lane, { kind: 'reject', rejection: 'quantityOutOfRange' });
  await reg.cardButton(failed.card, 'Change to 1').click();
  await closed(failed.card, /failed/i);
  await server.clearFaults(lane);

  const verified = await ask();
  await reg.cardButton(verified.card, 'Change to 1').click();
  await closed(verified.card, /^Verified/);
  await expect(reg.lineQuantity(coffee)).toHaveText('1');
});

test('[F09] the mark of a review goes when it is reviewed without change or its discount is applied, and that of a removal goes with the line', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  const lane = await openBill(reg);

  const price = await newCard(reg, server, lane, tea, { kind: 'priceReview' });
  await expectMark(reg, tea, 'Shopper asks for a price review');
  await reg.cardButton(price.card, 'Reviewed, no change').click();
  await expect(reg.cardStatus(price.card)).toHaveText(/reviewed/i);
  await expectNoMark(reg, 'after a price review without change');

  const review = await newCard(reg, server, lane, rice, { kind: 'discountReview' });
  await expectMark(reg, rice, 'Shopper asks for a discount review');
  await reg.cardButton(review.card, 'Apply').click();
  await expect(reg.cardStatus(review.card)).toHaveText(CARD_STATUS.verified);
  await expectNoMark(reg, 'once the discount is on the bill');
  await expect(reg.basketRow(rice)).toHaveCount(1);

  const removal = await newCard(reg, server, lane, bread, { kind: 'remove' });
  await expectMark(reg, bread, 'Shopper asks to remove this');
  await reg.cardButton(removal.card, 'Remove').click();
  await expect(reg.cardStatus(removal.card)).toHaveText(CARD_STATUS.verified);
  await expect(reg.basketRow(bread)).toHaveCount(0);
  await expectNoMark(reg, 'once the line is gone');
});

test('[F09] after a reload the mark is back with its card, and a request of the earlier basket marks nothing on the basket that Reset started', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  const lane = await reg.startLane('sample');
  await newCard(reg, server, lane, coffee, { kind: 'setQuantity', quantity: 1 });
  await reg.reload();
  await reg.expectLive();
  const card = reg.card(coffee);
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.delivered);
  await expectMark(reg, coffee, 'Shopper asks for 1');

  // An approved change that the register never confirms stays open, past the Reset too.
  await server.setCommitFault(lane, { kind: 'lost' });
  await reg.cardButton(card, 'Change to 1').click();
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.approved);
  await advanceLive(reg, server, UNCERTAIN_MS);
  await expect(reg.cardStatus(card)).toHaveText(/may or may not/i);
  await server.clearFaults(lane);
  await reg.checkoutButton('Reset').click();
  await expect(reg.section('Basket').getByText('The basket is empty.')).toBeVisible();
  await reg.section('Lane').getByRole('button', { name: 'Load sample', exact: true }).click();
  for (const item of SAMPLE_ITEMS) {
    await expect(reg.lineQuantity(item)).toHaveText(String(item.sampleQuantity));
  }
  await expect(reg.cardStatus(card), 'the old request is still open').toHaveText(/may or may not/i);
  await expectNoMark(reg, 'on the new basket');
});

/*
 * The fade of the corrected line
 */

/** What is behind each cell of an item's line, each colour once. */
async function rowGrounds(reg: RegisterPage, item: DemoItem): Promise<string[]> {
  const cells = await reg.basketRow(item).getByRole('cell').all();
  expect(cells.length, 'the line has cells').toBeGreaterThan(3);
  const grounds = [await groundOf(reg.basketRow(item).getByRole('rowheader'), true)];
  for (const cell of cells) grounds.push(await groundOf(cell, true));
  return [...new Set(grounds)];
}

test('[F09] the line of a verified change fades once from yellow to the white of the bill: nothing else moves, a declined request fades nothing, and neither a scan nor another window width plays it again', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  const { page } = reg;
  const lane = await reg.startLane('sample');
  const proposal: SeamProposal = { kind: 'setQuantity', quantity: 1 };

  const declined = await newCard(reg, server, lane, coffee, proposal);
  expect(await rowGrounds(reg, coffee), 'the marked line').toEqual([YELLOW]);
  await reg.cardButton(declined.card, 'Decline').click();
  await expect(reg.cardStatus(declined.card)).toHaveText(/declined/i);
  await framesDrawn(page);
  expect(await motionsOf(page), 'motion before a verified change').toEqual([]);
  expect(await rowGrounds(reg, coffee), 'the line of a declined request').toEqual([WHITE]);

  const { card } = await newCard(reg, server, lane, coffee, proposal);
  await reg.cardButton(card, 'Change to 1').click();
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.verified);
  await expect
    .poll(async () => (await motionsOf(page)).length, { message: 'the line fades' })
    .toBeGreaterThan(0);
  await expectStill(page);

  const played = await motionsOf(page);
  // The line and its outer cells each carry a part of the yellow; together they are one movement.
  expect(new Set(played.map(({ element }) => element)).size, 'once on each part').toBe(
    played.length,
  );
  const [first] = played;
  expect(first?.start, 'the browser says when it began').toEqual(expect.any(Number));
  expect(first?.duration, 'the browser says how long it takes').toEqual(expect.any(Number));
  for (const motion of played) {
    expect(motion, 'every part begins and ends with the first').toMatchObject({
      type: 'animation',
      iterations: 1,
      start: first?.start,
      duration: first?.duration,
    });
    expect(motion.line, 'only the corrected line fades').toContain(coffee.name);
  }
  expect(await rowGrounds(reg, coffee), 'the line at rest').toEqual([WHITE]);

  await reg.scanButton(tea).click();
  await expect(reg.lineQuantity(tea)).toHaveText(String(tea.sampleQuantity + 1));
  await framesDrawn(page);
  expect(await motionsOf(page), 'after a scan of another item').toEqual(played);
  for (const width of [768, 390, DESK.width]) {
    await resize(reg, { width, height: DESK.height });
    expect(await motionsOf(page), `at ${String(width)} pixels wide`).toEqual(played);
  }

  // The next verified change fades its own line, and the first line does not fade again.
  const review = await newCard(reg, server, lane, rice, { kind: 'discountReview' });
  await reg.cardButton(review.card, 'Apply').click();
  await expect(reg.cardStatus(review.card)).toHaveText(CARD_STATUS.verified);
  await expect
    .poll(async () => (await motionsOf(page)).length, { message: 'the second line fades' })
    .toBeGreaterThan(played.length);
  await expectStill(page);
  for (const { line } of (await motionsOf(page)).slice(played.length)) {
    expect(line, 'only the second line fades').toContain(rice.name);
  }

  // Last, since it plays them by hand: each began on yellow and ended on the white of the bill.
  const ends = await motionEndsOf(page);
  expect(ends.length).toBeGreaterThan(played.length);
  for (const each of ends) expect(each).toEqual({ start: YELLOW, end: WHITE });
});

test('[T16] with reduced motion asked for, the line of a verified change is white at once and nothing is animated', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister, { reducedMotion: 'reduce' });
  const lane = await reg.startLane('sample');
  const { card } = await newCard(reg, server, lane, coffee, { kind: 'setQuantity', quantity: 1 });
  expect(await rowGrounds(reg, coffee), 'the marked line').toEqual([YELLOW]);
  await reg.cardButton(card, 'Change to 1').click();
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.verified);
  await expectNoMark(reg, 'once the change is verified');
  expect(await rowGrounds(reg, coffee)).toEqual([WHITE]);
  await framesDrawn(reg.page);
  expect(await motionsOf(reg.page)).toEqual([]);
  expect(await reg.page.evaluate(() => document.getAnimations().length)).toBe(0);
});

/*
 * The change as numbers
 */

/** The accessibility tree of a card has its sentence, and no number or arrow standing by itself. */
async function expectSaidOnce(reg: RegisterPage, card: Locator, sentence: string): Promise<void> {
  await expect(reg.cardRequest(card)).toHaveText(sentence);
  const tree = await card.ariaSnapshot();
  expect(tree).toContain(sentence);
  const alone = tree
    .split('\n')
    .map((line) => line.replace(/^\s*-\s*(?:\/?[a-z]+:?\s*)?/, '').replace(/["']/g, ''))
    .filter((text) => /^[\d\s\u2190-\u21ff\u2794-\u27bf]+$/.test(text) && text.trim() !== '');
  expect(alone, 'numbers and arrows a screen reader would read by themselves').toEqual([]);
  await expect(card.getByRole('img'), 'the arrow has no role').toHaveCount(0);
}

/** The large numbers of a card are these, and no smaller than large text. */
async function expectDrawn(card: Locator, before: number, after: number): Promise<void> {
  const drawn = await drawnChange(card);
  expect(drawn.map(({ part }) => part)).toEqual([String(before), 'arrow', String(after)]);
  for (const { part, size } of drawn) {
    expect(size, `the size of ${part}`).toBeGreaterThanOrEqual(LARGE_TEXT_PX);
  }
}

test('[F09] a quantity card draws "2, arrow, 1" and a removal card its real quantity, arrow, 0, for the eye alone: a screen reader has the sentence', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  const lane = await reg.startLane('sample');

  const quantity = await newCard(reg, server, lane, coffee, { kind: 'setQuantity', quantity: 1 });
  await expectDrawn(quantity.card, 2, 1);
  await expectSaidOnce(reg, quantity.card, 'Change the quantity from 2 to 1');
  await withdraw(server, quantity.created);
  await expect(reg.cardStatus(quantity.card)).toHaveText(/withdrawn/i);

  const two = await newCard(reg, server, lane, coffee, { kind: 'remove' });
  await expectDrawn(two.card, 2, 0);
  await expectSaidOnce(reg, two.card, (await reg.cardRequest(two.card).innerText()).trim());
  await withdraw(server, two.created);
  await expect(reg.cardStatus(two.card)).toHaveText(/withdrawn/i);

  // Another quantity than the sample's, so that the number is read from the bill.
  await reg.setLineQuantity(bread, 5);
  const five = await newCard(reg, server, lane, bread, { kind: 'remove' });
  await expectDrawn(five.card, 5, 0);
  await expectSaidOnce(reg, five.card, (await reg.cardRequest(five.card).innerText()).trim());
});

test('[F09] a price review card and a discount review card draw no numbers', async ({
  openRegister,
  server,
}) => {
  const reg = await openLook(openRegister);
  const lane = await reg.startLane('sample');
  const price = await newCard(reg, server, lane, tea, { kind: 'priceReview' });
  expect(await drawnChange(price.card)).toEqual([]);
  await withdraw(server, price.created);
  await expect(reg.cardStatus(price.card)).toHaveText(/withdrawn/i);
  const discount = await newCard(reg, server, lane, rice, { kind: 'discountReview' });
  expect(await drawnChange(discount.card)).toEqual([]);
});
