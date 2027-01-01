/**
 * The request reducer of one basket generation. The rules are in `api.ts`; the lifecycle table is
 * `transitions.ts`; the timers are `deadlines.ts`.
 *
 * Choices this implementation makes where the contract leaves room:
 * - A refused or ignored action returns the input book itself and no effects. Nothing the action
 *   asked for happens, and no identifier is minted.
 * - A cashier decision or a withdrawal is checked in this order: the request exists (`notFound`),
 *   its version is the one the action was made against (`staleVersion`), then the lifecycle table
 *   and the request kind (`notAllowed`). A decision on a closed request at its current version is
 *   `notAllowed`.
 * - A receipt, deadline or verdict for a closed request is ignored. A deadline of another basket
 *   or generation is `wrongScope`; one for a draft that is not the current draft, or for a request
 *   that is not open, is ignored.
 * - A line handed to `draft` must pass the contracts line schema and have a positive quantity
 *   (`lineNotActive` otherwise), and the card facts must name the item as a card can show it
 *   (`notAllowed` otherwise). `submit` and `approve` compare every field of the line they are
 *   handed with the line the draft or request is bound to: any difference is `targetChanged` or
 *   `lineChanged`.
 * - Which member of `draft`, `submit` or `approve` an action is, is read from the action itself:
 *   one with a `line` is about a line, one with an `item` about an addition, one with neither
 *   about a topic alone. A `submit` or `approve` of another member than the draft or request is
 *   bound to is `targetChanged` or `lineChanged`, as a changed target is.
 * - A draft of an addition is checked in this order: the catalog lists the item (`unknownItem`:
 *   no facts, or an item a record could not name), the item has no active line (`itemOnBill`),
 *   the facts are what a card can show (`notAllowed`), the quantity is 1 to 99
 *   (`quantityOutOfRange`). Anything but null as the item's active line counts as a line.
 * - A verdict is read field by field: an observed line or reason the contracts schemas refuse
 *   makes it `unproven`. A verdict for an addition must carry what was observed of its item; one
 *   that carries an observed line is `unproven`, and the other way round.
 * - A topic is built only with the statuses and decisions a topic can have. The guards of
 *   `approve` and `settle` keep every other away; if one were ever asked for, the reducer would
 *   throw rather than record a topic as approved or settled.
 * - Every record the reducer creates is frozen, so a closed request cannot be edited in place.
 */
import {
  AddItemCardSchema,
  AddQuantitySchema,
  CardItemNameSchema,
  FailedReasonSchema,
  LineSchema,
  LineTopicSchema,
  QuantitySchema,
  RequestObservedItemSchema,
  RequestObservedLineSchema,
  RequestTopicSchema,
  RevisionSchema,
  SkuSchema,
  VariantSchema,
  VerifiedOriginSchema,
  isTerminalRequestStatus,
  isTopicRequestStatus,
  type AddItemDraft,
  type AddItemRequest,
  type BasketState,
  type CashierDecision,
  type CommandId,
  type DraftId,
  type EpochMs,
  type ExpiredReason,
  type FailedReason,
  type Line,
  type LineDraft,
  type LineRequest,
  type LineRequestKind,
  type LineTopicDraft,
  type LineTopicRequest,
  type PlainTopicDraft,
  type PlainTopicRequest,
  type Quantity,
  type Request,
  type RequestId,
  type RequestKind,
  type RequestObservedItem,
  type RequestObservedLine,
  type RequestStatus,
  type RequestTimestamps,
  type VerifiedOrigin,
} from '@hear-my-cart/contracts';
import type { CommandScope, RegisterCommand } from '../commands/api.js';
import type {
  AnnounceEffect,
  Announcement,
  BasketScope,
  CardEffect,
  DomainContext,
  DraftTimer,
  Effect,
  PublishEffect,
  RequestDeadline,
  RequestTimer,
  Step,
} from '../effects.js';
import type { Settlement } from '../reconcile/api.js';
import {
  DRAFT_EXPIRY_MS,
  FIRST_REQUEST_VERSION,
  type AddItemDraftEntry,
  type AddItemEntry,
  type CardFacts,
  type CodeIssueCheck,
  type DraftEntry,
  type ItemDraftAction,
  type ItemFacts,
  type ItemNow,
  type LineDraftAction,
  type LineDraftEntry,
  type LineRequestEntry,
  type LineTopicDraftEntry,
  type LineTopicEntry,
  type PlainTopicDraftEntry,
  type PlainTopicEntry,
  type Proposal,
  type RequestAction,
  type RequestBook,
  type RequestEntry,
  type RequestRefusal,
  type TerminateReason,
  type TopicDraftAction,
} from './api.js';
import { availableOffer, cardOf, meetsAddedItem, meetsTarget } from './cards.js';
import {
  NOTICE_STATUS,
  cancelDraftTimer,
  isNoticeDeadline,
  noticeAnnouncement,
  startDraftTimer,
  timerChanges,
} from './deadlines.js';
import {
  isAddItemDraftEntry,
  isAddItemEntry,
  isLineBoundEntry,
  isLineDraftEntry,
  isLineRequestEntry,
  isLineTopicDraftEntry,
  isLineTopicEntry,
} from './entries.js';
import { nextStatus, type LifecycleEvent } from './transitions.js';

type RequestStep = Step<RequestBook, RequestRefusal>;
type ActionOf<T extends RequestAction['type']> = Extract<RequestAction, { readonly type: T }>;
type DecisionAction = ActionOf<'discuss' | 'approve' | 'decline' | 'closeReview' | 'withdraw'>;

const TERMINATE_REASONS: ReadonlySet<string> = new Set<TerminateReason>([
  'callEnded',
  'laneReset',
  'laneCancelled',
]);

/*
 * Records
 */

/** Freezes `value` in place and returns it with its own type. */
function frozen<T extends object>(value: T): T {
  Object.freeze(value);
  return value;
}

export function newBook(scope: BasketScope): RequestBook {
  return frozen<RequestBook>({
    basketId: scope.basketId,
    generation: scope.generation,
    draft: null,
    open: null,
    closed: frozen<RequestEntry[]>([]),
    callEnded: frozen<RequestId[]>([]),
  });
}

function withBook(
  book: RequestBook,
  changes: {
    readonly draft?: DraftEntry | null;
    readonly open?: RequestEntry | null;
    readonly closed?: readonly RequestEntry[];
    readonly callEnded?: readonly RequestId[];
  },
): RequestBook {
  return frozen<RequestBook>({
    basketId: book.basketId,
    generation: book.generation,
    draft: changes.draft === undefined ? book.draft : changes.draft,
    open: changes.open === undefined ? book.open : changes.open,
    closed: changes.closed ?? book.closed,
    callEnded: changes.callEnded ?? book.callEnded,
  });
}

/**
 * True once the request's call ended while it was approved: from then on the book announces
 * nothing more about it.
 */
function callHasEnded(book: RequestBook, requestId: RequestId): boolean {
  return book.callEnded.includes(requestId);
}

function isApproved(status: RequestStatus): boolean {
  return status === 'APPROVED_PENDING' || status === 'UNCERTAIN';
}

/** The open request while it is APPROVED_PENDING or UNCERTAIN, for pairing to wait on. */
export function codeIssueCheck(book: RequestBook): CodeIssueCheck {
  const { open } = book;
  const settlingRequest =
    open !== null && isApproved(open.request.status) ? open.request.requestId : null;
  return frozen<CodeIssueCheck>({
    basketId: book.basketId,
    generation: book.generation,
    settlingRequest,
  });
}

export function findEntry(book: RequestBook, requestId: RequestId): RequestEntry | null {
  if (book.open !== null && book.open.request.requestId === requestId) return book.open;
  for (let index = book.closed.length - 1; index >= 0; index -= 1) {
    const entry = book.closed[index];
    if (entry !== undefined && entry.request.requestId === requestId) return entry;
  }
  return null;
}

function copyLine(line: Line): Line {
  return frozen<Line>({
    lineId: line.lineId,
    sku: line.sku,
    variant: line.variant,
    version: line.version,
    size: line.size,
    quantity: line.quantity,
    unitPricePaise: line.unitPricePaise,
    discountPaise: line.discountPaise,
    extendedNetPaise: line.extendedNetPaise,
  });
}

function sameLine(a: Line, b: Line): boolean {
  return (
    a.lineId === b.lineId &&
    a.version === b.version &&
    a.sku === b.sku &&
    a.variant === b.variant &&
    a.size === b.size &&
    a.quantity === b.quantity &&
    a.unitPricePaise === b.unitPricePaise &&
    a.discountPaise === b.discountPaise &&
    a.extendedNetPaise === b.extendedNetPaise
  );
}

function isEditable(state: BasketState): boolean {
  return state === 'SCANNING' || state === 'READY';
}

/*
 * Steps and effects
 */

function applied(state: RequestBook, effects: readonly Effect[]): RequestStep {
  return { outcome: 'applied', state, effects };
}

function ignored(state: RequestBook): RequestStep {
  return { outcome: 'ignored', state };
}

function rejected(state: RequestBook, reason: RequestRefusal): RequestStep {
  return { outcome: 'rejected', state, reason, effects: [] };
}

function announce(scope: BasketScope, announcement: Announcement): AnnounceEffect {
  return {
    type: 'announce',
    to: { kind: 'basket', basketId: scope.basketId, generation: scope.generation },
    announcement,
  };
}

/** An announcement about one request for the basket's call; none once that request's call ended. */
function announceAbout(
  book: RequestBook,
  requestId: RequestId,
  announcement: Announcement,
): AnnounceEffect[] {
  return callHasEnded(book, requestId) ? [] : [announce(book, announcement)];
}

function showCard(
  scope: BasketScope,
  delivery: CardEffect['delivery'],
  entry: RequestEntry,
): CardEffect {
  return { type: 'card', delivery, basketId: scope.basketId, card: cardOf(entry) };
}

function publishChange(
  scope: BasketScope,
  previousStatus: RequestStatus | null,
  request: Request,
): PublishEffect {
  return {
    type: 'publish',
    event: {
      kind: 'requestChanged',
      basketId: scope.basketId,
      generation: scope.generation,
      requestId: request.requestId,
      payload: { previousStatus, request },
    },
  };
}

/*
 * The reducer
 */

export function reduce(book: RequestBook, action: RequestAction, ctx: DomainContext): RequestStep {
  switch (action.type) {
    case 'draft':
      return prepareDraft(book, action, ctx);
    case 'discardDraft':
      return discardDraft(book, action);
    case 'submit':
      return submit(book, action, ctx);
    case 'receipt':
      return receipt(book, action, ctx);
    case 'discuss':
    case 'approve':
    case 'decline':
    case 'closeReview':
    case 'withdraw':
      return decide(book, action, ctx);
    case 'settle':
      return settle(book, action, ctx);
    case 'deadline':
      return deadline(book, action.timer, ctx);
    case 'terminate':
      return terminate(book, action.reason, ctx);
    default:
      return rejected(book, 'notAllowed');
  }
}

/*
 * Drafts
 */

interface DraftTarget {
  readonly kind: LineRequestKind;
  readonly proposedQuantity: Quantity | null;
}

/** What every new draft gets once it is accepted: its ID, its expiry and the readback state. */
interface DraftStamp {
  readonly draftId: DraftId;
  readonly expiresAt: EpochMs;
  readonly readback: 'reading';
}

/** An accepted draft, still without its stamp. Nothing is minted for a draft that is refused. */
type DraftMaker = (stamp: DraftStamp) => DraftEntry;

function isRecord(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function draftTarget(proposal: Proposal, line: Line): DraftTarget | RequestRefusal {
  switch (proposal.kind) {
    case 'setQuantity':
      if (!QuantitySchema.safeParse(proposal.quantity).success) return 'quantityOutOfRange';
      if (proposal.quantity === line.quantity) return 'noChange';
      return proposal.quantity === 0
        ? { kind: 'remove', proposedQuantity: 0 }
        : { kind: 'setQuantity', proposedQuantity: proposal.quantity };
    case 'remove':
      return { kind: 'remove', proposedQuantity: 0 };
    case 'priceReview':
      return { kind: 'priceReview', proposedQuantity: null };
    case 'discountReview':
      return { kind: 'discountReview', proposedQuantity: null };
    default:
      return 'notAllowed';
  }
}

/** A draft bound to a line: one of the four line kinds, or a topic about the line. */
function lineDraft(action: LineDraftAction): DraftMaker | RequestRefusal {
  const { line, facts, proposal } = action;
  if (!LineSchema.safeParse(line).success || line.quantity === 0) return 'lineNotActive';
  if (!isRecord(facts) || !CardItemNameSchema.safeParse(facts.itemName).success) {
    return 'notAllowed';
  }
  const bound = copyLine(line);
  const cardFacts = frozen<CardFacts>({
    itemName: facts.itemName,
    offerDiscountPaise: facts.offerDiscountPaise,
  });

  if (isRecord(proposal) && proposal.kind === 'topic') {
    const topic = LineTopicSchema.safeParse(proposal.topic);
    if (!topic.success) return 'notAllowed';
    return (stamp) =>
      frozen<LineTopicDraftEntry>({
        draft: frozen<LineTopicDraft>({
          draftId: stamp.draftId,
          lineId: line.lineId,
          lineVersion: line.version,
          kind: 'topic',
          topic: topic.data,
          expiresAt: stamp.expiresAt,
          readback: stamp.readback,
        }),
        line: bound,
        facts: cardFacts,
      });
  }

  const target = draftTarget(proposal, line);
  if (typeof target === 'string') return target;
  return (stamp) =>
    frozen<LineDraftEntry>({
      draft: frozen<LineDraft>({
        draftId: stamp.draftId,
        lineId: line.lineId,
        lineVersion: line.version,
        kind: target.kind,
        proposedQuantity: target.proposedQuantity,
        expiresAt: stamp.expiresAt,
        readback: stamp.readback,
      }),
      line: bound,
      facts: cardFacts,
    });
}

/** What a card can show of an item, copied and checked, or null. */
function readItemFacts(facts: ItemFacts): ItemFacts | null {
  const { shape } = AddItemCardSchema;
  const itemName = shape.itemName.safeParse(facts.itemName);
  const size = shape.size.safeParse(facts.size);
  const unitPricePaise = shape.unitPricePaise.safeParse(facts.unitPricePaise);
  if (!itemName.success || !size.success || !unitPricePaise.success) return null;
  return frozen<ItemFacts>({
    itemName: itemName.data,
    size: size.data,
    unitPricePaise: unitPricePaise.data,
  });
}

/** True when the register shows no active line of the item. Anything but null counts as a line. */
function hasNoActiveLine(item: ItemNow): boolean {
  return isRecord(item) && item.activeLine === null;
}

/** A draft of an addition: an item of the store that has no active line on the bill. */
function itemDraft(action: ItemDraftAction): DraftMaker | RequestRefusal {
  const { item, facts, proposal } = action;
  if (!isRecord(proposal) || proposal.kind !== 'addItem') return 'notAllowed';
  const sku = SkuSchema.safeParse(proposal.sku);
  const variant = VariantSchema.safeParse(proposal.variant);
  if (facts === null || !sku.success || !variant.success) return 'unknownItem';
  if (!hasNoActiveLine(item)) return 'itemOnBill';
  const itemFacts = isRecord(facts) ? readItemFacts(facts) : null;
  if (itemFacts === null || !RevisionSchema.safeParse(item.revision).success) return 'notAllowed';
  const quantity = AddQuantitySchema.safeParse(proposal.quantity);
  if (!quantity.success) return 'quantityOutOfRange';
  return (stamp) =>
    frozen<AddItemDraftEntry>({
      draft: frozen<AddItemDraft>({
        draftId: stamp.draftId,
        kind: 'addItem',
        sku: sku.data,
        variant: variant.data,
        quantity: quantity.data,
        expiresAt: stamp.expiresAt,
        readback: stamp.readback,
      }),
      facts: itemFacts,
    });
}

/** A draft of a topic alone: it names nothing on the bill. */
function topicDraft(action: TopicDraftAction): DraftMaker | RequestRefusal {
  const { proposal } = action;
  if (!isRecord(proposal) || proposal.kind !== 'topic') return 'notAllowed';
  const topic = RequestTopicSchema.safeParse(proposal.topic);
  if (!topic.success) return 'notAllowed';
  return (stamp) =>
    frozen<PlainTopicDraftEntry>({
      draft: frozen<PlainTopicDraft>({
        draftId: stamp.draftId,
        kind: 'topic',
        topic: topic.data,
        expiresAt: stamp.expiresAt,
        readback: stamp.readback,
      }),
    });
}

function draftMaker(action: ActionOf<'draft'>): DraftMaker | RequestRefusal {
  if ('line' in action) return lineDraft(action);
  if ('item' in action) return itemDraft(action);
  return topicDraft(action);
}

function prepareDraft(
  book: RequestBook,
  action: ActionOf<'draft'>,
  ctx: DomainContext,
): RequestStep {
  if (book.open !== null) return rejected(book, 'requestOpen');
  if (!isEditable(action.basketState)) return rejected(book, 'basketClosed');
  const make = draftMaker(action);
  if (typeof make === 'string') return rejected(book, make);

  const entry = make({
    draftId: ctx.ids.draftId(),
    expiresAt: ctx.now + DRAFT_EXPIRY_MS,
    readback: 'reading',
  });
  const effects: Effect[] = [];
  if (book.draft !== null) effects.push(cancelDraftTimer(book, book.draft.draft.draftId));
  effects.push(startDraftTimer(book, entry.draft.draftId));
  return applied(withBook(book, { draft: entry }), effects);
}

function discardDraft(book: RequestBook, action: ActionOf<'discardDraft'>): RequestStep {
  if (book.draft === null || book.draft.draft.draftId !== action.draftId) {
    return rejected(book, 'draftNotFound');
  }
  return applied(withBook(book, { draft: null }), [cancelDraftTimer(book, action.draftId)]);
}

/** What every new request gets once its draft is accepted for sending. */
interface RequestStamp extends BasketScope {
  readonly requestId: RequestId;
  readonly timestamps: RequestTimestamps;
}

/** An accepted submit, still without its stamp. Nothing is minted for a submit that is refused. */
type RequestMaker = (stamp: RequestStamp) => RequestEntry;

/** The state of the bound line that a request records as expected. */
function expectedOf(line: Line): LineRequest['expected'] {
  return frozen({
    lineVersion: line.version,
    quantity: line.quantity,
    unitPricePaise: line.unitPricePaise,
    discountPaise: line.discountPaise,
  });
}

/**
 * The request a draft becomes, when what the register shows of its target now is what the draft
 * was read back from; null when the target changed, or when the action is about another target
 * than the draft is bound to.
 */
function requestMaker(current: DraftEntry, action: ActionOf<'submit'>): RequestMaker | null {
  if (isLineDraftEntry(current)) {
    if (!('line' in action) || !sameLine(action.line, current.line)) return null;
    const { draft, line, facts } = current;
    return (stamp) =>
      frozen<LineRequestEntry>({
        request: frozen<LineRequest>({
          requestId: stamp.requestId,
          version: FIRST_REQUEST_VERSION,
          basketId: stamp.basketId,
          generation: stamp.generation,
          lineId: draft.lineId,
          kind: draft.kind,
          expected: expectedOf(line),
          proposedQuantity: draft.proposedQuantity,
          status: 'QUEUED',
          decision: null,
          commandId: null,
          origin: null,
          expiredReason: null,
          failedReason: null,
          observed: null,
          timestamps: stamp.timestamps,
        }),
        line,
        facts,
      });
  }
  if (isLineTopicDraftEntry(current)) {
    if (!('line' in action) || !sameLine(action.line, current.line)) return null;
    const { draft, line, facts } = current;
    return (stamp) =>
      frozen<LineTopicEntry>({
        request: frozen<LineTopicRequest>({
          requestId: stamp.requestId,
          version: FIRST_REQUEST_VERSION,
          basketId: stamp.basketId,
          generation: stamp.generation,
          kind: 'topic',
          topic: draft.topic,
          lineId: draft.lineId,
          expected: expectedOf(line),
          status: 'QUEUED',
          decision: null,
          commandId: null,
          origin: null,
          expiredReason: null,
          failedReason: null,
          observed: null,
          timestamps: stamp.timestamps,
        }),
        line,
        facts,
      });
  }
  if (isAddItemDraftEntry(current)) {
    // The item came on the bill since the readback, or the register could not be read: nothing
    // is sent.
    if (!('item' in action) || !hasNoActiveLine(action.item)) return null;
    const sentAt = RevisionSchema.safeParse(action.item.revision);
    if (!sentAt.success) return null;
    const { draft, facts } = current;
    return (stamp) =>
      frozen<AddItemEntry>({
        request: frozen<AddItemRequest>({
          requestId: stamp.requestId,
          version: FIRST_REQUEST_VERSION,
          basketId: stamp.basketId,
          generation: stamp.generation,
          kind: 'addItem',
          sku: draft.sku,
          variant: draft.variant,
          quantity: draft.quantity,
          sentAtRevision: sentAt.data,
          status: 'QUEUED',
          decision: null,
          commandId: null,
          origin: null,
          expiredReason: null,
          failedReason: null,
          observed: null,
          timestamps: stamp.timestamps,
        }),
        facts,
      });
  }
  if ('line' in action || 'item' in action) return null;
  const { draft } = current;
  return (stamp) =>
    frozen<PlainTopicEntry>({
      request: frozen<PlainTopicRequest>({
        requestId: stamp.requestId,
        version: FIRST_REQUEST_VERSION,
        basketId: stamp.basketId,
        generation: stamp.generation,
        kind: 'topic',
        topic: draft.topic,
        status: 'QUEUED',
        decision: null,
        commandId: null,
        origin: null,
        expiredReason: null,
        failedReason: null,
        observed: null,
        timestamps: stamp.timestamps,
      }),
    });
}

function submit(book: RequestBook, action: ActionOf<'submit'>, ctx: DomainContext): RequestStep {
  const current = book.draft;
  if (current === null || current.draft.draftId !== action.draftId) {
    return rejected(book, 'draftNotFound');
  }
  if (ctx.now >= current.draft.expiresAt) return rejected(book, 'draftExpired');
  if (book.open !== null) return rejected(book, 'requestOpen');
  if (!isEditable(action.basketState)) return rejected(book, 'basketClosed');
  const make = requestMaker(current, action);
  if (make === null) return rejected(book, 'targetChanged');

  const { draft } = current;
  const entry = make({
    requestId: ctx.ids.requestId(),
    basketId: book.basketId,
    generation: book.generation,
    timestamps: frozen({
      queuedAt: ctx.now,
      approvedAt: null,
      closedAt: null,
      updatedAt: ctx.now,
    }),
  });
  const { request } = entry;
  const timers = timerChanges(book, request.requestId, null, request.status, null);
  return applied(withBook(book, { draft: null, open: entry }), [
    cancelDraftTimer(book, draft.draftId),
    showCard(book, 'new', entry),
    publishChange(book, null, request),
    announce(book, { kind: 'requestStatus', request }),
    ...timers.start,
  ]);
}

/*
 * Status changes
 */

/** The fields a status change may set besides the status, the version and the times. */
interface StatusPatch {
  readonly decision?: CashierDecision;
  readonly commandId?: CommandId;
  readonly approvedAt?: EpochMs;
  readonly origin?: VerifiedOrigin;
  readonly expiredReason?: ExpiredReason;
  readonly failedReason?: FailedReason;
  /** The bound line in the snapshot that settled a line request. */
  readonly observedLine?: RequestObservedLine;
  /** The item in the snapshot that settled an addition. */
  readonly observedItem?: RequestObservedItem;
}

interface ChangeOptions {
  /** The deadline whose firing caused the change: it has fired and needs no cancel. */
  readonly fired?: RequestDeadline;
  /** The one register write an approval sends. */
  readonly command?: RegisterCommand;
  /** Effects that go first, such as discarding the draft on termination. */
  readonly first?: readonly Effect[];
}

/** True when the patch asks for something only an approval or a settlement records. */
function recordsAWrite(patch: StatusPatch): boolean {
  return (
    patch.commandId !== undefined ||
    patch.approvedAt !== undefined ||
    patch.origin !== undefined ||
    patch.failedReason !== undefined ||
    patch.observedLine !== undefined ||
    patch.observedItem !== undefined
  );
}

/**
 * The entry with its request in status `to`: one version up, the patch applied, the times set.
 * What the request is bound to, and its card facts, stay as they are.
 */
function advanced(
  entry: RequestEntry,
  to: RequestStatus,
  now: EpochMs,
  patch: StatusPatch,
): RequestEntry {
  const previous = entry.request;
  const version = previous.version + 1;
  const decision = patch.decision ?? previous.decision;
  const expiredReason = patch.expiredReason ?? null;
  const timestamps = frozen<RequestTimestamps>({
    queuedAt: previous.timestamps.queuedAt,
    approvedAt: patch.approvedAt ?? previous.timestamps.approvedAt,
    closedAt: isTerminalRequestStatus(to) ? now : null,
    updatedAt: now,
  });

  if (isLineRequestEntry(entry)) {
    const request = frozen<LineRequest>({
      ...entry.request,
      version,
      status: to,
      decision,
      commandId: patch.commandId ?? entry.request.commandId,
      origin: patch.origin ?? null,
      expiredReason,
      failedReason: patch.failedReason ?? null,
      observed: patch.observedLine ?? entry.request.observed,
      timestamps,
    });
    return frozen<LineRequestEntry>({ request, line: entry.line, facts: entry.facts });
  }
  if (isAddItemEntry(entry)) {
    const request = frozen<AddItemRequest>({
      ...entry.request,
      version,
      status: to,
      decision,
      commandId: patch.commandId ?? entry.request.commandId,
      origin: patch.origin ?? null,
      expiredReason,
      failedReason: patch.failedReason ?? null,
      observed: patch.observedItem ?? entry.request.observed,
      timestamps,
    });
    return frozen<AddItemEntry>({ request, facts: entry.facts });
  }

  // A topic changes nothing on the bill: it has no command, no origin, no failure and no
  // observed line to record, and only the statuses and decisions of a topic.
  if (recordsAWrite(patch) || decision === 'approved' || !isTopicRequestStatus(to)) {
    throw new Error('A topic for the cashier is never approved or settled.');
  }
  if (isLineTopicEntry(entry)) {
    const request = frozen<LineTopicRequest>({
      ...entry.request,
      version,
      status: to,
      decision,
      expiredReason,
      timestamps,
    });
    return frozen<LineTopicEntry>({ request, line: entry.line, facts: entry.facts });
  }
  const request = frozen<PlainTopicRequest>({
    ...entry.request,
    version,
    status: to,
    decision,
    expiredReason,
    timestamps,
  });
  return frozen<PlainTopicEntry>({ request });
}

/**
 * Moves the open request `entry` to `to`: one version up, a card update, `requestChanged` with the
 * previous status, a `requestStatus` announcement (none for APPROVED_PENDING, which only its
 * 2-second notice announces, and none once the request's call ended), and the timers of the
 * change. A terminal status moves the request to `closed`.
 */
function changeStatus(
  book: RequestBook,
  entry: RequestEntry,
  to: RequestStatus,
  ctx: DomainContext,
  patch: StatusPatch,
  options: ChangeOptions = {},
): RequestStep {
  const previous = entry.request;
  const closing = isTerminalRequestStatus(to);
  const changed = advanced(entry, to, ctx.now, patch);
  const { request } = changed;
  const state = closing
    ? withBook(book, { open: null, closed: frozen([...book.closed, changed]) })
    : withBook(book, { open: changed });
  const timers = timerChanges(book, request.requestId, previous.status, to, options.fired ?? null);

  const effects: Effect[] = [
    ...(options.first ?? []),
    ...timers.cancel,
    showCard(book, 'update', changed),
    publishChange(book, previous.status, request),
  ];
  if (to !== 'APPROVED_PENDING') {
    effects.push(...announceAbout(book, request.requestId, { kind: 'requestStatus', request }));
  }
  effects.push(...timers.start);
  if (options.command !== undefined) effects.push({ type: 'command', command: options.command });
  return applied(state, effects);
}

function receipt(book: RequestBook, action: ActionOf<'receipt'>, ctx: DomainContext): RequestStep {
  const entry = findEntry(book, action.requestId);
  if (entry === null) return rejected(book, 'notFound');
  if (entry !== book.open) return ignored(book);
  // Only a QUEUED request takes a receipt; a second or late one changes nothing.
  const next = nextStatus(entry.request.status, 'receipt');
  if (next === null) return ignored(book);
  return changeStatus(book, entry, next, ctx, {});
}

/**
 * True for the kinds a cashier can close with no change on the bill: the two reviews, and a topic,
 * for which it is the cashier's "done". A quantity, a removal and an addition are never closed so.
 */
function closesWithNoChange(kind: RequestKind): boolean {
  return kind === 'priceReview' || kind === 'discountReview' || kind === 'topic';
}

function decide(book: RequestBook, action: DecisionAction, ctx: DomainContext): RequestStep {
  const entry = findEntry(book, action.requestId);
  if (entry === null) return rejected(book, 'notFound');
  const { request } = entry;
  if (action.expectedVersion !== request.version) return rejected(book, 'staleVersion');
  const next = nextStatus(request.status, action.type);
  if (next === null) return rejected(book, 'notAllowed');
  // Check with shopper while already in DISCUSS.
  if (next === request.status) return ignored(book);

  switch (action.type) {
    case 'discuss':
      return changeStatus(book, entry, next, ctx, { decision: 'discuss' });
    case 'decline':
      return changeStatus(book, entry, next, ctx, { decision: 'declined' });
    case 'withdraw':
      return changeStatus(book, entry, next, ctx, {});
    case 'closeReview':
      return closesWithNoChange(request.kind)
        ? changeStatus(book, entry, next, ctx, { decision: 'reviewedNoChange' })
        : rejected(book, 'notAllowed');
    case 'approve':
      return approve(book, entry, next, action, ctx);
    default:
      return rejected(book, 'notAllowed');
  }
}

/** What binds an approved write to its request: the fields every bound command carries. */
type WriteScope = CommandScope & { readonly requestId: RequestId };

/** The write an approval of a request sends, once it is given its scope. */
type ApprovedWrite = (scope: WriteScope) => RegisterCommand;

/**
 * The one write an approval of this request sends; null when the request has nothing to approve:
 * a price review, a discount review without an offer, and every topic.
 */
function approvedWrite(entry: RequestEntry): ApprovedWrite | null {
  if (isAddItemEntry(entry)) {
    const { sku, variant, quantity } = entry.request;
    return (scope) => ({ type: 'AddItem', ...scope, sku, variant, absoluteQuantity: quantity });
  }
  if (!isLineRequestEntry(entry)) return null;

  const { request } = entry;
  const line = { lineId: request.lineId, expectedLineVersion: request.expected.lineVersion };
  const setQuantity = (absoluteQuantity: Quantity): ApprovedWrite => {
    return (scope) => ({ type: 'SetQuantity', ...scope, ...line, absoluteQuantity });
  };
  switch (request.kind) {
    case 'setQuantity':
      return request.proposedQuantity === null ? null : setQuantity(request.proposedQuantity);
    case 'remove':
      return setQuantity(0);
    case 'discountReview':
      return availableOffer(entry) === null
        ? null
        : (scope) => ({ type: 'ApplyRiceOffer', ...scope, ...line });
    case 'priceReview':
      return null;
    default:
      return null;
  }
}

/**
 * True when what the register shows of the request's target now is what the request is bound to:
 * the bound line unchanged in every field, or, for an addition, still no active line of the item.
 * An approval that is about another target than the request is bound to never stands.
 */
function targetStands(entry: RequestEntry, action: ActionOf<'approve'>): boolean {
  if (isLineBoundEntry(entry)) return 'line' in action && sameLine(action.line, entry.line);
  if (isAddItemEntry(entry)) return 'item' in action && hasNoActiveLine(action.item);
  return !('line' in action) && !('item' in action);
}

function approve(
  book: RequestBook,
  entry: RequestEntry,
  next: RequestStatus,
  action: ActionOf<'approve'>,
  ctx: DomainContext,
): RequestStep {
  const write = approvedWrite(entry);
  if (write === null) return rejected(book, 'notAllowed');
  if (!targetStands(entry, action)) return rejected(book, 'lineChanged');

  const commandId = ctx.ids.commandId();
  const command = write({
    commandId,
    basketId: book.basketId,
    generation: book.generation,
    requestId: entry.request.requestId,
  });
  return changeStatus(
    book,
    entry,
    next,
    ctx,
    { decision: 'approved', commandId, approvedAt: ctx.now },
    { command },
  );
}

/*
 * Settlement
 */

/** A verdict whose evidence was read as `Observed`: a bound line, or the item of an addition. */
type ReadVerdict<Observed> =
  | {
      readonly verdict: 'verified';
      readonly origin: VerifiedOrigin;
      readonly observed: Observed;
    }
  | { readonly verdict: 'stale'; readonly observed: Observed }
  | { readonly verdict: 'failed'; readonly reason: FailedReason };

function readObservedLine(observed: unknown): RequestObservedLine | null {
  if (!isRecord(observed)) return null;
  const fields: Partial<RequestObservedLine> = observed;
  const copy = {
    revision: fields.revision,
    lineVersion: fields.lineVersion,
    quantity: fields.quantity,
    discountPaise: fields.discountPaise,
  };
  const read = RequestObservedLineSchema.safeParse(copy);
  return read.success ? frozen(read.data) : null;
}

/** What was observed of an addition's item; null for anything else, an observed line included. */
function readObservedItem(observed: unknown): RequestObservedItem | null {
  const read = RequestObservedItemSchema.safeParse(observed);
  if (!read.success) return null;
  const { revision, activeLine } = read.data;
  return frozen<RequestObservedItem>({
    revision,
    activeLine: activeLine === null ? null : frozen(activeLine),
  });
}

/** The verdict with its evidence copied and checked against the contracts schemas, or null. */
function readVerdict<Observed>(
  settlement: Settlement,
  readObserved: (observed: unknown) => Observed | null,
): ReadVerdict<Observed> | null {
  if (!isRecord(settlement)) return null;
  switch (settlement.verdict) {
    case 'verified': {
      const origin = VerifiedOriginSchema.safeParse(settlement.origin);
      const observed = readObserved(settlement.observed);
      return origin.success && observed !== null
        ? { verdict: 'verified', origin: origin.data, observed }
        : null;
    }
    case 'stale': {
      const observed = readObserved(settlement.observed);
      return observed === null ? null : { verdict: 'stale', observed };
    }
    case 'failed': {
      const reason = FailedReasonSchema.safeParse(settlement.reason);
      return reason.success ? { verdict: 'failed', reason: reason.data } : null;
    }
    default:
      return null;
  }
}

function verdictEvent(verdict: ReadVerdict<unknown>): LifecycleEvent {
  switch (verdict.verdict) {
    case 'verified':
      return verdict.origin === 'MANUAL' ? 'verifiedManual' : 'verifiedCommand';
    case 'stale':
      return 'stale';
    case 'failed':
      return 'failed';
  }
}

function settle(book: RequestBook, action: ActionOf<'settle'>, ctx: DomainContext): RequestStep {
  const entry = findEntry(book, action.requestId);
  if (entry === null) return rejected(book, 'notFound');
  if (entry !== book.open) return ignored(book);
  if (isLineRequestEntry(entry)) return settleLine(book, entry, action.settlement, ctx);
  if (isAddItemEntry(entry)) return settleAddition(book, entry, action.settlement, ctx);
  // A topic asks nothing of the bill, so no verdict proves anything about it, whatever it says.
  return rejected(book, 'unproven');
}

/** Settles a request of one of the four line kinds by what was observed of its bound line. */
function settleLine(
  book: RequestBook,
  entry: LineRequestEntry,
  settlement: Settlement,
  ctx: DomainContext,
): RequestStep {
  const verdict = readVerdict(settlement, readObservedLine);
  if (verdict === null) return rejected(book, 'unproven');
  const { request } = entry;
  const next = nextStatus(request.status, verdictEvent(verdict));
  if (next === null) return rejected(book, 'unproven');

  switch (verdict.verdict) {
    case 'verified':
      if (
        verdict.observed.lineVersion <= request.expected.lineVersion ||
        !meetsTarget(entry, verdict.observed)
      ) {
        return rejected(book, 'unproven');
      }
      return changeStatus(book, entry, next, ctx, {
        origin: verdict.origin,
        observedLine: verdict.observed,
      });
    case 'stale':
      // A conflict needs a changed line that does not meet the request: a bill that already shows
      // what the shopper asked for is never reported as a conflict.
      if (
        verdict.observed.lineVersion <= request.expected.lineVersion ||
        meetsTarget(entry, verdict.observed)
      ) {
        return rejected(book, 'unproven');
      }
      return changeStatus(book, entry, next, ctx, { observedLine: verdict.observed });
    case 'failed':
      return changeStatus(book, entry, next, ctx, { failedReason: verdict.reason });
  }
}

/**
 * Settles an addition by what a snapshot later than the revision it was sent at shows of its item.
 * Verified: an active line with exactly the quantity asked for. A conflict: an active line with
 * another quantity, or, once approved, no active line (the line was removed again).
 */
function settleAddition(
  book: RequestBook,
  entry: AddItemEntry,
  settlement: Settlement,
  ctx: DomainContext,
): RequestStep {
  const verdict = readVerdict(settlement, readObservedItem);
  if (verdict === null) return rejected(book, 'unproven');
  const { request } = entry;
  const next = nextStatus(request.status, verdictEvent(verdict));
  if (next === null) return rejected(book, 'unproven');

  switch (verdict.verdict) {
    case 'verified':
      if (!meetsAddedItem(entry, verdict.observed)) return rejected(book, 'unproven');
      return changeStatus(book, entry, next, ctx, {
        origin: verdict.origin,
        observedItem: verdict.observed,
      });
    case 'stale':
      // Before approval only the cashier's hand can have put the item on the bill: while it has
      // no active line, nothing conflicts with the request.
      if (
        verdict.observed.revision <= request.sentAtRevision ||
        meetsAddedItem(entry, verdict.observed) ||
        (verdict.observed.activeLine === null && !isApproved(request.status))
      ) {
        return rejected(book, 'unproven');
      }
      return changeStatus(book, entry, next, ctx, { observedItem: verdict.observed });
    case 'failed':
      return changeStatus(book, entry, next, ctx, { failedReason: verdict.reason });
  }
}

/*
 * Deadlines and termination
 */

function deadline(
  book: RequestBook,
  timer: RequestTimer | DraftTimer,
  ctx: DomainContext,
): RequestStep {
  if (timer.basketId !== book.basketId || timer.generation !== book.generation) {
    return rejected(book, 'wrongScope');
  }
  if (timer.kind === 'draft') {
    if (book.draft === null || book.draft.draft.draftId !== timer.draftId) return ignored(book);
    return applied(withBook(book, { draft: null }), []);
  }

  const entry = book.open;
  if (entry === null || entry.request.requestId !== timer.requestId) return ignored(book);
  const { request } = entry;
  const fired = timer.deadline;
  if (isNoticeDeadline(fired)) {
    if (request.status !== NOTICE_STATUS[fired]) return ignored(book);
    const { requestId } = request;
    const notice = announceAbout(book, requestId, noticeAnnouncement(fired, requestId));
    return notice.length === 0 ? ignored(book) : applied(book, notice);
  }
  const next = nextStatus(request.status, fired);
  if (next === null) return ignored(book);
  const patch: StatusPatch = fired === 'preApprovalExpiry' ? { expiredReason: 'timeout' } : {};
  return changeStatus(book, entry, next, ctx, patch, { fired });
}

function terminate(book: RequestBook, reason: TerminateReason, ctx: DomainContext): RequestStep {
  if (!TERMINATE_REASONS.has(reason)) return rejected(book, 'notAllowed');
  const first: Effect[] =
    book.draft === null ? [] : [cancelDraftTimer(book, book.draft.draft.draftId)];
  const cleared = book.draft === null ? book : withBook(book, { draft: null });

  const entry = cleared.open;
  const next = entry === null ? null : nextStatus(entry.request.status, 'terminate');
  if (entry !== null && next !== null) {
    return changeStatus(cleared, entry, next, ctx, { expiredReason: reason }, { first });
  }
  // An approved request stays open: it is reconciled, never expired. Once its call has ended, the
  // book records it and announces nothing more about it; its timers keep running.
  if (
    entry !== null &&
    reason === 'callEnded' &&
    isApproved(entry.request.status) &&
    !callHasEnded(cleared, entry.request.requestId)
  ) {
    const callEnded = frozen([...cleared.callEnded, entry.request.requestId]);
    return applied(withBook(cleared, { callEnded }), first);
  }
  return cleared === book ? ignored(book) : applied(cleared, first);
}
