/*
 * Test helpers for the query templates: views of the demo basket built from the fixture the server
 * bundles, and requests in each status that pass the contracts schema. Nothing here is used by
 * production code.
 */
import {
  LineIdSchema,
  RequestSchema,
  SizeLabelSchema,
  SkuSchema,
  VariantSchema,
  isTerminalRequestStatus,
  type BasketMode,
  type BasketState,
  type ExpiredReason,
  type FailedReason,
  type LineId,
  type Request,
  type RequestKind,
  type RequestStatus,
  type VerifiedOrigin,
} from '@hear-my-cart/contracts';

import fixture from '../../../../../../fixtures/basket.json' with { type: 'json' };
import type {
  BasketFacts,
  BasketView,
  FactsUnavailableReason,
  LineChangeFacts,
  LineFacts,
  SpokenItem,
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

const AT = Date.UTC(2026, 0, 5, 9, 30);

function decisionOf(status: RequestStatus, origin: VerifiedOrigin): Request['decision'] {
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

/** A request record in a status, valid by the contracts schema. */
export function request(
  status: RequestStatus,
  options: {
    readonly kind?: RequestKind;
    readonly lineId?: LineId;
    readonly origin?: VerifiedOrigin;
    readonly expiredReason?: ExpiredReason;
    readonly failedReason?: FailedReason;
    readonly expectedQuantity?: number;
    readonly proposedQuantity?: number;
  } = {},
): Request {
  const kind = options.kind ?? 'setQuantity';
  const origin = options.origin ?? 'COMMAND';
  const decision = decisionOf(status, origin);
  const approved = decision === 'approved';
  const expectedQuantity = options.expectedQuantity ?? 2;
  const proposedQuantity =
    kind === 'setQuantity' ? (options.proposedQuantity ?? 1) : kind === 'remove' ? 0 : null;
  return RequestSchema.parse({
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
