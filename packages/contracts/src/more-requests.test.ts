/**
 * The two kinds of request that are not bound to a change of one line: an addition of an item of
 * the store, and a topic for the cashier. Every member of the draft, request and card unions is
 * accepted as it should be and refused in each combination that must not exist.
 */
import { describe, expect, expectTypeOf, it } from 'vitest';
import { LINE_CHANGE_CAUSES, LineChangedPayloadSchema } from './events.js';
import type { LineId } from './ids.js';
import {
  AddItemDraftSchema,
  AddItemRequestSchema,
  AddQuantitySchema,
  DraftSchema,
  LINE_REQUEST_KINDS,
  LINE_TOPICS,
  LineDraftSchema,
  LineRequestSchema,
  LineTopicDraftSchema,
  LineTopicRequestSchema,
  PlainTopicDraftSchema,
  PlainTopicRequestSchema,
  REQUEST_KINDS,
  REQUEST_STATUSES,
  REQUEST_TOPICS,
  RequestObservedItemSchema,
  RequestSchema,
  TOPIC_REQUEST_STATUSES,
  isAddition,
  isLineBound,
  isLineChange,
  isLineRequestKind,
  isLineTopic,
  isPlainTopic,
  isTopic,
  isTopicRequestStatus,
  type AddItemRequest,
  type Draft,
  type LineRequest,
  type LineTopicRequest,
  type PlainTopicRequest,
  type Request,
} from './records.js';
import {
  AddItemCardSchema,
  CARD_ACTIONS,
  CashierCommandSchema,
  LineRequestCardSchema,
  LineTopicCardSchema,
  PlainTopicCardSchema,
  RequestCardSchema,
  type RequestCard,
} from './register.js';

const T0 = 1_700_000_000_000;

/** The seven topics that never name a line of the bill. */
const TOPICS_WITHOUT_A_LINE = REQUEST_TOPICS.filter(
  (topic) => !LINE_TOPICS.some((lineTopic) => lineTopic === topic),
);

type Fields = Record<string, unknown>;

/** `value` without the named properties. */
function without(value: Fields, ...keys: string[]): Fields {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
}

type Parser = {
  safeParse: (value: unknown) => {
    success: boolean;
    error?: { issues: { path: PropertyKey[]; code: string; message: string }[] };
  };
};

/** The issues a rejected value raises, as dotted paths with their messages. */
function issuesOf(schema: Parser, value: unknown): { path: string; message: string }[] {
  return (schema.safeParse(value).error?.issues ?? []).map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
  }));
}

function accepts(schema: Parser, value: unknown): boolean {
  return schema.safeParse(value).success;
}

/*
 * Drafts
 */

const lineDraft = (overrides: Fields = {}): Fields => ({
  draftId: 'draft1',
  lineId: 'line-coffee',
  lineVersion: 3,
  kind: 'setQuantity',
  proposedQuantity: 1,
  expiresAt: T0 + 45_000,
  readback: 'reading',
  ...overrides,
});

const addItemDraft = (overrides: Fields = {}): Fields => ({
  draftId: 'draft1',
  kind: 'addItem',
  sku: 'COF-F',
  variant: 'std',
  quantity: 2,
  expiresAt: T0 + 45_000,
  readback: 'reading',
  ...overrides,
});

const lineTopicDraft = (overrides: Fields = {}): Fields => ({
  draftId: 'draft1',
  lineId: 'line-tea',
  lineVersion: 1,
  kind: 'topic',
  topic: 'itemQuestion',
  expiresAt: T0 + 45_000,
  readback: 'reading',
  ...overrides,
});

const plainTopicDraft = (overrides: Fields = {}): Fields => ({
  draftId: 'draft1',
  kind: 'topic',
  topic: 'bag',
  expiresAt: T0 + 45_000,
  readback: 'reading',
  ...overrides,
});

/*
 * Requests
 */

const open = { queuedAt: T0, approvedAt: null, closedAt: null, updatedAt: T0 };
const approved = { queuedAt: T0, approvedAt: T0 + 1000, closedAt: null, updatedAt: T0 + 1000 };
const closed = (wasApproved: boolean) => ({
  queuedAt: T0,
  approvedAt: wasApproved ? T0 + 1000 : null,
  closedAt: T0 + 2000,
  updatedAt: T0 + 2000,
});

const lifecycle = {
  status: 'QUEUED',
  decision: null,
  commandId: null,
  origin: null,
  expiredReason: null,
  failedReason: null,
  observed: null,
  timestamps: open,
};

const expectedLine = { lineVersion: 1, quantity: 1, unitPricePaise: 16000, discountPaise: 0 };

const addItemRequest = (overrides: Fields = {}): Fields => ({
  requestId: 'req1',
  version: 1,
  basketId: 'basket1',
  generation: 0,
  kind: 'addItem',
  sku: 'COF-F',
  variant: 'std',
  quantity: 2,
  sentAtRevision: 5,
  ...lifecycle,
  ...overrides,
});

const lineTopicRequest = (overrides: Fields = {}): Fields => ({
  requestId: 'req1',
  version: 1,
  basketId: 'basket1',
  generation: 0,
  kind: 'topic',
  topic: 'itemReplacement',
  lineId: 'line-tea',
  expected: expectedLine,
  ...lifecycle,
  ...overrides,
});

const plainTopicRequest = (overrides: Fields = {}): Fields => ({
  requestId: 'req1',
  version: 1,
  basketId: 'basket1',
  generation: 0,
  kind: 'topic',
  topic: 'payment',
  ...lifecycle,
  ...overrides,
});

/** What a snapshot at `revision` shows of the item: an active line with this quantity, or none. */
const observedItem = (revision: number, quantity: number | null) => ({
  revision,
  activeLine:
    quantity === null
      ? null
      : { lineId: 'line-filter', lineVersion: 1, quantity, discountPaise: 0 },
});

const observedLine = { revision: 6, lineVersion: 2, quantity: 2, discountPaise: 0 };

/** The fields that put a request into each status, with the decision a request takes there. */
const IN_STATUS: Record<string, Fields> = {
  QUEUED: {},
  DELIVERED: { status: 'DELIVERED' },
  DISCUSS: { status: 'DISCUSS', decision: 'discuss' },
  APPROVED_PENDING: {
    status: 'APPROVED_PENDING',
    decision: 'approved',
    commandId: 'cmd1',
    timestamps: approved,
  },
  UNCERTAIN: {
    status: 'UNCERTAIN',
    decision: 'approved',
    commandId: 'cmd1',
    timestamps: approved,
  },
  REVIEWED_NO_CHANGE: {
    status: 'REVIEWED_NO_CHANGE',
    decision: 'reviewedNoChange',
    timestamps: closed(false),
  },
  DECLINED: { status: 'DECLINED', decision: 'declined', timestamps: closed(false) },
  WITHDRAWN: { status: 'WITHDRAWN', timestamps: closed(false) },
  EXPIRED: { status: 'EXPIRED', expiredReason: 'callEnded', timestamps: closed(false) },
  FAILED: {
    status: 'FAILED',
    decision: 'approved',
    commandId: 'cmd1',
    failedReason: 'registerRejected',
    timestamps: closed(true),
  },
};

/*
 * Cards
 */

const addItemCard = (overrides: Fields = {}): Fields => ({
  requestId: 'req1',
  generation: 0,
  requestVersion: 1,
  kind: 'addItem',
  itemName: 'Filter coffee',
  size: '200 g',
  unitPricePaise: 26000,
  requestedQuantity: 2,
  status: 'QUEUED',
  origin: null,
  expiredReason: null,
  failedReason: null,
  actions: ['ApplyRequest', 'Discuss', 'Decline'],
  ...overrides,
});

const lineTopicCard = (overrides: Fields = {}): Fields => ({
  requestId: 'req1',
  generation: 0,
  requestVersion: 1,
  kind: 'topic',
  topic: 'itemQuestion',
  itemName: 'Tea',
  size: '250 g',
  lineId: 'line-tea',
  status: 'QUEUED',
  origin: null,
  expiredReason: null,
  failedReason: null,
  actions: ['CloseReview', 'Discuss', 'Decline'],
  ...overrides,
});

const plainTopicCard = (overrides: Fields = {}): Fields => ({
  requestId: 'req1',
  generation: 0,
  requestVersion: 1,
  kind: 'topic',
  topic: 'bag',
  status: 'QUEUED',
  origin: null,
  expiredReason: null,
  failedReason: null,
  actions: ['CloseReview', 'Discuss', 'Decline'],
  ...overrides,
});

describe('the kinds of request and the topics', () => {
  it('[F07] the request kinds are the four bound to a line, then the addition and the topic', () => {
    expect(LINE_REQUEST_KINDS).toEqual(['setQuantity', 'remove', 'priceReview', 'discountReview']);
    expect(REQUEST_KINDS).toEqual([
      'setQuantity',
      'remove',
      'priceReview',
      'discountReview',
      'addItem',
      'topic',
    ]);
    expect(REQUEST_KINDS.filter(isLineRequestKind)).toEqual([...LINE_REQUEST_KINDS]);
  });

  it('[F07] the topics are a closed list of nine, and only the first two may name a line', () => {
    expect(REQUEST_TOPICS).toEqual([
      'itemQuestion',
      'itemReplacement',
      'itemNotInStore',
      'bag',
      'packingHelp',
      'payment',
      'receipt',
      'wait',
      'talk',
    ]);
    expect(LINE_TOPICS).toEqual(['itemQuestion', 'itemReplacement']);
    expect(TOPICS_WITHOUT_A_LINE).toHaveLength(7);
  });

  it('[F07] an addition asks for a whole number from 1 to 99', () => {
    for (const quantity of [1, 2, 50, 99]) {
      expect(AddQuantitySchema.safeParse(quantity).success, String(quantity)).toBe(true);
    }
    for (const quantity of [0, 100, -1, 1.5, Number.NaN, '2', null]) {
      expect(AddQuantitySchema.safeParse(quantity).success, String(quantity)).toBe(false);
    }
  });

  it('[F07] the controls of a card and the commands of the cashier stay as they were', () => {
    expect(CARD_ACTIONS).toEqual(['ApplyRequest', 'Discuss', 'Decline', 'CloseReview']);
    for (const type of ['AddItem', 'AddItemRequest', 'ApproveTopic', 'CloseTopic', 'Done']) {
      const command = {
        type,
        actionId: 'act1',
        generation: 0,
        requestId: 'req1',
        requestVersion: 1,
        sku: 'COF-F',
        variant: 'std',
        absoluteQuantity: 2,
      };
      expect(CashierCommandSchema.safeParse(command).success, type).toBe(false);
    }
  });
});

describe('drafts of an addition and of a topic', () => {
  it('[F07] a draft of an addition names the item and how many, and no line', () => {
    const value = addItemDraft();
    const parsed = DraftSchema.parse(value);
    expect(parsed).toEqual(value);
    expect(AddItemDraftSchema.parse(value)).toEqual(value);
    expect(Object.keys(AddItemDraftSchema.shape).sort()).toEqual(
      ['draftId', 'expiresAt', 'kind', 'quantity', 'readback', 'sku', 'variant'].sort(),
    );
    for (const quantity of [1, 99]) {
      expect(accepts(DraftSchema, addItemDraft({ quantity }))).toBe(true);
    }
  });

  it('[F07] a draft of an addition with quantity 0, 100 or a fraction is refused', () => {
    for (const quantity of [0, 100, -1, 1.5, null]) {
      const paths = issuesOf(DraftSchema, addItemDraft({ quantity })).map((issue) => issue.path);
      expect([...new Set(paths)], String(quantity)).toEqual(['quantity']);
    }
  });

  it('[F07] a draft of an addition never carries a line, a line version or a proposed quantity', () => {
    for (const extra of [
      { lineId: 'line-coffee' },
      { lineVersion: 1 },
      { proposedQuantity: 2 },
      { lineId: null },
      { topic: 'bag' },
      { unitPricePaise: 26000 },
    ]) {
      expect(accepts(DraftSchema, addItemDraft(extra)), JSON.stringify(extra)).toBe(false);
    }
    for (const missing of ['sku', 'variant', 'quantity']) {
      expect(accepts(DraftSchema, without(addItemDraft(), missing)), missing).toBe(false);
    }
  });

  it('[F07] a draft of a topic about a line names the line and its version, for the two item topics only', () => {
    for (const topic of LINE_TOPICS) {
      const value = lineTopicDraft({ topic });
      expect(DraftSchema.parse(value)).toEqual(value);
      expect(LineTopicDraftSchema.parse(value)).toEqual(value);
    }
    expect(Object.keys(LineTopicDraftSchema.shape).sort()).toEqual(
      ['draftId', 'expiresAt', 'kind', 'lineId', 'lineVersion', 'readback', 'topic'].sort(),
    );
  });

  it('[F07] a draft of one of the seven other topics with a line is refused', () => {
    for (const topic of TOPICS_WITHOUT_A_LINE) {
      expect(accepts(DraftSchema, lineTopicDraft({ topic })), topic).toBe(false);
      expect(accepts(DraftSchema, plainTopicDraft({ topic, lineId: 'line-tea' })), topic).toBe(
        false,
      );
    }
  });

  it('[F07] a draft of a topic alone holds the topic and nothing of the bill, for each of the nine topics', () => {
    for (const topic of REQUEST_TOPICS) {
      const value = plainTopicDraft({ topic });
      expect(DraftSchema.parse(value)).toEqual(value);
      expect(PlainTopicDraftSchema.parse(value)).toEqual(value);
    }
    expect(Object.keys(PlainTopicDraftSchema.shape).sort()).toEqual(
      ['draftId', 'expiresAt', 'kind', 'readback', 'topic'].sort(),
    );
    expect(accepts(DraftSchema, plainTopicDraft({ topic: 'weather' }))).toBe(false);
    expect(accepts(DraftSchema, without(plainTopicDraft(), 'topic'))).toBe(false);
  });

  it('[F07] a topic draft with half a line, or with anything of an addition or a quantity, is refused', () => {
    for (const value of [
      without(lineTopicDraft(), 'lineVersion'),
      without(lineTopicDraft(), 'lineId'),
      lineTopicDraft({ lineId: null }),
      plainTopicDraft({ lineId: null }),
      plainTopicDraft({ lineVersion: 0 }),
      plainTopicDraft({ proposedQuantity: null }),
      plainTopicDraft({ quantity: 1 }),
      plainTopicDraft({ sku: 'COF-F', variant: 'std' }),
      lineTopicDraft({ proposedQuantity: 1 }),
      lineTopicDraft({ note: 'the packet is torn' }),
      plainTopicDraft({ note: 'a paper bag' }),
    ]) {
      expect(accepts(DraftSchema, value), JSON.stringify(value)).toBe(false);
    }
  });

  it('[F07] a draft of a kind bound to a line parses to the same value as before, with the same issues', () => {
    for (const value of [
      lineDraft(),
      lineDraft({ kind: 'remove', proposedQuantity: 0 }),
      lineDraft({ kind: 'priceReview', proposedQuantity: null }),
      lineDraft({ kind: 'discountReview', proposedQuantity: null }),
    ]) {
      expect(DraftSchema.parse(value)).toEqual(value);
      expect(DraftSchema.parse(value)).toEqual(LineDraftSchema.parse(value));
    }
    for (const value of [
      lineDraft({ proposedQuantity: null }),
      lineDraft({ kind: 'remove', proposedQuantity: 1 }),
      lineDraft({ extra: true }),
      without(lineDraft(), 'lineId'),
      lineDraft({ topic: 'bag' }),
    ]) {
      expect(issuesOf(DraftSchema, value)).toEqual(issuesOf(LineDraftSchema, value));
      expect(issuesOf(DraftSchema, value).length).toBeGreaterThan(0);
    }
    expect(accepts(DraftSchema, lineDraft({ kind: 'relative' }))).toBe(false);
  });
});

describe('a request for an addition', () => {
  it('[F07] an addition records the item, the quantity and the revision it was sent at, and no line', () => {
    const value = addItemRequest();
    expect(RequestSchema.parse(value)).toEqual(value);
    expect(AddItemRequestSchema.parse(value)).toEqual(value);
    const keys = Object.keys(AddItemRequestSchema.shape);
    expect(keys).toContain('sentAtRevision');
    for (const key of ['lineId', 'expected', 'proposedQuantity', 'topic']) {
      expect(keys).not.toContain(key);
      expect(accepts(RequestSchema, addItemRequest({ [key]: null })), key).toBe(false);
    }
    expect(accepts(RequestSchema, addItemRequest({ lineId: 'line-coffee' }))).toBe(false);
    expect(accepts(RequestSchema, addItemRequest({ expected: expectedLine }))).toBe(false);
    expect(accepts(RequestSchema, addItemRequest({ note: 'please' }))).toBe(false);
    for (const missing of ['sku', 'variant', 'quantity', 'sentAtRevision']) {
      expect(accepts(RequestSchema, without(addItemRequest(), missing)), missing).toBe(false);
    }
  });

  it('[F07] an addition with quantity 0 or 100 is refused', () => {
    for (const quantity of [0, 100, -1, 2.5]) {
      const paths = issuesOf(RequestSchema, addItemRequest({ quantity })).map(
        (issue) => issue.path,
      );
      expect([...new Set(paths)], String(quantity)).toEqual(['quantity']);
    }
    for (const quantity of [1, 99]) {
      expect(accepts(RequestSchema, addItemRequest({ quantity }))).toBe(true);
    }
  });

  it('[F07] an addition passes through every status of an approved change', () => {
    for (const status of ['QUEUED', 'DELIVERED', 'DISCUSS', 'APPROVED_PENDING', 'UNCERTAIN']) {
      expect(accepts(RequestSchema, addItemRequest(IN_STATUS[status])), status).toBe(true);
    }
    for (const status of ['DECLINED', 'WITHDRAWN', 'EXPIRED', 'FAILED']) {
      expect(accepts(RequestSchema, addItemRequest(IN_STATUS[status])), status).toBe(true);
    }
  });

  it('[F07] an addition is never closed as reviewed with no change', () => {
    expect(issuesOf(RequestSchema, addItemRequest(IN_STATUS.REVIEWED_NO_CHANGE))).toEqual([
      {
        path: 'decision',
        message: 'an addition is approved or declined, never closed with no change',
      },
    ]);
  });

  it('[T08] an addition is VERIFIED only with an active line of exactly the quantity asked for, in a later snapshot', () => {
    const verified = (observed: unknown, origin = 'MANUAL'): Fields =>
      addItemRequest({
        status: 'VERIFIED',
        origin,
        observed,
        timestamps: closed(false),
      });
    expect(accepts(RequestSchema, verified(observedItem(6, 2)))).toBe(true);
    expect(
      accepts(
        RequestSchema,
        addItemRequest({
          status: 'VERIFIED',
          decision: 'approved',
          commandId: 'cmd1',
          origin: 'COMMAND',
          observed: observedItem(9, 2),
          timestamps: closed(true),
        }),
      ),
    ).toBe(true);

    expect(issuesOf(RequestSchema, verified(null)).map((issue) => issue.path)).toEqual([
      'observed',
    ]);
    for (const quantity of [1, 3, 99]) {
      expect(
        issuesOf(RequestSchema, verified(observedItem(6, quantity))).map((issue) => issue.path),
      ).toEqual(['observed.activeLine']);
    }
    expect(
      issuesOf(RequestSchema, verified(observedItem(6, null))).map((issue) => issue.path),
    ).toEqual(['observed.activeLine']);
    // A snapshot at, or before, the revision the request was sent at proves nothing.
    for (const revision of [5, 4, 0]) {
      expect(
        issuesOf(RequestSchema, verified(observedItem(revision, 2))).map((issue) => issue.path),
      ).toEqual(['observed.revision']);
    }
    // What was observed of an addition is its item, never a bound line.
    expect(accepts(RequestSchema, verified(observedLine))).toBe(false);
    expect(accepts(RequestSchema, verified(observedItem(6, 0)))).toBe(false);
  });

  it('[T09] an addition is STALE with another quantity on the bill, or with none once approved, never with the quantity asked for', () => {
    const stale = (observed: unknown): Fields =>
      addItemRequest({ status: 'STALE', observed, timestamps: closed(false) });
    for (const quantity of [1, 3, 99]) {
      expect(accepts(RequestSchema, stale(observedItem(6, quantity))), String(quantity)).toBe(true);
    }
    expect(
      accepts(
        RequestSchema,
        addItemRequest({
          status: 'STALE',
          decision: 'approved',
          commandId: 'cmd1',
          observed: observedItem(8, null),
          timestamps: closed(true),
        }),
      ),
    ).toBe(true);
    expect(issuesOf(RequestSchema, stale(observedItem(6, 2)))).toEqual([
      {
        path: 'observed.activeLine',
        message: 'a bill that shows what was asked for is never a conflict',
      },
    ]);
  });

  it('[F07] what was observed of an item is its active line or null, with the revision, and nothing else', () => {
    expect(accepts(RequestObservedItemSchema, observedItem(6, 2))).toBe(true);
    expect(accepts(RequestObservedItemSchema, observedItem(6, null))).toBe(true);
    for (const value of [
      observedItem(6, 0),
      observedItem(6, 100),
      { revision: 6 },
      { activeLine: null },
      { ...observedItem(6, 2), lineVersion: 1 },
      { revision: 6, activeLine: { lineVersion: 1, quantity: 2, discountPaise: 0 } },
      {
        revision: 6,
        activeLine: { ...observedItem(6, 2).activeLine, unitPricePaise: 26000 },
      },
      observedLine,
    ]) {
      expect(accepts(RequestObservedItemSchema, value), JSON.stringify(value)).toBe(false);
    }
  });
});

describe('a request for a topic', () => {
  const MEMBERS: readonly (readonly [string, (overrides?: Fields) => Fields])[] = [
    ['a topic about a line', lineTopicRequest],
    ['a topic alone', plainTopicRequest],
  ];

  it('[F07] a topic about a line holds the line and its expected state; a topic alone holds nothing of the bill', () => {
    for (const topic of LINE_TOPICS) {
      const value = lineTopicRequest({ topic });
      expect(RequestSchema.parse(value)).toEqual(value);
      expect(LineTopicRequestSchema.parse(value)).toEqual(value);
    }
    for (const topic of REQUEST_TOPICS) {
      const value = plainTopicRequest({ topic });
      expect(RequestSchema.parse(value)).toEqual(value);
      expect(PlainTopicRequestSchema.parse(value)).toEqual(value);
    }
    const lineKeys = Object.keys(LineTopicRequestSchema.shape);
    const plainKeys = Object.keys(PlainTopicRequestSchema.shape);
    expect(lineKeys.filter((key) => !plainKeys.includes(key)).sort()).toEqual([
      'expected',
      'lineId',
    ]);
    expect(plainKeys.filter((key) => !lineKeys.includes(key))).toEqual([]);
    for (const key of ['proposedQuantity', 'quantity', 'sku', 'variant', 'sentAtRevision']) {
      expect(lineKeys).not.toContain(key);
    }
  });

  it('[F07] a topic of the seven that name no line is refused with a line', () => {
    for (const topic of TOPICS_WITHOUT_A_LINE) {
      expect(accepts(RequestSchema, lineTopicRequest({ topic })), topic).toBe(false);
      expect(
        accepts(RequestSchema, plainTopicRequest({ topic, lineId: 'line-tea' })),
        `${topic} with a line ID alone`,
      ).toBe(false);
    }
  });

  it('[F07] a topic with half a line, a null line, a quantity or an item is refused', () => {
    for (const value of [
      without(lineTopicRequest(), 'expected'),
      without(lineTopicRequest(), 'lineId'),
      lineTopicRequest({ lineId: null }),
      plainTopicRequest({ lineId: null }),
      plainTopicRequest({ expected: null }),
      plainTopicRequest({ proposedQuantity: null }),
      plainTopicRequest({ proposedQuantity: 0 }),
      plainTopicRequest({ quantity: 1 }),
      plainTopicRequest({ sku: 'COF-F', variant: 'std' }),
      plainTopicRequest({ sentAtRevision: 5 }),
      lineTopicRequest({ proposedQuantity: null }),
      lineTopicRequest({ note: 'the packet is torn' }),
      plainTopicRequest({ note: 'a paper bag' }),
      plainTopicRequest({ topic: 'weather' }),
      without(plainTopicRequest(), 'topic'),
    ]) {
      expect(accepts(RequestSchema, value), JSON.stringify(value)).toBe(false);
    }
  });

  it('[F07] a topic is open, closed as done, declined, withdrawn or expired, and nothing else', () => {
    expect(TOPIC_REQUEST_STATUSES).toEqual([
      'QUEUED',
      'DELIVERED',
      'DISCUSS',
      'REVIEWED_NO_CHANGE',
      'DECLINED',
      'WITHDRAWN',
      'EXPIRED',
    ]);
    for (const [label, member] of MEMBERS) {
      for (const status of TOPIC_REQUEST_STATUSES) {
        expect(isTopicRequestStatus(status)).toBe(true);
        expect(accepts(RequestSchema, member(IN_STATUS[status])), `${label} ${status}`).toBe(true);
      }
    }
    expect(REQUEST_STATUSES.filter((status) => !isTopicRequestStatus(status))).toEqual([
      'APPROVED_PENDING',
      'UNCERTAIN',
      'VERIFIED',
      'STALE',
      'FAILED',
    ]);
  });

  it('[T08] a topic is never VERIFIED, STALE or FAILED, and never approved', () => {
    for (const [label, member] of MEMBERS) {
      const refused: readonly (readonly [string, Fields])[] = [
        [
          'VERIFIED by hand',
          member({
            status: 'VERIFIED',
            origin: 'MANUAL',
            observed: observedLine,
            timestamps: closed(false),
          }),
        ],
        ['VERIFIED with no evidence', member({ status: 'VERIFIED', timestamps: closed(false) })],
        [
          'VERIFIED by a command',
          member({
            status: 'VERIFIED',
            decision: 'approved',
            commandId: 'cmd1',
            origin: 'COMMAND',
            observed: observedLine,
            timestamps: closed(true),
          }),
        ],
        ['STALE', member({ status: 'STALE', timestamps: closed(false) })],
        [
          'STALE with an observed line',
          member({ status: 'STALE', observed: observedLine, timestamps: closed(false) }),
        ],
        ['FAILED', member(IN_STATUS.FAILED)],
        [
          'FAILED with no approval',
          member({ status: 'FAILED', failedReason: 'registerRejected', timestamps: closed(false) }),
        ],
        ['APPROVED_PENDING', member(IN_STATUS.APPROVED_PENDING)],
        ['UNCERTAIN', member(IN_STATUS.UNCERTAIN)],
        [
          'approved while still delivered',
          member({ status: 'DELIVERED', decision: 'approved', commandId: 'cmd1' }),
        ],
        ['a command ID with no approval', member({ commandId: 'cmd1' })],
        ['an observed line while open', member({ observed: observedLine })],
        ['an observed item while open', member({ observed: observedItem(6, 1) })],
        ['an origin while open', member({ origin: 'MANUAL' })],
        ['a failure reason while open', member({ failedReason: 'registerRejected' })],
      ];
      for (const [what, value] of refused) {
        expect(accepts(RequestSchema, value), `${label}: ${what}`).toBe(false);
      }
    }
  });

  it('[T08] a topic refused for its status says so in its own words', () => {
    const stale = plainTopicRequest({ status: 'STALE', timestamps: closed(false) });
    expect(issuesOf(PlainTopicRequestSchema, stale)).toEqual([
      { path: 'status', message: 'a topic changes nothing on the bill, so it is never STALE' },
    ]);
    const approvedTopic = lineTopicRequest({
      ...IN_STATUS.APPROVED_PENDING,
      commandId: null,
      timestamps: open,
    });
    expect(issuesOf(LineTopicRequestSchema, approvedTopic).map((issue) => issue.message)).toContain(
      'a topic has no change to approve',
    );
  });
});

describe('requests of the kinds bound to a line', () => {
  const lineRequest = (overrides: Fields = {}): Fields => ({
    requestId: 'req1',
    version: 0,
    basketId: 'basket1',
    generation: 0,
    lineId: 'line-coffee',
    kind: 'setQuantity',
    expected: { lineVersion: 3, quantity: 2, unitPricePaise: 24000, discountPaise: 0 },
    proposedQuantity: 1,
    ...lifecycle,
    ...overrides,
  });

  it('[F07] a request bound to a line parses to the same value as before, with the same issues', () => {
    for (const value of [
      lineRequest(),
      lineRequest({ kind: 'remove', proposedQuantity: 0 }),
      lineRequest({ kind: 'priceReview', proposedQuantity: null, ...IN_STATUS.REVIEWED_NO_CHANGE }),
      lineRequest({ kind: 'discountReview', proposedQuantity: null }),
      lineRequest(IN_STATUS.APPROVED_PENDING),
    ]) {
      expect(RequestSchema.parse(value)).toEqual(value);
      expect(RequestSchema.parse(value)).toEqual(LineRequestSchema.parse(value));
    }
    for (const value of [
      lineRequest({ proposedQuantity: 2 }),
      lineRequest({ status: 'VERIFIED' }),
      lineRequest({ extra: true }),
      without(lineRequest(), 'expected'),
      lineRequest({ topic: 'bag' }),
      lineRequest({ sentAtRevision: 5 }),
      lineRequest({ kind: 'remove', ...IN_STATUS.REVIEWED_NO_CHANGE }),
    ]) {
      expect(issuesOf(RequestSchema, value)).toEqual(issuesOf(LineRequestSchema, value));
      expect(issuesOf(RequestSchema, value).length).toBeGreaterThan(0);
    }
  });

  it('[F07] a request of a kind that does not exist, or with no kind, is refused', () => {
    for (const kind of ['relative', 'add', 'Topic', '', null, 7]) {
      expect(accepts(RequestSchema, lineRequest({ kind })), String(kind)).toBe(false);
    }
    expect(accepts(RequestSchema, without(lineRequest(), 'kind'))).toBe(false);
    expect(accepts(RequestSchema, null)).toBe(false);
    expect(accepts(RequestSchema, 'topic')).toBe(false);
  });
});

describe('the guards that say what a record is bound to', () => {
  const requests: Record<string, Request> = {
    line: RequestSchema.parse({
      requestId: 'req1',
      version: 0,
      basketId: 'basket1',
      generation: 0,
      lineId: 'line-coffee',
      kind: 'setQuantity',
      expected: { lineVersion: 3, quantity: 2, unitPricePaise: 24000, discountPaise: 0 },
      proposedQuantity: 1,
      ...lifecycle,
    }),
    addition: RequestSchema.parse(addItemRequest()),
    lineTopic: RequestSchema.parse(lineTopicRequest()),
    plainTopic: RequestSchema.parse(plainTopicRequest()),
  };

  it('[F07] each request is exactly one member, and only two members have a line', () => {
    const table = Object.entries(requests).map(([name, request]) => [
      name,
      isLineChange(request),
      isAddition(request),
      isLineTopic(request),
      isPlainTopic(request),
      isTopic(request),
      isLineBound(request),
    ]);
    expect(table).toEqual([
      ['line', true, false, false, false, false, true],
      ['addition', false, true, false, false, false, false],
      ['lineTopic', false, false, true, false, true, true],
      ['plainTopic', false, false, false, true, true, false],
    ]);
  });

  it('[F07] the guards work on drafts and cards as on requests', () => {
    const drafts: Draft[] = [lineDraft(), addItemDraft(), lineTopicDraft(), plainTopicDraft()].map(
      (value) => DraftSchema.parse(value),
    );
    expect(drafts.map((draft) => isLineBound(draft))).toEqual([true, false, true, false]);
    expect(drafts.map((draft) => isAddition(draft))).toEqual([false, true, false, false]);
    expect(drafts.map((draft) => isPlainTopic(draft))).toEqual([false, false, false, true]);

    const cards: RequestCard[] = [addItemCard(), lineTopicCard(), plainTopicCard()].map((value) =>
      RequestCardSchema.parse(value),
    );
    expect(cards.map((card) => isLineBound(card))).toEqual([false, true, false]);
    expect(cards.map((card) => isLineTopic(card))).toEqual([false, true, false]);
    expect(cards.map((card) => isAddition(card))).toEqual([true, false, false]);
  });

  it('[F07] a reader of the bound line has to say which member it reads', () => {
    const read = (request: Request): LineId | null => {
      // @ts-expect-error A request without a line has no `lineId` to read.
      const unguarded: unknown = request.lineId;
      void unguarded;
      return isLineBound(request) ? request.lineId : null;
    };
    expect(Object.values(requests).map(read)).toEqual(['line-coffee', null, 'line-tea', null]);

    expectTypeOf<Extract<Request, { kind: 'addItem' }>>().toEqualTypeOf<AddItemRequest>();
    expectTypeOf<Extract<Request, { kind: 'topic' }>>().toEqualTypeOf<
      LineTopicRequest | PlainTopicRequest
    >();
    expectTypeOf<LineRequest['lineId']>().toEqualTypeOf<LineId>();
    expectTypeOf<AddItemRequest>().not.toHaveProperty('lineId');
    expectTypeOf<AddItemRequest>().not.toHaveProperty('expected');
    expectTypeOf<PlainTopicRequest>().not.toHaveProperty('lineId');
    expectTypeOf<PlainTopicRequest>().not.toHaveProperty('expected');
    expectTypeOf<PlainTopicRequest['commandId']>().toEqualTypeOf<null>();
    expectTypeOf<LineTopicRequest['observed']>().toEqualTypeOf<null>();
  });
});

describe('the card of an addition', () => {
  it('[F09] it shows the item, its size, the catalogue price and how many to add, and names no line', () => {
    const value = addItemCard();
    expect(RequestCardSchema.parse(value)).toEqual(value);
    expect(AddItemCardSchema.parse(value)).toEqual(value);
    const keys = Object.keys(AddItemCardSchema.shape);
    expect(keys.sort()).toEqual(
      [
        'actions',
        'expiredReason',
        'failedReason',
        'generation',
        'itemName',
        'kind',
        'origin',
        'requestId',
        'requestVersion',
        'requestedQuantity',
        'size',
        'status',
        'unitPricePaise',
      ].sort(),
    );
    for (const extra of [
      { lineId: 'line-coffee' },
      { existingQuantity: 0 },
      { existingQuantity: 1 },
      { expectedLineVersion: 0 },
      { offerDiscountPaise: null },
      { topic: 'bag' },
      { note: 'x' },
    ]) {
      expect(accepts(RequestCardSchema, addItemCard(extra)), JSON.stringify(extra)).toBe(false);
    }
  });

  it('[F09] it asks for 1 to 99 at a price above zero', () => {
    for (const requestedQuantity of [0, 100, null, 1.5]) {
      expect(accepts(RequestCardSchema, addItemCard({ requestedQuantity }))).toBe(false);
    }
    for (const requestedQuantity of [1, 99]) {
      expect(accepts(RequestCardSchema, addItemCard({ requestedQuantity }))).toBe(true);
    }
    expect(accepts(RequestCardSchema, addItemCard({ unitPricePaise: 0 }))).toBe(false);
    expect(accepts(RequestCardSchema, without(addItemCard(), 'unitPricePaise'))).toBe(false);
    expect(accepts(RequestCardSchema, addItemCard({ itemName: '' }))).toBe(false);
  });

  it('[F09] it offers the addition, Check with shopper and Decline while the cashier can act, and nothing afterwards', () => {
    for (const status of ['QUEUED', 'DELIVERED', 'DISCUSS']) {
      expect(accepts(RequestCardSchema, addItemCard({ status }))).toBe(true);
      expect(
        issuesOf(
          RequestCardSchema,
          addItemCard({ status, actions: ['CloseReview', 'Discuss', 'Decline'] }),
        ),
      ).toEqual([
        { path: 'actions.0', message: 'CloseReview is not available on this card in its status' },
      ]);
    }
    for (const status of ['APPROVED_PENDING', 'UNCERTAIN', 'DECLINED', 'WITHDRAWN', 'STALE']) {
      expect(accepts(RequestCardSchema, addItemCard({ status, actions: [] })), status).toBe(true);
      expect(accepts(RequestCardSchema, addItemCard({ status })), status).toBe(false);
    }
    expect(
      accepts(
        RequestCardSchema,
        addItemCard({ status: 'VERIFIED', origin: 'COMMAND', actions: [] }),
      ),
    ).toBe(true);
    expect(
      accepts(
        RequestCardSchema,
        addItemCard({ status: 'FAILED', failedReason: 'registerRejected', actions: [] }),
      ),
    ).toBe(true);
    expect(
      accepts(
        RequestCardSchema,
        addItemCard({ status: 'EXPIRED', expiredReason: 'timeout', actions: [] }),
      ),
    ).toBe(true);
  });

  it('[F09] it is never shown as reviewed with no change', () => {
    expect(
      issuesOf(RequestCardSchema, addItemCard({ status: 'REVIEWED_NO_CHANGE', actions: [] })),
    ).toEqual([
      {
        path: 'status',
        message: 'an addition is approved or declined, never closed with no change',
      },
    ]);
  });
});

describe('the card of a topic', () => {
  const MEMBERS: readonly (readonly [string, (overrides?: Fields) => Fields, Parser])[] = [
    ['a topic about a line', lineTopicCard, LineTopicCardSchema],
    ['a topic alone', plainTopicCard, PlainTopicCardSchema],
  ];

  it('[F09] it shows the topic, and the item, its size and its line only when it is about a line', () => {
    for (const topic of LINE_TOPICS) {
      const value = lineTopicCard({ topic });
      expect(RequestCardSchema.parse(value)).toEqual(value);
      expect(LineTopicCardSchema.parse(value)).toEqual(value);
    }
    for (const topic of REQUEST_TOPICS) {
      const value = plainTopicCard({ topic });
      expect(RequestCardSchema.parse(value)).toEqual(value);
      expect(PlainTopicCardSchema.parse(value)).toEqual(value);
    }
    const lineKeys = Object.keys(LineTopicCardSchema.shape);
    const plainKeys = Object.keys(PlainTopicCardSchema.shape);
    expect(lineKeys.filter((key) => !plainKeys.includes(key)).sort()).toEqual([
      'itemName',
      'lineId',
      'size',
    ]);
    expect(plainKeys.sort()).toEqual(
      [
        'actions',
        'expiredReason',
        'failedReason',
        'generation',
        'kind',
        'origin',
        'requestId',
        'requestVersion',
        'status',
        'topic',
      ].sort(),
    );
  });

  it('[F09] it shows no price and no quantity, and a topic of the seven shows no item', () => {
    for (const [label, member] of MEMBERS) {
      for (const extra of [
        { unitPricePaise: 16000 },
        { existingQuantity: 1 },
        { requestedQuantity: null },
        { requestedQuantity: 1 },
        { offerDiscountPaise: null },
        { expectedLineVersion: 1 },
        { note: 'x' },
      ]) {
        expect(accepts(RequestCardSchema, member(extra)), `${label} ${JSON.stringify(extra)}`).toBe(
          false,
        );
      }
    }
    for (const topic of TOPICS_WITHOUT_A_LINE) {
      expect(accepts(RequestCardSchema, lineTopicCard({ topic })), topic).toBe(false);
    }
    for (const value of [
      plainTopicCard({ lineId: 'line-tea' }),
      plainTopicCard({ itemName: 'Tea' }),
      plainTopicCard({ itemName: 'Tea', size: '250 g' }),
      plainTopicCard({ lineId: null }),
      without(lineTopicCard(), 'lineId'),
      without(lineTopicCard(), 'size'),
      without(lineTopicCard(), 'itemName'),
    ]) {
      expect(accepts(RequestCardSchema, value), JSON.stringify(value)).toBe(false);
    }
  });

  it('[F09] it offers the close of a review, Check with shopper and Decline, and never the change', () => {
    for (const [label, member, memberSchema] of MEMBERS) {
      for (const status of ['QUEUED', 'DELIVERED', 'DISCUSS']) {
        expect(accepts(RequestCardSchema, member({ status })), `${label} ${status}`).toBe(true);
        const withChange = member({ status, actions: ['ApplyRequest', 'Discuss', 'Decline'] });
        expect(accepts(RequestCardSchema, withChange), `${label} ${status}`).toBe(false);
        expect(issuesOf(memberSchema, withChange).map((issue) => issue.message)).toEqual([
          'ApplyRequest is not available on this card in its status',
        ]);
      }
      expect(
        accepts(RequestCardSchema, member({ status: 'REVIEWED_NO_CHANGE', actions: [] })),
        label,
      ).toBe(true);
      expect(
        accepts(
          RequestCardSchema,
          member({ status: 'EXPIRED', expiredReason: 'laneReset', actions: [] }),
        ),
        label,
      ).toBe(true);
      expect(accepts(RequestCardSchema, member({ status: 'DECLINED' })), label).toBe(false);
    }
  });

  it('[T08] it is never shown as approved, verified, stale or failed', () => {
    for (const [label, member] of MEMBERS) {
      for (const overrides of [
        { status: 'APPROVED_PENDING', actions: [] },
        { status: 'UNCERTAIN', actions: [] },
        { status: 'STALE', actions: [] },
        { status: 'VERIFIED', origin: 'MANUAL', actions: [] },
        { status: 'VERIFIED', origin: 'COMMAND', actions: [] },
        { status: 'VERIFIED', actions: [] },
        { status: 'FAILED', failedReason: 'registerRejected', actions: [] },
        { status: 'FAILED', actions: [] },
        { origin: 'MANUAL' },
        { failedReason: 'registerRejected' },
      ]) {
        expect(
          accepts(RequestCardSchema, member(overrides)),
          `${label} ${JSON.stringify(overrides)}`,
        ).toBe(false);
      }
    }
  });

  it('[F09] a card of a kind bound to a line parses to the same value as before, with the same issues', () => {
    const lineCard = (overrides: Fields = {}): Fields => ({
      requestId: 'req1',
      generation: 0,
      requestVersion: 1,
      kind: 'setQuantity',
      itemName: 'Instant coffee',
      size: '200 g',
      unitPricePaise: 24000,
      existingQuantity: 2,
      requestedQuantity: 1,
      offerDiscountPaise: null,
      lineId: 'line-coffee',
      expectedLineVersion: 3,
      status: 'QUEUED',
      origin: null,
      expiredReason: null,
      failedReason: null,
      actions: ['ApplyRequest', 'Discuss', 'Decline'],
      ...overrides,
    });
    expect(RequestCardSchema.parse(lineCard())).toEqual(lineCard());
    for (const value of [
      lineCard({ requestedQuantity: 2 }),
      lineCard({ actions: ['CloseReview'] }),
      lineCard({ extra: 1 }),
      lineCard({ topic: 'bag' }),
      without(lineCard(), 'lineId'),
    ]) {
      expect(issuesOf(RequestCardSchema, value)).toEqual(issuesOf(LineRequestCardSchema, value));
      expect(issuesOf(RequestCardSchema, value).length).toBeGreaterThan(0);
    }
    expect(accepts(RequestCardSchema, lineCard({ kind: 'relative' }))).toBe(false);
  });
});

describe('the event of an addition', () => {
  const after = {
    lineId: 'line-filter',
    sku: 'COF-F',
    variant: 'std',
    version: 1,
    size: '200 g',
    quantity: 2,
    unitPricePaise: 26000,
    discountPaise: 0,
    extendedNetPaise: 52000,
  };
  const payload = (overrides: Fields = {}): Fields => ({
    cause: 'addItem',
    before: null,
    after,
    totalPaise: 166000,
    commandId: 'cmd1',
    ...overrides,
  });

  it('[F07] the causes of a line change gain the addition', () => {
    expect(LINE_CHANGE_CAUSES).toEqual(['scan', 'setQuantity', 'riceOffer', 'addItem']);
  });

  it('[F07] an addition is a line change with no line before it', () => {
    expect(LineChangedPayloadSchema.parse(payload())).toEqual(payload());
  });

  it('[F07] an addition never changes a line that is there', () => {
    const before = { ...after, quantity: 1, extendedNetPaise: 26000 };
    const changed = payload({ before, after: { ...after, version: 2 } });
    expect(issuesOf(LineChangedPayloadSchema, changed).map((issue) => issue.message)).toContain(
      'an addition creates a line and never changes one that is there',
    );
  });

  it('[F07] only a scan or an addition creates a line', () => {
    expect(accepts(LineChangedPayloadSchema, payload({ cause: 'scan' }))).toBe(true);
    for (const cause of ['setQuantity', 'riceOffer']) {
      expect(
        issuesOf(LineChangedPayloadSchema, payload({ cause })).map((issue) => issue.message),
      ).toContain('only a scan or an addition creates a line');
    }
  });
});
