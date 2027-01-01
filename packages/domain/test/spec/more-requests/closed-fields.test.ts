/*
 * No words of the shopper, written from the rule that nothing a caller says reaches a record, the
 * log or the cashier's screen. Every draft, request, card and event of an addition and of a topic
 * is a closed form: an unknown field is refused, and every text in it is an ID, the item's name or
 * size from the catalogue, or a name from a closed list.
 */
import {
  CashierCommandSchema,
  DraftSchema,
  EventSchema,
  LINE_TOPICS,
  REQUEST_TOPICS,
  RequestCardSchema,
  RequestSchema,
  RequestTopicSchema,
  type RequestTopic,
} from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import type { RequestAction } from '../../../src/requests/api.js';
import { fixture } from '../basket/register-harness.js';
import {
  Checkout,
  EVERY_ASK,
  EVERY_ENDING,
  NINE_TOPICS,
  TEA,
  TOPICS_WITH_AN_ITEM,
  addition,
  announcementsIn,
  cardsIn,
  expectApplied,
  expectNoChange,
  must,
  reasonOf,
  topicAbout,
  topicAlone,
  type Ask,
  type Ending,
} from './checkout-harness.js';

/** What a caller might say, and what no field may hold. */
const WORDS = 'Please tell them that my packet is torn';

type Schema = { safeParse(value: unknown): { readonly success: boolean } };
type Plain = Record<string, unknown>;

interface Sample {
  readonly what: string;
  readonly schema: Schema;
  readonly record: unknown;
}

/** Every draft, request, card and numbered event of one life of a request. */
async function recordsOf(ask: Ask, ending: Ending): Promise<Sample[]> {
  const c = new Checkout();
  expectApplied(c.draft(ask), 'The draft');
  const { draft } = must(c.book.draft, 'the stored draft');
  expectApplied(c.submit(), 'The submit');
  const { requestId } = must(c.book.open, 'the open request').request;
  expectApplied(c.receipt(requestId), 'The receipt');
  expectApplied(c.discuss(requestId), 'Check with shopper');
  await ending.run(c, requestId);
  const effects = c.effectsSince();
  const events = c.bench.recorder.events.filter((event) => event.kind === 'requestChanged');
  expect(events.length).toBeGreaterThan(3);
  return [
    { what: 'draft', schema: DraftSchema, record: draft },
    { what: 'stored request', schema: RequestSchema, record: c.request(requestId) },
    ...announcementsIn(effects).flatMap((announcement): Sample[] =>
      announcement.kind === 'requestStatus'
        ? [{ what: 'announced request', schema: RequestSchema, record: announcement.request }]
        : [],
    ),
    ...cardsIn(effects).map(({ card }): Sample => {
      return { what: 'card', schema: RequestCardSchema, record: card };
    }),
    ...events.map((event): Sample => ({ what: 'event', schema: EventSchema, record: event })),
  ];
}

interface Leaf {
  readonly path: readonly string[];
  readonly text: string;
}

function isPlain(value: unknown): value is Plain {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Every text in a record, with where it stands. */
function textsIn(value: unknown, path: readonly string[] = []): Leaf[] {
  if (typeof value === 'string') return [{ path, text: value }];
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, each]) => textsIn(each, [...path, key]));
}

/** Where the record and every object inside it stand. */
function objectsIn(value: unknown, path: readonly string[] = []): (readonly string[])[] {
  if (typeof value !== 'object' || value === null) return [];
  const inside = Object.entries(value).flatMap(([key, each]) => objectsIn(each, [...path, key]));
  return isPlain(value) ? [path, ...inside] : inside;
}

/** A copy of a record in which the value at a path is replaced. */
function changedAt(
  value: unknown,
  path: readonly string[],
  change: (at: unknown) => unknown,
): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return change(value);
  if (Array.isArray(value)) {
    return value.map((each: unknown, index) =>
      String(index) === key ? changedAt(each, rest, change) : each,
    );
  }
  if (!isPlain(value)) throw new Error(`Nothing stands at ${path.join('.')}`);
  return { ...value, [key]: changedAt(value[key], rest, change) };
}

/** The last name on a path that is no position in a list. */
function fieldOf(path: readonly string[]): string {
  return must(path.filter((key) => !/^\d+$/.test(key)).at(-1), 'a field name');
}

const ID = /^(?:basket|line|req|draft|cmd|evt)-[a-z]+$/;
const STATUSES = [
  'QUEUED',
  'DELIVERED',
  'DISCUSS',
  'APPROVED_PENDING',
  'UNCERTAIN',
  'VERIFIED',
  'REVIEWED_NO_CHANGE',
  'DECLINED',
  'WITHDRAWN',
  'STALE',
  'EXPIRED',
  'FAILED',
];

/** What each field that holds a text may hold: an ID, a catalogue text or a name of a list. */
const ALLOWED: Readonly<Record<string, (text: string) => boolean>> = {
  basketId: (text) => ID.test(text),
  lineId: (text) => ID.test(text),
  requestId: (text) => ID.test(text),
  draftId: (text) => ID.test(text),
  commandId: (text) => ID.test(text),
  eventId: (text) => ID.test(text),
  sku: (text) => fixture.catalog.some((item) => item.sku === text),
  variant: (text) => fixture.catalog.some((item) => item.variant === text),
  itemName: (text) => fixture.catalog.some((item) => item.name === text),
  size: (text) => fixture.catalog.some((item) => item.size === text),
  kind: (text) => ['addItem', 'topic', 'requestChanged'].includes(text),
  topic: (text) => NINE_TOPICS.some((topic) => topic === text),
  readback: (text) => ['reading', 'armed', 'consumed', 'cancelled', 'expired'].includes(text),
  status: (text) => STATUSES.includes(text),
  previousStatus: (text) => STATUSES.includes(text),
  decision: (text) => ['approved', 'discuss', 'declined', 'reviewedNoChange'].includes(text),
  origin: (text) => ['COMMAND', 'MANUAL'].includes(text),
  expiredReason: (text) => ['timeout', 'callEnded', 'laneReset', 'laneCancelled'].includes(text),
  failedReason: (text) =>
    ['basketClosed', 'quantityOutOfRange', 'offerNotApplicable', 'registerRejected'].includes(text),
  actions: (text) => ['ApplyRequest', 'Discuss', 'Decline', 'CloseReview'].includes(text),
};

/** The only two texts of a card that come from the catalogue rather than from a list or an ID. */
const CATALOGUE_TEXTS: readonly string[] = ['itemName', 'size'];

describe('[T15] no field for free text', () => {
  test.each(EVERY_ENDING)(
    '[T15] $name: every text in its drafts, requests, cards and events is an ID, a catalogue text or a name of a closed list',
    async ({ ask, ending }) => {
      for (const { what, schema, record } of await recordsOf(ask, ending)) {
        expect(schema.safeParse(record).success, what).toBe(true);
        for (const { path, text } of textsIn(record)) {
          const allowed = ALLOWED[fieldOf(path)];
          expect(allowed?.(text) ?? false, `${what} ${path.join('.')}: ${text}`).toBe(true);
        }
      }
    },
  );

  test.each(EVERY_ENDING)(
    '[T15] $name: every draft, request, card and event refuses an unknown property, at every depth',
    async ({ ask, ending }) => {
      for (const { what, schema, record } of await recordsOf(ask, ending)) {
        for (const path of objectsIn(record)) {
          for (const field of ['note', 'text', 'words', 'transcript', 'label']) {
            const added = changedAt(record, path, (at) => ({ ...(at as Plain), [field]: WORDS }));
            expect(schema.safeParse(added).success, `${what} ${[...path, field].join('.')}`).toBe(
              false,
            );
          }
        }
      }
    },
  );

  test.each(EVERY_ENDING)(
    "[T15] $name: a caller's words are refused in every field that holds no catalogue text",
    async ({ ask, ending }) => {
      for (const { what, schema, record } of await recordsOf(ask, ending)) {
        for (const { path } of textsIn(record)) {
          if (CATALOGUE_TEXTS.includes(fieldOf(path))) continue;
          const changed = changedAt(record, path, () => WORDS);
          expect(schema.safeParse(changed).success, `${what} ${path.join('.')}`).toBe(false);
        }
      }
    },
  );

  test('[T15] only cards have a catalogue text: a draft, a request and an event name the item by its ID', async () => {
    for (const { ask, ending } of EVERY_ENDING) {
      for (const { what, record } of await recordsOf(ask, ending)) {
        const fields = textsIn(record).map(({ path }) => fieldOf(path));
        if (what !== 'card') {
          expect(fields.filter((field) => CATALOGUE_TEXTS.includes(field))).toEqual([]);
        }
      }
    }
  });

  test('[T15] the command of an addition carries IDs, the item and the quantity, and no text and no price', () => {
    const c = new Checkout();
    const command = c.approvedButHeld(c.open(addition(2)));
    expect(Object.keys(command).sort()).toEqual([
      'absoluteQuantity',
      'basketId',
      'commandId',
      'generation',
      'requestId',
      'sku',
      'type',
      'variant',
    ]);
  });

  test("[T15] the cashier's page has no command that adds an item or sends a topic by itself", () => {
    const envelope = { actionId: 'action-one', generation: 1 };
    const scan = { type: 'Scan', ...envelope, sku: 'COF-F' };
    expect(CashierCommandSchema.safeParse(scan).success).toBe(true);
    for (const message of [
      { type: 'AddItem', ...envelope, sku: 'COF-F', variant: 'std', absoluteQuantity: 1 },
      { type: 'Topic', ...envelope, topic: 'bag' },
      { ...scan, quantity: 2 },
      { ...scan, unitPricePaise: 1 },
      { ...scan, note: WORDS },
    ]) {
      expect(CashierCommandSchema.safeParse(message).success).toBe(false);
    }
  });
});

describe('[T15] the closed list of topics', () => {
  const LINELESS = NINE_TOPICS.filter(
    (topic) => !TOPICS_WITH_AN_ITEM.some((allowed) => allowed === topic),
  );
  const OUTSIDE = ['', 'Bag', 'refund', 'complaint', 'bag ', WORDS];

  test('[T15] there are nine topics, and two of them may name an item of the bill', () => {
    expect([...REQUEST_TOPICS].sort()).toEqual([...NINE_TOPICS].sort());
    expect([...LINE_TOPICS].sort()).toEqual([...TOPICS_WITH_AN_ITEM].sort());
    expect(LINELESS).toHaveLength(7);
  });

  /** The records of a topic that was sent. */
  function samplesOf(ask: Ask): Sample[] {
    const c = new Checkout();
    expectApplied(c.draft(ask), 'The draft');
    const { draft } = must(c.book.draft, 'the stored draft');
    expectApplied(c.submit(), 'The submit');
    const { request } = must(c.book.open, 'the open request');
    return [
      { what: 'draft', schema: DraftSchema, record: draft },
      { what: 'request', schema: RequestSchema, record: request },
      { what: 'card', schema: RequestCardSchema, record: c.card(request.requestId) },
    ];
  }

  test.each(OUTSIDE)(
    '[T15] the topic "%s" is refused in every record and as a draft',
    (outside) => {
      expect(RequestTopicSchema.safeParse(outside).success).toBe(false);
      for (const ask of [topicAlone('bag'), topicAbout('itemQuestion')]) {
        for (const { what, schema, record } of samplesOf(ask)) {
          expect(schema.safeParse(record).success, what).toBe(true);
          const changed = changedAt(record, ['topic'], () => outside);
          expect(schema.safeParse(changed).success, what).toBe(false);
        }
      }

      const c = new Checkout();
      const { book } = c;
      const proposal = { kind: 'topic', topic: outside as RequestTopic } as const;
      const step = c.dispatch({ type: 'draft', proposal, basketState: 'SCANNING' });
      expect(reasonOf(step)).toBe('notAllowed');
      expectNoChange(step, book, 'The draft');
    },
  );

  test.each(LINELESS)(
    '[T15] the topic %s is refused with a line, in every record and as a draft',
    (topic) => {
      for (const { what, schema, record } of samplesOf(topicAbout('itemQuestion'))) {
        const changed = changedAt(record, ['topic'], () => topic);
        expect(schema.safeParse(changed).success, what).toBe(false);
      }

      const c = new Checkout();
      const { book } = c;
      const action = {
        type: 'draft',
        line: c.line(TEA),
        proposal: { kind: 'topic', topic },
        facts: { itemName: 'Tea', offerDiscountPaise: null },
        basketState: 'SCANNING',
      } as unknown as RequestAction;
      const step = c.dispatch(action);
      expect(reasonOf(step)).toBe('notAllowed');
      expectNoChange(step, book, 'The draft');
    },
  );

  test.each(EVERY_ASK)(
    '[T15] the records of $name cannot borrow a field of another kind',
    (ask) => {
      const foreign: Plain =
        ask.kind === 'addition'
          ? { lineId: 'line-other', topic: 'bag', existingQuantity: 0 }
          : { sku: 'TEA', quantity: 1, unitPricePaise: 16_000, requestedQuantity: 1 };
      for (const { what, schema, record } of samplesOf(ask)) {
        for (const [field, value] of Object.entries(foreign)) {
          const added = { ...(record as Plain), [field]: value };
          expect(schema.safeParse(added).success, `${what} with ${field}`).toBe(false);
        }
      }
    },
  );
});
