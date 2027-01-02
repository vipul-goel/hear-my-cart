/*
 * Test helpers for the query templates: views of the demo basket built from the fixture the server
 * bundles, and requests in each status that pass the contracts schema. Nothing here is used by
 * production code.
 */
import {
  EXPIRED_REASONS,
  FAILED_REASONS,
  LINE_TOPICS,
  LineIdSchema,
  LineRequestSchema,
  OPEN_ASKS,
  QUESTION_SCOPES,
  REQUEST_STATUSES,
  REQUEST_TOPICS,
  RequestSchema,
  SizeLabelSchema,
  SkuSchema,
  TOPIC_REQUEST_STATUSES,
  VERIFIED_ORIGINS,
  VariantSchema,
  isTerminalRequestStatus,
  type BasketMode,
  type BasketState,
  type ExpiredReason,
  type FailedReason,
  type LineId,
  type LineRequest,
  type LineRequestKind,
  type Request,
  type RequestStatus,
  type RequestTopic,
  type VerifiedOrigin,
} from '@hear-my-cart/contracts';

import fixture from '../../../../../../fixtures/basket.json' with { type: 'json' };
import type {
  BasketFacts,
  BasketView,
  FactsUnavailableReason,
  ItemKey,
  LineChangeFacts,
  LineFacts,
  OpenQuestion,
  SpokenItem,
  StoreItemFacts,
} from '../../../services/facade.js';

/** The SKUs of the demo catalog. */
export const SKU = {
  coffee: 'COF-I',
  rice: 'RIC',
  bread: 'BRD',
  tea: 'TEA',
  filterCoffee: 'COF-F',
} as const;

export const UNAVAILABLE: Readonly<Record<FactsUnavailableReason, BasketView>> = {
  notLinked: { available: false, reason: 'notLinked' },
  stale: { available: false, reason: 'stale' },
  gap: { available: false, reason: 'gap' },
};

/** A catalog item as the call speaks of it, from the fixture. */
export function item(sku: string, overrides: Partial<SpokenItem> = {}): SpokenItem {
  const entry = fixture.catalog.find((candidate) => candidate.sku === sku);
  if (entry === undefined) throw new Error(`the fixture has no item ${sku}`);
  return {
    sku: SkuSchema.parse(entry.sku),
    variant: VariantSchema.parse(entry.variant),
    name: entry.name,
    spokenName: entry.spokenName,
    size: SizeLabelSchema.parse(entry.size),
    unit: entry.unit,
    unitPlural: entry.unitPlural,
    ...overrides,
  };
}

/** A size label as the catalog holds it. */
export function sizeLabel(text: string): SpokenItem['size'] {
  return SizeLabelSchema.parse(text);
}

/** The fixture's unit price of an item. */
export function unitPrice(sku: string): number {
  const entry = fixture.catalog.find((candidate) => candidate.sku === sku);
  if (entry === undefined) throw new Error(`the fixture has no item ${sku}`);
  return entry.unitPricePaise;
}

/** The line ID the helpers give an item's line, unless a test names another. */
export function lineIdOf(sku: string, copy = 1): LineId {
  return LineIdSchema.parse(`line-${sku.toLowerCase()}-${String(copy)}`);
}

/** True when the fixture has an offer for an item. */
function hasOffer({ sku, variant }: SpokenItem): boolean {
  return fixture.offers.some((offer) => offer.sku === sku && offer.variant === variant);
}

/**
 * A line of the bill, priced from the fixture: quantity times unit price, less the discount. It has
 * an offer when the fixture has one for its item.
 */
export function line(
  sku: string,
  options: {
    readonly quantity?: number;
    readonly discountPaise?: number;
    readonly version?: number;
    readonly lineId?: LineId;
    readonly item?: SpokenItem;
  } = {},
): LineFacts {
  const quantity = options.quantity ?? 1;
  const discountPaise = quantity === 0 ? 0 : (options.discountPaise ?? 0);
  const price = unitPrice(sku);
  const of = options.item ?? item(sku);
  return {
    lineId: options.lineId ?? lineIdOf(sku),
    version: options.version ?? 1,
    item: of,
    quantity,
    unitPricePaise: price,
    discountPaise,
    linePricePaise: quantity * price - discountPaise,
    hasOffer: hasOffer(of),
  };
}

/** What the store's list says of an item, from the fixture unless a test gives something else. */
export function storeItem(sku: string, overrides: Partial<StoreItemFacts> = {}): StoreItemFacts {
  const of = overrides.item ?? item(sku);
  const offer = fixture.offers.find((each) => each.sku === of.sku && each.variant === of.variant);
  return {
    item: of,
    unitPricePaise: unitPrice(sku),
    offerPaise: offer === undefined ? null : offer.discountPaise,
    ...overrides,
  };
}

/** One register write to a line, as the latest-changes answer reads it. */
export function change(
  before: LineFacts | null,
  after: LineFacts,
  revision = 2,
  cause: LineChangeFacts['cause'] = before === null ? 'scan' : 'setQuantity',
): LineChangeFacts {
  return { revision, cause, before, after };
}

/** An available view. The total is the sum of the line prices unless a test gives one. */
export function view(
  parts: {
    readonly lines?: readonly LineFacts[];
    readonly removed?: readonly LineFacts[];
    readonly changes?: readonly LineChangeFacts[];
    readonly totalPaise?: number;
    readonly pricesComplete?: boolean;
    readonly discountsComplete?: boolean;
    readonly mode?: BasketMode;
    readonly state?: BasketState;
    readonly revision?: number;
    /** What the store's list says, or null for a list that cannot be read. */
    readonly store?: BasketFacts['store'];
  } = {},
): BasketFacts {
  const lines = parts.lines ?? [];
  return {
    available: true,
    mode: parts.mode ?? 'staffed',
    state: parts.state ?? 'SCANNING',
    revision: parts.revision ?? 1,
    lines,
    removed: parts.removed ?? [],
    totalPaise: parts.totalPaise ?? lines.reduce((sum, entry) => sum + entry.linePricePaise, 0),
    pricesComplete: parts.pricesComplete ?? fixture.completeness.prices,
    discountsComplete: parts.discountsComplete ?? fixture.completeness.discounts,
    changes: parts.changes ?? [],
    catalog: fixture.catalog.map((entry) => item(entry.sku)),
    store:
      parts.store === undefined ? fixture.catalog.map(({ sku }) => storeItem(sku)) : parts.store,
  };
}

/** The sample basket's lines: two instant coffee, then rice, bread and tea. */
export function sampleLines(): LineFacts[] {
  return [line(SKU.coffee, { quantity: 2 }), line(SKU.rice), line(SKU.bread), line(SKU.tea)];
}

/** The sample basket, total ₹1,140. */
export function sampleView(parts: Parameters<typeof view>[0] = {}): BasketFacts {
  return view({ lines: sampleLines(), ...parts });
}

/** Items the fixture does not have: name, unit, its plural, unit price, offer and quantity. */
const MADE = [
  ['sugar', 'bag', 'bags', 5_500, null, 1],
  ['salt', 'packet', 'packets', 2_050, null, 3],
  ['honey', 'jar', 'jars', 20_000, 2_000, 1],
  ['oats', 'box', 'boxes', 18_000, null, 1],
  ['soap', 'bar', 'bars', 4_000, null, 4],
] as const;

/**
 * A bill of nine lines: the sample basket and five items more, one of them, honey, with an offer
 * that is not on the bill. The store's list has them all, and filter coffee.
 */
export function nineLineView(parts: Parameters<typeof view>[0] = {}): BasketFacts {
  const made = MADE.map(([name, unit, unitPlural, unitPricePaise, offerPaise, quantity]) => {
    const of: SpokenItem = {
      sku: SkuSchema.parse(name.toUpperCase()),
      variant: VariantSchema.parse('std'),
      name: `${name.charAt(0).toUpperCase()}${name.slice(1)}`,
      spokenName: name,
      size: sizeLabel('500 g'),
      unit,
      unitPlural,
    };
    const bought: LineFacts = {
      lineId: lineIdOf(name),
      version: 1,
      item: of,
      quantity,
      unitPricePaise,
      discountPaise: 0,
      linePricePaise: quantity * unitPricePaise,
      hasOffer: offerPaise !== null,
    };
    return { of, bought, stored: { item: of, unitPricePaise, offerPaise } };
  });
  const bill = sampleView();
  const catalog = [...bill.catalog, ...made.map(({ of }) => of)];
  const store = [...(bill.store ?? []), ...made.map(({ stored }) => stored)];
  const lines = [...bill.lines, ...made.map(({ bought }) => bought)];
  return { ...view({ lines, store, ...parts }), catalog };
}

/* ------------------------------------------------------------------------------------------ *
 * Open questions, and bills of every kind to ask them of
 * ------------------------------------------------------------------------------------------ */

export function keyOf(sku: string): ItemKey {
  const { sku: id, variant } = item(sku);
  return { sku: id, variant };
}

/** An item that neither the bill nor the store's list has. */
export const NOBODY_KNOWS: ItemKey = {
  sku: SkuSchema.parse('NOBODY'),
  variant: VariantSchema.parse('std'),
};

/** The sample bill with the store's offer on the rice applied. */
export function reducedView(parts: Parameters<typeof view>[0] = {}): BasketFacts {
  const reduced = line(SKU.rice, { discountPaise: 4_000 });
  const lines = sampleLines().map((each) => (each.item.sku === SKU.rice ? reduced : each));
  return view({ lines, ...parts });
}

/** The sample bill with ten rupees off the bread, and the store's offer on the rice not applied. */
export function breadReducedView(parts: Parameters<typeof view>[0] = {}): BasketFacts {
  const reduced = line(SKU.bread, { discountPaise: 1_000 });
  const lines = sampleLines().map((each) => (each.item.sku === SKU.bread ? reduced : each));
  return view({ lines, ...parts });
}

/** The sample bill, total as it was, with one value of the bread that is no value. */
export function viewMissing(
  field: 'quantity' | 'unitPricePaise' | 'linePricePaise' | 'discountPaise',
): BasketFacts {
  const lines = sampleLines().map((each) =>
    each.item.sku === SKU.bread ? { ...each, [field]: Number.NaN } : each,
  );
  return view({ lines, totalPaise: 114_000 });
}

const withoutBread = (): LineFacts[] =>
  sampleLines().filter(({ item: { sku } }) => sku !== SKU.bread);
const noBread = line(SKU.bread, { quantity: 0 });

/** The sample bill after the cashier took one of the two packets of coffee off. */
export function coffeeLoweredView(parts: Parameters<typeof view>[0] = {}): BasketFacts {
  const two = line(SKU.coffee, { quantity: 2 });
  const one = line(SKU.coffee, { version: 2 });
  const lines = sampleLines().map((each) => (each.item.sku === SKU.coffee ? one : each));
  return view({ lines, changes: [change(two, one)], ...parts });
}

/** Bills of every kind, by what each is. */
export const OPEN_BILLS = {
  'the sample bill': sampleView(),
  'one coffee of two taken off': coffeeLoweredView(),
  'one coffee of two and the bread taken off': coffeeLoweredView({
    lines: [line(SKU.coffee, { version: 2 }), line(SKU.rice), line(SKU.tea)],
    removed: [noBread],
    changes: [
      change(line(SKU.coffee, { quantity: 2 }), line(SKU.coffee, { version: 2 })),
      change(line(SKU.bread), noBread, 3),
    ],
  }),
  'three changes, and nothing taken off by them': sampleView({
    changes: [SKU.rice, SKU.bread, SKU.tea].map((sku, at) => change(null, line(sku), at + 2)),
  }),
  'three changes, one coffee of two and the bread taken off by them': coffeeLoweredView({
    lines: [line(SKU.coffee, { version: 2 }), line(SKU.rice), line(SKU.tea)],
    removed: [noBread],
    changes: [
      change(line(SKU.coffee, { quantity: 2 }), line(SKU.coffee, { version: 2 })),
      change(line(SKU.bread), noBread, 3),
      change(null, line(SKU.tea), 4),
    ],
  }),
  'one coffee of two taken off and put back': sampleView({
    lines: sampleLines().map((each) =>
      each.item.sku === SKU.coffee ? line(SKU.coffee, { quantity: 2, version: 3 }) : each,
    ),
    changes: [
      change(line(SKU.coffee, { quantity: 2 }), line(SKU.coffee, { version: 2 })),
      change(line(SKU.coffee, { version: 2 }), line(SKU.coffee, { quantity: 2, version: 3 }), 3),
    ],
  }),
  'one coffee of two taken off and put back, and the rice written to before that': sampleView({
    lines: sampleLines().map((each) => {
      if (each.item.sku === SKU.rice) return line(SKU.rice, { version: 5 });
      return each.item.sku === SKU.coffee ? line(SKU.coffee, { quantity: 2, version: 3 }) : each;
    }),
    changes: [
      change(line(SKU.coffee, { quantity: 2 }), line(SKU.coffee, { version: 2 })),
      change(line(SKU.coffee, { version: 2 }), line(SKU.coffee, { quantity: 2, version: 3 }), 3),
      change(
        line(SKU.rice, { version: 4, discountPaise: 4_000 }),
        line(SKU.rice, { version: 5 }),
        4,
        'riceOffer',
      ),
    ],
  }),
  'the rice offer applied': reducedView(),
  'a discount on the bread, the rice offer waiting': breadReducedView(),
  'an empty bill': view(),
  'an empty bill after a removal': view({ removed: [noBread] }),
  'one line': view({ lines: [line(SKU.bread)] }),
  'bread removed': view({
    lines: withoutBread(),
    removed: [noBread],
    changes: [change(line(SKU.bread), noBread)],
  }),
  'bread removed and scanned again': view({
    lines: [...withoutBread(), line(SKU.bread, { lineId: lineIdOf(SKU.bread, 2) })],
    removed: [noBread],
  }),
  'a quantity missing': viewMissing('quantity'),
  'a unit price missing': viewMissing('unitPricePaise'),
  'a line price missing': viewMissing('linePricePaise'),
  'a discount missing': viewMissing('discountPaise'),
  'a total missing': sampleView({ totalPaise: Number.NaN }),
  'prices incomplete': reducedView({ pricesComplete: false }),
  'discounts incomplete': reducedView({ discountsComplete: false }),
  "the store's list unreadable": sampleView({ store: null }),
  "the store's list unreadable, a discount on the bill": reducedView({ store: null }),
  "the store's list without rice": sampleView({
    store: [SKU.coffee, SKU.bread, SKU.tea, SKU.filterCoffee].map((sku) => storeItem(sku)),
  }),
  'a value of the list missing': sampleView({
    store: [
      storeItem(SKU.rice, { offerPaise: Number.NaN }),
      storeItem(SKU.filterCoffee, { unitPricePaise: Number.NaN }),
    ],
  }),
  'an offer above the price': sampleView({
    store: [
      ...[SKU.coffee, SKU.bread, SKU.tea].map((sku) => storeItem(sku)),
      storeItem(SKU.rice, { offerPaise: 40_001 }),
    ],
  }),
  'every item of the store': view({ lines: Object.values(SKU).map((sku) => line(sku)) }),
  'nine lines': nineLineView(),
  'a closed checkout': sampleView({ state: 'CLOSED' }),
  'not linked': UNAVAILABLE.notLinked,
  stale: UNAVAILABLE.stale,
  gap: UNAVAILABLE.gap,
} as const satisfies Readonly<Record<string, BasketView>>;

/** Items by name: none, one, several, one off the bill and one nobody knows. */
const NAMED: readonly (readonly ItemKey[])[] = [
  [],
  [keyOf(SKU.rice)],
  [keyOf(SKU.bread)],
  [keyOf(SKU.filterCoffee)],
  [NOBODY_KNOWS],
  [keyOf(SKU.coffee), keyOf(SKU.rice)],
  [keyOf(SKU.rice), keyOf(SKU.bread), keyOf(SKU.filterCoffee), NOBODY_KNOWS],
];
const NUMBERS = [0, 1, 2, -1, 3, 99, 100, -99, 0.5, Number.NaN];

/**
 * Every ask over every scope, with several lists of named items and several numbers, and every ask
 * about an item that the words of the caller leave open.
 */
export function everyOpenQuestion(): readonly OpenQuestion[] {
  return OPEN_ASKS.flatMap((ask) => {
    const numbers = ask === 'totalIfQuantity' || ask === 'totalIfChange' ? NUMBERS : [0];
    const unclear: OpenQuestion = { ask, of: 'named', items: [], number: 0, unclear: true };
    const clear = QUESTION_SCOPES.flatMap((of) =>
      (of === 'named' ? NAMED : [[]]).flatMap((items) =>
        numbers.map((number): OpenQuestion => ({ ask, of, items, number })),
      ),
    );
    return [...clear, unclear];
  });
}

/** Every amount in some words, as it is said. */
export const AMOUNT_SAID =
  /(?:(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|lakh|crore) )+(?:rupees?|paise|paisa)(?: and [a-z ]+? (?:paise|paisa))?/g;

const AT = Date.UTC(2026, 0, 5, 9, 30);

function decisionOf(status: RequestStatus, origin: VerifiedOrigin): LineRequest['decision'] {
  switch (status) {
    case 'DISCUSS':
      return 'discuss';
    case 'APPROVED_PENDING':
    case 'UNCERTAIN':
    case 'FAILED':
      return 'approved';
    case 'DECLINED':
      return 'declined';
    case 'REVIEWED_NO_CHANGE':
      return 'reviewedNoChange';
    case 'VERIFIED':
      return origin === 'COMMAND' ? 'approved' : null;
    default:
      return null;
  }
}

/** A record of a request to change or review a line, in a status, valid by the contracts schema. */
export function request(
  status: RequestStatus,
  options: {
    readonly kind?: LineRequestKind;
    readonly lineId?: LineId;
    readonly origin?: VerifiedOrigin;
    readonly expiredReason?: ExpiredReason;
    readonly failedReason?: FailedReason;
    readonly expectedQuantity?: number;
    readonly proposedQuantity?: number;
  } = {},
): LineRequest {
  const kind = options.kind ?? 'setQuantity';
  const origin = options.origin ?? 'COMMAND';
  const decision = decisionOf(status, origin);
  const approved = decision === 'approved';
  const expectedQuantity = options.expectedQuantity ?? 2;
  const proposedQuantity =
    kind === 'setQuantity' ? (options.proposedQuantity ?? 1) : kind === 'remove' ? 0 : null;
  return LineRequestSchema.parse({
    requestId: `req-${'r'.repeat(16)}`,
    version: 1,
    basketId: `basket-${'b'.repeat(16)}`,
    generation: 0,
    lineId: options.lineId ?? lineIdOf(SKU.coffee),
    kind,
    expected: {
      lineVersion: 1,
      quantity: expectedQuantity,
      unitPricePaise: unitPrice(SKU.coffee),
      discountPaise: 0,
    },
    proposedQuantity,
    status,
    decision,
    commandId: approved ? `cmd-${'c'.repeat(16)}` : null,
    origin: status === 'VERIFIED' ? origin : null,
    expiredReason: status === 'EXPIRED' ? (options.expiredReason ?? 'timeout') : null,
    failedReason: status === 'FAILED' ? (options.failedReason ?? 'registerRejected') : null,
    observed:
      status === 'VERIFIED'
        ? { revision: 2, lineVersion: 2, quantity: proposedQuantity ?? 1, discountPaise: 0 }
        : null,
    timestamps: {
      queuedAt: AT,
      approvedAt: approved ? AT + 1000 : null,
      closedAt: isTerminalRequestStatus(status) ? AT + 2000 : null,
      updatedAt: AT + 2000,
    },
  });
}

/* ------------------------------------------------------------------------------------------ *
 * Requests that change or review no line
 * ------------------------------------------------------------------------------------------ */

/** The shapes a request has beside the four kinds that change or review a line. */
export const MORE_SHAPES = ['an addition', 'a topic about a line', 'a topic alone'] as const;
export type MoreShape = (typeof MORE_SHAPES)[number];

/** The statuses each of these shapes can have, by the contracts schema. */
export const MORE_STATUSES: Readonly<Record<MoreShape, readonly RequestStatus[]>> = {
  'an addition': REQUEST_STATUSES.filter((status) => status !== 'REVIEWED_NO_CHANGE'),
  'a topic about a line': TOPIC_REQUEST_STATUSES,
  'a topic alone': TOPIC_REQUEST_STATUSES,
};

/** What a status leaves open: how a request was verified, and why it expired or failed. */
interface Outcome {
  readonly origin?: VerifiedOrigin;
  readonly expiredReason?: ExpiredReason;
  readonly failedReason?: FailedReason;
}

/** The fields that tell a request and its status, whatever it is bound to, as `request` has them. */
function statusFields(status: RequestStatus, outcome: Outcome) {
  const kind = status === 'REVIEWED_NO_CHANGE' ? 'priceReview' : 'setQuantity';
  const of = request(status, { ...outcome, kind });
  return {
    requestId: of.requestId,
    version: of.version,
    basketId: of.basketId,
    generation: of.generation,
    status: of.status,
    decision: of.decision,
    commandId: of.commandId,
    origin: of.origin,
    expiredReason: of.expiredReason,
    failedReason: of.failedReason,
    timestamps: of.timestamps,
  };
}

/**
 * A record of a request to add two packets of instant coffee, or another item and number, in a
 * status, valid by the contracts schema. Verified, the register showed a line of it with that number;
 * stale, with one more, or with `shown`, which is null for a bill that has none of it any more.
 */
export function additionRequest(
  status: RequestStatus,
  options: Outcome & {
    readonly sku?: string;
    readonly quantity?: number;
    readonly shown?: number | null;
  } = {},
): Request {
  const { sku: of = SKU.coffee, quantity = 2, shown = quantity + 1, ...outcome } = options;
  const { sku, variant } = item(of);
  const count = status === 'VERIFIED' ? quantity : shown;
  const line = { lineId: lineIdOf(of), lineVersion: 1, discountPaise: 0 };
  const settledFromTheBill = status === 'VERIFIED' || status === 'STALE';
  return RequestSchema.parse({
    ...statusFields(status, outcome),
    kind: 'addItem',
    sku,
    variant,
    quantity,
    sentAtRevision: 1,
    observed: settledFromTheBill
      ? { revision: 2, activeLine: count === null ? null : { ...line, quantity: count } }
      : null,
  });
}

/**
 * A record of a topic for the cashier, in a status, valid by the contracts schema: alone, or about
 * a line that had this discount when the shopper confirmed it.
 */
export function topicRequest(
  status: RequestStatus,
  options: Outcome & {
    readonly topic?: RequestTopic;
    readonly lineId?: LineId;
    readonly discountPaise?: number;
  } = {},
): Request {
  const { topic = 'itemQuestion', lineId, discountPaise = 0, ...outcome } = options;
  const expected = { ...request('QUEUED').expected, discountPaise };
  return RequestSchema.parse({
    ...statusFields(status, outcome),
    kind: 'topic',
    topic,
    observed: null,
    ...(lineId === undefined ? {} : { lineId, expected }),
  });
}

/**
 * Every request of a shape in a status: by command and by hand when verified, for each reason when
 * expired or failed, for each topic, and for an addition that is stale from a bill with more of the
 * item than it asked for, with fewer and with none any more. A topic about a line is about the line
 * of instant coffee, confirmed with and without a discount on it. Throws for a status the contracts
 * refuse the shape.
 */
export function moreRequests(shape: MoreShape, status: RequestStatus): readonly Request[] {
  const outcomes: readonly Outcome[] =
    status === 'VERIFIED'
      ? VERIFIED_ORIGINS.map((origin) => ({ origin }))
      : status === 'EXPIRED'
        ? EXPIRED_REASONS.map((expiredReason) => ({ expiredReason }))
        : status === 'FAILED'
          ? FAILED_REASONS.map((failedReason) => ({ failedReason }))
          : [{}];
  return outcomes.flatMap((outcome) => {
    switch (shape) {
      case 'an addition':
        return status === 'STALE'
          ? [3, 1, null].map((shown) => additionRequest(status, { shown }))
          : [additionRequest(status, outcome)];
      case 'a topic about a line':
        return LINE_TOPICS.flatMap((topic) =>
          [0, 4_000].map((discountPaise) =>
            topicRequest(status, {
              ...outcome,
              topic,
              lineId: lineIdOf(SKU.coffee),
              discountPaise,
            }),
          ),
        );
      case 'a topic alone':
        return REQUEST_TOPICS.map((topic) => topicRequest(status, { ...outcome, topic }));
    }
  });
}
