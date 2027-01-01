import type {
  CashierCommand,
  LaneLabel,
  LineTopic,
  RequestStatus,
  RequestTopic,
} from '@hear-my-cart/contracts';
import type { Locator } from '@playwright/test';

import {
  ITEMS,
  expect,
  rupees,
  type CreatedRequest,
  type DemoItem,
  type RegisterPage,
  type ServerSide,
} from '../register/fixtures.js';
import { CARD_STATUS } from '../staffed/words.js';
import { expectStill, framesDrawn, linkCall, openLook, type Size } from './look-support.js';

/*
 * What the tests of the two newer kinds of request share: a request to add an item of the store
 * that is not on the bill, and a topic for the cashier, which never changes the bill. The words of
 * their cards are written out here, not read from the page, so that a changed word is seen.
 */

/** The windows of a cashier's desk. */
export const DESKS: readonly Size[] = [
  { width: 1280, height: 720 },
  { width: 1440, height: 800 },
  { width: 1920, height: 1000 },
];
export const SMALLEST_DESK: Size = { width: 1280, height: 720 };

export const bySize = ({ width, height }: Size): string => `${String(width)}x${String(height)}`;

/** The pre-approval expiry (docs/FEATURES.md section 7.5). */
export const EXPIRY_MS = 120_000;

export const CHECK = 'Check with shopper';
export const DECLINE = 'Decline';
export const DONE = 'Done';
export const CHECKOUT = ['Ready for review', 'End', 'Reset'] as const;

/** How a card words its status, beside the words in `CARD_STATUS`. */
export const STATUS = Object.freeze({
  ...CARD_STATUS,
  checking: 'Checking with the shopper. The request stays open.',
  declined: 'Declined.',
  withdrawn: 'Withdrawn by the shopper.',
  done: 'Done.',
  staleAddition: 'Stale: the bill does not show the quantity that was asked for.',
  expiredAddition: 'Expired: not approved within 2 minutes.',
  expiredTopic: 'Expired: not answered within 2 minutes.',
});

/** The title of a topic's card. */
export const TOPIC_TITLES: Readonly<Record<RequestTopic, string>> = Object.freeze({
  itemQuestion: 'A question about an item',
  itemReplacement: 'A different one of an item',
  itemNotInStore: "An item that is not in the store's list",
  bag: 'A bag',
  packingHelp: 'Help with packing or carrying',
  payment: 'A question about paying',
  receipt: 'A question about the receipt',
  wait: 'Please wait a moment',
  talk: 'The shopper would like to talk to you',
});

/** What the bill says on the line that a topic is about. */
export const TOPIC_MARKS: Readonly<Record<LineTopic, string>> = Object.freeze({
  itemQuestion: 'Shopper has a question about this',
  itemReplacement: 'Shopper asks for a different one',
});

/** A control of a card: the words on it, and its whole name for a screen reader. */
export interface ControlWords {
  readonly label: string;
  readonly name: string;
}

/** A request of one of the two kinds, with the words of its card. */
export interface Asked {
  readonly kind: 'addition' | 'topic';
  /** What it is, for the names of tests. */
  readonly what: string;
  /** What its pictures are named after. */
  readonly shot: string;
  readonly title: string;
  /** The facts of the card, in order, without the status. */
  readonly facts: readonly (readonly [term: string, value: string])[];
  /** The large numbers and the arrow. */
  readonly drawn: readonly string[];
  readonly controls: readonly [ControlWords, ControlWords, ControlWords];
  /** The item that the card names. */
  readonly item: DemoItem | null;
  /** The status after 120 seconds without a decision. */
  readonly expired: string;
  readonly ask: (server: ServerSide, lane: LaneLabel) => Promise<CreatedRequest>;
}

/** A request to add `quantity` of an item that is not on the bill. */
export function addition(quantity: number, item: DemoItem = ITEMS.filterCoffee): Asked {
  const count = String(quantity);
  return {
    kind: 'addition',
    what: `a request to add ${count} of ${item.label}`,
    shot: 'addItem',
    title: item.label,
    facts: [
      ['Unit price', rupees(item.unitPricePaise)],
      ['Request', `Add ${count} to the bill`],
    ],
    drawn: ['0', 'arrow', count],
    controls: [
      { label: `Add ${count}`, name: `Add ${count} of ${item.label}` },
      { label: CHECK, name: `${CHECK} about ${item.label}` },
      { label: DECLINE, name: `${DECLINE} the request for ${item.label}` },
    ],
    item,
    expired: STATUS.expiredAddition,
    ask: (server, lane) => server.createAddition(lane, item.sku, quantity),
  };
}

function topicWords(topic: RequestTopic, item: DemoItem | null): Omit<Asked, 'ask' | 'what'> {
  const title = TOPIC_TITLES[topic];
  const named = `the request “${title}”${item === null ? '' : ` for ${item.label}`}`;
  return {
    kind: 'topic',
    shot: topic,
    title,
    facts: item === null ? [] : [['Item', item.label]],
    drawn: [],
    controls: [
      { label: DONE, name: `${DONE} with ${named}` },
      { label: CHECK, name: `${CHECK} about ${named}` },
      { label: DECLINE, name: `${DECLINE} ${named}` },
    ],
    item,
    expired: STATUS.expiredTopic,
  };
}

/** A topic about nothing on the bill. */
export function topic(name: RequestTopic): Asked {
  return {
    ...topicWords(name, null),
    what: `the topic "${TOPIC_TITLES[name]}"`,
    ask: (server, lane) => server.createTopic(lane, name),
  };
}

/** A topic about the line of an item. */
export function lineTopic(name: LineTopic, item: DemoItem): Asked {
  return {
    ...topicWords(name, item),
    what: `the topic "${TOPIC_TITLES[name]}" about ${item.label}`,
    ask: (server, lane) => server.createLineTopic(lane, { sku: item.sku }, name),
  };
}

/** One request of each shape: an addition, a topic about a line, and a topic alone. */
export const SHAPES: readonly Asked[] = [
  addition(2),
  lineTopic('itemQuestion', ITEMS.tea),
  topic('talk'),
];

/*
 * Steps
 */

/** A register at a size of the window, with the look tools, the sample bill and a linked call. */
export async function openLane(
  openRegister: Parameters<typeof openLook>[0],
  server: ServerSide,
  size: Size = SMALLEST_DESK,
): Promise<{ readonly reg: RegisterPage; readonly lane: LaneLabel }> {
  const reg = await openLook(openRegister, { viewport: size });
  const lane = await reg.startLane('sample');
  await linkCall(reg, server);
  return { reg, lane };
}

/** Makes the request, and waits until its card, the only one, waits for the cashier's decision. */
export async function askFor(
  reg: RegisterPage,
  server: ServerSide,
  lane: LaneLabel,
  asked: Asked,
): Promise<{ readonly created: CreatedRequest; readonly card: Locator }> {
  const created = await asked.ask(server, lane);
  const card = reg.card(asked.title);
  await expect(reg.cardStatus(card)).toHaveText(STATUS.delivered);
  await expect(reg.cards()).toHaveCount(1);
  return { created, card };
}

/** The control of a card with this whole name, and no other. */
export const controlOf = (card: Locator, { name }: ControlWords): Locator =>
  card.getByRole('button', { name, exact: true });

/** The terms and the values that a card gives, in order. */
export const factsOf = (card: Locator): Promise<string[][]> =>
  card
    .locator('dl > div')
    .evaluateAll((rows) =>
      rows.map((row) =>
        [row.querySelector('dt'), row.querySelector('dd')].map((each) =>
          (each?.textContent ?? '').trim(),
        ),
      ),
    );

/** The words that are drawn on each button of a card, without those for a screen reader alone. */
export const labelsOf = (card: Locator): Promise<string[]> =>
  card.getByRole('button').evaluateAll((buttons) =>
    buttons.map((button) => {
      const texts = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
      let words = '';
      for (let node = texts.nextNode(); node !== null; node = texts.nextNode()) {
        const box = node.parentElement?.getBoundingClientRect();
        if (box !== undefined && box.width > 1 && box.height > 1) words += node.textContent ?? '';
      }
      return words.trim();
    }),
  );

/** The card has these words, whatever its state: title, facts, status and the names of buttons. */
export async function expectCardWords(
  reg: RegisterPage,
  card: Locator,
  asked: Asked,
  status: string,
): Promise<void> {
  await expect(reg.cardStatus(card)).toHaveText(status);
  await expect(card.getByRole('heading', { level: 3 })).toHaveText(asked.title);
  expect(await factsOf(card), 'the facts of the card').toEqual([
    ...asked.facts.map((fact) => [...fact]),
    ['Status', status],
  ]);
  const buttons = card.getByRole('button');
  await expect(buttons).toHaveCount(asked.controls.length);
  for (const [index, { name }] of asked.controls.entries()) {
    await expect(buttons.nth(index)).toHaveAccessibleName(name);
  }
  expect(await labelsOf(card), 'the words on the buttons').toEqual(
    asked.controls.map(({ label }) => label),
  );
}

/** Every control of the card is on, or every one is off. */
export async function expectControls(card: Locator, state: 'on' | 'off'): Promise<void> {
  await expect(card.getByRole('button')).toHaveCount(3);
  await expect(card.getByRole('button', { disabled: state === 'off' })).toHaveCount(3);
}

export async function expectRequest(
  server: ServerSide,
  created: CreatedRequest,
  status: RequestStatus,
): Promise<void> {
  await expect
    .poll(() => server.request(created).status, { message: `the request is ${status}` })
    .toBe(status);
}

/** What the page shows of the bill: each line as its words, the total and the basket's state. */
export async function shownBill(reg: RegisterPage): Promise<Readonly<Record<string, unknown>>> {
  return {
    lines: await reg
      .section('Basket')
      .getByRole('rowheader')
      .evaluateAll((headers) =>
        headers.map((header) => {
          const row = header.closest('tr');
          const quantity = row?.querySelector('.line-quantity')?.textContent ?? 'none';
          const amounts = (row?.textContent ?? '').match(/₹[\d,.]+/g) ?? [];
          return { item: header.firstChild?.textContent ?? '', quantity, amounts };
        }),
      ),
    total: await reg.runningTotal().innerText(),
    state: await reg.basketState().innerText(),
  };
}

/** The types of the commands that the page sent from `since` on, but heartbeats and receipts. */
export const sentSince = (reg: RegisterPage, since: number): CashierCommand['type'][] =>
  reg.frames
    .commands(since)
    .map(({ type }) => type)
    .filter((type) => type !== 'Heartbeat' && type !== 'CardRendered');

/** The page at rest and at its top. */
export async function toTop(reg: RegisterPage): Promise<void> {
  await framesDrawn(reg.page);
  await expectStill(reg.page);
  await reg.page.evaluate(() => {
    window.scrollTo(0, 0);
  });
  expect(await reg.page.evaluate(() => window.scrollY), 'the page is at its top').toBe(0);
}

/** On how many lines the words of an element are drawn. */
export const linesOf = (target: Locator): Promise<number> =>
  target.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return new Set(Array.from(range.getClientRects(), ({ top }) => Math.round(top))).size;
  });
