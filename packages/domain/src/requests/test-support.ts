/**
 * Builders shared by this module's tests: lines and card facts shaped like the demo basket, a
 * driver that runs the reducer under the fake scheduler, routes that bring a request into each
 * status, and checks against the contracts schemas. Only test files import this file.
 */
import {
  BasketIdSchema,
  DraftIdSchema,
  DraftSchema,
  EventIdSchema,
  LineSchema,
  RequestCardSchema,
  RequestChangedEventSchema,
  RequestIdSchema,
  RequestSchema,
  type BasketState,
  type DraftId,
  type Line,
  type RequestId,
  type RequestObservedLine,
  type RequestStatus,
} from '@hear-my-cart/contracts';

import type { RegisterCommand } from '../commands/api.js';
import {
  timerKey,
  type Announcement,
  type BasketScope,
  type CardEffect,
  type DomainContext,
  type Effect,
  type RequestDeadline,
  type Step,
} from '../effects.js';
import {
  createIdSource,
  createSeededRandom,
  type IdSource,
  type RandomSource,
  type TimerHandle,
} from '../kernel/index.js';
import type { Settlement } from '../reconcile/api.js';
import { createFakeScheduler, type FakeScheduler } from '../testing/index.js';
import {
  PRE_APPROVAL_EXPIRY_MS,
  UNCERTAIN_AFTER_MS,
  cardFor,
  createRequestBook,
  isAddItemDraftEntry,
  isLineBoundDraftEntry,
  isLineBoundEntry,
  isLineDraftEntry,
  isLineRequestEntry,
  reduceRequests,
  type CardFacts,
  type DraftEntry,
  type ItemNow,
  type LineDraftAction,
  type LineDraftEntry,
  type LineRequestEntry,
  type Proposal,
  type RequestAction,
  type RequestBook,
  type RequestEntry,
  type RequestRefusal,
} from './index.js';
import type { LifecycleEvent } from './transitions.js';

export type RequestStep = Step<RequestBook, RequestRefusal>;

/** A fixed start time, in epoch milliseconds. */
export const START_MS = 1_765_000_000_000;

export const SCOPE: BasketScope = Object.freeze({
  basketId: BasketIdSchema.parse('basket-test'),
  generation: 1,
});

export const UNKNOWN_REQUEST_ID: RequestId = RequestIdSchema.parse('req-unknown');
export const UNKNOWN_DRAFT_ID: DraftId = DraftIdSchema.parse('draft-unknown');

/*
 * Lines and card facts
 */

interface LineFields {
  readonly lineId: string;
  readonly sku: string;
  readonly size: string;
  readonly unitPricePaise: number;
  readonly quantity: number;
  readonly version?: number;
  readonly discountPaise?: number;
}

/** A line as the register shows it, with its net amount worked out and the record checked. */
export function makeLine(fields: LineFields): Line {
  const discountPaise = fields.discountPaise ?? 0;
  return LineSchema.parse({
    lineId: fields.lineId,
    sku: fields.sku,
    variant: 'std',
    version: fields.version ?? 1,
    size: fields.size,
    quantity: fields.quantity,
    unitPricePaise: fields.unitPricePaise,
    discountPaise,
    extendedNetPaise: fields.quantity * fields.unitPricePaise - discountPaise,
  });
}

/** The same line after one change: the next version, with this quantity and discount. */
export function changeLine(
  line: Line,
  quantity: number,
  discountPaise: number = quantity === 0 ? 0 : line.discountPaise,
): Line {
  return makeLine({
    lineId: line.lineId,
    sku: line.sku,
    size: line.size,
    unitPricePaise: line.unitPricePaise,
    quantity,
    version: line.version + 1,
    discountPaise,
  });
}

export const RICE_OFFER_PAISE = 4_000;

export const COFFEE = makeLine({
  lineId: 'line-coffee',
  sku: 'COF-I',
  size: '200 g',
  unitPricePaise: 24_000,
  quantity: 2,
});
export const RICE = makeLine({
  lineId: 'line-rice',
  sku: 'RIC',
  size: '5 kg',
  unitPricePaise: 40_000,
  quantity: 1,
});
export const BREAD = makeLine({
  lineId: 'line-bread',
  sku: 'BRD',
  size: '400 g',
  unitPricePaise: 10_000,
  quantity: 1,
});
export const TEA = makeLine({
  lineId: 'line-tea',
  sku: 'TEA',
  size: '250 g',
  unitPricePaise: 16_000,
  quantity: 1,
});

export const FACTS = {
  coffee: { itemName: 'Instant coffee', offerDiscountPaise: null },
  rice: { itemName: 'Rice', offerDiscountPaise: RICE_OFFER_PAISE },
  bread: { itemName: 'Bread', offerDiscountPaise: null },
  tea: { itemName: 'Tea', offerDiscountPaise: null },
} as const satisfies Record<string, CardFacts>;

/** The bound line as a snapshot at `revision` shows it. */
export function observe(line: Line, revision = 9): RequestObservedLine {
  return {
    revision,
    lineVersion: line.version,
    quantity: line.quantity,
    discountPaise: line.discountPaise,
  };
}

/*
 * The edges of the request lifecycle, one row each, as docs/TRD.md section 6.5 lists them, with the
 * settlement edges of the requests contract: a verified verdict with origin MANUAL is a manual edit
 * that meets the request (before approval, or after the approved write was rejected because the
 * line changed); with origin COMMAND, a committed write that meets it; a stale verdict, a line that
 * changed so that it conflicts; a failed verdict, a write known to be rejected for another reason.
 * Written out here rather than read from the module, so that the tests check the table against it.
 */
export const SPECIFIED_EDGES: readonly (readonly [RequestStatus, LifecycleEvent, RequestStatus])[] =
  [
    ['QUEUED', 'receipt', 'DELIVERED'],
    ['QUEUED', 'discuss', 'DISCUSS'],
    ['DELIVERED', 'discuss', 'DISCUSS'],
    ['DISCUSS', 'discuss', 'DISCUSS'],
    ['QUEUED', 'approve', 'APPROVED_PENDING'],
    ['DELIVERED', 'approve', 'APPROVED_PENDING'],
    ['DISCUSS', 'approve', 'APPROVED_PENDING'],
    ['QUEUED', 'decline', 'DECLINED'],
    ['DELIVERED', 'decline', 'DECLINED'],
    ['DISCUSS', 'decline', 'DECLINED'],
    ['QUEUED', 'withdraw', 'WITHDRAWN'],
    ['DELIVERED', 'withdraw', 'WITHDRAWN'],
    ['DISCUSS', 'withdraw', 'WITHDRAWN'],
    ['QUEUED', 'closeReview', 'REVIEWED_NO_CHANGE'],
    ['DELIVERED', 'closeReview', 'REVIEWED_NO_CHANGE'],
    ['DISCUSS', 'closeReview', 'REVIEWED_NO_CHANGE'],
    ['QUEUED', 'stale', 'STALE'],
    ['DELIVERED', 'stale', 'STALE'],
    ['DISCUSS', 'stale', 'STALE'],
    ['QUEUED', 'verifiedManual', 'VERIFIED'],
    ['DELIVERED', 'verifiedManual', 'VERIFIED'],
    ['DISCUSS', 'verifiedManual', 'VERIFIED'],
    ['QUEUED', 'preApprovalExpiry', 'EXPIRED'],
    ['DELIVERED', 'preApprovalExpiry', 'EXPIRED'],
    ['DISCUSS', 'preApprovalExpiry', 'EXPIRED'],
    ['QUEUED', 'terminate', 'EXPIRED'],
    ['DELIVERED', 'terminate', 'EXPIRED'],
    ['DISCUSS', 'terminate', 'EXPIRED'],
    ['APPROVED_PENDING', 'verifiedCommand', 'VERIFIED'],
    ['APPROVED_PENDING', 'verifiedManual', 'VERIFIED'],
    ['APPROVED_PENDING', 'failed', 'FAILED'],
    ['APPROVED_PENDING', 'stale', 'STALE'],
    ['APPROVED_PENDING', 'uncertain', 'UNCERTAIN'],
    ['UNCERTAIN', 'verifiedCommand', 'VERIFIED'],
    ['UNCERTAIN', 'verifiedManual', 'VERIFIED'],
    ['UNCERTAIN', 'failed', 'FAILED'],
    ['UNCERTAIN', 'stale', 'STALE'],
  ];

/** The status a specified edge leads to from `from` on `event`, or null when there is none. */
export function specifiedEdge(from: RequestStatus, event: string): RequestStatus | null {
  return SPECIFIED_EDGES.find(([status, on]) => status === from && on === event)?.[2] ?? null;
}

/*
 * Request subjects: one per request kind, with the line changes that meet it and that do not.
 */

export const SUBJECT_NAMES = [
  'setQuantity',
  'remove',
  'priceReview',
  'discountReview',
  'discountReviewWithoutOffer',
] as const;
export type SubjectName = (typeof SUBJECT_NAMES)[number];

export interface Subject {
  readonly name: SubjectName;
  readonly line: Line;
  readonly proposal: Proposal;
  readonly facts: CardFacts;
  /** The bound line after a manual change that meets the request; null when nothing can. */
  readonly meeting: Line | null;
  /** The bound line after a manual change that does not meet the request. */
  readonly conflicting: Line;
}

export const SUBJECTS: Readonly<Record<SubjectName, Subject>> = {
  setQuantity: {
    name: 'setQuantity',
    line: COFFEE,
    proposal: { kind: 'setQuantity', quantity: 1 },
    facts: FACTS.coffee,
    meeting: changeLine(COFFEE, 1),
    conflicting: changeLine(COFFEE, 3),
  },
  remove: {
    name: 'remove',
    line: BREAD,
    proposal: { kind: 'remove' },
    facts: FACTS.bread,
    meeting: changeLine(BREAD, 0),
    conflicting: changeLine(BREAD, 2),
  },
  priceReview: {
    name: 'priceReview',
    line: TEA,
    proposal: { kind: 'priceReview' },
    facts: FACTS.tea,
    meeting: null,
    conflicting: changeLine(TEA, 2),
  },
  discountReview: {
    name: 'discountReview',
    line: RICE,
    proposal: { kind: 'discountReview' },
    facts: FACTS.rice,
    meeting: changeLine(RICE, 1, RICE_OFFER_PAISE),
    conflicting: changeLine(RICE, 2),
  },
  discountReviewWithoutOffer: {
    name: 'discountReviewWithoutOffer',
    line: TEA,
    proposal: { kind: 'discountReview' },
    facts: FACTS.tea,
    meeting: null,
    conflicting: changeLine(TEA, 2),
  },
};

/*
 * The driver
 */

/** The entry as a request of one of the four line kinds; throws for an addition or a topic. */
export function lineRequestEntry(entry: RequestEntry): LineRequestEntry {
  if (!isLineRequestEntry(entry)) {
    throw new Error(`the request is of kind ${entry.request.kind}, not one of the four line kinds`);
  }
  return entry;
}

export interface StepRecord {
  readonly action: RequestAction;
  readonly before: RequestBook;
  readonly step: RequestStep;
  readonly at: number;
  /** True when the fake scheduler delivered this deadline; false for an action a test ran. */
  readonly scheduled: boolean;
}

export interface Firing {
  readonly key: string;
  readonly at: number;
}

export interface DriverOptions {
  readonly seed?: number;
  readonly start?: number;
  readonly scope?: BasketScope;
  /** Called after every step, scheduled deadlines included. */
  readonly onStep?: (record: StepRecord) => void;
}

/**
 * Runs the reducer the way the server does: each step's timer effects go to a fake scheduler, and
 * each timer that fires comes back as a `deadline` action with `ctx.now` at the scheduler's time.
 */
export class Driver {
  readonly scheduler: FakeScheduler;
  readonly scope: BasketScope;
  readonly records: StepRecord[] = [];
  readonly firings: Firing[] = [];
  book: RequestBook;
  readonly #random: RandomSource;
  readonly #ids: IdSource;
  readonly #timers = new Map<string, TimerHandle>();
  readonly #onStep: ((record: StepRecord) => void) | null;

  constructor(options: DriverOptions = {}) {
    this.scope = options.scope ?? SCOPE;
    this.scheduler = createFakeScheduler(options.start ?? START_MS);
    this.#random = createSeededRandom(options.seed ?? 1);
    this.#ids = createIdSource(this.#random);
    this.book = createRequestBook(this.scope);
    this.#onStep = options.onStep ?? null;
  }

  get now(): number {
    return this.scheduler.now();
  }

  context(): DomainContext {
    return this.contextAt(this.now);
  }

  /** A step context at another time, for a step a test runs on the reducer directly. */
  contextAt(now: number): DomainContext {
    return { now, ids: this.#ids, random: this.#random };
  }

  run(action: RequestAction): RequestStep {
    return this.#run(action, false);
  }

  /** Runs an action that must apply, and returns its effects. */
  apply(action: RequestAction): readonly Effect[] {
    const step = this.run(action);
    if (step.outcome === 'rejected') throw new Error(`${action.type} was refused: ${step.reason}`);
    if (step.outcome === 'ignored') throw new Error(`${action.type} was ignored`);
    return step.effects;
  }

  advance(ms: number): void {
    this.scheduler.advanceBy(ms);
  }

  advanceTo(at: number): void {
    this.scheduler.advanceTo(at);
  }

  /** Keys of the timers started and neither fired nor cancelled. */
  runningTimers(): string[] {
    return [...this.#timers.keys()].sort();
  }

  /** The open request, of any kind; throws when none is open. */
  get openEntry(): RequestEntry {
    if (this.book.open === null) throw new Error('no request is open');
    return this.book.open;
  }

  /** The open request, which must be of one of the four line kinds; throws otherwise. */
  get open(): LineRequestEntry {
    return lineRequestEntry(this.openEntry);
  }

  /** The newest request of the book, of any kind, open or closed, or null. */
  latestEntry(): RequestEntry | null {
    return this.book.open ?? this.book.closed.at(-1) ?? null;
  }

  /** The newest request of the book, open or closed, or null; throws unless of a line kind. */
  latest(): LineRequestEntry | null {
    const entry = this.latestEntry();
    return entry === null ? null : lineRequestEntry(entry);
  }

  /** The newest request of the book, of any kind; throws when there is none. */
  get requestEntry(): RequestEntry {
    const entry = this.latestEntry();
    if (entry === null) throw new Error('the book holds no request');
    return entry;
  }

  /** The newest request of the book, which must be of one of the four line kinds. */
  get request(): LineRequestEntry {
    return lineRequestEntry(this.requestEntry);
  }

  /** The current draft, of any kind; throws when there is none. */
  get draftEntry(): DraftEntry {
    if (this.book.draft === null) throw new Error('the book holds no draft');
    return this.book.draft;
  }

  /** The current draft, which must be of one of the four line kinds; throws otherwise. */
  get draft(): LineDraftEntry {
    const entry = this.draftEntry;
    if (!isLineDraftEntry(entry)) {
      throw new Error(`the draft is of kind ${entry.draft.kind}, not one of the four line kinds`);
    }
    return entry;
  }

  /** Every announcement queued so far, with the time of its step. */
  announcements(): { readonly at: number; readonly announcement: Announcement }[] {
    return this.records.flatMap((record) =>
      record.step.outcome === 'applied'
        ? record.step.effects
            .filter((effect) => effect.type === 'announce')
            .map((effect) => ({ at: record.at, announcement: effect.announcement }))
        : [],
    );
  }

  #run(action: RequestAction, scheduled: boolean): RequestStep {
    const before = this.book;
    const at = this.now;
    const step = reduceRequests(before, action, this.context());
    this.book = step.state;
    const record: StepRecord = { action, before, step, at, scheduled };
    this.records.push(record);
    if (step.outcome !== 'ignored') this.#perform(step.effects);
    this.#onStep?.(record);
    return step;
  }

  #perform(effects: readonly Effect[]): void {
    for (const effect of effects) {
      if (effect.type === 'startTimer') {
        const { timer } = effect;
        if (timer.kind !== 'request' && timer.kind !== 'draft') {
          throw new Error(`a request step started a ${timer.kind} timer`);
        }
        const key = timerKey(timer);
        this.#timers.get(key)?.cancel();
        this.#timers.set(
          key,
          this.scheduler.schedule(effect.delayMs, () => {
            this.#timers.delete(key);
            this.firings.push({ key, at: this.now });
            this.#run({ type: 'deadline', timer }, true);
          }),
        );
      } else if (effect.type === 'cancelTimer') {
        const key = timerKey(effect.timer);
        this.#timers.get(key)?.cancel();
        this.#timers.delete(key);
      }
    }
  }
}

/*
 * Actions
 */

export type ActionOf<T extends RequestAction['type']> = Extract<
  RequestAction,
  { readonly type: T }
>;
export type DecisionType = 'discuss' | 'decline' | 'closeReview' | 'withdraw';

export function draftFor(subject: Subject, basketState: BasketState = 'SCANNING'): LineDraftAction {
  return {
    type: 'draft',
    line: subject.line,
    proposal: subject.proposal,
    facts: subject.facts,
    basketState,
  };
}

/** The revision of the basket an addition of these tests is read back and sent at. */
export const SENT_REVISION = 5;

/** An item the register shows no active line of, in a basket at `revision`. */
export function itemAbsent(revision: number = SENT_REVISION): ItemNow {
  return { activeLine: null, revision };
}

/** An item the register shows this active line of, in a basket at `revision`. */
export function itemOnBill(line: Line, revision: number = SENT_REVISION): ItemNow {
  return { activeLine: line, revision };
}

/**
 * Submits the driver's current draft with its target as it was read back: the line of a draft
 * bound to one, no active line for an addition, nothing for a topic alone.
 */
export function submitDraft(
  driver: Driver,
  basketState: BasketState = 'SCANNING',
): ActionOf<'submit'> {
  const entry = driver.book.draft;
  if (entry === null) throw new Error('no draft to submit');
  const { draftId } = entry.draft;
  if (isLineBoundDraftEntry(entry)) {
    return { type: 'submit', draftId, line: entry.line, basketState };
  }
  if (isAddItemDraftEntry(entry)) {
    return { type: 'submit', draftId, item: itemAbsent(), basketState };
  }
  return { type: 'submit', draftId, basketState };
}

/** A cashier decision or a withdrawal on the open request, at its current version. */
export function decisionOn(driver: Driver, type: DecisionType): ActionOf<DecisionType> {
  const { request } = driver.openEntry;
  return { type, requestId: request.requestId, expectedVersion: request.version };
}

/** The line the open request is bound to, as it was submitted; throws when it has none. */
function boundLine(driver: Driver): Line {
  const entry = driver.openEntry;
  if (!isLineBoundEntry(entry)) {
    throw new Error(`a request of kind ${entry.request.kind} is bound to no line`);
  }
  return entry.line;
}

/** Approval of the open request at its current version, with the bound line as it was submitted. */
export function approvalOf(driver: Driver, line: Line = boundLine(driver)): ActionOf<'approve'> {
  const { request } = driver.openEntry;
  return { type: 'approve', requestId: request.requestId, expectedVersion: request.version, line };
}

/** Approval of the open addition at its current version, with its item as the register shows it. */
export function approvalOfAddition(
  driver: Driver,
  item: ItemNow = itemAbsent(SENT_REVISION + 1),
): ActionOf<'approve'> {
  const { request } = driver.openEntry;
  return { type: 'approve', requestId: request.requestId, expectedVersion: request.version, item };
}

/** Approval of the open request at its current version, naming nothing on the bill. */
export function approvalOfTopic(driver: Driver): ActionOf<'approve'> {
  const { request } = driver.openEntry;
  return { type: 'approve', requestId: request.requestId, expectedVersion: request.version };
}

export function receiptOf(driver: Driver): RequestAction {
  return { type: 'receipt', requestId: driver.openEntry.request.requestId };
}

export function settlementOf(driver: Driver, settlement: Settlement): RequestAction {
  return { type: 'settle', requestId: driver.openEntry.request.requestId, settlement };
}

/** Drafts and submits a request for `subject`, leaving it QUEUED. */
export function submitted(driver: Driver, subject: Subject): LineRequestEntry {
  driver.apply(draftFor(subject));
  driver.apply(submitDraft(driver));
  return driver.open;
}

/**
 * Brings a new request for `subject` into `status` by the lifecycle's own actions and deadlines.
 * Returns false when the subject cannot reach that status.
 */
export function driveTo(driver: Driver, subject: Subject, status: RequestStatus): boolean {
  const applies = (action: RequestAction): boolean => driver.run(action).outcome === 'applied';
  if (!applies(draftFor(subject)) || !applies(submitDraft(driver))) return false;
  const reached = (): boolean => driver.latest()?.request.status === status;
  switch (status) {
    case 'QUEUED':
      return true;
    case 'DELIVERED':
      return applies(receiptOf(driver));
    case 'DISCUSS':
      return applies(decisionOn(driver, 'discuss'));
    case 'APPROVED_PENDING':
      return applies(approvalOf(driver));
    case 'UNCERTAIN':
      if (!applies(approvalOf(driver))) return false;
      driver.advance(UNCERTAIN_AFTER_MS);
      return reached();
    case 'VERIFIED':
      return (
        subject.meeting !== null &&
        applies(
          settlementOf(driver, {
            verdict: 'verified',
            origin: 'MANUAL',
            observed: observe(subject.meeting),
          }),
        )
      );
    case 'REVIEWED_NO_CHANGE':
      return applies(decisionOn(driver, 'closeReview'));
    case 'DECLINED':
      return applies(decisionOn(driver, 'decline'));
    case 'WITHDRAWN':
      return applies(decisionOn(driver, 'withdraw'));
    case 'STALE':
      return applies(
        settlementOf(driver, { verdict: 'stale', observed: observe(subject.conflicting) }),
      );
    case 'EXPIRED':
      driver.advance(PRE_APPROVAL_EXPIRY_MS);
      return reached();
    case 'FAILED':
      return (
        applies(approvalOf(driver)) &&
        applies(settlementOf(driver, { verdict: 'failed', reason: 'registerRejected' }))
      );
  }
}

/*
 * Reading steps and effects
 */

/** The step's effects when it applied; an ignored or refused step has none that count. */
export function effectsOf(step: RequestStep): readonly Effect[] {
  return step.outcome === 'applied' ? step.effects : [];
}

/** The refusal of a refused step, else null. */
export function refusalOf(step: RequestStep): RequestRefusal | null {
  return step.outcome === 'rejected' ? step.reason : null;
}

/** The timer effects in order, as `start <key> <delay>` and `cancel <key>`. */
export function timerSummary(effects: readonly Effect[]): string[] {
  return effects.flatMap((effect) => {
    if (effect.type === 'startTimer') {
      return [`start ${timerKey(effect.timer)} ${String(effect.delayMs)}`];
    }
    if (effect.type === 'cancelTimer') return [`cancel ${timerKey(effect.timer)}`];
    return [];
  });
}

export function commandsOf(effects: readonly Effect[]): RegisterCommand[] {
  return effects.flatMap((effect) => (effect.type === 'command' ? [effect.command] : []));
}

export function announcementsOf(effects: readonly Effect[]): Announcement[] {
  return effects.flatMap((effect) => (effect.type === 'announce' ? [effect.announcement] : []));
}

export function cardEffectsOf(effects: readonly Effect[]): CardEffect[] {
  return effects.flatMap((effect) => (effect.type === 'card' ? [effect] : []));
}

/** The `requestChanged` payloads published, in order. */
export function changesOf(
  effects: readonly Effect[],
): { readonly previousStatus: RequestStatus | null; readonly status: RequestStatus }[] {
  return effects.flatMap((effect) =>
    effect.type === 'publish' && effect.event.kind === 'requestChanged'
      ? [
          {
            previousStatus: effect.event.payload.previousStatus,
            status: effect.event.payload.request.status,
          },
        ]
      : [],
  );
}

/** Every command sent so far by the driver's applied steps. */
export function commandsSent(driver: Driver): RegisterCommand[] {
  return driver.records.flatMap((record) => commandsOf(effectsOf(record.step)));
}

/** The key of a request deadline's timer in `SCOPE`. */
export function requestTimerKey(requestId: RequestId, deadline: RequestDeadline): string {
  return timerKey({
    kind: 'request',
    deadline,
    requestId,
    basketId: SCOPE.basketId,
    generation: SCOPE.generation,
  });
}

/** The key of a draft's timer in `SCOPE`. */
export function draftTimerKey(draftId: DraftId): string {
  return timerKey({
    kind: 'draft',
    draftId,
    basketId: SCOPE.basketId,
    generation: SCOPE.generation,
  });
}

/*
 * Checks
 */

interface Parsed {
  readonly success: boolean;
  readonly error?: { readonly message: string };
}

function problem(label: string, parsed: Parsed): string[] {
  return parsed.success ? [] : [`${label}: ${parsed.error?.message ?? 'invalid'}`];
}

/** What the contracts schemas refuse in these book entries and their cards; empty when all pass. */
export function entryProblems(entries: readonly (RequestEntry | null)[]): string[] {
  return entries.flatMap((entry) =>
    entry === null
      ? []
      : [
          ...problem(`request ${entry.request.requestId}`, RequestSchema.safeParse(entry.request)),
          ...problem(
            `card ${entry.request.requestId}`,
            RequestCardSchema.safeParse(cardFor(entry)),
          ),
          // Only a request bound to a line holds one; an addition and a topic alone hold none.
          ...(isLineBoundEntry(entry)
            ? problem(`line ${entry.line.lineId}`, LineSchema.safeParse(entry.line))
            : []),
        ],
  );
}

/** What the contracts schemas refuse in a book: its draft, requests and cards. */
export function bookProblems(book: RequestBook): string[] {
  return [
    ...(book.draft === null ? [] : problem('draft', DraftSchema.safeParse(book.draft.draft))),
    ...entryProblems([book.open, ...book.closed]),
  ];
}

const EVENT_ID = EventIdSchema.parse('evt-test');

/**
 * What the contracts schemas refuse in a step's effects: cards, announced requests, and each
 * `requestChanged` draft once given an event ID, a sequence and a time.
 */
export function effectProblems(effects: readonly Effect[], now: number): string[] {
  return effects.flatMap((effect, index) => {
    switch (effect.type) {
      case 'card':
        return problem(`effect ${String(index)} card`, RequestCardSchema.safeParse(effect.card));
      case 'publish':
        return problem(
          `effect ${String(index)} event`,
          RequestChangedEventSchema.safeParse({
            ...effect.event,
            eventId: EVENT_ID,
            sequence: index + 1,
            emittedAt: now,
          }),
        );
      case 'announce':
        return effect.announcement.kind === 'requestStatus'
          ? problem(
              `effect ${String(index)} announcement`,
              RequestSchema.safeParse(effect.announcement.request),
            )
          : [];
      default:
        return [];
    }
  });
}

/** A stable text form of a value, to compare a book before and after a step. */
export function snapshot(value: unknown): string {
  return JSON.stringify(value);
}
