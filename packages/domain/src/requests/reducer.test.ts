import {
  DraftSchema,
  RequestSchema,
  isTerminalRequestStatus,
  type RequestObservedLine,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { Effect } from '../effects.js';
import type { Settlement } from '../reconcile/api.js';
import {
  APPROVED_NOTICE_MS,
  DRAFT_EXPIRY_MS,
  FIRST_REQUEST_VERSION,
  PRE_APPROVAL_EXPIRY_MS,
  RECEIPT_NOTICE_MS,
  UNCERTAIN_AFTER_MS,
  cardFor,
  findRequest,
  reduceRequests,
  type RequestAction,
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
  START_MS,
  SUBJECTS,
  UNKNOWN_DRAFT_ID,
  UNKNOWN_REQUEST_ID,
  announcementsOf,
  approvalOf,
  bookProblems,
  cardEffectsOf,
  changeLine,
  changesOf,
  commandsOf,
  commandsSent,
  decisionOn,
  draftFor,
  draftTimerKey,
  driveTo,
  effectProblems,
  effectsOf,
  makeLine,
  observe,
  receiptOf,
  refusalOf,
  requestTimerKey,
  settlementOf,
  snapshot,
  submitDraft,
  submitted,
  timerSummary,
} from './test-support.js';

const TERMINATE_REASONS: readonly TerminateReason[] = ['callEnded', 'laneReset', 'laneCancelled'];
const BEFORE_APPROVAL = ['QUEUED', 'DELIVERED', 'DISCUSS'] as const;
const AFTER_APPROVAL = ['APPROVED_PENDING', 'UNCERTAIN'] as const;

/** Runs `action` and expects it refused with `reason`, leaving the book exactly as it was. */
function expectRefused(driver: Driver, action: RequestAction, reason: string): void {
  const before = driver.book;
  const text = snapshot(before);
  const step = driver.run(action);
  expect(refusalOf(step), `${action.type} refused`).toBe(reason);
  expect(step.state).toBe(before);
  expect(snapshot(driver.book)).toBe(text);
}

/** Runs `action` and expects it ignored, leaving the book exactly as it was. */
function expectIgnored(driver: Driver, action: RequestAction): void {
  const before = driver.book;
  const step = driver.run(action);
  expect(step.outcome, `${action.type} ignored`).toBe('ignored');
  expect(step.state).toBe(before);
}

/**
 * Ends the call while the open request is approved, and expects the step to add that request to
 * the book's `callEnded` record with no effect and no other change.
 */
function expectCallEndRecorded(driver: Driver): void {
  const before = driver.book;
  const { requestId } = driver.open.request;
  const step = driver.run({ type: 'terminate', reason: 'callEnded' });
  expect(step.outcome, 'terminate callEnded').toBe('applied');
  expect(effectsOf(step)).toEqual([]);
  expect(driver.book.callEnded).toEqual([...before.callEnded, requestId]);
  expect(driver.book.open).toBe(before.open);
  expect(snapshot({ ...driver.book, callEnded: before.callEnded })).toBe(snapshot(before));
}

describe('drafts', () => {
  it('[F06] a draft is bound to the line as the register shows it and waits 45 seconds for consent', () => {
    const driver = new Driver();
    const step = driver.run(draftFor(SUBJECTS.setQuantity));
    expect(step.outcome).toBe('applied');
    const { draft, line, facts } = driver.draft;
    expect(DraftSchema.safeParse(draft).success).toBe(true);
    expect(draft.draftId).toMatch(/^draft-[a-z]{16}$/);
    expect(draft).toMatchObject({
      lineId: COFFEE.lineId,
      lineVersion: COFFEE.version,
      kind: 'setQuantity',
      proposedQuantity: 1,
      expiresAt: START_MS + DRAFT_EXPIRY_MS,
      readback: 'reading',
    });
    expect(line).toEqual(COFFEE);
    expect(facts).toEqual(FACTS.coffee);
    expect(timerSummary(effectsOf(step))).toEqual([
      `start ${draftTimerKey(draft.draftId)} ${String(DRAFT_EXPIRY_MS)}`,
    ]);
    expect(effectsOf(step)).toHaveLength(1);
    expect(driver.book.open).toBeNull();
  });

  it('[F06] a new draft replaces the previous one and cancels its timer', () => {
    const driver = new Driver();
    driver.apply(draftFor(SUBJECTS.setQuantity));
    const first = driver.draft.draft.draftId;
    driver.advance(10_000);
    const effects = driver.apply(draftFor(SUBJECTS.remove));
    const second = driver.draft.draft.draftId;
    expect(second).not.toBe(first);
    expect(driver.draft.draft.kind).toBe('remove');
    expect(timerSummary(effects)).toEqual([
      `cancel ${draftTimerKey(first)}`,
      `start ${draftTimerKey(second)} ${String(DRAFT_EXPIRY_MS)}`,
    ]);
    expectRefused(
      driver,
      { type: 'discardDraft', draftId: first, reason: 'cancelled' },
      'draftNotFound',
    );
    expectRefused(
      driver,
      { type: 'submit', draftId: first, line: COFFEE, basketState: 'SCANNING' },
      'draftNotFound',
    );
    // Only the replacement's expiry ever fires, 45 seconds after the replacement.
    driver.advance(DRAFT_EXPIRY_MS);
    expect(driver.firings).toEqual([
      { key: draftTimerKey(second), at: START_MS + 10_000 + DRAFT_EXPIRY_MS },
    ]);
    expect(driver.book.draft).toBeNull();
  });

  it('[T10] while a request is open, a new change request is not drafted', () => {
    for (const status of [...BEFORE_APPROVAL, ...AFTER_APPROVAL]) {
      const driver = new Driver();
      expect(driveTo(driver, SUBJECTS.setQuantity, status)).toBe(true);
      expectRefused(driver, draftFor(SUBJECTS.remove), 'requestOpen');
      expectRefused(driver, draftFor(SUBJECTS.priceReview), 'requestOpen');
    }
  });

  it('[F06] a draft is refused on a closed basket', () => {
    const driver = new Driver();
    expectRefused(driver, draftFor(SUBJECTS.setQuantity, 'CLOSED'), 'basketClosed');
    expect(driver.run(draftFor(SUBJECTS.setQuantity, 'SCANNING')).outcome).toBe('applied');
  });

  it('[T11] a request can be drafted and sent while the basket is READY', () => {
    const driver = new Driver();
    driver.apply(draftFor(SUBJECTS.setQuantity, 'READY'));
    driver.apply(submitDraft(driver, 'READY'));
    expect(driver.open.request.status).toBe('QUEUED');
  });

  it('[F06] a draft is refused on a removed line, whatever it asks', () => {
    const tombstone = changeLine(BREAD, 0);
    expect(tombstone.quantity).toBe(0);
    const driver = new Driver();
    for (const proposal of [
      { kind: 'setQuantity', quantity: 1 },
      { kind: 'remove' },
      { kind: 'priceReview' },
      { kind: 'discountReview' },
    ] as const) {
      expectRefused(
        driver,
        { type: 'draft', line: tombstone, proposal, facts: FACTS.bread, basketState: 'SCANNING' },
        'lineNotActive',
      );
    }
  });

  it('[F06] a draft is refused for a quantity outside 0 to 99', () => {
    const driver = new Driver();
    for (const quantity of [-1, 100, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectRefused(
        driver,
        {
          type: 'draft',
          line: COFFEE,
          proposal: { kind: 'setQuantity', quantity },
          facts: FACTS.coffee,
          basketState: 'SCANNING',
        },
        'quantityOutOfRange',
      );
    }
    for (const quantity of [0, 1, 99]) {
      const step = driver.run({
        type: 'draft',
        line: COFFEE,
        proposal: { kind: 'setQuantity', quantity },
        facts: FACTS.coffee,
        basketState: 'SCANNING',
      });
      expect(step.outcome, String(quantity)).toBe('applied');
    }
  });

  it('[T09] a request to change two to two is a no-op with no card', () => {
    const driver = new Driver();
    expect(COFFEE.quantity).toBe(2);
    const step = driver.run({
      type: 'draft',
      line: COFFEE,
      proposal: { kind: 'setQuantity', quantity: 2 },
      facts: FACTS.coffee,
      basketState: 'SCANNING',
    });
    expect(refusalOf(step)).toBe('noChange');
    expect(step.outcome === 'rejected' && step.effects).toEqual([]);
    expect(driver.book.draft).toBeNull();
    expect(driver.book.open).toBeNull();
  });

  it('[F06] an absolute quantity of zero is a removal', () => {
    const driver = new Driver();
    driver.apply({
      type: 'draft',
      line: COFFEE,
      proposal: { kind: 'setQuantity', quantity: 0 },
      facts: FACTS.coffee,
      basketState: 'SCANNING',
    });
    expect(driver.draft.draft).toMatchObject({ kind: 'remove', proposedQuantity: 0 });
    driver.apply(submitDraft(driver));
    expect(driver.open.request).toMatchObject({ kind: 'remove', proposedQuantity: 0 });
    expect(commandsOf(driver.apply(approvalOf(driver)))).toMatchObject([
      { type: 'SetQuantity', absoluteQuantity: 0 },
    ]);
  });

  it('[F06] a draft is discarded only with its own ID, and the discard cancels its timer', () => {
    const driver = new Driver();
    driver.apply(draftFor(SUBJECTS.setQuantity));
    expectRefused(
      driver,
      { type: 'discardDraft', draftId: UNKNOWN_DRAFT_ID, reason: 'paused' },
      'draftNotFound',
    );
    expect(driver.book.draft).not.toBeNull();
    for (const reason of ['cancelled', 'paused', 'targetChanged'] as const) {
      const fresh = new Driver();
      fresh.apply(draftFor(SUBJECTS.setQuantity));
      const id = fresh.draft.draft.draftId;
      const effects = fresh.apply({ type: 'discardDraft', draftId: id, reason });
      expect(timerSummary(effects)).toEqual([`cancel ${draftTimerKey(id)}`]);
      expect(effects).toHaveLength(1);
      expect(fresh.book.draft).toBeNull();
      fresh.advance(DRAFT_EXPIRY_MS);
      expect(fresh.firings).toEqual([]);
    }
  });

  it('[F06] a draft is refused when its line or its item name is not one a card can show', () => {
    const driver = new Driver();
    const broken = { ...COFFEE, extendedNetPaise: COFFEE.extendedNetPaise + 1 };
    expectRefused(driver, { ...draftFor(SUBJECTS.setQuantity), line: broken }, 'lineNotActive');
    expectRefused(
      driver,
      { ...draftFor(SUBJECTS.setQuantity), facts: { itemName: '', offerDiscountPaise: null } },
      'notAllowed',
    );
  });
});

describe('submission', () => {
  it('[F06] submission turns the stored draft into a QUEUED request at version 1', () => {
    const driver = new Driver();
    driver.apply(draftFor(SUBJECTS.setQuantity));
    const { draftId } = driver.draft.draft;
    driver.advance(1_000);
    const step = driver.run(submitDraft(driver));
    const effects = effectsOf(step);
    expect(step.outcome).toBe('applied');
    expect(driver.book.draft).toBeNull();

    const { request } = driver.open;
    const queuedAt = START_MS + 1_000;
    expect(RequestSchema.safeParse(request).success).toBe(true);
    expect(request.requestId).toMatch(/^req-[a-z]{16}$/);
    expect(request).toEqual({
      requestId: request.requestId,
      version: FIRST_REQUEST_VERSION,
      basketId: SCOPE.basketId,
      generation: SCOPE.generation,
      lineId: COFFEE.lineId,
      kind: 'setQuantity',
      expected: {
        lineVersion: COFFEE.version,
        quantity: 2,
        unitPricePaise: COFFEE.unitPricePaise,
        discountPaise: 0,
      },
      proposedQuantity: 1,
      status: 'QUEUED',
      decision: null,
      commandId: null,
      origin: null,
      expiredReason: null,
      failedReason: null,
      observed: null,
      timestamps: { queuedAt, approvedAt: null, closedAt: null, updatedAt: queuedAt },
    });
    expect(FIRST_REQUEST_VERSION).toBe(1);

    expect(cardEffectsOf(effects)).toEqual([
      { type: 'card', delivery: 'new', basketId: SCOPE.basketId, card: cardFor(driver.open) },
    ]);
    expect(changesOf(effects)).toEqual([{ previousStatus: null, status: 'QUEUED' }]);
    expect(effects).toContainEqual({
      type: 'announce',
      to: { kind: 'basket', basketId: SCOPE.basketId, generation: SCOPE.generation },
      announcement: { kind: 'requestStatus', request },
    });
    expect(announcementsOf(effects)).toHaveLength(1);
    expect(timerSummary(effects)).toEqual([
      `cancel ${draftTimerKey(draftId)}`,
      `start ${requestTimerKey(request.requestId, 'receiptNotice')} ${String(RECEIPT_NOTICE_MS)}`,
      `start ${requestTimerKey(request.requestId, 'preApprovalExpiry')} ${String(PRE_APPROVAL_EXPIRY_MS)}`,
    ]);
    expect(commandsOf(effects)).toEqual([]);
    expect(effectProblems(effects, driver.now)).toEqual([]);
    expect(bookProblems(driver.book)).toEqual([]);
  });

  it('[F06] only the stored draft can be submitted', () => {
    const driver = new Driver();
    const unknown: RequestAction = {
      type: 'submit',
      draftId: UNKNOWN_DRAFT_ID,
      line: COFFEE,
      basketState: 'SCANNING',
    };
    expectRefused(driver, unknown, 'draftNotFound');
    driver.apply(draftFor(SUBJECTS.setQuantity));
    expectRefused(driver, unknown, 'draftNotFound');
    expect(driver.book.draft).not.toBeNull();
  });

  it('[F06] a draft has expired once its expiry time is reached, even before its deadline is delivered', () => {
    const driver = new Driver();
    driver.apply(draftFor(SUBJECTS.setQuantity));
    const book = driver.book;
    const { expiresAt } = driver.draft.draft;
    const action = submitDraft(driver);
    for (const now of [expiresAt, expiresAt + 1, expiresAt + 60_000]) {
      const step = reduceRequests(book, action, driver.contextAt(now));
      expect(refusalOf(step), String(now - expiresAt)).toBe('draftExpired');
      expect(step.state).toBe(book);
    }
    const accepted = reduceRequests(book, action, driver.contextAt(expiresAt - 1));
    expect(accepted.outcome).toBe('applied');
  });

  it('[F06] submission is refused when the target line changed since the readback', () => {
    const driver = new Driver();
    driver.apply(draftFor(SUBJECTS.setQuantity));
    const { draftId } = driver.draft.draft;
    const moved = [
      changeLine(COFFEE, 3),
      changeLine(COFFEE, 0),
      changeLine(COFFEE, 2),
      makeLine({ ...COFFEE, lineId: 'line-coffee-again' }),
    ];
    for (const line of moved) {
      expectRefused(
        driver,
        { type: 'submit', draftId, line, basketState: 'SCANNING' },
        'targetChanged',
      );
    }
    expect(driver.draft.draft.draftId).toBe(draftId);
  });

  it('[F06] submission is refused on a closed basket', () => {
    const driver = new Driver();
    driver.apply(draftFor(SUBJECTS.setQuantity));
    expectRefused(driver, submitDraft(driver, 'CLOSED'), 'basketClosed');
    expect(driver.book.draft).not.toBeNull();
  });

  it('[F06] submission is refused while a request is open', () => {
    // The reducer never drafts while a request is open, so this book is put together by hand.
    const withDraft = new Driver();
    withDraft.apply(draftFor(SUBJECTS.remove));
    const withRequest = new Driver();
    submitted(withRequest, SUBJECTS.setQuantity);
    const book = { ...withRequest.book, draft: withDraft.book.draft };
    const step = reduceRequests(book, submitDraft(withDraft), withRequest.context());
    expect(refusalOf(step)).toBe('requestOpen');
    expect(step.state).toBe(book);
  });
});

describe('status changes', () => {
  it('[F06] every status change raises the version by one, updates the card and publishes the previous status', () => {
    const driver = new Driver();
    const seen: { status: RequestStatus; version: number; announced: string[] }[] = [];
    const record = (effects: readonly Effect[]): void => {
      const { request } = driver.request;
      seen.push({
        status: request.status,
        version: request.version,
        announced: announcementsOf(effects).map((announcement) => announcement.kind),
      });
    };
    driver.apply(draftFor(SUBJECTS.setQuantity));
    record(driver.apply(submitDraft(driver)));
    record(driver.apply(receiptOf(driver)));
    record(driver.apply(decisionOn(driver, 'discuss')));
    record(driver.apply(approvalOf(driver)));
    driver.advance(UNCERTAIN_AFTER_MS);
    const uncertain = driver.records.at(-1);
    record(uncertain === undefined ? [] : effectsOf(uncertain.step));
    record(
      driver.apply(
        settlementOf(driver, {
          verdict: 'verified',
          origin: 'COMMAND',
          observed: observe(changeLine(COFFEE, 1)),
        }),
      ),
    );
    expect(seen).toEqual([
      { status: 'QUEUED', version: 1, announced: ['requestStatus'] },
      { status: 'DELIVERED', version: 2, announced: ['requestStatus'] },
      { status: 'DISCUSS', version: 3, announced: ['requestStatus'] },
      { status: 'APPROVED_PENDING', version: 4, announced: [] },
      { status: 'UNCERTAIN', version: 5, announced: ['requestStatus'] },
      { status: 'VERIFIED', version: 6, announced: ['requestStatus'] },
    ]);
    // Each change published the status it left, and updated the one card.
    const changes = driver.records.flatMap((entry) => changesOf(effectsOf(entry.step)));
    expect(changes).toEqual([
      { previousStatus: null, status: 'QUEUED' },
      { previousStatus: 'QUEUED', status: 'DELIVERED' },
      { previousStatus: 'DELIVERED', status: 'DISCUSS' },
      { previousStatus: 'DISCUSS', status: 'APPROVED_PENDING' },
      { previousStatus: 'APPROVED_PENDING', status: 'UNCERTAIN' },
      { previousStatus: 'UNCERTAIN', status: 'VERIFIED' },
    ]);
    const cards = driver.records.flatMap((entry) => cardEffectsOf(effectsOf(entry.step)));
    expect(cards.map((card) => card.delivery)).toEqual([
      'new',
      'update',
      'update',
      'update',
      'update',
      'update',
    ]);
    expect(new Set(cards.map((card) => card.card.requestId)).size).toBe(1);
    expect(cards.map((card) => card.card.requestVersion)).toEqual([1, 2, 3, 4, 5, 6]);
    // Only the approved notice spoke between approval and UNCERTAIN, and it changed no version.
    expect(driver.announcements().map((entry) => entry.announcement.kind)).toEqual([
      'requestStatus',
      'requestStatus',
      'requestStatus',
      'approvedWaiting',
      'requestStatus',
      'requestStatus',
    ]);
  });

  it('[T07] a render receipt moves only a QUEUED request, and a second receipt changes nothing', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.setQuantity);
    const effects = driver.apply(receiptOf(driver));
    expect(driver.open.request).toMatchObject({ status: 'DELIVERED', version: 2 });
    expect(announcementsOf(effects)).toEqual([
      { kind: 'requestStatus', request: driver.open.request },
    ]);
    expectIgnored(driver, receiptOf(driver));
    expect(driver.open.request.version).toBe(2);
  });

  it('[T07] a receipt after Check with shopper or approval never moves the request back to DELIVERED', () => {
    for (const status of ['DISCUSS', 'APPROVED_PENDING', 'UNCERTAIN'] as const) {
      const driver = new Driver();
      expect(driveTo(driver, SUBJECTS.setQuantity, status)).toBe(true);
      expectIgnored(driver, receiptOf(driver));
      expect(driver.open.request.status).toBe(status);
    }
  });

  it('[T07] a late receipt cannot overwrite a terminal state', () => {
    const terminal: readonly RequestStatus[] = [
      'VERIFIED',
      'REVIEWED_NO_CHANGE',
      'DECLINED',
      'WITHDRAWN',
      'STALE',
      'EXPIRED',
      'FAILED',
    ];
    for (const status of terminal) {
      const driver = new Driver();
      expect(driveTo(driver, SUBJECTS.discountReview, status)).toBe(true);
      const closed = driver.request;
      expect(isTerminalRequestStatus(closed.request.status)).toBe(true);
      expectIgnored(driver, { type: 'receipt', requestId: closed.request.requestId });
      expect(findRequest(driver.book, closed.request.requestId)).toBe(closed);
      expect(Object.isFrozen(closed.request)).toBe(true);
    }
  });

  it('[T07] Check with shopper moves the request to DISCUSS, which stays open', () => {
    for (const from of ['QUEUED', 'DELIVERED'] as const) {
      const driver = new Driver();
      expect(driveTo(driver, SUBJECTS.setQuantity, from)).toBe(true);
      const effects = driver.apply(decisionOn(driver, 'discuss'));
      expect(driver.book.open?.request).toMatchObject({ status: 'DISCUSS', decision: 'discuss' });
      expect(announcementsOf(effects)).toEqual([
        { kind: 'requestStatus', request: driver.open.request },
      ]);
      // Pressing it again changes nothing; pressing it on the old card is refused.
      const version = driver.open.request.version;
      expectIgnored(driver, decisionOn(driver, 'discuss'));
      expectRefused(
        driver,
        { type: 'discuss', requestId: driver.open.request.requestId, expectedVersion: version - 1 },
        'staleVersion',
      );
      expect(cardFor(driver.open).actions).toEqual(['ApplyRequest', 'Discuss', 'Decline']);
    }
  });

  it('[T10] declined, withdrawn, reviewed and verified outcomes are distinct', () => {
    const outcome = (subject: keyof typeof SUBJECTS, status: RequestStatus): object => {
      const driver = new Driver();
      expect(driveTo(driver, SUBJECTS[subject], status)).toBe(true);
      const { request } = driver.request;
      expect(request.timestamps.closedAt).toBe(driver.now);
      expect(cardFor(driver.request).actions).toEqual([]);
      return { status: request.status, decision: request.decision, origin: request.origin };
    };
    expect(outcome('setQuantity', 'DECLINED')).toEqual({
      status: 'DECLINED',
      decision: 'declined',
      origin: null,
    });
    expect(outcome('setQuantity', 'WITHDRAWN')).toEqual({
      status: 'WITHDRAWN',
      decision: null,
      origin: null,
    });
    expect(outcome('priceReview', 'REVIEWED_NO_CHANGE')).toEqual({
      status: 'REVIEWED_NO_CHANGE',
      decision: 'reviewedNoChange',
      origin: null,
    });
    expect(outcome('setQuantity', 'VERIFIED')).toEqual({
      status: 'VERIFIED',
      decision: null,
      origin: 'MANUAL',
    });
  });
});

describe('approval', () => {
  it('[T08] [T09] approval sends exactly one bound command that sets the absolute quantity', () => {
    const driver = new Driver();
    const { request } = submitted(driver, SUBJECTS.setQuantity);
    driver.advance(3_000);
    const effects = driver.apply(approvalOf(driver));
    const approved = driver.open.request;
    expect(approved).toMatchObject({
      status: 'APPROVED_PENDING',
      version: 2,
      decision: 'approved',
      timestamps: { approvedAt: START_MS + 3_000 },
    });
    expect(approved.commandId).toMatch(/^cmd-[a-z]{16}$/);
    expect(commandsOf(effects)).toEqual([
      {
        type: 'SetQuantity',
        commandId: approved.commandId,
        basketId: SCOPE.basketId,
        generation: SCOPE.generation,
        requestId: request.requestId,
        lineId: COFFEE.lineId,
        expectedLineVersion: COFFEE.version,
        absoluteQuantity: 1,
      },
    ]);
    // APPROVED_PENDING is spoken only by its 2-second notice.
    expect(announcementsOf(effects)).toEqual([]);
    expect(timerSummary(effects)).toEqual([
      `cancel ${requestTimerKey(request.requestId, 'receiptNotice')}`,
      `cancel ${requestTimerKey(request.requestId, 'preApprovalExpiry')}`,
      `start ${requestTimerKey(request.requestId, 'approvedNotice')} ${String(APPROVED_NOTICE_MS)}`,
      `start ${requestTimerKey(request.requestId, 'uncertain')} ${String(UNCERTAIN_AFTER_MS)}`,
    ]);
    expect(effectProblems(effects, driver.now)).toEqual([]);
  });

  it('[T08] approval after the receipt or Check with shopper cancels the running expiry', () => {
    for (const from of ['DELIVERED', 'DISCUSS'] as const) {
      const driver = new Driver();
      expect(driveTo(driver, SUBJECTS.setQuantity, from)).toBe(true);
      const { requestId } = driver.open.request;
      const effects = driver.apply(approvalOf(driver));
      expect(timerSummary(effects)).toEqual([
        `cancel ${requestTimerKey(requestId, 'preApprovalExpiry')}`,
        `start ${requestTimerKey(requestId, 'approvedNotice')} ${String(APPROVED_NOTICE_MS)}`,
        `start ${requestTimerKey(requestId, 'uncertain')} ${String(UNCERTAIN_AFTER_MS)}`,
      ]);
      expect(commandsOf(effects)).toHaveLength(1);
    }
  });

  it('[T10] approving the bread removal sets its quantity to zero once', () => {
    const driver = new Driver();
    const { request } = submitted(driver, SUBJECTS.remove);
    const effects = driver.apply(approvalOf(driver));
    expect(commandsOf(effects)).toEqual([
      {
        type: 'SetQuantity',
        commandId: driver.open.request.commandId,
        basketId: SCOPE.basketId,
        generation: SCOPE.generation,
        requestId: request.requestId,
        lineId: BREAD.lineId,
        expectedLineVersion: BREAD.version,
        absoluteQuantity: 0,
      },
    ]);
    expect(commandsSent(driver)).toHaveLength(1);
  });

  it('[T10] approving the rice discount review applies the offer once', () => {
    const driver = new Driver();
    const { request } = submitted(driver, SUBJECTS.discountReview);
    expect(cardFor(driver.open).offerDiscountPaise).toBe(RICE_OFFER_PAISE);
    const effects = driver.apply(approvalOf(driver));
    expect(commandsOf(effects)).toEqual([
      {
        type: 'ApplyRiceOffer',
        commandId: driver.open.request.commandId,
        basketId: SCOPE.basketId,
        generation: SCOPE.generation,
        requestId: request.requestId,
        lineId: RICE.lineId,
        expectedLineVersion: RICE.version,
      },
    ]);
    expect(commandsSent(driver)).toHaveLength(1);
  });

  it('[T10] a price review cannot be approved and closes as reviewed with no change', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.priceReview);
    expectRefused(driver, approvalOf(driver), 'notAllowed');
    driver.apply(decisionOn(driver, 'closeReview'));
    expect(driver.request.request).toMatchObject({
      status: 'REVIEWED_NO_CHANGE',
      decision: 'reviewedNoChange',
    });
    expect(commandsSent(driver)).toEqual([]);
  });

  it('[T10] a discount review with no offer cannot be approved and closes with no change', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.discountReviewWithoutOffer);
    expect(cardFor(driver.open).offerDiscountPaise).toBeNull();
    expectRefused(driver, approvalOf(driver), 'notAllowed');
    driver.apply(decisionOn(driver, 'closeReview'));
    expect(driver.request.request.status).toBe('REVIEWED_NO_CHANGE');
    expect(commandsSent(driver)).toEqual([]);
  });

  it('[T10] a discount review on a line that already carries a discount cannot be approved', () => {
    const discounted = changeLine(RICE, 1, RICE_OFFER_PAISE);
    const driver = new Driver();
    driver.apply({
      type: 'draft',
      line: discounted,
      proposal: { kind: 'discountReview' },
      facts: FACTS.rice,
      basketState: 'SCANNING',
    });
    driver.apply(submitDraft(driver));
    expect(cardFor(driver.open).offerDiscountPaise).toBeNull();
    expect(cardFor(driver.open).actions).not.toContain('ApplyRequest');
    expectRefused(driver, approvalOf(driver), 'notAllowed');
  });

  it('[T10] a quantity or removal request cannot be closed as reviewed', () => {
    for (const subject of [SUBJECTS.setQuantity, SUBJECTS.remove]) {
      const driver = new Driver();
      submitted(driver, subject);
      expectRefused(driver, decisionOn(driver, 'closeReview'), 'notAllowed');
    }
  });

  it('[T10] a decline gives DECLINED and sends nothing', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.discountReview);
    driver.apply(decisionOn(driver, 'decline'));
    expect(driver.request.request).toMatchObject({ status: 'DECLINED', decision: 'declined' });
    expect(commandsSent(driver)).toEqual([]);
  });

  it('[T09] approval is refused when the bound line moved', () => {
    for (const line of [changeLine(COFFEE, 3), changeLine(COFFEE, 1), changeLine(COFFEE, 0)]) {
      const driver = new Driver();
      submitted(driver, SUBJECTS.setQuantity);
      expectRefused(driver, approvalOf(driver, line), 'lineChanged');
      expect(driver.open.request.status).toBe('QUEUED');
      expect(commandsSent(driver)).toEqual([]);
    }
  });

  it('[T09] a repeated approval sends no second command', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.setQuantity);
    const first = approvalOf(driver);
    driver.apply(first);
    expectRefused(driver, first, 'staleVersion');
    expectRefused(driver, approvalOf(driver), 'notAllowed');
    expect(commandsSent(driver)).toHaveLength(1);
  });
});

describe('races', () => {
  it('[T09] when the withdrawal reaches the reducer first, the approval made against the same version is refused', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.setQuantity);
    const approval = approvalOf(driver);
    const withdrawal = decisionOn(driver, 'withdraw');
    driver.apply(withdrawal);
    expect(driver.request.request.status).toBe('WITHDRAWN');
    expectRefused(driver, approval, 'staleVersion');
    expect(commandsSent(driver)).toEqual([]);
  });

  it('[T09] when the approval reaches the reducer first, the withdrawal made against the same version is refused', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.setQuantity);
    const approval = approvalOf(driver);
    const withdrawal = decisionOn(driver, 'withdraw');
    driver.apply(approval);
    expectRefused(driver, withdrawal, 'staleVersion');
    // Once approved there is nothing to withdraw, whatever the version.
    expectRefused(driver, decisionOn(driver, 'withdraw'), 'notAllowed');
    expect(driver.open.request.status).toBe('APPROVED_PENDING');
    expect(commandsSent(driver)).toHaveLength(1);
  });

  it('[T09] a decision made against an earlier version is refused before anything else', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.setQuantity);
    const early = {
      approve: approvalOf(driver),
      decline: decisionOn(driver, 'decline'),
      discuss: decisionOn(driver, 'discuss'),
      withdraw: decisionOn(driver, 'withdraw'),
    };
    driver.apply(receiptOf(driver));
    for (const action of Object.values(early)) expectRefused(driver, action, 'staleVersion');
    expect(driver.open.request.status).toBe('DELIVERED');
  });
});

describe('termination', () => {
  it('[F06] ending the call, resetting or cancelling the lane discards the draft', () => {
    for (const reason of TERMINATE_REASONS) {
      const driver = new Driver();
      driver.apply(draftFor(SUBJECTS.setQuantity));
      const { draftId } = driver.draft.draft;
      const effects = driver.apply({ type: 'terminate', reason });
      expect(effects.map((effect) => effect.type)).toEqual(['cancelTimer']);
      expect(timerSummary(effects)).toEqual([`cancel ${draftTimerKey(draftId)}`]);
      expect(driver.book.draft).toBeNull();
    }
  });

  it('[F06] a request without a cashier approval expires with the reason, and its card has no actions', () => {
    for (const reason of TERMINATE_REASONS) {
      for (const status of BEFORE_APPROVAL) {
        const driver = new Driver();
        expect(driveTo(driver, SUBJECTS.setQuantity, status)).toBe(true);
        driver.advance(1_000);
        const { requestId } = driver.open.request;
        const effects = driver.apply({ type: 'terminate', reason });
        const { request } = driver.request;
        expect(driver.book.open).toBeNull();
        expect(request).toMatchObject({
          status: 'EXPIRED',
          expiredReason: reason,
          timestamps: { closedAt: driver.now },
        });
        expect(cardEffectsOf(effects).map((card) => card.card)).toMatchObject([
          { status: 'EXPIRED', expiredReason: reason, actions: [] },
        ]);
        expect(announcementsOf(effects)).toEqual([{ kind: 'requestStatus', request }]);
        const cancelled = timerSummary(effects);
        expect(cancelled).toContain(`cancel ${requestTimerKey(requestId, 'preApprovalExpiry')}`);
        expect(cancelled.every((entry) => entry.startsWith('cancel '))).toBe(true);
        expect(driver.runningTimers()).toEqual([]);
      }
    }
  });

  it('[F06] an approved request stays open for reconciliation when the call ends or the lane is reset or cancelled', () => {
    for (const reason of TERMINATE_REASONS) {
      for (const status of AFTER_APPROVAL) {
        const driver = new Driver();
        expect(driveTo(driver, SUBJECTS.setQuantity, status)).toBe(true);
        const running = driver.runningTimers();
        // The end of the call is recorded in the book; a reset or cancellation changes nothing.
        if (reason === 'callEnded') expectCallEndRecorded(driver);
        else expectIgnored(driver, { type: 'terminate', reason });
        expect(driver.open.request.status).toBe(status);
        expect(driver.runningTimers()).toEqual(running);
        driver.advance(PRE_APPROVAL_EXPIRY_MS);
        expect(driver.open.request.status).toBe('UNCERTAIN');
        driver.apply(
          settlementOf(driver, {
            verdict: 'verified',
            origin: 'COMMAND',
            observed: observe(changeLine(COFFEE, 1)),
          }),
        );
        expect(driver.request.request).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
      }
    }
  });

  it('[F06] termination with nothing to discard or expire changes nothing', () => {
    const empty = new Driver();
    expectIgnored(empty, { type: 'terminate', reason: 'callEnded' });
    const closed = new Driver();
    expect(driveTo(closed, SUBJECTS.setQuantity, 'DECLINED')).toBe(true);
    for (const reason of TERMINATE_REASONS) expectIgnored(closed, { type: 'terminate', reason });
  });
});

describe('settlement', () => {
  const coffeeAt = (quantity: number): RequestObservedLine => observe(changeLine(COFFEE, quantity));

  it('[T09] a manual fix before approval closes the request as VERIFIED with a manual origin and sends nothing', () => {
    for (const status of BEFORE_APPROVAL) {
      const driver = new Driver();
      expect(driveTo(driver, SUBJECTS.setQuantity, status)).toBe(true);
      const oldApproval = approvalOf(driver);
      const effects = driver.apply(
        settlementOf(driver, { verdict: 'verified', origin: 'MANUAL', observed: coffeeAt(1) }),
      );
      const { request } = driver.request;
      expect(request).toMatchObject({
        status: 'VERIFIED',
        origin: 'MANUAL',
        observed: coffeeAt(1),
        decision: status === 'DISCUSS' ? 'discuss' : null,
      });
      expect(commandsOf(effects)).toEqual([]);
      expect(announcementsOf(effects)).toEqual([{ kind: 'requestStatus', request }]);
      expect(cardFor(driver.request).actions).toEqual([]);
      // The approval the cashier could have pressed on the old card can no longer be applied.
      expectRefused(driver, oldApproval, 'staleVersion');
      expectRefused(driver, { ...oldApproval, expectedVersion: request.version }, 'notAllowed');
      expect(commandsSent(driver)).toEqual([]);
    }
  });

  it('[T09] removing the line by hand before approval verifies a removal, and a re-added line needs its own request', () => {
    const driver = new Driver();
    const { request } = submitted(driver, SUBJECTS.remove);
    driver.apply(
      settlementOf(driver, {
        verdict: 'verified',
        origin: 'MANUAL',
        observed: observe(changeLine(BREAD, 0)),
      }),
    );
    expect(driver.request.request).toMatchObject({ status: 'VERIFIED', origin: 'MANUAL' });
    const readded = makeLine({ ...BREAD, lineId: 'line-bread-again' });
    driver.apply({
      type: 'draft',
      line: readded,
      proposal: { kind: 'remove' },
      facts: FACTS.bread,
      basketState: 'SCANNING',
    });
    driver.apply(submitDraft(driver));
    expect(driver.open.request.requestId).not.toBe(request.requestId);
    expect(driver.open.request.lineId).toBe('line-bread-again');
    expect(findRequest(driver.book, request.requestId)?.request.status).toBe('VERIFIED');
  });

  it('[T09] a third quantity before approval makes the request STALE', () => {
    for (const status of BEFORE_APPROVAL) {
      const driver = new Driver();
      expect(driveTo(driver, SUBJECTS.setQuantity, status)).toBe(true);
      const oldApproval = approvalOf(driver);
      driver.apply(settlementOf(driver, { verdict: 'stale', observed: coffeeAt(3) }));
      expect(driver.request.request).toMatchObject({ status: 'STALE', observed: coffeeAt(3) });
      expectRefused(driver, oldApproval, 'staleVersion');
      expect(commandsSent(driver)).toEqual([]);
    }
  });

  it('[T09] an approved write rejected because the line changed is VERIFIED (manual) when the line meets the request, else STALE', () => {
    for (const status of AFTER_APPROVAL) {
      const met = new Driver();
      expect(driveTo(met, SUBJECTS.setQuantity, status)).toBe(true);
      met.apply(
        settlementOf(met, { verdict: 'verified', origin: 'MANUAL', observed: coffeeAt(1) }),
      );
      expect(met.request.request).toMatchObject({
        status: 'VERIFIED',
        origin: 'MANUAL',
        decision: 'approved',
      });

      const conflicting = new Driver();
      expect(driveTo(conflicting, SUBJECTS.setQuantity, status)).toBe(true);
      conflicting.apply(settlementOf(conflicting, { verdict: 'stale', observed: coffeeAt(3) }));
      expect(conflicting.request.request).toMatchObject({ status: 'STALE', decision: 'approved' });
      expect(commandsSent(met)).toHaveLength(1);
      expect(commandsSent(conflicting)).toHaveLength(1);
    }
  });

  /** Changed lines that meet their subject's request, with a discount review that has an offer. */
  const meetingLines = [
    [SUBJECTS.setQuantity, changeLine(COFFEE, 1)],
    [SUBJECTS.remove, changeLine(BREAD, 0)],
    [SUBJECTS.discountReview, changeLine(RICE, 1, RICE_OFFER_PAISE)],
    [SUBJECTS.discountReview, changeLine(RICE, 2, RICE_OFFER_PAISE)],
  ] as const;

  it('[T09] a stale verdict whose changed line meets the request is unproven and changes nothing', () => {
    for (const [subject, line] of meetingLines) {
      for (const status of [...BEFORE_APPROVAL, ...AFTER_APPROVAL]) {
        const where = `${subject.name} ${status}`;
        const driver = new Driver();
        expect(driveTo(driver, subject, status), where).toBe(true);
        const observed = observe(line);
        const book = driver.book;
        const text = snapshot(book);
        const timers = driver.runningTimers();
        const sent = commandsSent(driver).length;
        const step = driver.run(settlementOf(driver, { verdict: 'stale', observed }));
        expect(step, where).toEqual({
          outcome: 'rejected',
          state: book,
          reason: 'unproven',
          effects: [],
        });
        expect(step.state, where).toBe(book);
        expect(snapshot(driver.book), where).toBe(text);
        expect(driver.runningTimers(), where).toEqual(timers);
        expect(commandsSent(driver), where).toHaveLength(sent);
        expect(driver.open.request.status, where).toBe(status);
        // The same evidence, read as what it is, closes the request as VERIFIED.
        driver.apply(settlementOf(driver, { verdict: 'verified', origin: 'MANUAL', observed }));
        expect(driver.request.request, where).toMatchObject({
          status: 'VERIFIED',
          origin: 'MANUAL',
          observed,
        });
      }
    }
  });

  it('[T09] a stale verdict whose changed line does not meet the request gives STALE', () => {
    for (const subject of [SUBJECTS.setQuantity, SUBJECTS.remove, SUBJECTS.discountReview]) {
      for (const status of [...BEFORE_APPROVAL, ...AFTER_APPROVAL]) {
        const where = `${subject.name} ${status}`;
        const driver = new Driver();
        expect(driveTo(driver, subject, status), where).toBe(true);
        const sent = commandsSent(driver).length;
        const observed = observe(subject.conflicting);
        const effects = driver.apply(settlementOf(driver, { verdict: 'stale', observed }));
        const { request } = driver.request;
        expect(request, where).toMatchObject({ status: 'STALE', observed });
        expect(changesOf(effects), where).toEqual([{ previousStatus: status, status: 'STALE' }]);
        expect(announcementsOf(effects), where).toEqual([{ kind: 'requestStatus', request }]);
        expect(commandsOf(effects), where).toEqual([]);
        expect(commandsSent(driver), where).toHaveLength(sent);
        expect(driver.book.open, where).toBeNull();
        expect(driver.runningTimers(), where).toEqual([]);
      }
    }
  });

  it('[T08] a committed write that meets the request verifies it with a command origin', () => {
    for (const status of AFTER_APPROVAL) {
      const driver = new Driver();
      expect(driveTo(driver, SUBJECTS.discountReview, status)).toBe(true);
      const observed = observe(changeLine(RICE, 1, RICE_OFFER_PAISE), 12);
      driver.apply(settlementOf(driver, { verdict: 'verified', origin: 'COMMAND', observed }));
      expect(driver.request.request).toMatchObject({
        status: 'VERIFIED',
        origin: 'COMMAND',
        observed,
      });
    }
  });

  it('[T08] a rejected write gives FAILED with its reason, and only after approval', () => {
    for (const status of AFTER_APPROVAL) {
      for (const reason of ['basketClosed', 'quantityOutOfRange', 'registerRejected'] as const) {
        const driver = new Driver();
        expect(driveTo(driver, SUBJECTS.setQuantity, status)).toBe(true);
        driver.apply(settlementOf(driver, { verdict: 'failed', reason }));
        expect(driver.request.request).toMatchObject({ status: 'FAILED', failedReason: reason });
      }
    }
    for (const status of BEFORE_APPROVAL) {
      const driver = new Driver();
      expect(driveTo(driver, SUBJECTS.setQuantity, status)).toBe(true);
      expectRefused(
        driver,
        settlementOf(driver, { verdict: 'failed', reason: 'registerRejected' }),
        'unproven',
      );
      expectRefused(
        driver,
        settlementOf(driver, { verdict: 'verified', origin: 'COMMAND', observed: coffeeAt(1) }),
        'unproven',
      );
    }
  });

  it('[T08] VERIFIED needs an observed line at a later version that meets the request', () => {
    const sameVersion: RequestObservedLine = {
      revision: 4,
      lineVersion: COFFEE.version,
      quantity: 1,
      discountPaise: 0,
    };
    const unproven: readonly RequestObservedLine[] = [
      observe(COFFEE),
      sameVersion,
      { ...sameVersion, lineVersion: COFFEE.version - 1 },
      coffeeAt(3),
      coffeeAt(2),
      coffeeAt(0),
    ];
    for (const status of [...BEFORE_APPROVAL, ...AFTER_APPROVAL]) {
      for (const observed of unproven) {
        const driver = new Driver();
        expect(driveTo(driver, SUBJECTS.setQuantity, status)).toBe(true);
        const origin =
          status === 'APPROVED_PENDING' || status === 'UNCERTAIN' ? 'COMMAND' : 'MANUAL';
        expectRefused(
          driver,
          settlementOf(driver, { verdict: 'verified', origin, observed }),
          'unproven',
        );
      }
    }
  });

  it('[T08] STALE needs an observed line at a later version that does not meet the request', () => {
    const sameVersion: RequestObservedLine = {
      revision: 4,
      lineVersion: COFFEE.version,
      quantity: 3,
      discountPaise: 0,
    };
    const unproven: readonly RequestObservedLine[] = [
      observe(COFFEE),
      sameVersion,
      { ...sameVersion, lineVersion: COFFEE.version - 1 },
      { ...sameVersion, quantity: 1 },
      coffeeAt(1),
      observe(changeLine(changeLine(COFFEE, 3), 1), 12),
    ];
    const conflicting: readonly RequestObservedLine[] = [coffeeAt(3), coffeeAt(2), coffeeAt(0)];
    for (const status of [...BEFORE_APPROVAL, ...AFTER_APPROVAL]) {
      for (const observed of unproven) {
        const driver = new Driver();
        expect(driveTo(driver, SUBJECTS.setQuantity, status)).toBe(true);
        expectRefused(driver, settlementOf(driver, { verdict: 'stale', observed }), 'unproven');
      }
      for (const observed of conflicting) {
        const driver = new Driver();
        expect(driveTo(driver, SUBJECTS.setQuantity, status)).toBe(true);
        driver.apply(settlementOf(driver, { verdict: 'stale', observed }));
        expect(driver.request.request).toMatchObject({ status: 'STALE', observed });
      }
    }
  });

  it('[T08] UNCERTAIN is left only by a verdict', () => {
    const driver = new Driver();
    expect(driveTo(driver, SUBJECTS.setQuantity, 'UNCERTAIN')).toBe(true);
    const { requestId } = driver.open.request;
    expect(driver.runningTimers()).toEqual([]);
    driver.advance(60 * 60_000);
    for (const deadline of [
      'receiptNotice',
      'preApprovalExpiry',
      'approvedNotice',
      'uncertain',
    ] as const) {
      expectIgnored(driver, {
        type: 'deadline',
        timer: { kind: 'request', deadline, requestId, ...SCOPE },
      });
    }
    for (const reason of ['laneReset', 'laneCancelled'] as const) {
      expectIgnored(driver, { type: 'terminate', reason });
    }
    // The end of the call is recorded and leaves the request UNCERTAIN; a second one is ignored.
    expectCallEndRecorded(driver);
    expectIgnored(driver, { type: 'terminate', reason: 'callEnded' });
    expectIgnored(driver, receiptOf(driver));
    for (const type of ['discuss', 'decline', 'closeReview', 'withdraw'] as const) {
      expectRefused(driver, decisionOn(driver, type), 'notAllowed');
    }
    expectRefused(driver, approvalOf(driver), 'notAllowed');
    expect(driver.open.request.status).toBe('UNCERTAIN');
    driver.apply(
      settlementOf(driver, { verdict: 'verified', origin: 'COMMAND', observed: coffeeAt(1) }),
    );
    expect(driver.request.request.status).toBe('VERIFIED');
  });

  it('[T09] a discount review is met only by exactly the offer on a line still sold', () => {
    const outcome = (quantity: number, discountPaise: number): string => {
      const driver = new Driver();
      submitted(driver, SUBJECTS.discountReview);
      const step = driver.run(
        settlementOf(driver, {
          verdict: 'verified',
          origin: 'MANUAL',
          observed: observe(changeLine(RICE, quantity, discountPaise)),
        }),
      );
      return refusalOf(step) ?? driver.request.request.status;
    };
    expect(outcome(1, RICE_OFFER_PAISE)).toBe('VERIFIED');
    expect(outcome(2, RICE_OFFER_PAISE)).toBe('VERIFIED');
    expect(outcome(1, RICE_OFFER_PAISE / 2)).toBe('unproven');
    expect(outcome(2, RICE_OFFER_PAISE * 2)).toBe('unproven');
    expect(outcome(1, 0)).toBe('unproven');
    expect(outcome(0, 0)).toBe('unproven');
  });

  it('[F07] evidence the contracts refuse is not proof', () => {
    const malformed: readonly unknown[] = [
      { verdict: 'verified', origin: 'CASHIER', observed: coffeeAt(1) },
      { verdict: 'verified', origin: 'MANUAL', observed: { ...coffeeAt(1), quantity: -1 } },
      { verdict: 'verified', origin: 'MANUAL', observed: { ...coffeeAt(1), revision: 1.5 } },
      { verdict: 'verified', origin: 'MANUAL', observed: { ...coffeeAt(1), quantity: 100 } },
      { verdict: 'verified', origin: 'MANUAL', observed: { revision: 3, lineVersion: 2 } },
      { verdict: 'verified', origin: 'MANUAL', observed: null },
      { verdict: 'stale', observed: { ...coffeeAt(3), discountPaise: -5 } },
      { verdict: 'failed', reason: 'cashierSaidSo' },
      { verdict: 'pending', reason: 'notLive' },
      { verdict: 'approved' },
    ];
    for (const status of ['QUEUED', 'APPROVED_PENDING'] as const) {
      for (const settlement of malformed) {
        const driver = new Driver();
        expect(driveTo(driver, SUBJECTS.setQuantity, status)).toBe(true);
        expectRefused(driver, settlementOf(driver, settlement as Settlement), 'unproven');
      }
    }
  });

  it('[F07] a verdict for a closed request changes nothing, and one for an unknown request is refused', () => {
    const driver = new Driver();
    expect(driveTo(driver, SUBJECTS.setQuantity, 'DECLINED')).toBe(true);
    const { requestId } = driver.request.request;
    expectIgnored(driver, {
      type: 'settle',
      requestId,
      settlement: { verdict: 'verified', origin: 'MANUAL', observed: coffeeAt(1) },
    });
    expectRefused(
      driver,
      {
        type: 'settle',
        requestId: UNKNOWN_REQUEST_ID,
        settlement: { verdict: 'stale', observed: coffeeAt(3) },
      },
      'notFound',
    );
  });

  it('[F07] the request keeps the evidence it was settled on, not the caller copy', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.setQuantity);
    const observed = { ...coffeeAt(1) };
    driver.apply(settlementOf(driver, { verdict: 'verified', origin: 'MANUAL', observed }));
    observed.quantity = 7;
    expect(driver.request.request.observed).toEqual(coffeeAt(1));
  });
});
