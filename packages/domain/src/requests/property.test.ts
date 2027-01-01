/**
 * Seeded random sequences of request actions, valid and invalid mixed, run under the fake
 * scheduler against a simulated register that the cashier edits and approved writes commit to.
 * Every step is checked against the rules below; the sequences are the same on every run.
 */
import {
  BasketIdSchema,
  DraftSchema,
  REQUEST_STATUSES,
  RequestObservedLineSchema,
  isOpenRequestStatus,
  isTerminalRequestStatus,
  type DraftId,
  type Line,
  type RequestId,
  type RequestObservedLine,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { RegisterCommand } from '../commands/api.js';
import {
  REQUEST_DEADLINES,
  timerKey,
  type Announcement,
  type BasketScope,
  type DraftTimer,
  type RequestDeadline,
  type RequestTimer,
} from '../effects.js';
import { createSeededRandom, type RandomSource } from '../kernel/index.js';
import type { Settlement } from '../reconcile/api.js';
import { isObservedLine } from '../reconcile/index.js';
import {
  APPROVED_NOTICE_MS,
  DRAFT_EXPIRY_MS,
  PRE_APPROVAL_EXPIRY_MS,
  RECEIPT_NOTICE_MS,
  REQUEST_REFUSALS,
  UNCERTAIN_AFTER_MS,
  checkCodeIssue,
  findRequest,
  meetsRequest,
  type CardFacts,
  type LineRequestEntry,
  type Proposal,
  type RequestAction,
  type RequestActionType,
  type RequestBook,
  type TerminateReason,
} from './index.js';
import {
  BREAD,
  COFFEE,
  Driver,
  FACTS,
  RICE,
  RICE_OFFER_PAISE,
  SCOPE,
  TEA,
  UNKNOWN_DRAFT_ID,
  UNKNOWN_REQUEST_ID,
  announcementsOf,
  changeLine,
  commandsOf,
  effectProblems,
  entryProblems,
  lineRequestEntry,
  makeLine,
  observe,
  snapshot,
  specifiedEdge,
  type StepRecord,
} from './test-support.js';

const SEQUENCES = 400;
const STEPS_PER_SEQUENCE = 120;
/** At most this many problems are kept per rule, so a broken rule reports briefly. */
const PROBLEMS_KEPT = 12;

const ACTION_TYPES: readonly RequestActionType[] = [
  'draft',
  'discardDraft',
  'submit',
  'receipt',
  'discuss',
  'approve',
  'decline',
  'closeReview',
  'withdraw',
  'settle',
  'deadline',
  'terminate',
];

const RULES = [
  'terminal',
  'open',
  'verified',
  'stale',
  'edges',
  'approvedExpiry',
  'commands',
  'deadlines',
  'schemas',
  'unchanged',
  'callEnded',
  'codeIssue',
] as const;
type Rule = (typeof RULES)[number];

interface Results {
  readonly problems: Record<Rule, string[]>;
  readonly statuses: Set<RequestStatus>;
  readonly appliedTypes: Set<string>;
  readonly refusals: Set<string>;
  readonly fired: Map<string, number>;
  readonly verifiedOrigins: Set<string>;
  readonly expiredReasons: Set<string>;
  /**
   * How much was checked: steps run, status changes, requests closed, settlements compared, and
   * stale verdicts on the open request whose line, at a later version, meets the request; calls
   * that ended while the open request was approved, those requests closed afterwards, and the
   * 2-second notice and the 10-second deadline fired by the scheduler on such a request while it
   * was still APPROVED_PENDING; steps after which the check for issuing a pairing code named a
   * settling request, those of them whose request's call had not ended, and steps that cleared it.
   */
  readonly counts: {
    steps: number;
    moves: number;
    closed: number;
    settlements: number;
    staleMeeting: number;
    callEnded: number;
    closedAfterCallEnded: number;
    noticeAfterCallEnded: number;
    uncertainAfterCallEnded: number;
    settlingChecks: number;
    settlingCallUp: number;
    settlingCleared: number;
  };
}

function emptyResults(): Results {
  const problems = {} as Record<Rule, string[]>;
  for (const rule of RULES) problems[rule] = [];
  return {
    problems,
    statuses: new Set(),
    appliedTypes: new Set(),
    refusals: new Set(),
    fired: new Map(),
    verifiedOrigins: new Set(),
    expiredReasons: new Set(),
    counts: {
      steps: 0,
      moves: 0,
      closed: 0,
      settlements: 0,
      staleMeeting: 0,
      callEnded: 0,
      closedAfterCallEnded: 0,
      noticeAfterCallEnded: 0,
      uncertainAfterCallEnded: 0,
      settlingChecks: 0,
      settlingCallUp: 0,
      settlingCleared: 0,
    },
  };
}

/*
 * What the rules say, written independently of the module under test.
 */

/**
 * These sequences prepare requests of the four line kinds only, so every request they read is
 * one: the request with this ID as such, or null when the book does not hold it.
 */
function findLineRequest(book: RequestBook, requestId: RequestId): LineRequestEntry | null {
  const entry = findRequest(book, requestId);
  return entry === null ? null : lineRequestEntry(entry);
}

/** Whether an observed bound line meets the request, from the request's own terms. */
function meetsTerms(entry: LineRequestEntry, observed: RequestObservedLine): boolean {
  const { request, facts } = entry;
  switch (request.kind) {
    case 'setQuantity':
      return observed.quantity === request.proposedQuantity;
    case 'remove':
      return observed.quantity === 0;
    case 'discountReview': {
      // An offer exists only for a line that carried no discount when the request was made.
      const offer = facts.offerDiscountPaise;
      return (
        offer !== null &&
        offer > 0 &&
        request.expected.discountPaise === 0 &&
        observed.quantity > 0 &&
        observed.discountPaise === offer
      );
    }
    case 'priceReview':
      return false;
  }
}

/** The lifecycle event an action is, in the vocabulary of the specified edges. */
function eventOf(action: RequestAction): string {
  switch (action.type) {
    case 'settle': {
      const { settlement } = action;
      if (settlement.verdict === 'verified') {
        return settlement.origin === 'MANUAL' ? 'verifiedManual' : 'verifiedCommand';
      }
      return settlement.verdict;
    }
    case 'deadline':
      return action.timer.kind === 'request' ? action.timer.deadline : 'draftExpiry';
    default:
      return action.type;
  }
}

/** What a request is bound to: none of it may change after submission. */
function binding(entry: LineRequestEntry): string {
  const { request } = entry;
  return snapshot([
    request.requestId,
    request.basketId,
    request.generation,
    request.lineId,
    request.kind,
    request.expected,
    request.proposedQuantity,
    request.timestamps.queuedAt,
    entry.line,
    entry.facts,
  ]);
}

/** The statuses a request has after the cashier's approval and before it settles. */
const APPROVED_STATUSES: ReadonlySet<RequestStatus> = new Set(['APPROVED_PENDING', 'UNCERTAIN']);

/** The request pairing must wait for: the open request while it is APPROVED_PENDING or UNCERTAIN. */
function settlingModel(book: RequestBook): RequestId | null {
  const { open } = book;
  return open !== null && APPROVED_STATUSES.has(open.request.status)
    ? open.request.requestId
    : null;
}

/** The request an announcement is about, or null for one about no request. */
function announcedRequest(announcement: Announcement): RequestId | null {
  switch (announcement.kind) {
    case 'requestStatus':
      return announcement.request.requestId;
    case 'receiptOutstanding':
    case 'approvedWaiting':
    case 'closeBlocked':
      return announcement.requestId;
    default:
      return null;
  }
}

function deeplyFrozen(entry: LineRequestEntry): boolean {
  const { request } = entry;
  return (
    Object.isFrozen(entry) &&
    Object.isFrozen(request) &&
    Object.isFrozen(request.expected) &&
    Object.isFrozen(request.timestamps) &&
    (request.observed === null || Object.isFrozen(request.observed)) &&
    Object.isFrozen(entry.line) &&
    Object.isFrozen(entry.facts)
  );
}

/*
 * Checking each step
 */

interface RunningTimer {
  readonly timer: RequestTimer | DraftTimer;
  readonly due: number;
}

interface Tracker {
  readonly seed: number;
  index: number;
  /** Timers started and neither fired nor cancelled, with the time each is due. */
  readonly timers: Map<string, RunningTimer>;
  /**
   * Timers whose deadline a test delivered early, out of the scheduler. The reducer took that
   * delivery as the firing, so the timer itself may still run after its state was left, and its
   * real firing is then ignored.
   */
  readonly preempted: Set<string>;
  /** Requests that sent their command. */
  readonly commanded: Set<string>;
  /** Each closed request as it was when it closed. */
  readonly closedText: Map<string, string>;
  /** Requests whose call ended while they were approved and open, in that order. */
  readonly callEnded: RequestId[];
}

/** The deadlines that run in each status, as the timer rules state them. */
const RUNS_IN: Readonly<Record<RequestStatus, readonly RequestDeadline[]>> = {
  QUEUED: ['receiptNotice', 'preApprovalExpiry'],
  DELIVERED: ['preApprovalExpiry'],
  DISCUSS: ['preApprovalExpiry'],
  APPROVED_PENDING: ['approvedNotice', 'uncertain'],
  UNCERTAIN: [],
  VERIFIED: [],
  REVIEWED_NO_CHANGE: [],
  DECLINED: [],
  WITHDRAWN: [],
  STALE: [],
  EXPIRED: [],
  FAILED: [],
};

/** When a timer should fire, from the record it belongs to; null when the book does not hold it. */
function dueTime(timer: RequestTimer | DraftTimer, book: RequestBook): number | null {
  if (timer.kind === 'draft') {
    const entry = book.draft;
    return entry !== null && entry.draft.draftId === timer.draftId ? entry.draft.expiresAt : null;
  }
  const entry = findRequest(book, timer.requestId);
  if (entry === null) return null;
  const { queuedAt, approvedAt } = entry.request.timestamps;
  switch (timer.deadline) {
    case 'receiptNotice':
      return queuedAt + RECEIPT_NOTICE_MS;
    case 'preApprovalExpiry':
      return queuedAt + PRE_APPROVAL_EXPIRY_MS;
    case 'approvedNotice':
      return approvedAt === null ? null : approvedAt + APPROVED_NOTICE_MS;
    case 'uncertain':
      return approvedAt === null ? null : approvedAt + UNCERTAIN_AFTER_MS;
  }
}

/** Whether a timer belongs to the book as it stands: its draft is current, or its state lasts. */
function timerBelongs(timer: RequestTimer | DraftTimer, book: RequestBook): boolean {
  if (timer.kind === 'draft') return book.draft?.draft.draftId === timer.draftId;
  const entry = findRequest(book, timer.requestId);
  return entry !== null && RUNS_IN[entry.request.status].includes(timer.deadline);
}

function checkStep(record: StepRecord, tracker: Tracker, results: Results): void {
  const { action, before, step, at } = record;
  tracker.index += 1;
  results.counts.steps += 1;
  const fail = (rule: Rule, text: string): void => {
    const kept = results.problems[rule];
    if (kept.length >= PROBLEMS_KEPT) return;
    const how = record.scheduled ? 'scheduled ' : '';
    kept.push(
      `seed ${String(tracker.seed)} step ${String(tracker.index)} ${how}${action.type}: ${text}`,
    );
  };

  // A scheduled firing comes exactly when its timer is due, and only for a timer still running.
  if (record.scheduled && action.type === 'deadline') {
    const key = timerKey(action.timer);
    const running = tracker.timers.get(key);
    if (running === undefined) fail('deadlines', `${key} fired while not running`);
    else if (running.due !== at) {
      fail('deadlines', `${key} fired at ${String(at)}, due ${String(running.due)}`);
    }
    tracker.timers.delete(key);
    const kind = eventOf(action);
    results.fired.set(kind, (results.fired.get(kind) ?? 0) + 1);
  }

  // The module's meetsRequest agrees with the request's terms on every well-formed observed line.
  if (action.type === 'settle' && action.settlement.verdict !== 'failed') {
    const entry = findLineRequest(before, action.requestId);
    const { observed } = action.settlement;
    if (
      entry !== null &&
      RequestObservedLineSchema.safeParse(observed).success &&
      isObservedLine(observed)
    ) {
      results.counts.settlements += 1;
      if (meetsRequest(entry, observed) !== meetsTerms(entry, observed)) {
        fail('verified', `meetsRequest disagrees for ${snapshot(observed)}`);
      }
      // A stale verdict on the open request is a conflict only when its line changed and does not
      // meet the request; any other stale verdict on it is refused.
      if (action.settlement.verdict === 'stale' && entry === before.open) {
        const later = observed.lineVersion > entry.request.expected.lineVersion;
        const meets = meetsTerms(entry, observed);
        if ((!later || meets) && (step.outcome !== 'rejected' || step.reason !== 'unproven')) {
          const line = later ? 'a line that meets the request' : 'a line at no later version';
          fail('stale', `a stale verdict on ${line} was ${step.outcome}`);
        }
        if (later && meets) results.counts.staleMeeting += 1;
      }
    }
  }

  // The end of the call while the open request is approved is recorded in the book, once per
  // request and in order, and the record never changes in any other way.
  if (action.type === 'terminate' && action.reason === 'callEnded') {
    const open = before.open;
    if (
      open !== null &&
      APPROVED_STATUSES.has(open.request.status) &&
      !tracker.callEnded.includes(open.request.requestId)
    ) {
      tracker.callEnded.push(open.request.requestId);
      results.counts.callEnded += 1;
    }
  }
  if (snapshot(step.state.callEnded) !== snapshot(tracker.callEnded)) {
    fail(
      'callEnded',
      `the book records ${snapshot(step.state.callEnded)}, not ${snapshot(tracker.callEnded)}`,
    );
  }
  // The approval deadlines still fire on such a request; the check below finds any announcement.
  if (record.scheduled && action.type === 'deadline' && action.timer.kind === 'request') {
    const { timer } = action;
    const open = before.open;
    if (
      open !== null &&
      open.request.requestId === timer.requestId &&
      open.request.status === 'APPROVED_PENDING' &&
      tracker.callEnded.includes(timer.requestId)
    ) {
      if (timer.deadline === 'approvedNotice') results.counts.noticeAfterCallEnded += 1;
      if (timer.deadline === 'uncertain') results.counts.uncertainAfterCallEnded += 1;
    }
  }

  // After every step, the check for issuing a pairing code gives the book's own basket and
  // generation and names exactly the open APPROVED_PENDING or UNCERTAIN request, whether or not
  // its call has ended.
  const check = checkCodeIssue(step.state);
  const settlingRequest = settlingModel(step.state);
  if (
    Object.keys(check).sort().join() !== 'basketId,generation,settlingRequest' ||
    check.basketId !== SCOPE.basketId ||
    check.generation !== SCOPE.generation ||
    check.settlingRequest !== settlingRequest
  ) {
    fail('codeIssue', `the check gives ${snapshot(check)}, not ${String(settlingRequest)}`);
  }
  if (!Object.isFrozen(check)) fail('codeIssue', 'the check can be edited');
  if (settlingRequest !== null) {
    results.counts.settlingChecks += 1;
    if (!tracker.callEnded.includes(settlingRequest)) results.counts.settlingCallUp += 1;
  } else if (settlingModel(before) !== null) {
    results.counts.settlingCleared += 1;
  }

  if (step.outcome === 'rejected') results.refusals.add(step.reason);
  if (step.outcome !== 'applied') {
    if (step.state !== before) fail('unchanged', `an ${step.outcome} step returned another book`);
    if (step.outcome === 'rejected' && step.effects.length > 0) {
      fail('unchanged', 'a refusal carries effects');
    }
    return;
  }

  results.appliedTypes.add(action.type);
  const after = step.state;
  const { effects } = step;

  // Timers: each starts at its fixed time after the event that starts it, in the state it runs
  // in, and none keeps running once its draft or state is gone.
  if (!record.scheduled && action.type === 'deadline')
    tracker.preempted.add(timerKey(action.timer));
  for (const effect of effects) {
    if (effect.type !== 'startTimer' && effect.type !== 'cancelTimer') continue;
    const { timer } = effect;
    if (timer.kind !== 'request' && timer.kind !== 'draft') {
      fail('deadlines', `a ${timer.kind} timer from the request book`);
      continue;
    }
    const key = timerKey(timer);
    if (effect.type === 'cancelTimer') {
      tracker.timers.delete(key);
      continue;
    }
    const due = at + effect.delayMs;
    const expected = dueTime(timer, after);
    if (due !== expected) fail('deadlines', `${key} due ${String(due)}, not ${String(expected)}`);
    if (!timerBelongs(timer, after)) fail('deadlines', `${key} started outside its state`);
    if (timer.kind === 'draft' && due - at !== DRAFT_EXPIRY_MS) {
      fail('deadlines', `${key} runs ${String(due - at)} ms`);
    }
    if (tracker.timers.has(key)) fail('deadlines', `${key} started twice`);
    tracker.timers.set(key, { timer, due });
  }
  for (const [key, running] of tracker.timers) {
    if (!timerBelongs(running.timer, after) && !tracker.preempted.has(key)) {
      fail('deadlines', `${key} still runs after its state was left`);
    }
  }

  // Closed requests stay, in order, as they were.
  if (after.basketId !== before.basketId || after.generation !== before.generation) {
    fail('terminal', 'the book changed its basket or generation');
  }
  if (after.closed.length < before.closed.length) {
    fail('terminal', 'a closed request left the book');
  }
  before.closed.forEach((entry, index) => {
    if (after.closed[index] !== entry) {
      fail('terminal', `closed request ${entry.request.requestId} was replaced`);
    }
  });
  const newlyClosed = after.closed.slice(before.closed.length);
  for (const entry of newlyClosed) {
    tracker.closedText.set(entry.request.requestId, snapshot(entry));
    if (!deeplyFrozen(lineRequestEntry(entry))) {
      fail('terminal', `closed request ${entry.request.requestId} can be edited`);
    }
  }

  // One open request at most; every closed request is terminal; no request appears twice.
  if (newlyClosed.length > 1) fail('open', 'two requests closed in one step');
  if (after.open !== null && !isOpenRequestStatus(after.open.request.status)) {
    fail('open', `the open request is ${after.open.request.status}`);
  }
  for (const entry of after.closed) {
    if (!isTerminalRequestStatus(entry.request.status)) {
      fail('open', `closed request ${entry.request.requestId} is ${entry.request.status}`);
    }
  }
  const ids = [after.open, ...after.closed].flatMap((entry) =>
    entry === null ? [] : [entry.request.requestId],
  );
  if (new Set(ids).size !== ids.length) fail('open', 'a request appears twice');

  // The one request this step may have moved.
  let moved: { readonly from: LineRequestEntry | null; readonly to: LineRequestEntry } | null =
    null;
  const previous = before.open;
  if (previous !== null) {
    const current = findRequest(after, previous.request.requestId);
    if (current === null) fail('open', 'the open request left the book');
    else if (current !== previous) {
      moved = { from: lineRequestEntry(previous), to: lineRequestEntry(current) };
      if (after.open !== null && after.open !== current) {
        fail('open', 'another request opened as one closed');
      }
    }
  } else if (after.open !== null) {
    moved = { from: null, to: lineRequestEntry(after.open) };
  }
  if (moved === null && (after.open !== before.open || newlyClosed.length > 0)) {
    fail('edges', 'a request changed without a status change');
  }
  if (moved !== null) {
    checkMove(action, moved.from, moved.to, fail, results);
    for (const problem of entryProblems([moved.to])) fail('schemas', problem);
  }
  for (const problem of effectProblems(effects, at)) fail('schemas', problem);
  if (after.draft !== null && after.draft !== before.draft) {
    if (!DraftSchema.safeParse(after.draft.draft).success) fail('schemas', 'a draft is invalid');
  }

  // A command comes only from an approval, bound to the request, once per request.
  const commands = commandsOf(effects);
  const approvedNow = moved?.to.request;
  if (commands.length > 0) {
    const [command] = commands;
    if (
      commands.length !== 1 ||
      command === undefined ||
      !isLineCommand(command) ||
      action.type !== 'approve' ||
      approvedNow === undefined ||
      approvedNow.status !== 'APPROVED_PENDING' ||
      command.commandId !== approvedNow.commandId ||
      command.requestId !== approvedNow.requestId ||
      command.lineId !== approvedNow.lineId ||
      command.expectedLineVersion !== approvedNow.expected.lineVersion
    ) {
      fail('commands', 'a command outside its approval');
    } else {
      if (tracker.commanded.has(approvedNow.requestId)) {
        fail('commands', 'a second command for a request');
      }
      tracker.commanded.add(approvedNow.requestId);
    }
  } else if (action.type === 'approve') {
    fail('commands', 'an approval sent no command');
  }

  // Notices are spoken only while the request is still in their state, and change nothing.
  for (const announcement of announcementsOf(effects)) {
    if (announcement.kind !== 'receiptOutstanding' && announcement.kind !== 'approvedWaiting') {
      continue;
    }
    const status = announcement.kind === 'receiptOutstanding' ? 'QUEUED' : 'APPROVED_PENDING';
    if (
      after !== before ||
      before.open?.request.requestId !== announcement.requestId ||
      before.open.request.status !== status
    ) {
      fail('deadlines', `${announcement.kind} outside ${status}`);
    }
  }

  // Once a request's call has ended, the book announces nothing more about it, whatever happens.
  for (const announcement of announcementsOf(effects)) {
    const requestId = announcedRequest(announcement);
    if (requestId !== null && tracker.callEnded.includes(requestId)) {
      fail('callEnded', `${announcement.kind} for ${requestId} after its call ended`);
    }
  }
  if (
    moved !== null &&
    isTerminalRequestStatus(moved.to.request.status) &&
    tracker.callEnded.includes(moved.to.request.requestId)
  ) {
    results.counts.closedAfterCallEnded += 1;
  }
}

function checkMove(
  action: RequestAction,
  from: LineRequestEntry | null,
  to: LineRequestEntry,
  fail: (rule: Rule, text: string) => void,
  results: Results,
): void {
  const { request } = to;
  results.statuses.add(request.status);
  results.counts.moves += 1;
  if (isTerminalRequestStatus(request.status)) results.counts.closed += 1;
  const event = eventOf(action);
  const allowed =
    from === null
      ? event === 'submit'
        ? 'QUEUED'
        : null
      : specifiedEdge(from.request.status, event);
  if (allowed !== request.status || from?.request.status === request.status) {
    fail('edges', `${from?.request.status ?? 'no request'} on ${event} became ${request.status}`);
  }
  const version = from === null ? 1 : from.request.version + 1;
  if (request.version !== version) {
    fail('edges', `version ${String(request.version)} where ${String(version)} was due`);
  }
  if (from !== null && binding(from) !== binding(to)) fail('edges', 'the binding changed');
  if (from?.request.status === 'UNCERTAIN' && action.type !== 'settle') {
    fail('edges', 'UNCERTAIN was left without a verdict');
  }

  if (request.status === 'EXPIRED') {
    results.expiredReasons.add(request.expiredReason ?? 'none');
    if (request.decision === 'approved' || request.commandId !== null) {
      fail('approvedExpiry', `approved request ${request.requestId} expired`);
    }
  }

  if (request.status === 'STALE') {
    if (
      action.type !== 'settle' ||
      action.settlement.verdict !== 'stale' ||
      !isObservedLine(action.settlement.observed) ||
      action.settlement.observed.lineVersion <= request.expected.lineVersion ||
      meetsTerms(to, action.settlement.observed)
    ) {
      fail('stale', 'STALE without a line at a later version that does not meet the request');
    }
  }

  if (request.status === 'VERIFIED') {
    if (action.type !== 'settle' || action.settlement.verdict !== 'verified') {
      fail('verified', 'VERIFIED without a verified settlement');
      return;
    }
    const { observed, origin } = action.settlement;
    results.verifiedOrigins.add(origin);
    if (!isObservedLine(observed)) {
      fail('verified', 'VERIFIED without an observed line');
      return;
    }
    if (observed.lineVersion <= request.expected.lineVersion) {
      fail('verified', 'VERIFIED without a line at a later version');
    }
    if (!meetsTerms(to, observed)) fail('verified', 'VERIFIED with a line that does not meet it');
    if (snapshot(request.observed) !== snapshot(observed)) {
      fail('verified', 'VERIFIED keeps other evidence than its settlement');
    }
    if (request.origin !== origin) fail('verified', 'VERIFIED with another origin');
    if (origin === 'COMMAND' && request.decision !== 'approved') {
      fail('verified', 'origin COMMAND without an approval');
    }
  }
}

/*
 * The simulated world: the register's lines, edited by the cashier and by approved writes.
 */

/** The writes an approval can send. */
type LineCommand = Extract<RegisterCommand, { readonly type: 'SetQuantity' | 'ApplyRiceOffer' }>;

function isLineCommand(command: RegisterCommand): command is LineCommand {
  return command.type === 'SetQuantity' || command.type === 'ApplyRiceOffer';
}

interface World {
  readonly random: RandomSource;
  readonly driver: Driver;
  /** The register's lines now, by line ID, tombstones included. */
  readonly lines: Map<string, Line>;
  readonly pastDrafts: DraftId[];
  /** Approved commands the register has not yet processed. */
  readonly pending: LineCommand[];
  /** Requests whose command committed. */
  readonly committed: Set<string>;
  revision: number;
  readded: number;
}

const BASE_LINES: readonly Line[] = [COFFEE, RICE, BREAD, TEA];
const ADVANCES: readonly number[] = [
  1, 500, 1_999, 2_000, 3_000, 4_999, 5_000, 9_999, 10_000, 30_000, 44_999, 45_000, 119_999,
  120_000,
];
const QUANTITIES: readonly number[] = [0, 1, 1, 2, 2, 3, 4, 5, 99, -1, 100, 2.5];
const DISCOUNTS: readonly number[] = [
  0,
  0,
  RICE_OFFER_PAISE / 2,
  RICE_OFFER_PAISE,
  RICE_OFFER_PAISE * 2,
];
const FAILED_REASONS = [
  'basketClosed',
  'quantityOutOfRange',
  'offerNotApplicable',
  'registerRejected',
] as const;
const TERMINATE_REASONS: readonly TerminateReason[] = ['callEnded', 'laneReset', 'laneCancelled'];
const WRONG_SCOPES: readonly BasketScope[] = [
  { basketId: BasketIdSchema.parse('basket-other'), generation: SCOPE.generation },
  { basketId: SCOPE.basketId, generation: SCOPE.generation + 1 },
];
const MALFORMED: readonly unknown[] = [
  { verdict: 'pending', reason: 'notLive' },
  { verdict: 'verified', origin: 'CASHIER', observed: observe(changeLine(COFFEE, 1)) },
  { verdict: 'verified', origin: 'MANUAL', observed: null },
  { verdict: 'stale', observed: { revision: 1, lineVersion: 2, quantity: -3, discountPaise: 0 } },
  { verdict: 'failed', reason: 'unknownReason' },
];

function pick<T>(random: RandomSource, items: readonly T[]): T {
  const item = items[random.nextInt(items.length)];
  if (item === undefined) throw new Error('nothing to pick from');
  return item;
}

function percent(random: RandomSource, chance: number): boolean {
  return random.nextInt(100) < chance;
}

function factsFor(world: World, line: Line): CardFacts {
  switch (line.sku) {
    case COFFEE.sku:
      return FACTS.coffee;
    case RICE.sku:
      return percent(world.random, 10)
        ? { itemName: FACTS.rice.itemName, offerDiscountPaise: null }
        : FACTS.rice;
    case BREAD.sku:
      return FACTS.bread;
    default:
      return FACTS.tea;
  }
}

/** Mostly the open request; sometimes a closed one or one the book never held. */
function targetId(world: World): RequestId {
  const { book } = world.driver;
  const roll = world.random.nextInt(100);
  if (book.open !== null && roll < 75) return book.open.request.requestId;
  if (book.closed.length > 0 && roll < 92) return pick(world.random, book.closed).request.requestId;
  return UNKNOWN_REQUEST_ID;
}

/** Mostly the request's current version; sometimes the one before or after it. */
function versionOf(world: World, requestId: RequestId): number {
  const current = findRequest(world.driver.book, requestId)?.request.version ?? 1;
  const roll = world.random.nextInt(100);
  if (roll < 80) return current;
  return roll < 92 ? current - 1 : current + 1;
}

/** The bound line as the register shows it now. */
function lineNow(world: World, entry: { readonly line: Line }): Line {
  return world.lines.get(entry.line.lineId) ?? entry.line;
}

function draftAction(world: World): RequestAction {
  const { random } = world;
  const line = pick(random, [...world.lines.values()]);
  const roll = random.nextInt(100);
  let proposal: Proposal;
  if (roll < 55) proposal = { kind: 'setQuantity', quantity: pick(random, QUANTITIES) };
  else if (roll < 70) proposal = { kind: 'remove' };
  else if (roll < 82) proposal = { kind: 'priceReview' };
  else proposal = { kind: 'discountReview' };
  const facts = percent(random, 3)
    ? { itemName: '', offerDiscountPaise: null }
    : factsFor(world, line);
  const basketState = percent(random, 8) ? 'CLOSED' : percent(random, 25) ? 'READY' : 'SCANNING';
  return { type: 'draft', line, proposal, facts, basketState };
}

function submitAction(world: World): RequestAction {
  const { random, driver } = world;
  const draft = driver.book.draft === null ? null : driver.draft;
  const roll = random.nextInt(100);
  let draftId: DraftId = UNKNOWN_DRAFT_ID;
  if (draft !== null && roll < 85) draftId = draft.draft.draftId;
  else if (world.pastDrafts.length > 0 && roll < 95) draftId = pick(random, world.pastDrafts);
  return {
    type: 'submit',
    draftId,
    line: draft === null ? COFFEE : lineNow(world, draft),
    basketState: percent(random, 5) ? 'CLOSED' : 'SCANNING',
  };
}

function discardAction(world: World): RequestAction {
  const { random, driver } = world;
  const draft = driver.book.draft;
  const draftId = draft !== null && percent(random, 80) ? draft.draft.draftId : UNKNOWN_DRAFT_ID;
  const reason = pick(random, ['cancelled', 'paused', 'targetChanged'] as const);
  return { type: 'discardDraft', draftId, reason };
}

function decisionAction(world: World): RequestAction {
  const { random, driver } = world;
  const type = pick(random, [
    'discuss',
    'approve',
    'approve',
    'decline',
    'closeReview',
    'withdraw',
  ] as const);
  const requestId = targetId(world);
  const expectedVersion = versionOf(world, requestId);
  if (type !== 'approve') return { type, requestId, expectedVersion };
  const entry = findLineRequest(driver.book, requestId);
  return {
    type,
    requestId,
    expectedVersion,
    line: entry === null ? COFFEE : lineNow(world, entry),
  };
}

function settlementFor(world: World, entry: LineRequestEntry | null): Settlement {
  const { random } = world;
  const roll = random.nextInt(100);
  if (entry !== null && roll < 50) {
    // Evidence as reconciliation would read it from the register now.
    const observed = observe(lineNow(world, entry), world.revision);
    if (!meetsTerms(entry, observed)) return { verdict: 'stale', observed };
    const committed = world.committed.has(entry.request.requestId);
    return { verdict: 'verified', origin: committed ? 'COMMAND' : 'MANUAL', observed };
  }
  if (roll < 80) {
    const expected = entry?.request.expected.lineVersion ?? 1;
    const observed: RequestObservedLine = {
      revision: random.nextInt(50),
      lineVersion: Math.max(0, expected - 1 + random.nextInt(4)),
      quantity: pick(random, [0, 1, 2, 3, 4, entry?.request.proposedQuantity ?? 1]),
      discountPaise: pick(random, DISCOUNTS),
    };
    if (percent(random, 60)) {
      return {
        verdict: 'verified',
        origin: pick(random, ['MANUAL', 'COMMAND'] as const),
        observed,
      };
    }
    return { verdict: 'stale', observed };
  }
  if (roll < 92) return { verdict: 'failed', reason: pick(random, FAILED_REASONS) };
  return pick(random, MALFORMED) as Settlement;
}

function settleAction(world: World): RequestAction {
  const requestId = targetId(world);
  const entry = findLineRequest(world.driver.book, requestId);
  return { type: 'settle', requestId, settlement: settlementFor(world, entry) };
}

/** A deadline the scheduler did not deliver: duplicated, late, for another scope or unknown. */
function strayDeadline(world: World): RequestAction {
  const { random, driver } = world;
  const scope = percent(random, 70) ? SCOPE : pick(random, WRONG_SCOPES);
  if (percent(random, 25)) {
    const draft = driver.book.draft;
    let draftId: DraftId = UNKNOWN_DRAFT_ID;
    if (draft !== null && percent(random, 50)) draftId = draft.draft.draftId;
    else if (world.pastDrafts.length > 0) draftId = pick(random, world.pastDrafts);
    return { type: 'deadline', timer: { kind: 'draft', draftId, ...scope } };
  }
  return {
    type: 'deadline',
    timer: {
      kind: 'request',
      deadline: pick(random, REQUEST_DEADLINES),
      requestId: targetId(world),
      ...scope,
    },
  };
}

function terminateAction(world: World): RequestAction {
  const reason = percent(world.random, 5)
    ? ('hungUp' as unknown as TerminateReason)
    : pick(world.random, TERMINATE_REASONS);
  return { type: 'terminate', reason };
}

/** The register changes: an approved write is processed, the cashier edits a line, or a scan. */
function registerChange(world: World): void {
  const { random, lines } = world;
  world.revision += 1;
  const command = world.pending[0];
  if (command !== undefined && percent(random, 70)) {
    world.pending.shift();
    const line = lines.get(command.lineId);
    // The write commits only if the line is still at the version it was approved against.
    if (line === undefined || line.version !== command.expectedLineVersion) return;
    if (command.type === 'SetQuantity') {
      lines.set(line.lineId, changeLine(line, command.absoluteQuantity));
    } else if (line.quantity > 0 && line.discountPaise === 0) {
      lines.set(line.lineId, changeLine(line, line.quantity, RICE_OFFER_PAISE));
    } else {
      return;
    }
    if (command.requestId !== null) world.committed.add(command.requestId);
    return;
  }
  const line = pick(random, [...lines.values()]);
  if (line.quantity === 0 && percent(random, 50)) {
    // Scanned again: a new line with a new identity; the tombstone stays.
    world.readded += 1;
    const fresh = makeLine({
      lineId: `line-${line.sku.toLowerCase()}-${String(world.readded)}`,
      sku: line.sku,
      size: line.size,
      unitPricePaise: line.unitPricePaise,
      quantity: 1,
    });
    lines.set(fresh.lineId, fresh);
    return;
  }
  const quantity = pick(random, [0, 1, 2, 3, 4]);
  const discount =
    line.sku === RICE.sku && quantity > 0 && percent(random, 40) ? RICE_OFFER_PAISE : 0;
  lines.set(line.lineId, changeLine(line, quantity, discount));
}

function perform(world: World, action: RequestAction): void {
  const step = world.driver.run(action);
  if (step.outcome !== 'applied') return;
  const draft = world.driver.book.draft;
  if (action.type === 'draft' && draft !== null) world.pastDrafts.push(draft.draft.draftId);
  world.pending.push(...commandsOf(step.effects).filter(isLineCommand));
}

function runSequence(seed: number, results: Results): void {
  const tracker: Tracker = {
    seed,
    index: 0,
    timers: new Map(),
    preempted: new Set(),
    commanded: new Set(),
    closedText: new Map(),
    callEnded: [],
  };
  const driver = new Driver({ seed, onStep: (record) => checkStep(record, tracker, results) });
  const world: World = {
    random: createSeededRandom(seed + 100_000),
    driver,
    lines: new Map(BASE_LINES.map((line) => [line.lineId, line])),
    pastDrafts: [],
    pending: [],
    committed: new Set(),
    revision: 1,
    readded: 0,
  };
  for (let index = 0; index < STEPS_PER_SEQUENCE; index += 1) {
    // With no request open, a new one is often prepared, so that many requests live in a sequence.
    if (driver.book.open === null && percent(world.random, 35)) {
      perform(world, driver.book.draft === null ? draftAction(world) : submitAction(world));
      continue;
    }
    const roll = world.random.nextInt(100);
    if (roll < 10) driver.advance(pick(world.random, ADVANCES));
    else if (roll < 20) registerChange(world);
    else if (roll < 32) perform(world, draftAction(world));
    else if (roll < 44) perform(world, submitAction(world));
    else if (roll < 47) perform(world, discardAction(world));
    else if (roll < 54) perform(world, { type: 'receipt', requestId: targetId(world) });
    else if (roll < 74) perform(world, decisionAction(world));
    else if (roll < 87) perform(world, settleAction(world));
    else if (roll < 94) perform(world, strayDeadline(world));
    else perform(world, terminateAction(world));
  }

  // At the end: every closed request is as it was when it closed, and no timer fired twice.
  const fail = (rule: Rule, text: string): void => {
    if (results.problems[rule].length < PROBLEMS_KEPT) {
      results.problems[rule].push(`seed ${String(seed)} at the end: ${text}`);
    }
  };
  for (const entry of driver.book.closed) {
    if (tracker.closedText.get(entry.request.requestId) !== snapshot(entry)) {
      fail('terminal', `closed request ${entry.request.requestId} changed after it closed`);
    }
  }
  const keys = driver.firings.map((firing) => firing.key);
  if (new Set(keys).size !== keys.length) fail('deadlines', 'a timer fired twice');
}

let cached: Results | null = null;

/** Runs every sequence once; the tests below read the same results. */
function results(): Results {
  if (cached === null) {
    const fresh = emptyResults();
    for (let seed = 1; seed <= SEQUENCES; seed += 1) runSequence(seed, fresh);
    cached = fresh;
  }
  return cached;
}

describe('seeded random request sequences', () => {
  it('[T07] [F06] no terminal request ever changes', () => {
    expect(results().problems.terminal).toEqual([]);
  });

  it('[F06] at most one request is open, and every closed request is terminal', () => {
    expect(results().problems.open).toEqual([]);
  });

  it('[T08] [F07] VERIFIED never appears without a settle whose observed line meets the request at a later version', () => {
    expect(results().problems.verified).toEqual([]);
  });

  it('[T09] [F07] STALE appears only on a stale verdict whose line is at a later version and does not meet the request; any other stale verdict is refused', () => {
    expect(results().problems.stale).toEqual([]);
  });

  it('[T09] [F06] every status change is a specified edge and raises the version by exactly one', () => {
    expect(results().problems.edges).toEqual([]);
  });

  it('[F06] a request the cashier approved never expires', () => {
    expect(results().problems.approvedExpiry).toEqual([]);
  });

  it('[T09] [F07] a command is sent only by an approval, at most once per request', () => {
    expect(results().problems.commands).toEqual([]);
  });

  it('[T07] [T08] [T11] each deadline fires once at exactly its time, and notices are spoken only in their state', () => {
    expect(results().problems.deadlines).toEqual([]);
  });

  it('[F06] every request, card, draft and event passes the contracts schemas', () => {
    expect(results().problems.schemas).toEqual([]);
  });

  it('[F06] a refused or ignored action leaves the book exactly as it was', () => {
    expect(results().problems.unchanged).toEqual([]);
  });

  it('[T14] once the call ends while a request is approved, the book records it and announces nothing more about that request', () => {
    const run = results();
    expect(run.problems.callEnded).toEqual([]);
    // Many calls ended under an approved request, and many of those requests closed afterwards.
    expect(run.counts.callEnded).toBeGreaterThan(SEQUENCES / 10);
    expect(run.counts.closedAfterCallEnded).toBeGreaterThan(SEQUENCES / 20);
    // On many of them the 2-second notice and the 10-second deadline still fired, unannounced.
    expect(run.counts.noticeAfterCallEnded).toBeGreaterThan(SEQUENCES / 40);
    expect(run.counts.uncertainAfterCallEnded).toBeGreaterThan(SEQUENCES / 40);
  });

  it('[T14] [F01] after every step, the check for issuing a pairing code names exactly the open request while it is APPROVED_PENDING or UNCERTAIN, whether or not its call has ended', () => {
    const run = results();
    expect(run.problems.codeIssue).toEqual([]);
    // The check named a settling request after many steps, both while its call was still up and
    // after the call ended, and was cleared again many times.
    expect(run.counts.settlingChecks).toBeGreaterThan(SEQUENCES * 8);
    expect(run.counts.settlingCallUp).toBeGreaterThan(SEQUENCES * 6);
    expect(run.counts.settlingChecks - run.counts.settlingCallUp).toBeGreaterThan(SEQUENCES);
    expect(run.counts.settlingCleared).toBeGreaterThan(SEQUENCES / 4);
  });

  it('[F06] the sequences reach every status, apply every kind of action and meet the refusals', () => {
    const run = results();
    // Several hundred sequences of mixed actions, with many requests opened and closed in them.
    expect(run.counts.steps).toBeGreaterThan(SEQUENCES * STEPS_PER_SEQUENCE * 0.75);
    expect(run.counts.closed).toBeGreaterThan(SEQUENCES * 4);
    expect(run.counts.moves).toBeGreaterThan(run.counts.closed * 2);
    expect(run.counts.settlements).toBeGreaterThan(SEQUENCES * 4);
    // Stale verdicts on a changed line that meets the request, refused for that reason alone.
    expect(run.counts.staleMeeting).toBeGreaterThan(SEQUENCES / 20);
    expect([...run.statuses].sort()).toEqual([...REQUEST_STATUSES].sort());
    expect([...run.appliedTypes].sort()).toEqual([...ACTION_TYPES].sort());
    // A draft reaches its expiry only through its deadline under the scheduler, so `draftExpired`
    // cannot occur here; the submission tests cover it. `itemOnBill` and `unknownItem` refuse only
    // a draft of an addition, which these sequences never prepare; the sequences of additions
    // and topics meet them.
    expect([...run.refusals].sort()).toEqual(
      REQUEST_REFUSALS.filter(
        (reason) =>
          reason !== 'draftExpired' && reason !== 'itemOnBill' && reason !== 'unknownItem',
      ).sort(),
    );
    for (const kind of [...REQUEST_DEADLINES, 'draftExpiry']) {
      expect(run.fired.get(kind) ?? 0, kind).toBeGreaterThan(0);
    }
    expect([...run.verifiedOrigins].sort()).toEqual(['COMMAND', 'MANUAL']);
    expect([...run.expiredReasons].sort()).toEqual([
      'callEnded',
      'laneCancelled',
      'laneReset',
      'timeout',
    ]);
  });
});
