import { describe, expect, it } from 'vitest';

import { REQUEST_DEADLINES } from '../effects.js';
import { DEADLINE_DELAY_MS, RUNNING_DEADLINES } from './deadlines.js';
import {
  APPROVED_NOTICE_MS,
  DRAFT_EXPIRY_MS,
  PRE_APPROVAL_EXPIRY_MS,
  RECEIPT_NOTICE_MS,
  UNCERTAIN_AFTER_MS,
  cardFor,
} from './index.js';
import {
  COFFEE,
  Driver,
  SCOPE,
  START_MS,
  SUBJECTS,
  approvalOf,
  changeLine,
  decisionOn,
  draftFor,
  draftTimerKey,
  driveTo,
  effectsOf,
  observe,
  receiptOf,
  requestTimerKey,
  settlementOf,
  submitDraft,
  submitted,
  timerSummary,
} from './test-support.js';

/** The kinds of the announcements queued so far, with their times relative to the start. */
function spoken(driver: Driver): string[] {
  return driver
    .announcements()
    .map(({ at, announcement }) =>
      announcement.kind === 'requestStatus'
        ? `${String(at - START_MS)} ${announcement.request.status}`
        : `${String(at - START_MS)} ${announcement.kind}`,
    );
}

/** The deadlines that fired so far, as `<ms after start> <deadline>`. */
function fired(driver: Driver): string[] {
  return driver.firings.map(
    ({ key, at }) => `${String(at - START_MS)} ${key.split('|').at(-1) ?? ''}`,
  );
}

describe('deadline lengths', () => {
  it('[F06] the request deadlines are fixed at 45, 5, 120, 2 and 10 seconds', () => {
    expect(DRAFT_EXPIRY_MS).toBe(45_000);
    expect(RECEIPT_NOTICE_MS).toBe(5_000);
    expect(PRE_APPROVAL_EXPIRY_MS).toBe(120_000);
    expect(APPROVED_NOTICE_MS).toBe(2_000);
    expect(UNCERTAIN_AFTER_MS).toBe(10_000);
    expect(DEADLINE_DELAY_MS).toEqual({
      receiptNotice: RECEIPT_NOTICE_MS,
      preApprovalExpiry: PRE_APPROVAL_EXPIRY_MS,
      approvedNotice: APPROVED_NOTICE_MS,
      uncertain: UNCERTAIN_AFTER_MS,
    });
    expect(Object.isFrozen(DEADLINE_DELAY_MS)).toBe(true);
    expect(Object.isFrozen(RUNNING_DEADLINES)).toBe(true);
    // Every request deadline runs in some open status.
    const running = new Set(Object.values(RUNNING_DEADLINES).flat());
    expect([...running].sort()).toEqual([...REQUEST_DEADLINES].sort());
  });

  it('[F06] the deadlines come out of the reducer as timer effects with those lengths', () => {
    const driver = new Driver();
    const drafted = driver.apply(draftFor(SUBJECTS.setQuantity));
    const { draftId } = driver.draft.draft;
    const queued = driver.apply(submitDraft(driver));
    const { requestId } = driver.open.request;
    const approved = driver.apply(approvalOf(driver));
    expect(timerSummary(drafted)).toEqual([`start ${draftTimerKey(draftId)} 45000`]);
    expect(timerSummary(queued)).toEqual([
      `cancel ${draftTimerKey(draftId)}`,
      `start ${requestTimerKey(requestId, 'receiptNotice')} 5000`,
      `start ${requestTimerKey(requestId, 'preApprovalExpiry')} 120000`,
    ]);
    expect(timerSummary(approved)).toEqual([
      `cancel ${requestTimerKey(requestId, 'receiptNotice')}`,
      `cancel ${requestTimerKey(requestId, 'preApprovalExpiry')}`,
      `start ${requestTimerKey(requestId, 'approvedNotice')} 2000`,
      `start ${requestTimerKey(requestId, 'uncertain')} 10000`,
    ]);
  });
});

describe('the draft expiry', () => {
  it('[F06] a draft expires 45 seconds after it was made, not 1 ms earlier, and only once', () => {
    const driver = new Driver();
    driver.advance(500);
    driver.apply(draftFor(SUBJECTS.setQuantity));
    const { draftId } = driver.draft.draft;
    driver.advance(DRAFT_EXPIRY_MS - 1);
    expect(driver.book.draft?.draft.draftId).toBe(draftId);
    expect(driver.firings).toEqual([]);
    driver.advance(1);
    expect(driver.book.draft).toBeNull();
    expect(driver.firings).toEqual([{ key: draftTimerKey(draftId), at: START_MS + 500 + 45_000 }]);
    driver.advance(10 * DRAFT_EXPIRY_MS);
    expect(driver.firings).toHaveLength(1);
    expect(driver.scheduler.pendingCount()).toBe(0);
  });

  it('[F06] submitting, discarding or replacing a draft cancels its expiry', () => {
    const submittedDraft = new Driver();
    submittedDraft.apply(draftFor(SUBJECTS.setQuantity));
    submittedDraft.advance(DRAFT_EXPIRY_MS - 1);
    submittedDraft.apply(submitDraft(submittedDraft));
    submittedDraft.advance(DRAFT_EXPIRY_MS);
    expect(fired(submittedDraft).filter((entry) => entry.includes('draft'))).toEqual([]);

    const discarded = new Driver();
    discarded.apply(draftFor(SUBJECTS.setQuantity));
    discarded.apply({
      type: 'discardDraft',
      draftId: discarded.draft.draft.draftId,
      reason: 'paused',
    });
    discarded.advance(DRAFT_EXPIRY_MS);
    expect(discarded.firings).toEqual([]);

    const replaced = new Driver();
    replaced.apply(draftFor(SUBJECTS.setQuantity));
    replaced.advance(30_000);
    replaced.apply(draftFor(SUBJECTS.remove));
    const { draftId } = replaced.draft.draft;
    replaced.advance(DRAFT_EXPIRY_MS - 1);
    expect(replaced.firings).toEqual([]);
    expect(replaced.book.draft?.draft.draftId).toBe(draftId);
    replaced.advance(1);
    expect(replaced.firings).toEqual([
      { key: draftTimerKey(draftId), at: START_MS + 30_000 + DRAFT_EXPIRY_MS },
    ]);
  });
});

describe('the receipt notice', () => {
  it('[T07] five seconds after QUEUED without a receipt, the shopper hears that the acknowledgement is outstanding', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.setQuantity);
    const { requestId, version } = driver.open.request;
    driver.advance(RECEIPT_NOTICE_MS - 1);
    expect(spoken(driver)).toEqual(['0 QUEUED']);
    driver.advance(1);
    expect(spoken(driver)).toEqual(['0 QUEUED', '5000 receiptOutstanding']);
    expect(driver.announcements().at(-1)?.announcement).toEqual({
      kind: 'receiptOutstanding',
      requestId,
    });
    // The notice changes no status and no version, and the receipt still counts afterwards.
    expect(driver.open.request).toMatchObject({ status: 'QUEUED', version });
    driver.advance(30_000);
    expect(fired(driver)).toEqual(['5000 receiptNotice']);
    driver.apply(receiptOf(driver));
    expect(driver.open.request).toMatchObject({ status: 'DELIVERED', version: version + 1 });
  });

  it('[T07] a receipt within five seconds cancels the notice', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.setQuantity);
    driver.advance(RECEIPT_NOTICE_MS - 1);
    driver.apply(receiptOf(driver));
    driver.advance(60_000);
    expect(spoken(driver)).toEqual(['0 QUEUED', '4999 DELIVERED']);
    expect(fired(driver)).toEqual([]);
  });

  it('[T07] the notice is not spoken once the request has left QUEUED by another route', () => {
    const routes = {
      discuss: (driver: Driver) => driver.apply(decisionOn(driver, 'discuss')),
      approve: (driver: Driver) => driver.apply(approvalOf(driver)),
      withdraw: (driver: Driver) => driver.apply(decisionOn(driver, 'withdraw')),
      terminate: (driver: Driver) => driver.apply({ type: 'terminate', reason: 'callEnded' }),
    };
    for (const [name, leave] of Object.entries(routes)) {
      const driver = new Driver();
      submitted(driver, SUBJECTS.setQuantity);
      driver.advance(1_000);
      leave(driver);
      driver.advance(RECEIPT_NOTICE_MS * 2);
      const notices = spoken(driver).filter((entry) => entry.endsWith('receiptOutstanding'));
      expect(notices, name).toEqual([]);
      expect(
        fired(driver).filter((entry) => entry.endsWith('receiptNotice')),
        name,
      ).toEqual([]);
    }
  });

  it('[T07] a notice that arrives after its state was left is ignored', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.setQuantity);
    const { requestId } = driver.open.request;
    driver.apply(receiptOf(driver));
    const before = driver.book;
    const late = driver.run({
      type: 'deadline',
      timer: { kind: 'request', deadline: 'receiptNotice', requestId, ...SCOPE },
    });
    expect(late.outcome).toBe('ignored');
    expect(driver.book).toBe(before);
  });
});

describe('the pre-approval expiry', () => {
  it('[T11] a request not approved within 120 seconds of QUEUED expires, with the reason recorded and its card disabled', () => {
    const driver = new Driver();
    driver.advance(2_000);
    submitted(driver, SUBJECTS.setQuantity);
    driver.apply(receiptOf(driver));
    driver.advance(PRE_APPROVAL_EXPIRY_MS - 1);
    expect(driver.open.request.status).toBe('DELIVERED');
    driver.advance(1);
    const { request } = driver.request;
    expect(driver.book.open).toBeNull();
    expect(request).toMatchObject({
      status: 'EXPIRED',
      expiredReason: 'timeout',
      version: 3,
      timestamps: { queuedAt: START_MS + 2_000, closedAt: START_MS + 2_000 + 120_000 },
    });
    expect(cardFor(driver.request).actions).toEqual([]);
    expect(spoken(driver)).toEqual(['2000 QUEUED', '2000 DELIVERED', '122000 EXPIRED']);
    driver.advance(PRE_APPROVAL_EXPIRY_MS);
    expect(fired(driver)).toEqual(['122000 preApprovalExpiry']);
    expect(driver.scheduler.pendingCount()).toBe(0);
  });

  it('[T07] [T11] Check with shopper does not reset the 120-second expiry', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.setQuantity);
    driver.advance(1_000);
    driver.apply(receiptOf(driver));
    driver.advance(99_000);
    const effects = driver.apply(decisionOn(driver, 'discuss'));
    expect(timerSummary(effects)).toEqual([]);
    driver.advance(PRE_APPROVAL_EXPIRY_MS - 100_000 - 1);
    expect(driver.open.request.status).toBe('DISCUSS');
    driver.advance(1);
    expect(driver.request.request).toMatchObject({
      status: 'EXPIRED',
      expiredReason: 'timeout',
      decision: 'discuss',
      timestamps: { closedAt: START_MS + PRE_APPROVAL_EXPIRY_MS },
    });
    expect(fired(driver)).toEqual(['120000 preApprovalExpiry']);
  });

  it('[T07] Check with shopper before the receipt keeps the original expiry too', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.setQuantity);
    driver.advance(3_000);
    const effects = driver.apply(decisionOn(driver, 'discuss'));
    expect(timerSummary(effects)).toEqual([
      `cancel ${requestTimerKey(driver.open.request.requestId, 'receiptNotice')}`,
    ]);
    driver.advance(PRE_APPROVAL_EXPIRY_MS);
    expect(fired(driver)).toEqual(['120000 preApprovalExpiry']);
  });

  it('[T08] approval cancels the expiry', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.setQuantity);
    driver.advance(119_000);
    driver.apply(approvalOf(driver));
    driver.advance(PRE_APPROVAL_EXPIRY_MS);
    expect(driver.open.request.status).toBe('UNCERTAIN');
    expect(fired(driver)).toEqual([
      '5000 receiptNotice',
      '121000 approvedNotice',
      '129000 uncertain',
    ]);
  });

  it('[F06] a decision, withdrawal, verdict or termination cancels the expiry', () => {
    const routes = {
      decline: (driver: Driver) => driver.apply(decisionOn(driver, 'decline')),
      withdraw: (driver: Driver) => driver.apply(decisionOn(driver, 'withdraw')),
      closeReview: (driver: Driver) => driver.apply(decisionOn(driver, 'closeReview')),
      stale: (driver: Driver) =>
        driver.apply(
          settlementOf(driver, { verdict: 'stale', observed: observe(changeLine(COFFEE, 3)) }),
        ),
      laneReset: (driver: Driver) => driver.apply({ type: 'terminate', reason: 'laneReset' }),
    };
    for (const [name, close] of Object.entries(routes)) {
      const driver = new Driver();
      submitted(driver, name === 'closeReview' ? SUBJECTS.priceReview : SUBJECTS.setQuantity);
      driver.advance(RECEIPT_NOTICE_MS + 1);
      close(driver);
      expect(driver.book.open, name).toBeNull();
      expect(driver.runningTimers(), name).toEqual([]);
      driver.advance(PRE_APPROVAL_EXPIRY_MS);
      expect(fired(driver), name).toEqual(['5000 receiptNotice']);
    }
  });
});

describe('the approval deadlines', () => {
  it('[T08] two seconds after approval without a result, the shopper hears that the register is awaited', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.setQuantity);
    driver.apply(receiptOf(driver));
    driver.advance(3_000);
    driver.apply(approvalOf(driver));
    const { requestId, version } = driver.open.request;
    driver.advance(APPROVED_NOTICE_MS - 1);
    expect(spoken(driver)).toEqual(['0 QUEUED', '0 DELIVERED']);
    driver.advance(1);
    expect(spoken(driver)).toEqual(['0 QUEUED', '0 DELIVERED', '5000 approvedWaiting']);
    expect(driver.announcements().at(-1)?.announcement).toEqual({
      kind: 'approvedWaiting',
      requestId,
    });
    expect(driver.open.request).toMatchObject({ status: 'APPROVED_PENDING', version });
  });

  it('[T08] ten seconds after approval without a verified result, the request becomes UNCERTAIN', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.setQuantity);
    driver.advance(3_000);
    driver.apply(approvalOf(driver));
    driver.advance(UNCERTAIN_AFTER_MS - 1);
    expect(driver.open.request.status).toBe('APPROVED_PENDING');
    driver.advance(1);
    expect(driver.open.request).toMatchObject({ status: 'UNCERTAIN', version: 3 });
    expect(spoken(driver)).toEqual(['0 QUEUED', '5000 approvedWaiting', '13000 UNCERTAIN']);
    expect(fired(driver)).toEqual(['5000 approvedNotice', '13000 uncertain']);
    // UNCERTAIN runs no deadline of its own: nothing more fires, however long it waits.
    expect(driver.runningTimers()).toEqual([]);
    driver.advance(24 * 60 * 60_000);
    expect(fired(driver)).toHaveLength(2);
    expect(driver.open.request.status).toBe('UNCERTAIN');
  });

  it('[T08] a verified result within two seconds cancels both approval deadlines', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.setQuantity);
    driver.apply(approvalOf(driver));
    driver.advance(APPROVED_NOTICE_MS - 1);
    const effects = driver.apply(
      settlementOf(driver, {
        verdict: 'verified',
        origin: 'COMMAND',
        observed: observe(changeLine(COFFEE, 1)),
      }),
    );
    const { requestId } = driver.request.request;
    expect(timerSummary(effects)).toEqual([
      `cancel ${requestTimerKey(requestId, 'approvedNotice')}`,
      `cancel ${requestTimerKey(requestId, 'uncertain')}`,
    ]);
    driver.advance(60_000);
    expect(fired(driver)).toEqual([]);
    expect(spoken(driver)).toEqual(['0 QUEUED', '1999 VERIFIED']);
  });

  it('[T08] a result between two and ten seconds cancels the uncertain deadline', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.setQuantity);
    driver.apply(approvalOf(driver));
    driver.advance(UNCERTAIN_AFTER_MS - 1);
    driver.apply(settlementOf(driver, { verdict: 'failed', reason: 'registerRejected' }));
    driver.advance(60_000);
    expect(fired(driver)).toEqual(['2000 approvedNotice']);
    expect(spoken(driver)).toEqual(['0 QUEUED', '2000 approvedWaiting', '9999 FAILED']);
  });

  it('[T08] the approved notice that arrives after the request left APPROVED_PENDING is ignored', () => {
    const driver = new Driver();
    expect(driveTo(driver, SUBJECTS.setQuantity, 'UNCERTAIN')).toBe(true);
    const { requestId } = driver.open.request;
    const before = driver.book;
    const late = driver.run({
      type: 'deadline',
      timer: { kind: 'request', deadline: 'approvedNotice', requestId, ...SCOPE },
    });
    expect(late.outcome).toBe('ignored');
    expect(driver.book).toBe(before);
    expect(effectsOf(late)).toEqual([]);
  });

  it('[T08] the approval deadlines keep running when the call ends, and the request is reconciled', () => {
    const driver = new Driver();
    submitted(driver, SUBJECTS.setQuantity);
    driver.apply(approvalOf(driver));
    driver.advance(1_000);
    // The end of the call is recorded in the book; no timer is cancelled.
    const ended = driver.run({ type: 'terminate', reason: 'callEnded' });
    expect(ended.outcome).toBe('applied');
    expect(effectsOf(ended)).toEqual([]);
    driver.advance(UNCERTAIN_AFTER_MS);
    expect(fired(driver)).toEqual(['2000 approvedNotice', '10000 uncertain']);
    expect(driver.open.request.status).toBe('UNCERTAIN');
    // Both fired after the call ended, so neither the notice nor UNCERTAIN was announced.
    expect(spoken(driver)).toEqual(['0 QUEUED']);
  });
});

describe('a whole request under the scheduler', () => {
  it('[T07] [T08] [T11] each deadline fires once, at its time, and only while its state lasts', () => {
    const driver = new Driver();
    driver.apply(draftFor(SUBJECTS.setQuantity));
    driver.advance(4_000);
    driver.apply(submitDraft(driver));
    driver.advance(6_000);
    driver.apply(receiptOf(driver));
    driver.advance(40_000);
    driver.apply(decisionOn(driver, 'discuss'));
    driver.advance(10_000);
    driver.apply(approvalOf(driver));
    driver.advance(60_000);
    driver.apply(
      settlementOf(driver, {
        verdict: 'verified',
        origin: 'COMMAND',
        observed: observe(changeLine(COFFEE, 1)),
      }),
    );
    driver.advance(PRE_APPROVAL_EXPIRY_MS);
    expect(fired(driver)).toEqual([
      '9000 receiptNotice',
      '62000 approvedNotice',
      '70000 uncertain',
    ]);
    expect(spoken(driver)).toEqual([
      '4000 QUEUED',
      '9000 receiptOutstanding',
      '10000 DELIVERED',
      '50000 DISCUSS',
      '62000 approvedWaiting',
      '70000 UNCERTAIN',
      '120000 VERIFIED',
    ]);
    expect(driver.scheduler.pendingCount()).toBe(0);
    expect(driver.runningTimers()).toEqual([]);
  });
});
