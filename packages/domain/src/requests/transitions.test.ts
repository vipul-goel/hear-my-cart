import {
  BasketIdSchema,
  REQUEST_STATUSES,
  isTerminalRequestStatus,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { REQUEST_DEADLINES, type Effect } from '../effects.js';
import { draftTimer, requestTimer } from './deadlines.js';
import {
  findRequest,
  type LineRequestEntry,
  type RequestAction,
  type RequestBook,
  type RequestEntry,
  type RequestRefusal,
} from './index.js';
import {
  COFFEE,
  Driver,
  FACTS,
  SCOPE,
  SUBJECTS,
  SUBJECT_NAMES,
  UNKNOWN_DRAFT_ID,
  UNKNOWN_REQUEST_ID,
  bookProblems,
  draftFor,
  driveTo,
  effectProblems,
  lineRequestEntry,
  observe,
  snapshot,
  specifiedEdge,
  type RequestStep,
  type Subject,
  type SubjectName,
} from './test-support.js';
import { LIFECYCLE_EVENTS, nextStatus, type LifecycleEvent } from './transitions.js';

/*
 * The walk: every state a book can be in, every kind of action, settlement variants, deadline kinds
 * and termination reasons included.
 */

type StateName = 'empty' | 'draft' | RequestStatus;
const STATES: readonly StateName[] = ['empty', 'draft', ...REQUEST_STATUSES];

const ACTIONS = [
  'draft',
  'discardDraft',
  'submit',
  'receipt',
  'discuss',
  'approve',
  'decline',
  'closeReview',
  'withdraw',
  'settleVerifiedManual',
  'settleVerifiedCommand',
  'settleStale',
  'settleFailed',
  'receiptNotice',
  'preApprovalExpiry',
  'approvedNotice',
  'uncertain',
  'draftExpiry',
  'callEnded',
  'laneReset',
  'laneCancelled',
] as const;
type ActionName = (typeof ACTIONS)[number];

/** The lifecycle event each action is, where it is one. */
const ACTION_EVENTS: Readonly<Partial<Record<ActionName, LifecycleEvent>>> = {
  receipt: 'receipt',
  discuss: 'discuss',
  approve: 'approve',
  decline: 'decline',
  closeReview: 'closeReview',
  withdraw: 'withdraw',
  settleVerifiedManual: 'verifiedManual',
  settleVerifiedCommand: 'verifiedCommand',
  settleStale: 'stale',
  settleFailed: 'failed',
  preApprovalExpiry: 'preApprovalExpiry',
  uncertain: 'uncertain',
  callEnded: 'terminate',
  laneReset: 'terminate',
  laneCancelled: 'terminate',
};

/**
 * An outcome: the status the request moves to; `notice` for an announcement that changes nothing
 * else; `callEndRecorded` when the book records that the call of the approved request ended and
 * nothing else changes; `draft` when a draft is created or replaced and `noDraft` when it is
 * discarded; `ignored`; or the refusal.
 */
type Expected =
  RequestStatus | 'notice' | 'callEndRecorded' | 'draft' | 'noDraft' | 'ignored' | RequestRefusal;
type Row = Readonly<Record<ActionName, Expected>>;

/** Actions aimed at a request the book does not hold. */
const NO_SUCH_REQUEST = {
  receipt: 'notFound',
  discuss: 'notFound',
  approve: 'notFound',
  decline: 'notFound',
  closeReview: 'notFound',
  withdraw: 'notFound',
  settleVerifiedManual: 'notFound',
  settleVerifiedCommand: 'notFound',
  settleStale: 'notFound',
  settleFailed: 'notFound',
  receiptNotice: 'ignored',
  preApprovalExpiry: 'ignored',
  approvedNotice: 'ignored',
  uncertain: 'ignored',
} as const;

const EMPTY_ROW: Row = {
  draft: 'draft',
  discardDraft: 'draftNotFound',
  submit: 'draftNotFound',
  ...NO_SUCH_REQUEST,
  draftExpiry: 'ignored',
  callEnded: 'ignored',
  laneReset: 'ignored',
  laneCancelled: 'ignored',
};

const DRAFT_ROW: Row = {
  draft: 'draft',
  discardDraft: 'noDraft',
  submit: 'QUEUED',
  ...NO_SUCH_REQUEST,
  draftExpiry: 'noDraft',
  callEnded: 'noDraft',
  laneReset: 'noDraft',
  laneCancelled: 'noDraft',
};

/** QUEUED, DELIVERED and DISCUSS share every outcome but the receipt, its notice and Check with shopper. */
const BEFORE_APPROVAL_ROW: Row = {
  draft: 'requestOpen',
  discardDraft: 'draftNotFound',
  submit: 'draftNotFound',
  receipt: 'ignored',
  discuss: 'DISCUSS',
  approve: 'APPROVED_PENDING',
  decline: 'DECLINED',
  closeReview: 'REVIEWED_NO_CHANGE',
  withdraw: 'WITHDRAWN',
  settleVerifiedManual: 'VERIFIED',
  settleVerifiedCommand: 'unproven',
  settleStale: 'STALE',
  settleFailed: 'unproven',
  receiptNotice: 'ignored',
  preApprovalExpiry: 'EXPIRED',
  approvedNotice: 'ignored',
  uncertain: 'ignored',
  draftExpiry: 'ignored',
  callEnded: 'EXPIRED',
  laneReset: 'EXPIRED',
  laneCancelled: 'EXPIRED',
};

const AFTER_APPROVAL_ROW: Row = {
  draft: 'requestOpen',
  discardDraft: 'draftNotFound',
  submit: 'draftNotFound',
  receipt: 'ignored',
  discuss: 'notAllowed',
  approve: 'notAllowed',
  decline: 'notAllowed',
  closeReview: 'notAllowed',
  withdraw: 'notAllowed',
  settleVerifiedManual: 'VERIFIED',
  settleVerifiedCommand: 'VERIFIED',
  settleStale: 'STALE',
  settleFailed: 'FAILED',
  receiptNotice: 'ignored',
  preApprovalExpiry: 'ignored',
  approvedNotice: 'ignored',
  uncertain: 'ignored',
  draftExpiry: 'ignored',
  callEnded: 'callEndRecorded',
  laneReset: 'ignored',
  laneCancelled: 'ignored',
};

const CLOSED_ROW: Row = {
  draft: 'draft',
  discardDraft: 'draftNotFound',
  submit: 'draftNotFound',
  receipt: 'ignored',
  discuss: 'notAllowed',
  approve: 'notAllowed',
  decline: 'notAllowed',
  closeReview: 'notAllowed',
  withdraw: 'notAllowed',
  settleVerifiedManual: 'ignored',
  settleVerifiedCommand: 'ignored',
  settleStale: 'ignored',
  settleFailed: 'ignored',
  receiptNotice: 'ignored',
  preApprovalExpiry: 'ignored',
  approvedNotice: 'ignored',
  uncertain: 'ignored',
  draftExpiry: 'ignored',
  callEnded: 'ignored',
  laneReset: 'ignored',
  laneCancelled: 'ignored',
};

/** The outcomes for a discount review with an offer, the one kind every cashier action applies to. */
const EXPECTED: Readonly<Record<StateName, Row>> = {
  empty: EMPTY_ROW,
  draft: DRAFT_ROW,
  QUEUED: { ...BEFORE_APPROVAL_ROW, receipt: 'DELIVERED', receiptNotice: 'notice' },
  DELIVERED: BEFORE_APPROVAL_ROW,
  // The specification's DISCUSS to DISCUSS edge changes no status, so the reducer ignores it.
  DISCUSS: { ...BEFORE_APPROVAL_ROW, discuss: 'ignored' },
  APPROVED_PENDING: { ...AFTER_APPROVAL_ROW, approvedNotice: 'notice', uncertain: 'UNCERTAIN' },
  UNCERTAIN: AFTER_APPROVAL_ROW,
  VERIFIED: CLOSED_ROW,
  REVIEWED_NO_CHANGE: CLOSED_ROW,
  DECLINED: CLOSED_ROW,
  WITHDRAWN: CLOSED_ROW,
  STALE: CLOSED_ROW,
  EXPIRED: CLOSED_ROW,
  FAILED: CLOSED_ROW,
};

const BEFORE_APPROVAL: ReadonlySet<StateName> = new Set(['QUEUED', 'DELIVERED', 'DISCUSS']);

/**
 * How the other kinds differ before approval: only a review closes with no change; a price review
 * and a discount review without an offer have no change to approve, and nothing meets them.
 */
const KIND_RULES: Readonly<Record<SubjectName, Partial<Row>>> = {
  setQuantity: { closeReview: 'notAllowed' },
  remove: { closeReview: 'notAllowed' },
  priceReview: { approve: 'notAllowed', settleVerifiedManual: 'unproven' },
  discountReview: {},
  discountReviewWithoutOffer: { approve: 'notAllowed', settleVerifiedManual: 'unproven' },
};

/** The states each kind can reach; the rest follow from the kind rules above. */
const REACHABLE: Readonly<Record<SubjectName, readonly StateName[]>> = {
  setQuantity: STATES.filter((state) => state !== 'REVIEWED_NO_CHANGE'),
  remove: STATES.filter((state) => state !== 'REVIEWED_NO_CHANGE'),
  priceReview: [
    'empty',
    'draft',
    'QUEUED',
    'DELIVERED',
    'DISCUSS',
    'REVIEWED_NO_CHANGE',
    'DECLINED',
    'WITHDRAWN',
    'STALE',
    'EXPIRED',
  ],
  discountReview: STATES,
  discountReviewWithoutOffer: [
    'empty',
    'draft',
    'QUEUED',
    'DELIVERED',
    'DISCUSS',
    'REVIEWED_NO_CHANGE',
    'DECLINED',
    'WITHDRAWN',
    'STALE',
    'EXPIRED',
  ],
};

function expectedFor(subject: SubjectName, state: StateName, action: ActionName): Expected {
  const rule = BEFORE_APPROVAL.has(state) ? KIND_RULES[subject][action] : undefined;
  return rule ?? EXPECTED[state][action];
}

function prepare(driver: Driver, subject: Subject, state: StateName): boolean {
  if (state === 'empty') return true;
  if (state === 'draft') return driver.run(draftFor(subject)).outcome === 'applied';
  return driveTo(driver, subject, state);
}

/** The action named `name`, aimed at the book's newest request and current draft. */
function actionFor(name: ActionName, driver: Driver, subject: Subject): RequestAction {
  const target = driver.latest();
  const requestId = target?.request.requestId ?? UNKNOWN_REQUEST_ID;
  const expectedVersion = target?.request.version ?? 1;
  // The drafts of these tables are of the four line kinds: the draft is read as one.
  const draft = driver.book.draft === null ? null : driver.draft;
  const draftId = draft?.draft.draftId ?? UNKNOWN_DRAFT_ID;
  switch (name) {
    case 'draft':
      return {
        type: 'draft',
        line: COFFEE,
        proposal: { kind: 'setQuantity', quantity: 3 },
        facts: FACTS.coffee,
        basketState: 'SCANNING',
      };
    case 'discardDraft':
      return { type: 'discardDraft', draftId, reason: 'cancelled' };
    case 'submit':
      return {
        type: 'submit',
        draftId,
        line: draft?.line ?? subject.line,
        basketState: 'SCANNING',
      };
    case 'receipt':
      return { type: 'receipt', requestId };
    case 'discuss':
      return { type: 'discuss', requestId, expectedVersion };
    case 'decline':
      return { type: 'decline', requestId, expectedVersion };
    case 'closeReview':
      return { type: 'closeReview', requestId, expectedVersion };
    case 'withdraw':
      return { type: 'withdraw', requestId, expectedVersion };
    case 'approve':
      return { type: 'approve', requestId, expectedVersion, line: subject.line };
    case 'settleVerifiedManual':
    case 'settleVerifiedCommand':
      return {
        type: 'settle',
        requestId,
        settlement: {
          verdict: 'verified',
          origin: name === 'settleVerifiedManual' ? 'MANUAL' : 'COMMAND',
          observed: observe(subject.meeting ?? subject.conflicting),
        },
      };
    case 'settleStale':
      return {
        type: 'settle',
        requestId,
        settlement: { verdict: 'stale', observed: observe(subject.conflicting) },
      };
    case 'settleFailed':
      return {
        type: 'settle',
        requestId,
        settlement: { verdict: 'failed', reason: 'registerRejected' },
      };
    case 'receiptNotice':
    case 'preApprovalExpiry':
    case 'approvedNotice':
    case 'uncertain':
      return { type: 'deadline', timer: requestTimer(SCOPE, requestId, name) };
    case 'draftExpiry':
      return { type: 'deadline', timer: draftTimer(SCOPE, draftId) };
    case 'callEnded':
    case 'laneReset':
    case 'laneCancelled':
      return { type: 'terminate', reason: name };
  }
}

/** What a status change must look like: one version up, one card, one event, the right placement. */
function statusChangeProblems(
  before: RequestEntry | null,
  after: RequestEntry,
  name: ActionName,
  effects: readonly Effect[],
  book: RequestBook,
): string[] {
  const problems: string[] = [];
  const { request } = after;
  const version = before === null ? 1 : before.request.version + 1;
  if (request.version !== version) {
    problems.push(`version ${String(request.version)}, expected ${String(version)}`);
  }
  if (before !== null) {
    // These tables drive requests of the four line kinds only: each entry is read as one.
    const kept = (entry: LineRequestEntry): string =>
      snapshot([
        entry.request.requestId,
        entry.request.lineId,
        entry.request.kind,
        entry.request.expected,
        entry.request.proposedQuantity,
        entry.request.timestamps.queuedAt,
        entry.line,
        entry.facts,
      ]);
    if (kept(lineRequestEntry(before)) !== kept(lineRequestEntry(after))) {
      problems.push('the binding of the request changed');
    }
  }
  const cards = effects.flatMap((effect) => (effect.type === 'card' ? [effect] : []));
  const card = cards[0];
  if (
    cards.length !== 1 ||
    card === undefined ||
    card.card.requestId !== request.requestId ||
    card.card.status !== request.status ||
    card.delivery !== (before === null ? 'new' : 'update')
  ) {
    problems.push('not exactly one card showing the change');
  }
  const events = effects.flatMap((effect) =>
    effect.type === 'publish' && effect.event.kind === 'requestChanged'
      ? [effect.event.payload]
      : [],
  );
  if (
    events.length !== 1 ||
    events[0]?.previousStatus !== (before?.request.status ?? null) ||
    snapshot(events[0].request) !== snapshot(request)
  ) {
    problems.push('not exactly one requestChanged event with the previous status');
  }
  const announced = effects.filter(
    (effect) => effect.type === 'announce' && effect.announcement.kind === 'requestStatus',
  ).length;
  if (announced !== (request.status === 'APPROVED_PENDING' ? 0 : 1)) {
    problems.push(`${String(announced)} status announcements`);
  }
  const commands = effects.filter((effect) => effect.type === 'command').length;
  if (commands !== (name === 'approve' ? 1 : 0)) problems.push(`${String(commands)} commands`);
  if (isTerminalRequestStatus(request.status)) {
    if (book.open !== null || book.closed.at(-1) !== after) {
      problems.push('a closed request is not last in the closed list');
    }
  } else if (book.open !== after) {
    problems.push('an open request is not the open request');
  }
  return problems;
}

function noticeFor(name: ActionName): string | null {
  if (name === 'receiptNotice') return 'receiptOutstanding';
  if (name === 'approvedNotice') return 'approvedWaiting';
  return null;
}

/** Describes a step in the vocabulary of `Expected`, with anything wrong about how it happened. */
function observeStep(
  before: RequestBook,
  target: RequestEntry | null,
  name: ActionName,
  step: RequestStep,
  now: number,
): { readonly actual: string; readonly problems: string[] } {
  const problems: string[] = [];
  if (step.outcome === 'ignored') {
    if (step.state !== before) problems.push('an ignored step returned another book');
    return { actual: 'ignored', problems };
  }
  if (step.outcome === 'rejected') {
    if (step.state !== before) problems.push('a refused step returned another book');
    if (step.effects.length > 0) problems.push('a refused step has effects');
    return { actual: step.reason, problems };
  }

  const after = step.state;
  problems.push(...bookProblems(after), ...effectProblems(step.effects, now));
  if (target === null && before.open === null && after.open !== null) {
    problems.push(...statusChangeProblems(null, after.open, name, step.effects, after));
    return { actual: after.open.request.status, problems };
  }
  const current = target === null ? null : findRequest(after, target.request.requestId);
  if (target !== null && current === null) problems.push('the request left the book');
  if (target !== null && current !== null && current.request.status !== target.request.status) {
    problems.push(...statusChangeProblems(target, current, name, step.effects, after));
    return { actual: current.request.status, problems };
  }

  if (target !== null && current !== null && snapshot(current) !== snapshot(target)) {
    problems.push('the request changed without a change of status');
  }
  if (
    step.effects.some(
      (effect) => effect.type === 'card' || effect.type === 'publish' || effect.type === 'command',
    )
  ) {
    problems.push('a step that changes no status has card, event or command effects');
  }
  if (after.callEnded !== before.callEnded) {
    // The end of the call of an approved request: the book records it and nothing else changes.
    const recorded = [...before.callEnded, target?.request.requestId ?? 'no request'];
    if (snapshot(after.callEnded) !== snapshot(recorded)) {
      problems.push('the call-end record did not gain exactly this request');
    }
    if (snapshot({ ...after, callEnded: before.callEnded }) !== snapshot(before)) {
      problems.push('recording the end of the call changed more than the record');
    }
    if (step.effects.length > 0) problems.push('recording the end of the call has effects');
    return { actual: 'callEndRecorded', problems };
  }
  if (after.draft !== before.draft) {
    return { actual: after.draft === null ? 'noDraft' : 'draft', problems };
  }
  if (snapshot(after) !== snapshot(before)) problems.push('a notice changed the book');
  const effect = step.effects[0];
  if (
    step.effects.length !== 1 ||
    effect?.type !== 'announce' ||
    effect.announcement.kind !== noticeFor(name)
  ) {
    problems.push('a notice has exactly one effect, its announcement');
  }
  return { actual: 'notice', problems };
}

describe('the lifecycle table', () => {
  it('[F06] holds exactly the edges of the specification and nothing else', () => {
    for (const status of REQUEST_STATUSES) {
      for (const event of LIFECYCLE_EVENTS) {
        expect(nextStatus(status, event), `${status} on ${event}`).toBe(
          specifiedEdge(status, event),
        );
      }
    }
  });

  it('[F06] a terminal status has no way out, and a name that is not an event moves nothing', () => {
    for (const status of REQUEST_STATUSES.filter((value) => isTerminalRequestStatus(value))) {
      for (const event of LIFECYCLE_EVENTS) expect(nextStatus(status, event)).toBeNull();
    }
    for (const name of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      expect(nextStatus('QUEUED', name as LifecycleEvent)).toBeNull();
    }
  });

  it('[F06] the expected outcomes of the walk below apply exactly the specified edges', () => {
    for (const state of STATES) {
      for (const action of ACTIONS) {
        const cell = EXPECTED[state][action];
        const event = ACTION_EVENTS[action];
        const status = state === 'empty' || state === 'draft' ? null : state;
        const edge = status === null || event === undefined ? null : specifiedEdge(status, event);
        const label = `${state} on ${action}`;
        if (edge === null) {
          const movesRequest = (REQUEST_STATUSES as readonly string[]).includes(cell);
          expect(movesRequest && !(state === 'draft' && action === 'submit'), label).toBe(false);
        } else {
          expect(cell, label).toBe(edge === status ? 'ignored' : edge);
        }
      }
    }
    // A draft becomes a request only by submission.
    expect(ACTIONS.filter((action) => EXPECTED.draft[action] === 'QUEUED')).toEqual(['submit']);
    for (const state of STATES.filter((value) => value !== 'draft')) {
      expect(
        ACTIONS.some((action) => EXPECTED[state][action] === 'QUEUED'),
        state,
      ).toBe(false);
    }
  });
});

describe('the reducer walks the lifecycle table', () => {
  for (const name of SUBJECT_NAMES) {
    describe(`${name} request`, () => {
      for (const state of REACHABLE[name]) {
        it(`[F06] [F07] from ${state}, every action gives the table's outcome and nothing else`, () => {
          const subject = SUBJECTS[name];
          const mismatches: string[] = [];
          for (const action of ACTIONS) {
            const driver = new Driver();
            expect(prepare(driver, subject, state), `reach ${state}`).toBe(true);
            const before = driver.book;
            const beforeText = snapshot(before);
            const target = driver.latest();
            const step = driver.run(actionFor(action, driver, subject));
            const { actual, problems } = observeStep(before, target, action, step, driver.now);
            if (snapshot(before) !== beforeText) problems.push('the input book was changed');
            const expected = expectedFor(name, state, action);
            if (actual !== expected || problems.length > 0) {
              mismatches.push(
                `${action}: expected ${expected}, got ${actual} ${problems.join('; ')}`,
              );
            }
          }
          expect(mismatches).toEqual([]);
        });
      }

      it('[F06] states outside the reachable list cannot be reached', () => {
        for (const state of STATES.filter((value) => !REACHABLE[name].includes(value))) {
          expect(driveTo(new Driver(), SUBJECTS[name], state as RequestStatus), state).toBe(false);
        }
      });
    });
  }
});

describe('refusals that come before the table', () => {
  const subject = SUBJECTS.discountReview;
  const withRequest = REQUEST_STATUSES;

  it('[T09] a decision or withdrawal made against another version is refused in every state', () => {
    for (const state of withRequest) {
      for (const type of ['discuss', 'approve', 'decline', 'closeReview', 'withdraw'] as const) {
        for (const offset of [-1, 1]) {
          const driver = new Driver();
          expect(driveTo(driver, subject, state)).toBe(true);
          const before = driver.book;
          const target = driver.latest();
          if (target === null) throw new Error('no request');
          const expectedVersion = target.request.version + offset;
          const { requestId } = target.request;
          const action: RequestAction =
            type === 'approve'
              ? { type, requestId, expectedVersion, line: subject.line }
              : { type, requestId, expectedVersion };
          const step = driver.run(action);
          const label = `${state} ${type} at ${String(expectedVersion)}`;
          expect(step.outcome, label).toBe('rejected');
          expect(step.outcome === 'rejected' && step.reason, label).toBe('staleVersion');
          expect(step.state, label).toBe(before);
        }
      }
    }
  });

  it('[F06] an action naming a request the book does not hold is refused, and its deadlines ignored', () => {
    for (const state of withRequest) {
      const driver = new Driver();
      expect(driveTo(driver, subject, state)).toBe(true);
      const before = driver.book;
      const requestId = UNKNOWN_REQUEST_ID;
      const refused: RequestAction[] = [
        { type: 'receipt', requestId },
        { type: 'discuss', requestId, expectedVersion: 1 },
        { type: 'approve', requestId, expectedVersion: 1, line: subject.line },
        { type: 'decline', requestId, expectedVersion: 1 },
        { type: 'closeReview', requestId, expectedVersion: 1 },
        { type: 'withdraw', requestId, expectedVersion: 1 },
        {
          type: 'settle',
          requestId,
          settlement: { verdict: 'failed', reason: 'registerRejected' },
        },
      ];
      for (const action of refused) {
        const step = driver.run(action);
        expect(step.outcome === 'rejected' && step.reason, `${state} ${action.type}`).toBe(
          'notFound',
        );
        expect(step.state).toBe(before);
      }
      for (const deadline of REQUEST_DEADLINES) {
        const step = driver.run({
          type: 'deadline',
          timer: requestTimer(SCOPE, requestId, deadline),
        });
        expect(step.outcome, `${state} ${deadline}`).toBe('ignored');
        expect(step.state).toBe(before);
      }
    }
  });

  it('[F06] a deadline of another basket or generation is refused in every state', () => {
    const scopes = [
      { basketId: BasketIdSchema.parse('basket-other'), generation: SCOPE.generation },
      { basketId: SCOPE.basketId, generation: SCOPE.generation + 1 },
    ];
    for (const state of STATES) {
      const driver = new Driver();
      expect(prepare(driver, subject, state)).toBe(true);
      const before = driver.book;
      const requestId = driver.latest()?.request.requestId ?? UNKNOWN_REQUEST_ID;
      const draftId = driver.book.draft?.draft.draftId ?? UNKNOWN_DRAFT_ID;
      for (const scope of scopes) {
        const timers = [
          ...REQUEST_DEADLINES.map((deadline) => requestTimer(scope, requestId, deadline)),
          draftTimer(scope, draftId),
        ];
        for (const timer of timers) {
          const step = driver.run({ type: 'deadline', timer });
          expect(step.outcome === 'rejected' && step.reason, `${state} ${timer.kind}`).toBe(
            'wrongScope',
          );
          expect(step.state).toBe(before);
        }
      }
    }
  });
});
