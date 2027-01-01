/**
 * The two kinds of request that are not bound to a change of one line, taken through every action
 * of the request reducer: an addition of an item of the store, and a topic for the cashier. Each
 * step's book and effects are checked against the contracts schemas.
 */
import {
  LINE_TOPICS,
  REQUEST_TOPICS,
  type LineTopic,
  type RequestObservedItem,
  type RequestStatus,
  type RequestTopic,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { Settlement } from '../reconcile/index.js';
import {
  DRAFT_EXPIRY_MS,
  PRE_APPROVAL_EXPIRY_MS,
  UNCERTAIN_AFTER_MS,
  cardFor,
  isAddItemDraftEntry,
  isAddItemEntry,
  isLineBoundEntry,
  isLineRequestEntry,
  isLineTopicDraftEntry,
  isLineTopicEntry,
  isPlainTopicDraftEntry,
  isPlainTopicEntry,
  meetsAddition,
  meetsRequest,
  type AddItemEntry,
  type ItemDraftAction,
  type ItemFacts,
  type ItemNow,
  type LineDraftAction,
  type LineTopicEntry,
  type PlainTopicEntry,
  type RequestAction,
  type RequestEntry,
  type TopicDraftAction,
} from './index.js';
import {
  COFFEE,
  Driver,
  FACTS,
  SCOPE,
  SENT_REVISION,
  SUBJECTS,
  TEA,
  announcementsOf,
  approvalOf,
  approvalOfAddition,
  approvalOfTopic,
  bookProblems,
  cardEffectsOf,
  changeLine,
  changesOf,
  commandsOf,
  commandsSent,
  decisionOn,
  draftFor,
  effectProblems,
  effectsOf,
  itemAbsent,
  itemOnBill,
  makeLine,
  observe,
  receiptOf,
  refusalOf,
  settlementOf,
  snapshot,
  submitDraft,
  submitted,
  type StepRecord,
} from './test-support.js';

const FILTER_SKU = 'COF-F';
const FILTER_FACTS: ItemFacts = {
  itemName: 'Filter coffee',
  size: '200 g',
  unitPricePaise: 26_000,
};

/** The active line of filter coffee as the register would show it with this quantity. */
function filterLine(quantity: number, version = 1) {
  return makeLine({
    lineId: 'line-filter',
    sku: FILTER_SKU,
    size: '200 g',
    unitPricePaise: 26_000,
    quantity,
    version,
  });
}

/** A draft of an addition of filter coffee, the item not on the bill, unless overridden. */
function additionDraft(quantity = 2, overrides: Partial<ItemDraftAction> = {}): ItemDraftAction {
  return {
    type: 'draft',
    item: itemAbsent(),
    proposal: { kind: 'addItem', sku: FILTER_SKU, variant: 'std', quantity },
    facts: FILTER_FACTS,
    basketState: 'SCANNING',
    ...overrides,
  };
}

function topicDraft(topic: RequestTopic): TopicDraftAction {
  return { type: 'draft', proposal: { kind: 'topic', topic }, basketState: 'SCANNING' };
}

function lineTopicDraft(topic: LineTopic, line = TEA): LineDraftAction {
  return {
    type: 'draft',
    line,
    proposal: { kind: 'topic', topic },
    facts: FACTS.tea,
    basketState: 'SCANNING',
  };
}

/** A driver that checks every book and every effect against the contracts schemas. */
function checkedDriver(): Driver {
  const problems: string[] = [];
  const driver = new Driver({
    onStep: (record: StepRecord) => {
      problems.push(...bookProblems(record.step.state));
      problems.push(...effectProblems(effectsOf(record.step), record.at));
      expect(problems).toEqual([]);
    },
  });
  return driver;
}

function sent(driver: Driver, draft: RequestAction): RequestEntry {
  driver.apply(draft);
  driver.apply(submitDraft(driver));
  return driver.openEntry;
}

function addition(driver: Driver, quantity = 2): AddItemEntry {
  const entry = sent(driver, additionDraft(quantity));
  if (!isAddItemEntry(entry)) throw new Error('the open request is not an addition');
  return entry;
}

function plainTopic(driver: Driver, topic: RequestTopic = 'bag'): PlainTopicEntry {
  const entry = sent(driver, topicDraft(topic));
  if (!isPlainTopicEntry(entry)) throw new Error('the open request is not a topic alone');
  return entry;
}

function lineTopic(driver: Driver, topic: LineTopic = 'itemQuestion'): LineTopicEntry {
  const entry = sent(driver, lineTopicDraft(topic));
  if (!isLineTopicEntry(entry)) throw new Error('the open request is not a topic about a line');
  return entry;
}

const BEFORE_APPROVAL = ['QUEUED', 'DELIVERED', 'DISCUSS'] as const;
type BeforeApproval = (typeof BEFORE_APPROVAL)[number];

/** Brings the open request from QUEUED to another status the cashier can still act in. */
function bring(driver: Driver, status: BeforeApproval): void {
  if (status === 'DELIVERED') driver.apply(receiptOf(driver));
  if (status === 'DISCUSS') driver.apply(decisionOn(driver, 'discuss'));
  expect(driver.openEntry.request.status).toBe(status);
}

/** What a snapshot at `revision` shows of filter coffee: an active line of this quantity or none. */
function seen(quantity: number | null, revision = SENT_REVISION + 1): RequestObservedItem {
  return {
    revision,
    activeLine:
      quantity === null
        ? null
        : { lineId: filterLine(1).lineId, lineVersion: 1, quantity, discountPaise: 0 },
  };
}

/** The step is refused with `reason`, leaves the book as it was and has no effects. */
function expectRefused(driver: Driver, action: RequestAction, reason: string): void {
  const before = driver.book;
  const text = snapshot(before);
  const step = driver.run(action);
  expect(refusalOf(step), `${action.type}`).toBe(reason);
  expect(step.state).toBe(before);
  expect(snapshot(driver.book)).toBe(text);
  expect(effectsOf(step)).toEqual([]);
}

describe('a draft of an addition', () => {
  it('[F07] names the item and how many, holds what its card will show, and is bound to no line', () => {
    const driver = checkedDriver();
    const effects = driver.apply(additionDraft(2));
    const entry = driver.draftEntry;
    expect(isAddItemDraftEntry(entry)).toBe(true);
    expect(entry).toEqual({
      draft: {
        draftId: entry.draft.draftId,
        kind: 'addItem',
        sku: FILTER_SKU,
        variant: 'std',
        quantity: 2,
        expiresAt: driver.now + DRAFT_EXPIRY_MS,
        readback: 'reading',
      },
      facts: FILTER_FACTS,
    });
    expect(Object.keys(entry).sort()).toEqual(['draft', 'facts']);
    expect(Object.isFrozen(entry) && Object.isFrozen(entry.draft)).toBe(true);
    // Nothing goes to the register, the cashier or the shopper for a draft.
    expect(effects.map((effect) => effect.type)).toEqual(['startTimer']);
  });

  it('[F07] is accepted for 1 to 99 and refused for any other quantity', () => {
    for (const quantity of [1, 2, 99]) {
      const driver = checkedDriver();
      driver.apply(additionDraft(quantity));
      expect(driver.draftEntry.draft).toMatchObject({ kind: 'addItem', quantity });
    }
    for (const quantity of [0, 100, -1, 1.5, Number.NaN]) {
      expectRefused(checkedDriver(), additionDraft(quantity), 'quantityOutOfRange');
    }
  });

  it('[F07] is refused as itemOnBill when the item has an active line, whatever its quantity and the quantity asked for', () => {
    for (const onBill of [1, 2, 3]) {
      for (const asked of [1, 2, 3, 0, 100]) {
        expectRefused(
          checkedDriver(),
          additionDraft(asked, { item: itemOnBill(filterLine(onBill)) }),
          'itemOnBill',
        );
      }
    }
  });

  it('[F07] is refused as unknownItem when the catalog does not list the item, before anything of the bill is read', () => {
    const driver = checkedDriver();
    expectRefused(driver, additionDraft(2, { facts: null }), 'unknownItem');
    expectRefused(
      driver,
      additionDraft(0, { facts: null, item: itemOnBill(filterLine(1)) }),
      'unknownItem',
    );
    for (const sku of ['', 'no such item', '-COF']) {
      expectRefused(
        driver,
        additionDraft(2, { proposal: { kind: 'addItem', sku, variant: 'std', quantity: 2 } }),
        'unknownItem',
      );
    }
    expectRefused(
      driver,
      additionDraft(2, {
        proposal: { kind: 'addItem', sku: FILTER_SKU, variant: '', quantity: 2 },
      }),
      'unknownItem',
    );
  });

  it('[F07] is refused as notAllowed when the facts are not what a card can show, or the revision cannot be read', () => {
    const driver = checkedDriver();
    for (const facts of [
      { ...FILTER_FACTS, itemName: '' },
      { ...FILTER_FACTS, unitPricePaise: 0 },
      { ...FILTER_FACTS, unitPricePaise: 1.5 },
      { ...FILTER_FACTS, size: '' },
    ]) {
      expectRefused(driver, additionDraft(2, { facts }), 'notAllowed');
    }
    for (const revision of [-1, 1.5, Number.NaN]) {
      expectRefused(driver, additionDraft(2, { item: itemAbsent(revision) }), 'notAllowed');
    }
  });

  it('[F07] is refused while a request is open and on a closed basket, before anything else', () => {
    const open = checkedDriver();
    submitted(open, SUBJECTS.setQuantity);
    expectRefused(open, additionDraft(0, { facts: null }), 'requestOpen');

    const driver = checkedDriver();
    expectRefused(driver, additionDraft(2, { basketState: 'CLOSED' }), 'basketClosed');
    driver.apply(additionDraft(2, { basketState: 'READY' }));
    expect(driver.draftEntry.draft.kind).toBe('addItem');
  });

  it('[F07] replaces the current draft, and can be discarded and expire like any draft', () => {
    const driver = checkedDriver();
    driver.apply(draftFor(SUBJECTS.setQuantity));
    driver.apply(additionDraft(3));
    const { draftId } = driver.draftEntry.draft;
    expect(driver.draftEntry.draft).toMatchObject({ kind: 'addItem', quantity: 3 });
    driver.apply({ type: 'discardDraft', draftId, reason: 'cancelled' });
    expect(driver.book.draft).toBeNull();

    driver.apply(additionDraft(1));
    driver.advance(DRAFT_EXPIRY_MS);
    expect(driver.book.draft).toBeNull();
    expect(driver.book.open).toBeNull();
    expect(commandsSent(driver)).toEqual([]);
    expect(driver.runningTimers()).toEqual([]);
  });
});

describe('sending an addition', () => {
  it('[F07] the request is QUEUED with the item, the quantity and the revision it was sent at, and no line', () => {
    const driver = checkedDriver();
    driver.apply(additionDraft(2));
    const effects = driver.apply(submitDraft(driver));
    const entry = driver.openEntry;
    expect(isAddItemEntry(entry)).toBe(true);
    expect(isLineBoundEntry(entry)).toBe(false);
    expect(entry).toEqual({
      request: {
        requestId: entry.request.requestId,
        version: 1,
        basketId: SCOPE.basketId,
        generation: SCOPE.generation,
        kind: 'addItem',
        sku: FILTER_SKU,
        variant: 'std',
        quantity: 2,
        sentAtRevision: SENT_REVISION,
        status: 'QUEUED',
        decision: null,
        commandId: null,
        origin: null,
        expiredReason: null,
        failedReason: null,
        observed: null,
        timestamps: {
          queuedAt: driver.now,
          approvedAt: null,
          closedAt: null,
          updatedAt: driver.now,
        },
      },
      facts: FILTER_FACTS,
    });
    expect(driver.book.draft).toBeNull();
    expect(commandsOf(effects)).toEqual([]);
    expect(cardEffectsOf(effects)).toEqual([
      { type: 'card', delivery: 'new', basketId: SCOPE.basketId, card: cardFor(entry) },
    ]);
    expect(changesOf(effects)).toEqual([{ previousStatus: null, status: 'QUEUED' }]);
    expect(announcementsOf(effects)).toEqual([{ kind: 'requestStatus', request: entry.request }]);
  });

  it('[F07] the revision recorded is the one of the submit, not of the readback', () => {
    const driver = checkedDriver();
    driver.apply(additionDraft(2, { item: itemAbsent(3) }));
    const { draftId } = driver.draftEntry.draft;
    driver.apply({ type: 'submit', draftId, item: itemAbsent(8), basketState: 'SCANNING' });
    expect(driver.openEntry.request).toMatchObject({ kind: 'addItem', sentAtRevision: 8 });
  });

  it('[F07] is refused as targetChanged when the item came on the bill since the readback, and nothing is sent', () => {
    for (const quantity of [1, 2, 3]) {
      const driver = checkedDriver();
      driver.apply(additionDraft(2));
      const { draftId } = driver.draftEntry.draft;
      expectRefused(
        driver,
        { type: 'submit', draftId, item: itemOnBill(filterLine(quantity)), basketState: 'READY' },
        'targetChanged',
      );
      expect(driver.book.open).toBeNull();
      expect(driver.draftEntry.draft.draftId).toBe(draftId);
    }
  });

  it('[F07] is refused as targetChanged when the submit is about a line or about nothing, or the revision cannot be read', () => {
    const driver = checkedDriver();
    driver.apply(additionDraft(2));
    const { draftId } = driver.draftEntry.draft;
    expectRefused(
      driver,
      { type: 'submit', draftId, line: filterLine(2), basketState: 'SCANNING' },
      'targetChanged',
    );
    expectRefused(driver, { type: 'submit', draftId, basketState: 'SCANNING' }, 'targetChanged');
    expectRefused(
      driver,
      { type: 'submit', draftId, item: itemAbsent(-1), basketState: 'SCANNING' },
      'targetChanged',
    );
    expectRefused(
      driver,
      { type: 'submit', draftId, item: itemAbsent(), basketState: 'CLOSED' },
      'basketClosed',
    );
    driver.apply({ type: 'submit', draftId, item: itemAbsent(), basketState: 'READY' });
    expect(driver.openEntry.request.status).toBe('QUEUED');
  });

  it('[F07] one request is open at a time: a second addition, a topic or a line request is refused while it is', () => {
    const driver = checkedDriver();
    addition(driver);
    expectRefused(driver, additionDraft(1), 'requestOpen');
    expectRefused(driver, topicDraft('bag'), 'requestOpen');
    expectRefused(driver, draftFor(SUBJECTS.setQuantity), 'requestOpen');
  });
});

describe('an addition before the cashier decides', () => {
  it('[F07] takes a receipt, Check with shopper, a decline and a withdrawal as every request does', () => {
    const delivered = checkedDriver();
    addition(delivered);
    delivered.apply(receiptOf(delivered));
    expect(delivered.openEntry.request).toMatchObject({ status: 'DELIVERED', version: 2 });
    delivered.apply(decisionOn(delivered, 'discuss'));
    expect(delivered.openEntry.request).toMatchObject({ status: 'DISCUSS', decision: 'discuss' });

    for (const status of BEFORE_APPROVAL) {
      const declined = checkedDriver();
      addition(declined);
      bring(declined, status);
      declined.apply(decisionOn(declined, 'decline'));
      expect(declined.requestEntry.request).toMatchObject({
        status: 'DECLINED',
        decision: 'declined',
        commandId: null,
        observed: null,
      });

      const withdrawn = checkedDriver();
      addition(withdrawn);
      bring(withdrawn, status);
      withdrawn.apply(decisionOn(withdrawn, 'withdraw'));
      expect(withdrawn.requestEntry.request.status).toBe('WITHDRAWN');
      expect(withdrawn.book.open).toBeNull();
      expect(commandsSent(withdrawn)).toEqual([]);
      expect(cardFor(withdrawn.requestEntry).actions).toEqual([]);
    }
  });

  it('[F07] is never closed as reviewed with no change', () => {
    for (const status of BEFORE_APPROVAL) {
      const driver = checkedDriver();
      addition(driver);
      bring(driver, status);
      expectRefused(driver, decisionOn(driver, 'closeReview'), 'notAllowed');
    }
  });

  it('[F08] expires after 120 seconds without approval, and on hang-up, reset and cancellation', () => {
    const timedOut = checkedDriver();
    addition(timedOut);
    timedOut.advance(PRE_APPROVAL_EXPIRY_MS);
    expect(timedOut.requestEntry.request).toMatchObject({
      status: 'EXPIRED',
      expiredReason: 'timeout',
    });
    expect(timedOut.runningTimers()).toEqual([]);

    for (const reason of ['callEnded', 'laneReset', 'laneCancelled'] as const) {
      for (const status of BEFORE_APPROVAL) {
        const driver = checkedDriver();
        addition(driver);
        bring(driver, status);
        driver.apply({ type: 'terminate', reason });
        expect(driver.requestEntry.request).toMatchObject({
          status: 'EXPIRED',
          expiredReason: reason,
        });
        expect(commandsSent(driver)).toEqual([]);
        expect(driver.runningTimers()).toEqual([]);
      }
    }
  });
});

describe('approving an addition', () => {
  it('[F07] emits exactly one AddItem command, bound to the request, with the item and the absolute quantity, and no price', () => {
    for (const status of BEFORE_APPROVAL) {
      const driver = checkedDriver();
      const { request } = addition(driver, 3);
      bring(driver, status);
      const effects = driver.apply(approvalOfAddition(driver));
      const approved = driver.openEntry.request;
      expect(approved).toMatchObject({ status: 'APPROVED_PENDING', decision: 'approved' });
      const commands = commandsOf(effects);
      expect(commands).toEqual([
        {
          type: 'AddItem',
          commandId: approved.commandId,
          basketId: SCOPE.basketId,
          generation: SCOPE.generation,
          requestId: request.requestId,
          sku: FILTER_SKU,
          variant: 'std',
          absoluteQuantity: 3,
        },
      ]);
      expect(approved.commandId).not.toBeNull();
      expect(commandsSent(driver)).toEqual(commands);
      expect(cardFor(driver.openEntry).actions).toEqual([]);
    }
  });

  it('[T09] is refused as lineChanged when the item has an active line, also one of exactly the quantity asked for, and no command is sent', () => {
    for (const quantity of [1, 2, 3]) {
      const driver = checkedDriver();
      addition(driver, 2);
      expectRefused(
        driver,
        approvalOfAddition(driver, itemOnBill(filterLine(quantity), 7)),
        'lineChanged',
      );
      expect(driver.openEntry.request.status).toBe('QUEUED');
      expect(commandsSent(driver)).toEqual([]);
    }
  });

  it('[T09] is refused as lineChanged when the approval is about a line or about nothing', () => {
    const driver = checkedDriver();
    addition(driver, 2);
    expectRefused(driver, approvalOf(driver, filterLine(2)), 'lineChanged');
    expectRefused(driver, approvalOfTopic(driver), 'lineChanged');
    expect(commandsSent(driver)).toEqual([]);
  });

  it('[T09] is made once: a second approval, at either version, sends no second command', () => {
    const driver = checkedDriver();
    const { request } = addition(driver);
    const first = approvalOfAddition(driver);
    driver.apply(first);
    expectRefused(driver, first, 'staleVersion');
    expectRefused(driver, approvalOfAddition(driver), 'notAllowed');
    expectRefused(driver, decisionOn(driver, 'withdraw'), 'notAllowed');
    expectRefused(driver, decisionOn(driver, 'decline'), 'notAllowed');
    expect(commandsSent(driver)).toHaveLength(1);
    expect(commandsSent(driver)[0]).toMatchObject({ requestId: request.requestId });
  });

  it('[F08] an approved addition does not expire: it turns UNCERTAIN after 10 seconds and stays open on hang-up', () => {
    const driver = checkedDriver();
    addition(driver);
    driver.apply(approvalOfAddition(driver));
    driver.advance(UNCERTAIN_AFTER_MS);
    expect(driver.openEntry.request.status).toBe('UNCERTAIN');
    driver.advance(PRE_APPROVAL_EXPIRY_MS * 2);
    expect(driver.openEntry.request.status).toBe('UNCERTAIN');
    driver.run({ type: 'terminate', reason: 'callEnded' });
    expect(driver.openEntry.request.status).toBe('UNCERTAIN');
    expect(commandsSent(driver)).toHaveLength(1);
  });
});

describe('settling an addition', () => {
  const verified = (observed: unknown, origin: 'MANUAL' | 'COMMAND' = 'MANUAL'): Settlement =>
    ({ verdict: 'verified', origin, observed }) as Settlement;
  const stale = (observed: unknown): Settlement => ({ verdict: 'stale', observed }) as Settlement;

  it('[T08] before approval it is VERIFIED by hand only with an active line of exactly the quantity asked for, in a later snapshot', () => {
    for (const status of BEFORE_APPROVAL) {
      const driver = checkedDriver();
      addition(driver, 2);
      bring(driver, status);
      for (const settlement of [
        verified(seen(1)),
        verified(seen(3)),
        verified(seen(null)),
        verified(seen(2, SENT_REVISION)),
        verified(seen(2, SENT_REVISION - 1)),
        // A command cannot have verified what the cashier has not approved.
        verified(seen(2), 'COMMAND'),
        // The evidence of a line request says nothing about an item.
        verified(observe(filterLine(2, 2))),
        verified(null),
        verified({ revision: SENT_REVISION + 1 }),
        verified({ ...seen(2), quantity: 2 }),
      ]) {
        expectRefused(driver, settlementOf(driver, settlement), 'unproven');
      }
      driver.apply(settlementOf(driver, verified(seen(2))));
      expect(driver.requestEntry.request).toMatchObject({
        status: 'VERIFIED',
        origin: 'MANUAL',
        decision: status === 'DISCUSS' ? 'discuss' : null,
        commandId: null,
        observed: seen(2),
      });
      expect(commandsSent(driver)).toEqual([]);
    }
  });

  it('[T09] before approval it is STALE only with an active line of another quantity, in a later snapshot', () => {
    for (const status of BEFORE_APPROVAL) {
      for (const quantity of [1, 3]) {
        const driver = checkedDriver();
        addition(driver, 2);
        bring(driver, status);
        for (const settlement of [
          stale(seen(2)),
          // No active line before approval: nothing conflicts with the request.
          stale(seen(null)),
          stale(seen(quantity, SENT_REVISION)),
          stale(seen(quantity, SENT_REVISION - 1)),
          stale(observe(filterLine(quantity, 2))),
          stale(null),
        ]) {
          expectRefused(driver, settlementOf(driver, settlement), 'unproven');
        }
        expectRefused(
          driver,
          settlementOf(driver, { verdict: 'failed', reason: 'registerRejected' }),
          'unproven',
        );
        driver.apply(settlementOf(driver, stale(seen(quantity))));
        expect(driver.requestEntry.request).toMatchObject({
          status: 'STALE',
          origin: null,
          observed: seen(quantity),
        });
      }
    }
  });

  it('[T08] after approval it is VERIFIED by the command or by hand with exactly the quantity asked for, STALE with anything else, and FAILED on a failure', () => {
    for (const uncertain of [false, true]) {
      const reach = (): Driver => {
        const driver = checkedDriver();
        addition(driver, 2);
        driver.apply(approvalOfAddition(driver));
        if (uncertain) driver.advance(UNCERTAIN_AFTER_MS);
        return driver;
      };

      for (const origin of ['COMMAND', 'MANUAL'] as const) {
        const driver = reach();
        for (const settlement of [
          verified(seen(1), origin),
          verified(seen(null), origin),
          verified(seen(2, SENT_REVISION), origin),
          verified(observe(filterLine(2, 2)), origin),
        ]) {
          expectRefused(driver, settlementOf(driver, settlement), 'unproven');
        }
        driver.apply(settlementOf(driver, verified(seen(2, 9), origin)));
        expect(driver.requestEntry.request).toMatchObject({
          status: 'VERIFIED',
          origin,
          decision: 'approved',
          observed: seen(2, 9),
        });
      }

      // Another quantity, or the line removed again: a conflict, so the request does not stay open.
      for (const quantity of [1, 3, null]) {
        const driver = reach();
        expectRefused(driver, settlementOf(driver, stale(seen(2))), 'unproven');
        expectRefused(
          driver,
          settlementOf(driver, stale(seen(quantity, SENT_REVISION))),
          'unproven',
        );
        driver.apply(settlementOf(driver, stale(seen(quantity, 9))));
        expect(driver.requestEntry.request).toMatchObject({
          status: 'STALE',
          observed: seen(quantity, 9),
        });
      }

      const failed = reach();
      failed.apply(settlementOf(failed, { verdict: 'failed', reason: 'basketClosed' }));
      expect(failed.requestEntry.request).toMatchObject({
        status: 'FAILED',
        failedReason: 'basketClosed',
        observed: null,
      });
      expect(commandsSent(failed)).toHaveLength(1);
    }
  });

  it('[F07] what was observed is kept as a frozen copy, and a settled addition never changes again', () => {
    const driver = checkedDriver();
    addition(driver, 2);
    const observed = seen(2);
    driver.apply(settlementOf(driver, { verdict: 'verified', origin: 'MANUAL', observed }));
    const entry = driver.requestEntry;
    if (!isAddItemEntry(entry)) throw new Error('not an addition');
    expect(entry.request.observed).toEqual(observed);
    expect(entry.request.observed).not.toBe(observed);
    expect(Object.isFrozen(entry.request.observed)).toBe(true);
    expect(Object.isFrozen(entry.request.observed?.activeLine)).toBe(true);

    const text = snapshot(driver.book);
    const { requestId, version } = entry.request;
    for (const action of [
      { type: 'receipt', requestId },
      { type: 'approve', requestId, expectedVersion: version, item: itemAbsent(9) },
      { type: 'decline', requestId, expectedVersion: version },
      { type: 'withdraw', requestId, expectedVersion: version },
      { type: 'settle', requestId, settlement: { verdict: 'stale', observed: seen(5, 12) } },
      { type: 'terminate', reason: 'laneReset' },
    ] as const satisfies readonly RequestAction[]) {
      expect(driver.run(action).outcome).not.toBe('applied');
    }
    expect(snapshot(driver.book)).toBe(text);
  });
});

describe('a draft of a topic', () => {
  it('[F07] a topic alone holds the topic and nothing of the bill, for each of the nine topics', () => {
    for (const topic of REQUEST_TOPICS) {
      const driver = checkedDriver();
      const effects = driver.apply(topicDraft(topic));
      const entry = driver.draftEntry;
      expect(isPlainTopicDraftEntry(entry)).toBe(true);
      expect(entry).toEqual({
        draft: {
          draftId: entry.draft.draftId,
          kind: 'topic',
          topic,
          expiresAt: driver.now + DRAFT_EXPIRY_MS,
          readback: 'reading',
        },
      });
      expect(Object.keys(entry)).toEqual(['draft']);
      expect(effects.map((effect) => effect.type)).toEqual(['startTimer']);
    }
  });

  it('[F07] a topic about a line is bound to the line as it was read back, for the two item topics only', () => {
    for (const topic of LINE_TOPICS) {
      const driver = checkedDriver();
      driver.apply(lineTopicDraft(topic));
      const entry = driver.draftEntry;
      expect(isLineTopicDraftEntry(entry)).toBe(true);
      expect(entry).toEqual({
        draft: {
          draftId: entry.draft.draftId,
          lineId: TEA.lineId,
          lineVersion: TEA.version,
          kind: 'topic',
          topic,
          expiresAt: driver.now + DRAFT_EXPIRY_MS,
          readback: 'reading',
        },
        line: TEA,
        facts: FACTS.tea,
      });
    }
    const driver = checkedDriver();
    for (const topic of REQUEST_TOPICS.filter((name) => !LINE_TOPICS.some((t) => t === name))) {
      expectRefused(
        driver,
        { ...lineTopicDraft('itemQuestion'), proposal: { kind: 'topic', topic } },
        'notAllowed',
      );
    }
  });

  it('[F07] is refused for a topic that is not on the list, a removed line, an open request and a closed basket', () => {
    const driver = checkedDriver();
    expectRefused(
      driver,
      {
        ...topicDraft('bag'),
        proposal: { kind: 'topic', topic: 'weather' },
      } as unknown as RequestAction,
      'notAllowed',
    );
    expectRefused(
      driver,
      { ...topicDraft('bag'), proposal: { kind: 'addItem' } } as unknown as RequestAction,
      'notAllowed',
    );
    expectRefused(driver, lineTopicDraft('itemQuestion', changeLine(TEA, 0)), 'lineNotActive');
    expectRefused(driver, { ...topicDraft('bag'), basketState: 'CLOSED' }, 'basketClosed');
    expectRefused(
      driver,
      { ...lineTopicDraft('itemQuestion'), basketState: 'CLOSED' },
      'basketClosed',
    );
    submitted(driver, SUBJECTS.remove);
    expectRefused(driver, topicDraft('talk'), 'requestOpen');
    expectRefused(driver, lineTopicDraft('itemReplacement'), 'requestOpen');
  });
});

describe('sending a topic', () => {
  it('[F07] a topic alone is QUEUED with the topic and nothing of the bill, and its card is shown', () => {
    const driver = checkedDriver();
    driver.apply(topicDraft('packingHelp'));
    const effects = driver.apply(submitDraft(driver, 'READY'));
    const entry = driver.openEntry;
    expect(isPlainTopicEntry(entry)).toBe(true);
    expect(entry).toEqual({
      request: {
        requestId: entry.request.requestId,
        version: 1,
        basketId: SCOPE.basketId,
        generation: SCOPE.generation,
        kind: 'topic',
        topic: 'packingHelp',
        status: 'QUEUED',
        decision: null,
        commandId: null,
        origin: null,
        expiredReason: null,
        failedReason: null,
        observed: null,
        timestamps: {
          queuedAt: driver.now,
          approvedAt: null,
          closedAt: null,
          updatedAt: driver.now,
        },
      },
    });
    expect(Object.keys(entry)).toEqual(['request']);
    expect(commandsOf(effects)).toEqual([]);
    expect(cardEffectsOf(effects)).toEqual([
      { type: 'card', delivery: 'new', basketId: SCOPE.basketId, card: cardFor(entry) },
    ]);
    expect(announcementsOf(effects)).toEqual([{ kind: 'requestStatus', request: entry.request }]);
  });

  it('[F07] a topic about a line is QUEUED with the line and its state as it was confirmed', () => {
    const driver = checkedDriver();
    const entry = lineTopic(driver, 'itemReplacement');
    expect(entry.request).toMatchObject({
      kind: 'topic',
      topic: 'itemReplacement',
      lineId: TEA.lineId,
      expected: {
        lineVersion: TEA.version,
        quantity: TEA.quantity,
        unitPricePaise: TEA.unitPricePaise,
        discountPaise: 0,
      },
      status: 'QUEUED',
      commandId: null,
      observed: null,
    });
    expect(entry.line).toEqual(TEA);
    expect(entry.facts).toEqual(FACTS.tea);
    expect(isLineBoundEntry(entry)).toBe(true);
    expect(isLineRequestEntry(entry)).toBe(false);
  });

  it('[F07] a topic about a line is refused as targetChanged when the line changed since the readback, or the submit is about something else', () => {
    const driver = checkedDriver();
    driver.apply(lineTopicDraft('itemQuestion'));
    const { draftId } = driver.draftEntry.draft;
    for (const action of [
      { type: 'submit', draftId, line: changeLine(TEA, 2), basketState: 'SCANNING' },
      { type: 'submit', draftId, line: changeLine(TEA, 0), basketState: 'SCANNING' },
      { type: 'submit', draftId, line: COFFEE, basketState: 'SCANNING' },
      { type: 'submit', draftId, item: itemAbsent(), basketState: 'SCANNING' },
      { type: 'submit', draftId, basketState: 'SCANNING' },
    ] as const satisfies readonly RequestAction[]) {
      expectRefused(driver, action, 'targetChanged');
    }
    driver.apply({ type: 'submit', draftId, line: TEA, basketState: 'SCANNING' });
    expect(driver.openEntry.request.kind).toBe('topic');
  });

  it('[F07] a topic alone is refused as targetChanged when the submit is about a line or an item', () => {
    const driver = checkedDriver();
    driver.apply(topicDraft('receipt'));
    const { draftId } = driver.draftEntry.draft;
    expectRefused(
      driver,
      { type: 'submit', draftId, line: TEA, basketState: 'SCANNING' },
      'targetChanged',
    );
    expectRefused(
      driver,
      { type: 'submit', draftId, item: itemAbsent(), basketState: 'SCANNING' },
      'targetChanged',
    );
    expectRefused(driver, { type: 'submit', draftId, basketState: 'CLOSED' }, 'basketClosed');
  });
});

describe('a topic and the cashier', () => {
  const TOPICS: readonly (readonly [string, (driver: Driver) => RequestEntry])[] = [
    ['a topic alone', (driver) => plainTopic(driver, 'wait')],
    ['a topic about a line', (driver) => lineTopic(driver, 'itemQuestion')],
  ];

  it('[F07] the close of a review marks a topic as done: REVIEWED_NO_CHANGE with the decision reviewedNoChange', () => {
    for (const [label, open] of TOPICS) {
      for (const status of BEFORE_APPROVAL) {
        const driver = checkedDriver();
        open(driver);
        bring(driver, status);
        const effects = driver.apply(decisionOn(driver, 'closeReview'));
        expect(driver.requestEntry.request, `${label} ${status}`).toMatchObject({
          status: 'REVIEWED_NO_CHANGE',
          decision: 'reviewedNoChange',
          commandId: null,
          origin: null,
          observed: null,
        });
        expect(driver.book.open).toBeNull();
        expect(commandsOf(effects)).toEqual([]);
        expect(changesOf(effects)).toEqual([
          { previousStatus: status, status: 'REVIEWED_NO_CHANGE' },
        ]);
        expect(cardFor(driver.requestEntry).actions).toEqual([]);
        expect(driver.runningTimers()).toEqual([]);
      }
    }
  });

  it('[F07] a topic is never approved, whatever the approval says of the bill, and sends no command', () => {
    for (const [label, open] of TOPICS) {
      for (const status of BEFORE_APPROVAL) {
        const driver = checkedDriver();
        open(driver);
        bring(driver, status);
        for (const approval of [
          approvalOfTopic(driver),
          approvalOf(driver, TEA),
          approvalOf(driver, changeLine(TEA, 2)),
          approvalOfAddition(driver),
          approvalOfAddition(driver, itemOnBill(filterLine(1))),
        ]) {
          expectRefused(driver, approval, 'notAllowed');
        }
        expect(driver.openEntry.request.status, `${label} ${status}`).toBe(status);
        expect(commandsSent(driver)).toEqual([]);
      }
    }
  });

  it('[F07] a topic takes a receipt, Check with shopper, a decline and a withdrawal as every request does', () => {
    for (const [label, open] of TOPICS) {
      const driver = checkedDriver();
      open(driver);
      driver.apply(receiptOf(driver));
      expect(driver.openEntry.request.status, label).toBe('DELIVERED');
      driver.apply(decisionOn(driver, 'discuss'));
      expect(driver.openEntry.request).toMatchObject({ status: 'DISCUSS', decision: 'discuss' });
      expect(driver.run(decisionOn(driver, 'discuss')).outcome).toBe('ignored');
      driver.apply(decisionOn(driver, 'decline'));
      expect(driver.requestEntry.request).toMatchObject({
        status: 'DECLINED',
        decision: 'declined',
      });

      const withdrawn = checkedDriver();
      open(withdrawn);
      withdrawn.apply(decisionOn(withdrawn, 'withdraw'));
      expect(withdrawn.requestEntry.request.status).toBe('WITHDRAWN');
      expect(commandsSent(driver)).toEqual([]);
      expect(commandsSent(withdrawn)).toEqual([]);
    }
  });

  it('[F08] a topic expires after 120 seconds without a decision, and on hang-up, reset and cancellation', () => {
    for (const [label, open] of TOPICS) {
      const timedOut = checkedDriver();
      open(timedOut);
      timedOut.advance(PRE_APPROVAL_EXPIRY_MS);
      expect(timedOut.requestEntry.request, label).toMatchObject({
        status: 'EXPIRED',
        expiredReason: 'timeout',
      });
      for (const reason of ['callEnded', 'laneReset', 'laneCancelled'] as const) {
        const driver = checkedDriver();
        open(driver);
        driver.apply({ type: 'terminate', reason });
        expect(driver.requestEntry.request).toMatchObject({
          status: 'EXPIRED',
          expiredReason: reason,
        });
        expect(driver.runningTimers()).toEqual([]);
      }
    }
  });

  it('[T08] no verdict settles a topic: every settlement is refused as unproven in every open status', () => {
    const settlements: readonly Settlement[] = [
      { verdict: 'verified', origin: 'MANUAL', observed: observe(changeLine(TEA, 2)) },
      { verdict: 'verified', origin: 'COMMAND', observed: observe(changeLine(TEA, 2)) },
      { verdict: 'verified', origin: 'MANUAL', observed: seen(1) },
      { verdict: 'verified', origin: 'MANUAL', observed: observe(TEA) },
      { verdict: 'stale', observed: observe(changeLine(TEA, 0)) },
      { verdict: 'stale', observed: seen(null) },
      { verdict: 'stale', observed: seen(3) },
      { verdict: 'failed', reason: 'registerRejected' },
      { verdict: 'failed', reason: 'basketClosed' },
    ];
    for (const [label, open] of TOPICS) {
      for (const status of BEFORE_APPROVAL) {
        const driver = checkedDriver();
        open(driver);
        bring(driver, status);
        for (const settlement of settlements) {
          expectRefused(driver, settlementOf(driver, settlement), 'unproven');
        }
        expect(driver.openEntry.request.status, `${label} ${status}`).toBe(status);
      }
    }
  });

  it('[T08] through every action a topic is never APPROVED_PENDING, UNCERTAIN, VERIFIED, STALE or FAILED', () => {
    const reached = new Set<RequestStatus>();
    for (const [, open] of TOPICS) {
      for (const close of ['closeReview', 'decline', 'withdraw', 'expire', 'hangUp'] as const) {
        for (const status of BEFORE_APPROVAL) {
          const driver = new Driver({
            onStep: (record) => {
              const entry = record.step.state.open ?? record.step.state.closed.at(-1);
              if (entry !== undefined) reached.add(entry.request.status);
            },
          });
          open(driver);
          bring(driver, status);
          driver.run(approvalOfTopic(driver));
          driver.run(
            settlementOf(driver, {
              verdict: 'verified',
              origin: 'MANUAL',
              observed: observe(changeLine(TEA, 2)),
            }),
          );
          if (close === 'expire') driver.advance(PRE_APPROVAL_EXPIRY_MS);
          else if (close === 'hangUp') driver.apply({ type: 'terminate', reason: 'callEnded' });
          else driver.apply(decisionOn(driver, close));
          expect(driver.book.open).toBeNull();
          expect(commandsSent(driver)).toEqual([]);
        }
      }
    }
    expect([...reached].sort()).toEqual(
      [
        'QUEUED',
        'DELIVERED',
        'DISCUSS',
        'REVIEWED_NO_CHANGE',
        'DECLINED',
        'WITHDRAWN',
        'EXPIRED',
      ].sort(),
    );
  });
});

describe('the cards of an addition and of a topic', () => {
  it('[F09] the card of an addition shows the item, its size, the catalogue price and how many to add, and no line', () => {
    const driver = checkedDriver();
    const entry = addition(driver, 3);
    expect(cardFor(entry)).toEqual({
      requestId: entry.request.requestId,
      generation: SCOPE.generation,
      requestVersion: 1,
      kind: 'addItem',
      itemName: 'Filter coffee',
      size: '200 g',
      unitPricePaise: 26_000,
      requestedQuantity: 3,
      status: 'QUEUED',
      origin: null,
      expiredReason: null,
      failedReason: null,
      actions: ['ApplyRequest', 'Discuss', 'Decline'],
    });
  });

  it('[F09] the card of a topic about a line shows the topic, the item, its size and its line, and no price or quantity', () => {
    const driver = checkedDriver();
    const entry = lineTopic(driver, 'itemReplacement');
    expect(cardFor(entry)).toEqual({
      requestId: entry.request.requestId,
      generation: SCOPE.generation,
      requestVersion: 1,
      kind: 'topic',
      topic: 'itemReplacement',
      itemName: FACTS.tea.itemName,
      size: TEA.size,
      lineId: TEA.lineId,
      status: 'QUEUED',
      origin: null,
      expiredReason: null,
      failedReason: null,
      actions: ['CloseReview', 'Discuss', 'Decline'],
    });
  });

  it('[F09] the card of a topic alone shows the topic and nothing of the bill', () => {
    const driver = checkedDriver();
    const entry = plainTopic(driver, 'payment');
    expect(cardFor(entry)).toEqual({
      requestId: entry.request.requestId,
      generation: SCOPE.generation,
      requestVersion: 1,
      kind: 'topic',
      topic: 'payment',
      status: 'QUEUED',
      origin: null,
      expiredReason: null,
      failedReason: null,
      actions: ['CloseReview', 'Discuss', 'Decline'],
    });
  });

  it('[F09] a card keeps the request ID and its controls while the cashier can act, and offers none once approved or closed', () => {
    const driver = checkedDriver();
    const entry = addition(driver);
    const cards = [cardFor(driver.openEntry)];
    driver.apply(receiptOf(driver));
    cards.push(cardFor(driver.openEntry));
    driver.apply(decisionOn(driver, 'discuss'));
    cards.push(cardFor(driver.openEntry));
    driver.apply(approvalOfAddition(driver));
    cards.push(cardFor(driver.openEntry));
    driver.advance(UNCERTAIN_AFTER_MS);
    cards.push(cardFor(driver.openEntry));
    driver.apply(
      settlementOf(driver, { verdict: 'verified', origin: 'COMMAND', observed: seen(2, 9) }),
    );
    cards.push(cardFor(driver.requestEntry));
    expect(cards.map((card) => card.requestId)).toEqual(cards.map(() => entry.request.requestId));
    expect(cards.map((card) => [card.status, card.requestVersion, card.actions.length])).toEqual([
      ['QUEUED', 1, 3],
      ['DELIVERED', 2, 3],
      ['DISCUSS', 3, 3],
      ['APPROVED_PENDING', 4, 0],
      ['UNCERTAIN', 5, 0],
      ['VERIFIED', 6, 0],
    ]);
    expect(cards.at(-1)).toMatchObject({ origin: 'COMMAND', requestedQuantity: 2 });

    const topic = checkedDriver();
    plainTopic(topic);
    topic.apply(receiptOf(topic));
    expect(cardFor(topic.openEntry).actions).toEqual(['CloseReview', 'Discuss', 'Decline']);
    topic.apply(decisionOn(topic, 'closeReview'));
    expect(cardFor(topic.requestEntry)).toMatchObject({
      status: 'REVIEWED_NO_CHANGE',
      actions: [],
    });
  });
});

describe('what an addition and a topic ask of the bill', () => {
  it('[T08] no observed line meets an addition or a topic', () => {
    const entries: RequestEntry[] = [
      addition(checkedDriver(), 2),
      plainTopic(checkedDriver()),
      lineTopic(checkedDriver()),
    ];
    for (const entry of entries) {
      for (const quantity of [0, 1, 2, 3]) {
        for (const lineVersion of [1, 2, 3]) {
          const observed = { revision: 9, lineVersion, quantity, discountPaise: 0 };
          expect(meetsRequest(entry, observed), entry.request.kind).toBe(false);
        }
      }
    }
  });

  it('[T08] an addition is met only by an active line of exactly the quantity asked for, in a snapshot later than the one it was sent at', () => {
    const entry = addition(checkedDriver(), 2);
    const shows = (quantity: number | null, revision: number): ItemNow | RequestObservedItem =>
      seen(quantity, revision);
    for (const revision of [0, SENT_REVISION - 1, SENT_REVISION, SENT_REVISION + 1, 40]) {
      for (const quantity of [null, 1, 2, 3, 99]) {
        expect(
          meetsAddition(entry, shows(quantity, revision) as RequestObservedItem),
          `${String(quantity)} at revision ${String(revision)}`,
        ).toBe(quantity === 2 && revision > SENT_REVISION);
      }
    }
  });
});
