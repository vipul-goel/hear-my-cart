import { z } from 'zod';
import {
  BasketIdSchema,
  CallHandleSchema,
  CallSidSchema,
  CommandIdSchema,
  DraftIdSchema,
  EpochMsSchema,
  GenerationSchema,
  LaneLabelSchema,
  LineIdSchema,
  PaiseSchema,
  QuantitySchema,
  RequestIdSchema,
  RevisionSchema,
  SizeLabelSchema,
  SkuSchema,
  TurnIdSchema,
  VariantSchema,
  VersionSchema,
  type LineId,
} from './ids.js';

/*
 * Enumerations shared by the records, the register protocol and the event log.
 */

export const BASKET_MODES = ['staffed', 'solo'] as const;
export const BasketModeSchema = z.enum(BASKET_MODES);
export type BasketMode = z.infer<typeof BasketModeSchema>;

export const BASKET_STATES = ['SCANNING', 'READY', 'CLOSED'] as const;
export const BasketStateSchema = z.enum(BASKET_STATES);
export type BasketState = z.infer<typeof BasketStateSchema>;

/** Freshness of the register source, from its heartbeat. Solo baskets are always live. */
export const SOURCE_HEALTH_VALUES = ['live', 'stale'] as const;
export const SourceHealthSchema = z.enum(SOURCE_HEALTH_VALUES);
export type SourceHealth = z.infer<typeof SourceHealthSchema>;

/**
 * The four request kinds that are bound to one line of the bill: absolute quantity, removal, price
 * review and discount review.
 */
export const LINE_REQUEST_KINDS = [
  'setQuantity',
  'remove',
  'priceReview',
  'discountReview',
] as const;
export const LineRequestKindSchema = z.enum(LINE_REQUEST_KINDS);
export type LineRequestKind = z.infer<typeof LineRequestKindSchema>;

/**
 * The six request kinds: the four bound to a line, then `addItem`, which asks for an item of the
 * store that has no active line on the bill, and `topic`, which asks for the cashier's attention
 * and never changes the bill.
 */
export const REQUEST_KINDS = [...LINE_REQUEST_KINDS, 'addItem', 'topic'] as const;
export const RequestKindSchema = z.enum(REQUEST_KINDS);
export type RequestKind = z.infer<typeof RequestKindSchema>;

/**
 * What a `topic` request can be about, a closed list: a question about an item; a different one of
 * an item, for example for a damaged packet; an item that is not in the store's list; a bag; help
 * with packing or carrying; a question about paying; a question about the receipt; please wait a
 * moment; and the shopper would like to talk to the cashier.
 */
export const REQUEST_TOPICS = [
  'itemQuestion',
  'itemReplacement',
  'itemNotInStore',
  'bag',
  'packingHelp',
  'payment',
  'receipt',
  'wait',
  'talk',
] as const;
export const RequestTopicSchema = z.enum(REQUEST_TOPICS);
export type RequestTopic = z.infer<typeof RequestTopicSchema>;

/** The topics that may name a line of the bill. Each may also come without one. */
export const LINE_TOPICS = ['itemQuestion', 'itemReplacement'] as const;
export const LineTopicSchema = z.enum(LINE_TOPICS);
export type LineTopic = z.infer<typeof LineTopicSchema>;

/** The lowest quantity an `addItem` request may ask for. The highest is `MAX_QUANTITY`. */
export const MIN_ADD_QUANTITY = 1;

/** How many of an item an `addItem` request asks for: a whole number from 1 to 99. */
export const AddQuantitySchema = QuantitySchema.min(MIN_ADD_QUANTITY);
export type AddQuantity = z.infer<typeof AddQuantitySchema>;

/** Request states that are unresolved. Only one open request is allowed per basket. */
export const OPEN_REQUEST_STATUSES = [
  'QUEUED',
  'DELIVERED',
  'DISCUSS',
  'APPROVED_PENDING',
  'UNCERTAIN',
] as const;

/** Request states that can never be overwritten. */
export const TERMINAL_REQUEST_STATUSES = [
  'VERIFIED',
  'REVIEWED_NO_CHANGE',
  'DECLINED',
  'WITHDRAWN',
  'STALE',
  'EXPIRED',
  'FAILED',
] as const;

export const REQUEST_STATUSES = [...OPEN_REQUEST_STATUSES, ...TERMINAL_REQUEST_STATUSES] as const;
export const RequestStatusSchema = z.enum(REQUEST_STATUSES);
export type RequestStatus = z.infer<typeof RequestStatusSchema>;

export const OpenRequestStatusSchema = z.enum(OPEN_REQUEST_STATUSES);
export type OpenRequestStatus = z.infer<typeof OpenRequestStatusSchema>;

export const TerminalRequestStatusSchema = z.enum(TERMINAL_REQUEST_STATUSES);
export type TerminalRequestStatus = z.infer<typeof TerminalRequestStatusSchema>;

const OPEN_STATUS_SET: ReadonlySet<RequestStatus> = new Set(OPEN_REQUEST_STATUSES);

export function isOpenRequestStatus(status: RequestStatus): status is OpenRequestStatus {
  return OPEN_STATUS_SET.has(status);
}

export function isTerminalRequestStatus(status: RequestStatus): status is TerminalRequestStatus {
  return !OPEN_STATUS_SET.has(status);
}

/** How a VERIFIED result came about: the approved register command, or a manual edit. */
export const VERIFIED_ORIGINS = ['COMMAND', 'MANUAL'] as const;
export const VerifiedOriginSchema = z.enum(VERIFIED_ORIGINS);
export type VerifiedOrigin = z.infer<typeof VerifiedOriginSchema>;

/** Why an unapproved request expired. A cashier session never expires under an active caller. */
export const EXPIRED_REASONS = ['timeout', 'callEnded', 'laneReset', 'laneCancelled'] as const;
export const ExpiredReasonSchema = z.enum(EXPIRED_REASONS);
export type ExpiredReason = z.infer<typeof ExpiredReasonSchema>;

/**
 * Why an approved write was definitively rejected, from the guards checked with the write: the
 * basket was no longer open for changes (it was closed); the resulting quantity would leave 0 to
 * 99; the rice offer was not applicable to the line (not the rice line, no positive quantity, or an
 * offer already present that does not match the request); or the register rejected the write for
 * a reason no guard names. A rejection because the bound line changed is STALE, or VERIFIED with
 * origin MANUAL when the line already meets the request, never FAILED. The same holds for an
 * addition rejected because its item already had an active line.
 */
export const FAILED_REASONS = [
  'basketClosed',
  'quantityOutOfRange',
  'offerNotApplicable',
  'registerRejected',
] as const;
export const FailedReasonSchema = z.enum(FAILED_REASONS);
export type FailedReason = z.infer<typeof FailedReasonSchema>;

/** The cashier's most recent decision on a request card. */
export const CASHIER_DECISIONS = ['approved', 'discuss', 'declined', 'reviewedNoChange'] as const;
export const CashierDecisionSchema = z.enum(CASHIER_DECISIONS);
export type CashierDecision = z.infer<typeof CashierDecisionSchema>;

/** States of the consent gate for a draft's readback. */
export const READBACK_STATES = ['reading', 'armed', 'consumed', 'cancelled', 'expired'] as const;
export const ReadbackStateSchema = z.enum(READBACK_STATES);
export type ReadbackState = z.infer<typeof ReadbackStateSchema>;

/** One input mode is active at a time on a call. */
export const INPUT_MODES = ['menu', 'codeDigits', 'quantityDigits', 'conversation'] as const;
export const InputModeSchema = z.enum(INPUT_MODES);
export type InputMode = z.infer<typeof InputModeSchema>;

/**
 * Pairing as seen from a call: not paired; a code reserved and its store and lane read back;
 * confirmed by the shopper and waiting for the cashier; linked to a lane; or a solo demo basket.
 */
export const CALL_PAIRING_STATES = ['unpaired', 'reserved', 'confirmed', 'linked', 'solo'] as const;
export const CallPairingStateSchema = z.enum(CALL_PAIRING_STATES);
export type CallPairingState = z.infer<typeof CallPairingStateSchema>;

/**
 * Pairing as seen from a lane: no code; a code issued and shown; reserved by a call; confirmed by
 * the shopper and offered to the cashier; linked; or void, after which a new code can be issued.
 */
export const LANE_PAIRING_STATUSES = [
  'idle',
  'issued',
  'reserved',
  'confirmed',
  'linked',
  'void',
] as const;
export const LanePairingStatusSchema = z.enum(LANE_PAIRING_STATUSES);
export type LanePairingStatus = z.infer<typeof LanePairingStatusSchema>;

/**
 * Why a lane's pairing code became void: its 90 seconds ran out; the shopper pressed 2 at the
 * store and lane readback; the cashier rejected the pending caller; the cashier did not accept in
 * time; the caller hung up after the code matched and before the link went live (an abandoned
 * pairing); or the lane was reset, which voids everything bound to the old generation.
 */
export const PAIRING_VOID_REASONS = [
  'expired',
  'shopperRejected',
  'cashierRejected',
  'notAccepted',
  'abandoned',
  'laneReset',
] as const;
export const PairingVoidReasonSchema = z.enum(PAIRING_VOID_REASONS);
export type PairingVoidReason = z.infer<typeof PairingVoidReasonSchema>;

/*
 * Line
 */

/** Line amounts: gross is quantity times unit price; net is gross less the line discount. */
export const LineSchema = z
  .strictObject({
    lineId: LineIdSchema,
    sku: SkuSchema,
    variant: VariantSchema,
    version: VersionSchema,
    size: SizeLabelSchema,
    quantity: QuantitySchema,
    unitPricePaise: PaiseSchema.positive(),
    discountPaise: PaiseSchema,
    extendedNetPaise: PaiseSchema,
  })
  .superRefine((line, ctx) => {
    const gross = line.quantity * line.unitPricePaise;
    if (!Number.isSafeInteger(gross)) {
      ctx.addIssue({
        code: 'custom',
        path: ['unitPricePaise'],
        message: 'line amount is outside the safe integer range',
      });
      return;
    }
    if (line.discountPaise > gross) {
      ctx.addIssue({
        code: 'custom',
        path: ['discountPaise'],
        message: 'a line discount may not exceed the line amount',
      });
      return;
    }
    if (line.extendedNetPaise !== gross - line.discountPaise) {
      ctx.addIssue({
        code: 'custom',
        path: ['extendedNetPaise'],
        message: 'net amount must equal quantity times unit price less the discount',
      });
    }
  });
export type Line = z.infer<typeof LineSchema>;

/*
 * Basket
 */

export const BasketSchema = z
  .strictObject({
    id: BasketIdSchema,
    generation: GenerationSchema,
    mode: BasketModeSchema,
    lane: LaneLabelSchema.nullable(),
    revision: RevisionSchema,
    state: BasketStateSchema,
    lines: z.array(LineSchema),
    totalPaise: PaiseSchema,
    sourceHealth: SourceHealthSchema,
  })
  .superRefine((basket, ctx) => {
    if (basket.mode === 'solo' && basket.lane !== null) {
      ctx.addIssue({ code: 'custom', path: ['lane'], message: 'a solo basket has no lane' });
    }
    if (basket.mode === 'staffed' && basket.lane === null) {
      ctx.addIssue({ code: 'custom', path: ['lane'], message: 'a staffed basket has a lane' });
    }

    const lineIds = new Set<string>();
    const activeItems = new Set<string>();
    let total = 0;
    basket.lines.forEach((line, index) => {
      if (lineIds.has(line.lineId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['lines', index, 'lineId'],
          message: 'line IDs must be unique within a basket',
        });
      }
      lineIds.add(line.lineId);
      if (line.quantity > 0) {
        const item = `${line.sku}\u0000${line.variant}`;
        if (activeItems.has(item)) {
          ctx.addIssue({
            code: 'custom',
            path: ['lines', index],
            message: 'scans of the same SKU and variant aggregate on one active line',
          });
        }
        activeItems.add(item);
      }
      total += line.extendedNetPaise;
    });

    if (!Number.isSafeInteger(total) || total !== basket.totalPaise) {
      ctx.addIssue({
        code: 'custom',
        path: ['totalPaise'],
        message: 'total must equal the sum of the line net amounts',
      });
    }
  });
export type Basket = z.infer<typeof BasketSchema>;

/*
 * Call
 */

/** The most line references a call keeps for resolving follow-ups such as "it". */
export const MAX_RECENT_REFERENCES = 5;

export const CallPreferencesSchema = z.strictObject({
  /** Opt-in alert when a scan makes a quantity greater than one. */
  repeatAlerts: z.boolean(),
  /** Opt-in alert when a discount is applied. */
  discountAlerts: z.boolean(),
  /** Speech interpretation is paused with `*`; keypad controls keep working. */
  speechPaused: z.boolean(),
});
export type CallPreferences = z.infer<typeof CallPreferencesSchema>;

export const CallSchema = z
  .strictObject({
    handle: CallHandleSchema,
    callSid: CallSidSchema,
    /** Linked basket; null until the call is linked or a solo basket is created. */
    basketId: BasketIdSchema.nullable(),
    /** Generation of the linked basket; null whenever `basketId` is null. */
    generation: GenerationSchema.nullable(),
    pairingState: CallPairingStateSchema,
    inputMode: InputModeSchema,
    turnId: TurnIdSchema,
    /** Preferences: alert opt-ins and the speech pause. */
    preferences: CallPreferencesSchema,
    watchedLineId: LineIdSchema.nullable(),
    /** Recent resolved references: lines the caller referred to, most recent first. */
    recentLineIds: z.array(LineIdSchema).max(MAX_RECENT_REFERENCES),
  })
  .superRefine((call, ctx) => {
    const hasBasket = call.basketId !== null;
    if (hasBasket !== (call.generation !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['generation'],
        message: 'a linked basket and its generation are set together',
      });
    }
    const mustHaveBasket = call.pairingState === 'linked' || call.pairingState === 'solo';
    if (hasBasket !== mustHaveBasket) {
      ctx.addIssue({
        code: 'custom',
        path: ['basketId'],
        message: 'a call has a basket exactly when it is linked or in solo mode',
      });
    }
    if (!hasBasket && call.watchedLineId !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['watchedLineId'],
        message: 'a call without a basket watches no line',
      });
    }
    if (!hasBasket && call.recentLineIds.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['recentLineIds'],
        message: 'a call without a basket holds no line references',
      });
    }
  });
export type Call = z.infer<typeof CallSchema>;

/*
 * What a draft, a request and its card are bound to. Each of the three records is a closed union
 * of strict objects, one member per binding:
 *
 * - a line with its expected state, for the four kinds that change or review a line;
 * - a line, for a topic about an item that is on the bill;
 * - an item of the store that has no active line, for an addition;
 * - nothing on the bill, for a topic alone.
 *
 * Only the first two members have a `lineId`, and no member stands in for a missing line with an
 * optional, null or zero value. The guards below say which member a record is, so that a reader of
 * the bound line has to say what it does for a record without one.
 */

/** The member of a record union that is bound to a line: it has a `lineId`. */
export type LineBound<T> = Extract<T, { readonly lineId: LineId }>;

/** The members of a record union with this kind. */
export type OfKind<T, K extends RequestKind> = Extract<T, { readonly kind: K }>;

const LINE_REQUEST_KIND_SET: ReadonlySet<RequestKind> = new Set(LINE_REQUEST_KINDS);

/** True for the four kinds that change or review one line of the bill. */
export function isLineRequestKind(kind: RequestKind): kind is LineRequestKind {
  return LINE_REQUEST_KIND_SET.has(kind);
}

/**
 * True when the draft, request or card is bound to a line of the bill: one of the four line kinds,
 * or a topic about an item that is on the bill.
 */
export function isLineBound<T extends { readonly kind: RequestKind }>(
  record: T,
): record is LineBound<T> {
  return Object.hasOwn(record, 'lineId');
}

/** True when the draft, request or card is of one of the four kinds that change or review a line. */
export function isLineChange<T extends { readonly kind: RequestKind }>(
  record: T,
): record is OfKind<T, LineRequestKind> {
  return isLineRequestKind(record.kind);
}

/** True when the draft, request or card asks for an item of the store to be added to the bill. */
export function isAddition<T extends { readonly kind: RequestKind }>(
  record: T,
): record is OfKind<T, 'addItem'> {
  return record.kind === 'addItem';
}

/** True when the draft, request or card is a topic for the cashier, with or without a line. */
export function isTopic<T extends { readonly kind: RequestKind }>(
  record: T,
): record is OfKind<T, 'topic'> {
  return record.kind === 'topic';
}

/** True when the draft, request or card is a topic about an item that is on the bill. */
export function isLineTopic<T extends { readonly kind: RequestKind }>(
  record: T,
): record is LineBound<OfKind<T, 'topic'>> {
  return record.kind === 'topic' && Object.hasOwn(record, 'lineId');
}

/** True when the draft, request or card is a topic alone: it names nothing on the bill. */
export function isPlainTopic<T extends { readonly kind: RequestKind }>(
  record: T,
): record is Exclude<OfKind<T, 'topic'>, { readonly lineId: LineId }> {
  return record.kind === 'topic' && !Object.hasOwn(record, 'lineId');
}

/** Picks the two topic members of a record union apart: a strict union has no shared tag for them. */
const topicTag = () => z.looseObject({ kind: z.literal('topic') });

/*
 * A line draft and a line request share the rule for the proposed quantity.
 */

type ProposalIssue = { path: (string | number)[]; message: string };

function proposalIssue(
  kind: LineRequestKind,
  proposedQuantity: number | null,
): ProposalIssue | null {
  switch (kind) {
    case 'setQuantity':
      return proposedQuantity === null
        ? { path: ['proposedQuantity'], message: 'a quantity request needs an absolute quantity' }
        : null;
    case 'remove':
      return proposedQuantity === 0
        ? null
        : { path: ['proposedQuantity'], message: 'a removal proposes quantity zero' };
    case 'priceReview':
    case 'discountReview':
      return proposedQuantity === null
        ? null
        : { path: ['proposedQuantity'], message: 'a review proposes no quantity' };
  }
}

/*
 * Draft
 */

/** A draft of one of the four kinds that change or review a line. */
export const LineDraftSchema = z
  .strictObject({
    draftId: DraftIdSchema,
    lineId: LineIdSchema,
    /** Target line version the readback was built from. */
    lineVersion: VersionSchema,
    /** Exact request kind. */
    kind: LineRequestKindSchema,
    /** Proposed absolute quantity: set for a quantity request, zero for a removal, null for a review. */
    proposedQuantity: QuantitySchema.nullable(),
    expiresAt: EpochMsSchema,
    /** Readback state: the consent gate's state for this draft. */
    readback: ReadbackStateSchema,
  })
  .superRefine((draft, ctx) => {
    const issue = proposalIssue(draft.kind, draft.proposedQuantity);
    if (issue) ctx.addIssue({ code: 'custom', ...issue });
  });
export type LineDraft = z.infer<typeof LineDraftSchema>;

/** A draft that asks for an item of the store to be added. It names the item, never a line. */
export const AddItemDraftSchema = z.strictObject({
  draftId: DraftIdSchema,
  kind: z.literal('addItem'),
  sku: SkuSchema,
  variant: VariantSchema,
  /** How many to add: the quantity the new line is to show. */
  quantity: AddQuantitySchema,
  expiresAt: EpochMsSchema,
  /** Readback state: the consent gate's state for this draft. */
  readback: ReadbackStateSchema,
});
export type AddItemDraft = z.infer<typeof AddItemDraftSchema>;

/** A draft of a topic about an item that is on the bill. */
export const LineTopicDraftSchema = z.strictObject({
  draftId: DraftIdSchema,
  lineId: LineIdSchema,
  /** Target line version the readback was built from. */
  lineVersion: VersionSchema,
  kind: z.literal('topic'),
  topic: LineTopicSchema,
  expiresAt: EpochMsSchema,
  /** Readback state: the consent gate's state for this draft. */
  readback: ReadbackStateSchema,
});
export type LineTopicDraft = z.infer<typeof LineTopicDraftSchema>;

/** A draft of a topic alone: the topic, and nothing of the bill. */
export const PlainTopicDraftSchema = z.strictObject({
  draftId: DraftIdSchema,
  kind: z.literal('topic'),
  topic: RequestTopicSchema,
  expiresAt: EpochMsSchema,
  /** Readback state: the consent gate's state for this draft. */
  readback: ReadbackStateSchema,
});
export type PlainTopicDraft = z.infer<typeof PlainTopicDraftSchema>;

/** A draft: read back to the shopper, not yet sent. One member per binding, each strict. */
export const DraftSchema = z.discriminatedUnion('kind', [
  LineDraftSchema,
  AddItemDraftSchema,
  topicTag().pipe(z.union([LineTopicDraftSchema, PlainTopicDraftSchema])),
]);
export type Draft = z.infer<typeof DraftSchema>;

/*
 * Request
 */

/** The line state a request is bound to, captured when the shopper confirmed it. */
export const RequestExpectedLineSchema = z.strictObject({
  lineVersion: VersionSchema,
  quantity: QuantitySchema.min(1),
  unitPricePaise: PaiseSchema.positive(),
  discountPaise: PaiseSchema,
});
export type RequestExpectedLine = z.infer<typeof RequestExpectedLineSchema>;

/** The bound line as seen in the fresh snapshot that settled a request. */
export const RequestObservedLineSchema = z.strictObject({
  /** Basket revision of the snapshot that was compared. */
  revision: RevisionSchema,
  lineVersion: VersionSchema,
  quantity: QuantitySchema,
  discountPaise: PaiseSchema,
});
export type RequestObservedLine = z.infer<typeof RequestObservedLineSchema>;

export const RequestTimestampsSchema = z.strictObject({
  /** Entry to QUEUED; the 5-second receipt notice and the 120-second expiry run from here. */
  queuedAt: EpochMsSchema,
  /** The cashier's approval; the 2-second and 10-second approval timers run from here. */
  approvedAt: EpochMsSchema.nullable(),
  /** Entry to a terminal state. */
  closedAt: EpochMsSchema.nullable(),
  /** The most recent status change. */
  updatedAt: EpochMsSchema,
});
export type RequestTimestamps = z.infer<typeof RequestTimestampsSchema>;

/**
 * The item of an addition as seen in the snapshot that settled the request: its active line there,
 * or null when that snapshot showed no active line of the item.
 */
export const RequestObservedItemSchema = z.strictObject({
  /** Basket revision of the snapshot that was compared. */
  revision: RevisionSchema,
  activeLine: z
    .strictObject({
      lineId: LineIdSchema,
      lineVersion: VersionSchema,
      quantity: QuantitySchema.min(1),
      discountPaise: PaiseSchema,
    })
    .nullable(),
});
export type RequestObservedItem = z.infer<typeof RequestObservedItemSchema>;

const REVIEW_KINDS: ReadonlySet<RequestKind> = new Set(['priceReview', 'discountReview']);

type AddRequestIssue = (path: (string | number)[], message: string) => void;

/** The fields of a request that follow its lifecycle, whatever the request is bound to. */
interface RequestLifecycle {
  readonly status: RequestStatus;
  readonly decision: CashierDecision | null;
  readonly commandId: string | null;
  readonly origin: VerifiedOrigin | null;
  readonly expiredReason: ExpiredReason | null;
  readonly failedReason: FailedReason | null;
  readonly observed: object | null;
  readonly timestamps: RequestTimestamps;
}

/** The rules every request keeps between its status, the cashier's decision and its outcome. */
function lifecycleIssues(request: RequestLifecycle, add: AddRequestIssue): void {
  const terminal = isTerminalRequestStatus(request.status);
  const approved = request.decision === 'approved';

  if ((request.status === 'VERIFIED') !== (request.origin !== null)) {
    add(['origin'], 'an origin is recorded exactly when the request is VERIFIED');
  }
  if (request.status === 'VERIFIED' && request.observed === null) {
    add(['observed'], 'a VERIFIED request records the observed line');
  }
  if ((request.status === 'EXPIRED') !== (request.expiredReason !== null)) {
    add(['expiredReason'], 'a reason is recorded exactly when the request is EXPIRED');
  }
  if ((request.status === 'FAILED') !== (request.failedReason !== null)) {
    add(['failedReason'], 'a reason is recorded exactly when the request is FAILED');
  }
  if (terminal !== (request.timestamps.closedAt !== null)) {
    add(['timestamps', 'closedAt'], 'a close time is recorded exactly for a terminal status');
  }
  if (approved !== (request.commandId !== null)) {
    add(['commandId'], 'a command ID is recorded exactly when the cashier approved');
  }
  if (approved !== (request.timestamps.approvedAt !== null)) {
    add(['timestamps', 'approvedAt'], 'an approval time is recorded exactly on approval');
  }
  if (request.origin === 'COMMAND' && !approved) {
    add(['origin'], 'only an approved request can be verified by its command');
  }

  switch (request.status) {
    case 'QUEUED':
    case 'DELIVERED':
      if (request.decision !== null) add(['decision'], 'no cashier decision has been made yet');
      break;
    case 'DISCUSS':
      if (request.decision !== 'discuss') add(['decision'], 'DISCUSS follows Check with shopper');
      break;
    case 'APPROVED_PENDING':
    case 'UNCERTAIN':
    case 'FAILED':
      if (!approved) add(['decision'], `${request.status} follows an approval`);
      break;
    case 'DECLINED':
      if (request.decision !== 'declined') add(['decision'], 'DECLINED follows a decline');
      break;
    case 'REVIEWED_NO_CHANGE':
      if (request.decision !== 'reviewedNoChange') {
        add(['decision'], 'REVIEWED_NO_CHANGE follows a review closed with no change');
      }
      break;
    case 'WITHDRAWN':
    case 'EXPIRED':
      if (request.decision !== null && request.decision !== 'discuss') {
        add(['decision'], `${request.status} applies only before a cashier decision`);
      }
      break;
    case 'VERIFIED':
    case 'STALE':
      if (request.decision === 'declined' || request.decision === 'reviewedNoChange') {
        add(['decision'], `${request.status} cannot follow a decline or a closed review`);
      }
      break;
  }
}

/** A request of one of the four kinds that change or review a line. */
export const LineRequestSchema = z
  .strictObject({
    requestId: RequestIdSchema,
    version: VersionSchema,
    /** Basket reference: the basket and the generation the request belongs to. */
    basketId: BasketIdSchema,
    generation: GenerationSchema,
    /** Line reference: the original line the request is bound to. */
    lineId: LineIdSchema,
    /** Intent: the exact request kind. */
    kind: LineRequestKindSchema,
    /** Expected state of the bound line. */
    expected: RequestExpectedLineSchema,
    /** Proposed value: the absolute target quantity, zero for a removal, null for a review. */
    proposedQuantity: QuantitySchema.nullable(),
    status: RequestStatusSchema,
    /** Decision: the cashier's most recent decision on the card, or null if none yet. */
    decision: CashierDecisionSchema.nullable(),
    /** The approved register command; set exactly when the cashier approved. */
    commandId: CommandIdSchema.nullable(),
    /** Observed outcome: how a VERIFIED result came about. Null in every other status. */
    origin: VerifiedOriginSchema.nullable(),
    /** Observed outcome: why the request EXPIRED. Null in every other status. */
    expiredReason: ExpiredReasonSchema.nullable(),
    /** Observed outcome: why the approved write FAILED, as spoken to the shopper. Null otherwise. */
    failedReason: FailedReasonSchema.nullable(),
    /** Observed outcome and revision: the bound line in the snapshot that settled the request. */
    observed: RequestObservedLineSchema.nullable(),
    /** Timestamps of the lifecycle. */
    timestamps: RequestTimestampsSchema,
  })
  .superRefine((request, ctx) => {
    const add = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: 'custom', path, message });

    const proposal = proposalIssue(request.kind, request.proposedQuantity);
    if (proposal) add(proposal.path, proposal.message);
    if (request.kind === 'setQuantity' && request.proposedQuantity === request.expected.quantity) {
      add(['proposedQuantity'], 'a request to keep the current quantity is not a request');
    }

    lifecycleIssues(request, add);

    if (request.decision === 'reviewedNoChange' && !REVIEW_KINDS.has(request.kind)) {
      add(['decision'], 'only a review can be closed with no change');
    }
    if (request.decision === 'approved' && request.kind === 'priceReview') {
      add(['decision'], 'a price review has no change to approve');
    }
  });
export type LineRequest = z.infer<typeof LineRequestSchema>;

/**
 * A request for an item of the store to be added. It is bound to the item and to the basket
 * revision at which it was sent, never to a line: the item had no active line then. Only an active
 * line of that item with exactly the quantity asked for, in a later snapshot, verifies it.
 */
export const AddItemRequestSchema = z
  .strictObject({
    requestId: RequestIdSchema,
    version: VersionSchema,
    /** Basket reference: the basket and the generation the request belongs to. */
    basketId: BasketIdSchema,
    generation: GenerationSchema,
    kind: z.literal('addItem'),
    /** The item of the store to add. */
    sku: SkuSchema,
    variant: VariantSchema,
    /** How many to add: the quantity the new line is to show. */
    quantity: AddQuantitySchema,
    /** The basket revision at which the request was sent. Only a later snapshot settles it. */
    sentAtRevision: RevisionSchema,
    status: RequestStatusSchema,
    /** Decision: the cashier's most recent decision on the card, or null if none yet. */
    decision: CashierDecisionSchema.nullable(),
    /** The approved register command; set exactly when the cashier approved. */
    commandId: CommandIdSchema.nullable(),
    /** Observed outcome: how a VERIFIED result came about. Null in every other status. */
    origin: VerifiedOriginSchema.nullable(),
    /** Observed outcome: why the request EXPIRED. Null in every other status. */
    expiredReason: ExpiredReasonSchema.nullable(),
    /** Observed outcome: why the approved write FAILED, as spoken to the shopper. Null otherwise. */
    failedReason: FailedReasonSchema.nullable(),
    /** Observed outcome and revision: the item in the snapshot that settled the request. */
    observed: RequestObservedItemSchema.nullable(),
    /** Timestamps of the lifecycle. */
    timestamps: RequestTimestampsSchema,
  })
  .superRefine((request, ctx) => {
    const add: AddRequestIssue = (path, message) => ctx.addIssue({ code: 'custom', path, message });

    lifecycleIssues(request, add);

    if (request.decision === 'reviewedNoChange') {
      add(['decision'], 'an addition is approved or declined, never closed with no change');
    }
    const { observed } = request;
    if (observed === null) return;
    const shown = observed.activeLine?.quantity ?? null;
    if (request.status === 'VERIFIED') {
      if (shown !== request.quantity) {
        add(['observed', 'activeLine'], 'a VERIFIED addition shows exactly the quantity asked for');
      }
      if (observed.revision <= request.sentAtRevision) {
        add(['observed', 'revision'], 'only a snapshot later than the request verifies it');
      }
    }
    if (request.status === 'STALE' && shown === request.quantity) {
      add(['observed', 'activeLine'], 'a bill that shows what was asked for is never a conflict');
    }
  });
export type AddItemRequest = z.infer<typeof AddItemRequestSchema>;

/**
 * The statuses a topic can have. Nothing is approved, written or compared for a topic, so it is
 * never APPROVED_PENDING, UNCERTAIN, VERIFIED, STALE or FAILED.
 */
export const TOPIC_REQUEST_STATUSES = [
  'QUEUED',
  'DELIVERED',
  'DISCUSS',
  'REVIEWED_NO_CHANGE',
  'DECLINED',
  'WITHDRAWN',
  'EXPIRED',
] as const satisfies readonly RequestStatus[];

const TOPIC_STATUS_SET: ReadonlySet<RequestStatus> = new Set(TOPIC_REQUEST_STATUSES);

/** True for a status a topic can have. */
export function isTopicRequestStatus(status: RequestStatus): boolean {
  return TOPIC_STATUS_SET.has(status);
}

/** The fields of a topic request besides what it is bound to. */
const topicRequestFields = {
  requestId: RequestIdSchema,
  version: VersionSchema,
  /** Basket reference: the basket and the generation the request belongs to. */
  basketId: BasketIdSchema,
  generation: GenerationSchema,
  kind: z.literal('topic'),
  status: RequestStatusSchema,
  /** Decision: the cashier's most recent decision on the card, or null if none yet. */
  decision: CashierDecisionSchema.nullable(),
  /** A topic is never approved, so it has no register command. */
  commandId: z.null(),
  /** A topic is never VERIFIED. */
  origin: z.null(),
  /** Observed outcome: why the request EXPIRED. Null in every other status. */
  expiredReason: ExpiredReasonSchema.nullable(),
  /** A topic is never FAILED. */
  failedReason: z.null(),
  /** Nothing on the bill settles a topic, so nothing is observed for it. */
  observed: z.null(),
  /** Timestamps of the lifecycle. */
  timestamps: RequestTimestampsSchema,
};

/** The rules of a topic: it asks nothing of the bill, so nothing approves or settles it. */
function topicIssues(request: RequestLifecycle, add: AddRequestIssue): void {
  lifecycleIssues(request, add);
  if (request.decision === 'approved') {
    add(['decision'], 'a topic has no change to approve');
  }
  if (!isTopicRequestStatus(request.status)) {
    add(['status'], `a topic changes nothing on the bill, so it is never ${request.status}`);
  }
}

/**
 * A topic about an item that is on the bill. It is bound to the line as the four line kinds are,
 * but no change of that line ends or settles it.
 */
export const LineTopicRequestSchema = z
  .strictObject({
    ...topicRequestFields,
    topic: LineTopicSchema,
    /** Line reference: the line the topic is about. */
    lineId: LineIdSchema,
    /** State of that line when the shopper confirmed the request. */
    expected: RequestExpectedLineSchema,
  })
  .superRefine((request, ctx) => {
    topicIssues(request, (path, message) => ctx.addIssue({ code: 'custom', path, message }));
  });
export type LineTopicRequest = z.infer<typeof LineTopicRequestSchema>;

/** A topic alone: the topic, and nothing of the bill. */
export const PlainTopicRequestSchema = z
  .strictObject({
    ...topicRequestFields,
    topic: RequestTopicSchema,
  })
  .superRefine((request, ctx) => {
    topicIssues(request, (path, message) => ctx.addIssue({ code: 'custom', path, message }));
  });
export type PlainTopicRequest = z.infer<typeof PlainTopicRequestSchema>;

/**
 * A submitted request. One member per binding, each strict: a line request, an addition, a topic
 * about a line, or a topic alone.
 */
export const RequestSchema = z.discriminatedUnion('kind', [
  LineRequestSchema,
  AddItemRequestSchema,
  topicTag().pipe(z.union([LineTopicRequestSchema, PlainTopicRequestSchema])),
]);
export type Request = z.infer<typeof RequestSchema>;
