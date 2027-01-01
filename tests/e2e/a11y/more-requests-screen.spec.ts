import { REQUEST_TOPICS, type LaneLabel } from '@hear-my-cart/contracts';
import type { Locator } from '@playwright/test';

import {
  ITEMS,
  expect,
  test,
  type DemoItem,
  type RegisterPage,
  type ServerSide,
} from '../register/fixtures.js';
import {
  LARGE_TEXT_PX,
  drawnChange,
  drawnRow,
  measured,
  resize,
  wordsOf,
  type Size,
} from './look-support.js';
import {
  CHECKOUT,
  DESKS,
  SMALLEST_DESK,
  STATUS,
  TOPIC_MARKS,
  addition,
  askFor,
  bySize,
  controlOf,
  expectCardWords,
  expectControls,
  lineTopic,
  openLane,
  toTop,
  topic,
  type Asked,
} from './more-requests-support.js';
import { withdraw } from './support.js';

/*
 * How a request to add an item and a topic for the cashier look on the register (docs/TEST_PLAN.md
 * T16, docs/FEATURES.md sections 7.1 and 7.2): the words of their cards, every control in view
 * without scrolling in the windows of a cashier's desk, nothing cut off, and the words on the bill
 * line that a topic is about.
 */

test.describe.configure({ mode: 'parallel' });

const { bread, coffee, filterCoffee, rice, tea } = ITEMS;

/** The cards that are measured at every size: the last one is the shortest. */
const CARDS: readonly Asked[] = [
  addition(2),
  lineTopic('itemQuestion', tea),
  lineTopic('itemReplacement', coffee),
  topic('itemNotInStore'),
  topic('talk'),
  topic('packingHelp'),
  topic('bag'),
];

/** Which controls of the card, and of Checkout, are not wholly in the window. Nothing is scrolled. */
async function outOfView(
  reg: RegisterPage,
  card: Locator,
  { controls }: Asked,
  { width, height }: Size,
): Promise<string[]> {
  const targets: (readonly [string, Locator])[] = [
    ...controls.map((control) => [control.label, controlOf(card, control)] as const),
    ...CHECKOUT.map((name) => [name, reg.checkoutButton(name)] as const),
  ];
  const out: string[] = [];
  for (const [name, target] of targets) {
    const box = await target.boundingBox();
    if (box === null) {
      out.push(`${name} is not drawn`);
      continue;
    }
    const right = box.x + box.width;
    const bottom = box.y + box.height;
    if (box.x < -0.5 || box.y < -0.5 || right > width + 0.5 || bottom > height + 0.5) {
      out.push(
        `${name} reaches from ${box.x.toFixed(1)}, ${box.y.toFixed(1)} ` +
          `to ${right.toFixed(1)}, ${bottom.toFixed(1)}`,
      );
    }
  }
  return out;
}

/** The open card is whole at this size: its controls in view, and no text cut off or covered. */
async function expectWhole(
  reg: RegisterPage,
  card: Locator,
  asked: Asked,
  size: Size,
  state: string,
): Promise<void> {
  const at = `${asked.what}, ${state}, at ${bySize(size)}`;
  await resize(reg, size);
  await toTop(reg);
  expect.soft(await outOfView(reg, card, asked, size), `out of the window: ${at}`).toEqual([]);
  const { items, ...layout } = await measured(reg.page);
  expect(items, 'controls and texts looked at').toBeGreaterThan(50);
  expect
    .soft(layout, `the layout: ${at}`)
    .toEqual({ sideways: 0, clipped: [], outside: [], overlapping: [] });
  const { all, broken } = await wordsOf(card);
  expect(all.length, 'words on the card').toBeGreaterThan(5);
  expect.soft(broken, `words broken over two lines: ${at}`).toEqual([]);
  if (asked.drawn.length > 0) {
    const { height, line, past } = await drawnRow(card);
    expect.soft(height, `the large numbers stand in one row: ${at}`).toBeLessThan(1.5 * line);
    expect.soft(past, `the large numbers stay on the card: ${at}`).toBeLessThanOrEqual(0);
  }
}

/** The large numbers are the ones of the request, as large text, or there are none. */
async function expectNumbers(card: Locator, asked: Asked): Promise<void> {
  const drawn = await drawnChange(card);
  expect(
    drawn.map(({ part }) => part),
    'the large numbers',
  ).toEqual(asked.drawn);
  for (const { part, size } of drawn) {
    expect(size, `the size of ${part}`).toBeGreaterThanOrEqual(LARGE_TEXT_PX);
  }
}

for (const asked of CARDS) {
  test(`[T16] the card of ${asked.what} has its words, and at ${DESKS.map(bySize).join(', ')} every control is in the window without scrolling and no text is cut off or covered, before and after Check with shopper`, async ({
    openRegister,
    server,
  }, testInfo) => {
    const { reg, lane } = await openLane(openRegister, server);
    const { card } = await askFor(reg, server, lane, asked);
    for (const size of DESKS) {
      await expectWhole(reg, card, asked, size, 'a new card');
      await expectCardWords(reg, card, asked, STATUS.delivered);
      await expectNumbers(card, asked);
      await expectControls(card, 'on');
      // A picture of the whole window, for a person to look at, is kept with the test's output.
      const path = testInfo.outputPath(`${asked.shot}-${bySize(size)}.png`);
      await reg.page.screenshot({ path });
    }
    await controlOf(card, asked.controls[1]).click();
    await expect(reg.cardStatus(card)).toHaveText(STATUS.checking);
    for (const size of DESKS) {
      await expectWhole(reg, card, asked, size, 'being checked');
      await expectCardWords(reg, card, asked, STATUS.checking);
      await expectControls(card, 'on');
    }
  });
}

for (const asked of [addition(99), addition(2), lineTopic('itemReplacement', coffee)]) {
  test(`[T16] after five earlier requests the card of ${asked.what} still has every control in the window without scrolling at ${DESKS.map(bySize).join(', ')}`, async ({
    openRegister,
    server,
  }) => {
    const { reg, lane } = await openLane(openRegister, server);
    for (const earlier of [topic('talk'), topic('bag'), addition(3), topic('wait'), topic('bag')]) {
      const { created, card } = await askFor(reg, server, lane, earlier);
      await withdraw(server, created);
      await expect(reg.cardStatus(card)).toHaveText(STATUS.withdrawn);
    }
    const { card } = await askFor(reg, server, lane, asked);
    await expect(reg.earlierRequests()).toHaveCount(5);
    for (const size of DESKS) await expectWhole(reg, card, asked, size, 'after five others');
    await expectNumbers(card, asked);
  });
}

test('[T16] each of the nine topics alone has its own title and its three controls, and its card shows no price, no number and no item, and marks no line of the bill', async ({
  openRegister,
  server,
}) => {
  const { reg, lane } = await openLane(openRegister, server);
  for (const name of REQUEST_TOPICS) {
    const asked = topic(name);
    const { created, card } = await askFor(reg, server, lane, asked);
    await expectCardWords(reg, card, asked, STATUS.delivered);
    await expectNumbers(card, asked);
    expect(await card.innerText(), asked.title).not.toMatch(/[\d₹]/);
    await expect(reg.section('Basket').getByText(/Shopper (?:asks|has)/)).toHaveCount(0);
    await withdraw(server, created);
    await expect(reg.cardStatus(card)).toHaveText(STATUS.withdrawn);
  }
});

test('[T16] an open addition marks no line of the bill', async ({ openRegister, server }) => {
  const { reg, lane } = await openLane(openRegister, server);
  await askFor(reg, server, lane, addition(2));
  await expect(reg.section('Basket').getByText(/Shopper (?:asks|has)/)).toHaveCount(0);
  await expect(reg.basketRow(filterCoffee)).toHaveCount(0);
});

/*
 * The words on the bill line
 */

/**
 * The line of `item`, and no other, has the words of a mark: once for the eye, under the item's
 * name, and once for a screen reader, in the row. The name of the line stays the item's alone.
 */
async function expectMark(reg: RegisterPage, item: DemoItem, words: string): Promise<Locator> {
  const row = reg.basketRow(item);
  const mark = row.getByRole('rowheader').getByText(words, { exact: true });
  await expect(mark, `the ${item.name} line`).toBeVisible();
  await expect(row.getByRole('rowheader')).toHaveAccessibleName(item.name);
  await expect(row.getByRole('cell').first()).toHaveAccessibleName(`${item.size} (${words})`);
  const cells = reg.section('Basket').getByRole('cell', { name: /Shopper (?:asks|has)/ });
  await expect(cells, 'the cells that say it to a screen reader').toHaveCount(1);
  return mark;
}

/** What is wrong with the place of a mark: past its cell or its row, or over a text of the line. */
function misplaced(mark: Locator): Promise<string[]> {
  return mark.evaluate((element) => {
    const boxes = (of: Node): DOMRect[] => {
      const range = document.createRange();
      range.selectNodeContents(of);
      return Array.from(range.getClientRects()).filter(({ width }) => width > 1);
    };
    const cell = element.closest('th, td');
    const row = element.closest('tr');
    if (cell === null || row === null) return ['the mark is in no cell of the bill'];
    const words = boxes(element);
    if (words.length === 0) return ['the mark is not drawn'];
    const found: string[] = [];
    const room = cell.getBoundingClientRect();
    const line = row.getBoundingClientRect();
    for (const box of words) {
      if (box.left < room.left - 0.5 || box.right > room.right + 0.5) {
        found.push(`past its cell: ${String(box.left)} to ${String(box.right)}`);
      }
      if (box.top < line.top - 0.5 || box.bottom > line.bottom + 0.5) {
        found.push(`past its row: ${String(box.top)} to ${String(box.bottom)}`);
      }
    }
    for (const other of Array.from(row.querySelectorAll('td, td *, input, button'))) {
      const own = ['INPUT', 'BUTTON'].includes(other.tagName);
      const taken = own ? [other.getBoundingClientRect()] : boxes(other);
      for (const box of taken) {
        const over = words.some(
          (word) =>
            Math.min(word.right, box.right) - Math.max(word.left, box.left) > 0.5 &&
            Math.min(word.bottom, box.bottom) - Math.max(word.top, box.top) > 0.5,
        );
        if (over) found.push(`over "${(other.textContent ?? '').trim()}"`);
      }
    }
    return found;
  });
}

/** The bill with every item of the store, 99 of each, and the one discount there is. */
async function fillBill(reg: RegisterPage): Promise<void> {
  await reg.scanButton(filterCoffee).click();
  await expect(reg.lineQuantity(filterCoffee)).toHaveText('1');
  for (const item of [coffee, rice, bread, tea, filterCoffee]) await reg.setLineQuantity(item, 99);
  await reg
    .section('Discounts')
    .getByRole('button', { name: new RegExp(`discount to ${rice.name}`) })
    .click();
  await expect(reg.basketRow(rice)).toContainText('₹40.00');
}

async function expectMarkFits(
  reg: RegisterPage,
  server: ServerSide,
  lane: LaneLabel,
  name: keyof typeof TOPIC_MARKS,
  item: DemoItem,
  state: string,
): Promise<void> {
  const { created, card } = await askFor(reg, server, lane, lineTopic(name, item));
  const mark = await expectMark(reg, item, TOPIC_MARKS[name]);
  await toTop(reg);
  expect.soft(await misplaced(mark), `the mark on ${item.name}, ${state}`).toEqual([]);
  const { clipped, outside, overlapping } = await measured(reg.page);
  expect
    .soft({ clipped, outside, overlapping }, `the page with the mark on ${item.name}, ${state}`)
    .toEqual({ clipped: [], outside: [], overlapping: [] });
  await withdraw(server, created);
  await expect(reg.cardStatus(card)).toHaveText(STATUS.withdrawn);
  await expect(reg.page.getByText(TOPIC_MARKS[name]), 'the mark goes').toHaveCount(0);
}

for (const name of ['itemQuestion', 'itemReplacement'] as const) {
  test(`[T16] at ${bySize(SMALLEST_DESK)} the words "${TOPIC_MARKS[name]}" fit the line they are about, whichever it is, and cover none of its numbers, with one packet and with 99 of each item`, async ({
    openRegister,
    server,
  }) => {
    const { reg, lane } = await openLane(openRegister, server);
    for (const item of [coffee, rice, bread, tea]) {
      await expectMarkFits(reg, server, lane, name, item, 'on the sample bill');
    }
    await fillBill(reg);
    for (const item of [coffee, rice, bread, tea, filterCoffee]) {
      await expectMarkFits(reg, server, lane, name, item, 'with 99 of each item');
    }
  });
}
