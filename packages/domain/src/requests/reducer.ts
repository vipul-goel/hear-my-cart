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
 * - A verdict is read field by field: an observed line or reason the contracts schemas refuse
 *   makes it `unproven`.
 * - Every record the reducer creates is frozen, so a closed request cannot be edited in place.
 */
import {
  FailedReasonSchema,
  LineSchema,
  QuantitySchema,
  RequestCardSchema,
  RequestObservedLineSchema,
  VerifiedOriginSchema,
  isTerminalRequestStatus,
  type BasketState,
  type CashierDecision,
  type CommandId,
  type Draft,
  type EpochMs,
  type ExpiredReason,
  type FailedReason,
  type Line,
  type Quantity,
  type Request,
  type RequestId,
  type RequestKind,
  type RequestObservedLine,
  type RequestStatus,
  type VerifiedOrigin,
} from '@hear-my-cart/contracts';
import type { RegisterCommand } from '../commands/api.js';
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
  type CardFacts,
  type CodeIssueCheck,
  type DraftEntry,
  type Proposal,
  type RequestAction,
  type RequestBook,
  type RequestEntry,
  type RequestRefusal,
  type TerminateReason,
} from './api.js';
import { availableOffer, cardOf, meetsTarget } from './cards.js';
import {
  NOTICE_STATUS,
  cancelDraftTimer,
  isNoticeDeadline,
  noticeAnnouncement,
  startDraftTimer,
  timerChanges,
} from './deadlines.js';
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
  readonly kind: RequestKind;
  readonly proposedQuantity: Quantity | null;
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

function prepareDraft(
  book: RequestBook,
  action: ActionOf<'draft'>,
  ctx: DomainContext,
): RequestStep {
  if (book.open !== null) return rejected(book, 'requestOpen');
  if (!isEditable(action.basketState)) return rejected(book, 'basketClosed');
  const { line, facts } = action;
  if (!LineSchema.safeParse(line).success || line.quantity === 0) {
    return rejected(book, 'lineNotActive');
  }
  if (!RequestCardSchema.shape.itemName.safeParse(facts.itemName).success) {
    return rejected(book, 'notAllowed');
  }
  const target = draftTarget(action.proposal, line);
  if (typeof target === 'string') return rejected(book, target);

  const entry = frozen<DraftEntry>({
    draft: frozen<Draft>({
      draftId: ctx.ids.draftId(),
      lineId: line.lineId,
      lineVersion: line.version,
      kind: target.kind,
      proposedQuantity: target.proposedQuantity,
      expiresAt: ctx.now + DRAFT_EXPIRY_MS,
      readback: 'reading',
    }),
    line: copyLine(line),
    facts: frozen<CardFacts>({
      itemName: facts.itemName,
      offerDiscountPaise: facts.offerDiscountPaise,
    }),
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

function submit(book: RequestBook, action: ActionOf<'submit'>, ctx: DomainContext): RequestStep {
  const current = book.draft;
  if (current === null || current.draft.draftId !== action.draftId) {
    return rejected(book, 'draftNotFound');
  }
  if (ctx.now >= current.draft.expiresAt) return rejected(book, 'draftExpired');
  if (book.open !== null) return rejected(book, 'requestOpen');
  if (!isEditable(action.basketState)) return rejected(book, 'basketClosed');
  if (!sameLine(action.line, current.line)) return rejected(book, 'targetChanged');

  const { draft, line, facts } = current;
  const request = frozen<Request>({
    requestId: ctx.ids.requestId(),
    version: FIRST_REQUEST_VERSION,
    basketId: book.basketId,
    generation: book.generation,
    lineId: draft.lineId,
    kind: draft.kind,
    expected: frozen({
      lineVersion: line.version,
      quantity: line.quantity,
      unitPricePaise: line.unitPricePaise,
      discountPaise: line.discountPaise,
    }),
    proposedQuantity: draft.proposedQuantity,
    status: 'QUEUED',
    decision: null,
    commandId: null,
    origin: null,
    expiredReason: null,
    failedReason: null,
    observed: null,
    timestamps: frozen({
      queuedAt: ctx.now,
      approvedAt: null,
      closedAt: null,
      updatedAt: ctx.now,
    }),
  });
  const entry = frozen<RequestEntry>({ request, line, facts });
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
  readonly observed?: RequestObservedLine;
}

interface ChangeOptions {
  /** The deadline whose firing caused the change: it has fired and needs no cancel. */
  readonly fired?: RequestDeadline;
  /** The one register write an approval sends. */
  readonly command?: RegisterCommand;
  /** Effects that go first, such as discarding the draft on termination. */
  readonly first?: readonly Effect[];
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
  const request = frozen<Request>({
    ...previous,
    version: previous.version + 1,
    status: to,
    decision: patch.decision ?? previous.decision,
    commandId: patch.commandId ?? previous.commandId,
    origin: patch.origin ?? null,
    expiredReason: patch.expiredReason ?? null,
    failedReason: patch.failedReason ?? null,
    observed: patch.observed ?? previous.observed,
    timestamps: frozen({
      queuedAt: previous.timestamps.queuedAt,
      approvedAt: patch.approvedAt ?? previous.timestamps.approvedAt,
      closedAt: closing ? ctx.now : null,
      updatedAt: ctx.now,
    }),
  });
  const changed = frozen<RequestEntry>({ request, line: entry.line, facts: entry.facts });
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

function isReview(kind: RequestKind): boolean {
  return kind === 'priceReview' || kind === 'discountReview';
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
      return isReview(request.kind)
        ? changeStatus(book, entry, next, ctx, { decision: 'reviewedNoChange' })
        : rejected(book, 'notAllowed');
    case 'approve':
      return approve(book, entry, next, action.line, ctx);
    default:
      return rejected(book, 'notAllowed');
  }
}

/** The write an approval of this request sends, before it is bound; null when none may be sent. */
type ApprovedWrite =
  | { readonly type: 'SetQuantity'; readonly absoluteQuantity: Quantity }
  | { readonly type: 'ApplyRiceOffer' };

function approvedWrite(entry: RequestEntry): ApprovedWrite | null {
  const { request } = entry;
  switch (request.kind) {
    case 'setQuantity':
      return request.proposedQuantity === null
        ? null
        : { type: 'SetQuantity', absoluteQuantity: request.proposedQuantity };
    case 'remove':
      return { type: 'SetQuantity', absoluteQuantity: 0 };
    case 'discountReview':
      return availableOffer(entry) === null ? null : { type: 'ApplyRiceOffer' };
    case 'priceReview':
      return null;
    default:
      return null;
  }
}

function approve(
  book: RequestBook,
  entry: RequestEntry,
  next: RequestStatus,
  line: Line,
  ctx: DomainContext,
): RequestStep {
  const write = approvedWrite(entry);
  if (write === null) return rejected(book, 'notAllowed');
  if (!sameLine(line, entry.line)) return rejected(book, 'lineChanged');

  const { request } = entry;
  const binding = {
    commandId: ctx.ids.commandId(),
    basketId: book.basketId,
    generation: book.generation,
    requestId: request.requestId,
    lineId: request.lineId,
    expectedLineVersion: request.expected.lineVersion,
  };
  const command: RegisterCommand =
    write.type === 'SetQuantity'
      ? { type: 'SetQuantity', ...binding, absoluteQuantity: write.absoluteQuantity }
      : { type: 'ApplyRiceOffer', ...binding };
  return changeStatus(
    book,
    entry,
    next,
    ctx,
    { decision: 'approved', commandId: binding.commandId, approvedAt: ctx.now },
    { command },
  );
}

/*
 * Settlement
 */

type ReadVerdict =
  | {
      readonly verdict: 'verified';
      readonly origin: VerifiedOrigin;
      readonly observed: RequestObservedLine;
    }
  | { readonly verdict: 'stale'; readonly observed: RequestObservedLine }
  | { readonly verdict: 'failed'; readonly reason: FailedReason };

function readObserved(observed: RequestObservedLine): RequestObservedLine | null {
  if (typeof observed !== 'object' || observed === null) return null;
  const copy = {
    revision: observed.revision,
    lineVersion: observed.lineVersion,
    quantity: observed.quantity,
    discountPaise: observed.discountPaise,
  };
  return RequestObservedLineSchema.safeParse(copy).success ? frozen(copy) : null;
}

/** The verdict with its evidence copied and checked against the contracts schemas, or null. */
function readVerdict(settlement: Settlement): ReadVerdict | null {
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

function verdictEvent(verdict: ReadVerdict): LifecycleEvent {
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
  const verdict = readVerdict(action.settlement);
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
        observed: verdict.observed,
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
      return changeStatus(book, entry, next, ctx, { observed: verdict.observed });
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
