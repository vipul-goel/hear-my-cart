import {
  BASKET_MODES,
  BASKET_STATES,
  CARD_ACTIONS,
  COMMAND_REJECT_REASONS,
  EXPIRED_REASONS,
  FAILED_REASONS,
  LANE_PAIRING_STATUSES,
  LINE_TOPICS,
  PAIRING_VOID_REASONS,
  REGISTER_EVENTS_PATH,
  REQUEST_KINDS,
  REQUEST_STATUSES,
  REQUEST_TOPICS,
  SERVER_EVENT_TYPES,
  SOURCE_HEALTH_VALUES,
  ServerEventSchema,
  VERIFIED_ORIGINS,
  isAddition,
} from '@hear-my-cart/contracts';
import { describe, expect, it, onTestFinished } from 'vitest';
import WebSocket from 'ws';

import {
  TEST_SEAM_REQUESTS_PATH,
  testSeamUrl,
} from '../../../apps/server/src/dev/inject/routes.js';
import { CATALOG } from '../../e2e/register/demo-data.js';
import { APPLIED, ITEMS, openWorld, type Cashier, type World } from './helpers/index.js';
import {
  BOTH_KINDS,
  ONE_MORE_ITEM,
  laneWithSample,
  send,
  topicAbout,
  topicAlone,
} from './more-requests-support.js';

/*
 * What the register connection carries of an item to be added and of a topic, and what the route that
 * creates requests in development refuses (docs/TEST_PLAN.md, T15). Nothing that a caller said has a
 * place in any message: every text in one is an ID, a name of the store's catalogue, or a word of a
 * closed list.
 */

/** Every word of a closed list that a message to the register may hold. */
const CLOSED_WORDS: ReadonlySet<string> = new Set([
  ...SERVER_EVENT_TYPES,
  ...BASKET_MODES,
  ...BASKET_STATES,
  ...SOURCE_HEALTH_VALUES,
  ...LANE_PAIRING_STATUSES,
  ...PAIRING_VOID_REASONS,
  ...REQUEST_KINDS,
  ...REQUEST_STATUSES,
  ...REQUEST_TOPICS,
  ...CARD_ACTIONS,
  ...VERIFIED_ORIGINS,
  ...EXPIRED_REASONS,
  ...FAILED_REASONS,
  ...COMMAND_REJECT_REASONS,
  // The outcome of a command.
  'applied',
  'rejected',
  'unknown',
]);

/** Every name, size and item number of the store, from its fixture. */
const STORE_WORDS: ReadonlySet<string> = new Set(
  CATALOG.flatMap(({ sku, variant, name, size }) => [sku, variant, name, size]),
);

/** The properties that hold an ID, whose text is then an ID and no sentence. */
const ID_KEYS: ReadonlySet<string> = new Set([
  'id',
  'basketId',
  'lineId',
  'requestId',
  'actionId',
  'offerId',
]);
const ID = /^[A-Za-z0-9_-]{1,64}$/;

interface Text {
  readonly key: string;
  readonly text: string;
}

/** Every text in a message, with the property it stands under. */
function textsIn(value: unknown, key = ''): Text[] {
  if (typeof value === 'string') return [{ key, text: value }];
  if (Array.isArray(value)) return value.flatMap((entry) => textsIn(entry, key));
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([name, entry]) => textsIn(entry, name));
}

/** The texts of a message that are none of the three. */
function foreignTexts(message: unknown, lane: string): Text[] {
  return textsIn(message).filter(({ key, text }) => {
    if (ID_KEYS.has(key)) return !ID.test(text);
    if (key === 'lane') return text !== lane;
    return !CLOSED_WORDS.has(text) && !STORE_WORDS.has(text);
  });
}

/** One more connection of the cashier's session, which keeps each message exactly as it was sent. */
async function rawConnection(world: World, cashier: Cashier): Promise<readonly string[]> {
  const messages: string[] = [];
  const url = `${world.registerOrigin.replace(/^http/, 'ws')}${REGISTER_EVENTS_PATH}`;
  const socket = new WebSocket(url, {
    origin: world.registerOrigin,
    headers: { cookie: cashier.cookie },
  });
  onTestFinished(() => {
    socket.terminate();
  });
  socket.on('message', (data: Buffer) => messages.push(data.toString('utf8')));
  await world.waitFor(() => messages.length > 0, 'the first message of one more connection');
  return messages;
}

/** Waits until this connection has been told of the end of the request, and reads its messages. */
async function messagesUntil(
  world: World,
  messages: readonly string[],
  requestId: string,
  status: string,
): Promise<unknown[]> {
  const read = (): unknown[] => messages.map((message): unknown => JSON.parse(message));
  const told = (): boolean =>
    messages.some((text) => text.includes(requestId) && text.includes(`"${status}"`));
  await world.waitFor(told, `${status} on one more connection`);
  return read();
}

describe('[T15] the messages of the register connection', () => {
  it.each(BOTH_KINDS)(
    '[T15] $named, over its whole life and after a reconnect: every message is of the protocol as it was sent, and holds no text but IDs, the store’s names and sizes, and words of closed lists',
    async (asked) => {
      const world = await openWorld();
      const cashier = await laneWithSample(world);
      const first = await rawConnection(world, cashier);
      const { requestId } = await send(world, cashier, asked);
      expect(await cashier.discuss()).toEqual(APPLIED);
      // A register that connects now gets the bill and the open card.
      const second = await rawConnection(world, cashier);
      const adds = isAddition(cashier.card());
      expect(await (adds ? cashier.approve() : cashier.closeReview())).toEqual(APPLIED);
      const end = adds ? 'VERIFIED' : 'REVIEWED_NO_CHANGE';

      for (const connection of [first, second]) {
        const messages = await messagesUntil(world, connection, requestId, end);
        const types = new Set(messages.map((message) => ServerEventSchema.parse(message).type));
        expect([...types]).toEqual(expect.arrayContaining(['Snapshot', 'Card', 'CardUpdate']));
        for (const message of messages) {
          expect(ServerEventSchema.parse(message), 'nothing was left out').toEqual(message);
          expect(foreignTexts(message, cashier.lane)).toEqual([]);
        }
      }
      expect(cashier.tabs().flatMap((tab) => tab.violations())).toEqual([]);
    },
  );

  it.each([
    ['rejected', 'FAILED'],
    ['expired', 'EXPIRED'],
    ['declined', 'DECLINED'],
  ] as const)(
    '[T15] an item to be added that is %s: the same of its last message',
    async (how, status) => {
      const world = await openWorld();
      const cashier = await laneWithSample(world);
      const raw = await rawConnection(world, cashier);
      const { requestId } = await send(world, cashier, ONE_MORE_ITEM);
      if (how === 'rejected') {
        world.setCommitFault(cashier, { kind: 'reject', rejection: 'unknownItem' });
        expect(await cashier.approve()).toEqual(APPLIED);
      } else if (how === 'expired') {
        await world.pass(120_000);
      } else {
        expect(await cashier.decline()).toEqual(APPLIED);
      }
      for (const message of await messagesUntil(world, raw, requestId, status)) {
        expect(ServerEventSchema.parse(message)).toEqual(message);
        expect(foreignTexts(message, cashier.lane)).toEqual([]);
      }
    },
  );

  it('[T15] the two checks above fail when they should: a card with one more property is not of the protocol, and a sentence in the place of a name is found', async () => {
    const world = await openWorld();
    const cashier = await laneWithSample(world);
    for (const asked of [ONE_MORE_ITEM, topicAbout('itemQuestion', ITEMS.tea), topicAlone('bag')]) {
      const card = await send(world, cashier, asked);
      const message = { type: 'Card', card };
      expect(ServerEventSchema.safeParse(message).success).toBe(true);
      const withNote = { type: 'Card', card: { ...card, note: 'is this fresh' } };
      expect(ServerEventSchema.safeParse(withNote).success).toBe(false);
      expect(foreignTexts(message, cashier.lane)).toEqual([]);
      expect(foreignTexts(withNote, cashier.lane)).toEqual([
        { key: 'note', text: 'is this fresh' },
      ]);
      expect(await cashier.decline()).toEqual(APPLIED);
    }
  });
});

/** Asks the development route for a request on the cashier's lane. */
function askRoute(world: World, cashier: Cashier, body: unknown): Promise<Response> {
  return fetch(`${world.origin}${testSeamUrl(TEST_SEAM_REQUESTS_PATH, cashier.lane)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const NEVER_ABOUT_A_LINE = REQUEST_TOPICS.filter(
  (topic) => !(LINE_TOPICS as readonly string[]).includes(topic),
);
const SAID = 'is this one fresh';
const ADD = { kind: 'addItem', quantity: 1 };
const COFFEE = { sku: 'COF-F' };
const TEA = { sku: 'TEA' };

/** What the route must refuse. A body made from the line of the tea is given its ID. */
const REFUSED: readonly (readonly [what: string, body: (teaLine: string) => unknown])[] = [
  ['a topic with a note', () => ({ proposal: { kind: 'topic', topic: 'bag', note: SAID } })],
  [
    'a topic with a note beside it',
    () => ({ proposal: { kind: 'topic', topic: 'bag' }, note: SAID }),
  ],
  [
    'a topic about the tea with a note',
    () => ({ ...TEA, proposal: { kind: 'topic', topic: 'itemQuestion', note: SAID } }),
  ],
  ['an addition with a note', () => ({ ...COFFEE, proposal: { ...ADD, note: SAID } })],
  ['an addition with a note beside it', () => ({ ...COFFEE, proposal: ADD, note: SAID })],
  ['an addition with a price', () => ({ ...COFFEE, proposal: { ...ADD, unitPricePaise: 1 } })],
  ['a topic outside the closed list', () => ({ proposal: { kind: 'topic', topic: SAID } })],
  [
    'a topic about the tea outside the list',
    () => ({ ...TEA, proposal: { kind: 'topic', topic: SAID } }),
  ],
  ['a topic with no name', () => ({ proposal: { kind: 'topic' } })],
  ['a topic with a quantity', () => ({ proposal: { kind: 'topic', topic: 'bag', quantity: 1 } })],
  ...NEVER_ABOUT_A_LINE.flatMap((topic) => [
    [
      `${topic} together with an item`,
      () => ({ ...TEA, proposal: { kind: 'topic', topic } }),
    ] as const,
    [
      `${topic} together with a line`,
      (lineId: string) => ({ lineId, proposal: { kind: 'topic', topic } }),
    ] as const,
  ]),
  ['an addition bound to a line', (lineId) => ({ lineId, proposal: ADD })],
  ['an addition that names no item', () => ({ proposal: ADD })],
  ...[0, 100, -1, 1.5, '1', null].map(
    (quantity) =>
      [
        `an addition of ${JSON.stringify(quantity)}`,
        () => ({ ...COFFEE, proposal: { kind: 'addItem', quantity } }),
      ] as const,
  ),
];

describe('[T15] the development route for requests', () => {
  it('[T15] a body with an unknown property, a topic outside the closed list, one of the seven topics together with a line, or a quantity outside 1 to 99 is refused, echoes nothing and creates nothing', async () => {
    // The route is part of the real application.
    const world = await openWorld({ app: 'failClosed' });
    const cashier = await laneWithSample(world);
    const teaLine = cashier.line(ITEMS.tea).lineId;
    const bill = cashier.bill();
    expect(NEVER_ABOUT_A_LINE).toHaveLength(7);
    for (const [what, body] of REFUSED) {
      const answer = await askRoute(world, cashier, body(teaLine));
      expect(answer.status, what).toBe(400);
      expect(await answer.text(), what).not.toContain(SAID);
      expect(world.services.requests.openCards(cashier.lane), what).toEqual([]);
    }
    await world.settle();
    expect(cashier.framesOf('Card')).toEqual([]);
    expect(cashier.bill()).toEqual(bill);
    expect(world.capture.lines.filter((line) => line.includes(SAID))).toEqual([]);
  });

  it.each([
    ['an addition', { ...COFFEE, proposal: ADD }, { kind: 'addItem', itemName: 'Filter coffee' }],
    [
      'a topic about the tea',
      { ...TEA, proposal: { kind: 'topic', topic: 'itemQuestion' } },
      { kind: 'topic', topic: 'itemQuestion', itemName: 'Tea' },
    ],
    [
      'a topic alone',
      { proposal: { kind: 'topic', topic: 'bag' } },
      { kind: 'topic', topic: 'bag' },
    ],
  ])(
    '[T15] %s with nothing more than it takes is created, so the refusals above are of the body',
    async (_what, body, card) => {
      const world = await openWorld({ app: 'failClosed' });
      const cashier = await laneWithSample(world);
      expect((await askRoute(world, cashier, body)).status).toBe(201);
      await world.settle();
      expect(cashier.cards()).toHaveLength(1);
      expect(cashier.card()).toMatchObject({ ...card, status: 'DELIVERED' });
    },
  );
});
