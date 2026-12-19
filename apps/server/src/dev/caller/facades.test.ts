import {
  CallHandleSchema,
  DraftIdSchema,
  LineIdSchema,
  RequestIdSchema,
  VersionSchema,
} from '@hear-my-cart/contracts';
import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { DRAFT_EXPIRY_MS } from '@hear-my-cart/domain/requests';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../logging/index.js';
import type {
  BasketFacts,
  BasketNotice,
  BasketView,
  CallMessage,
  Consent,
  LineFacts,
} from '../../services/facade.js';
import { loadCatalog } from '../../services/index.js';
import { createDemoFacades } from './facades.js';

const START_MS = 1_767_225_600_000;

function demo() {
  const scheduler = createFakeScheduler(START_MS);
  const capture = createLineCapture();
  const facades = createDemoFacades({
    catalog: loadCatalog(),
    clock: scheduler,
    scheduler,
    random: createSeededRandom(5),
    logger: createLogger({ level: 'trace', destination: capture.destination }),
  });
  return { facades, scheduler, capture };
}

function available(view: BasketView): BasketFacts {
  if (!view.available) throw new Error(`expected an available basket, not ${view.reason}`);
  return view;
}

function lineOf(view: BasketFacts, name: string): LineFacts {
  const line = view.lines.find((candidate) => candidate.item.name === name);
  if (line === undefined) throw new Error(`expected a line of ${name} on the bill`);
  return line;
}

const quantities = (view: BasketFacts): [string, number][] =>
  view.lines.map((line) => [line.item.name, line.quantity]);

const NO_SUCH_LINE = LineIdSchema.parse('nosuchline');
const NO_SUCH_DRAFT = DraftIdSchema.parse('nosuchdraft');
const ONE = { kind: 'setQuantity', quantity: 1 } as const;

describe('the demo facades', () => {
  it('[F10] the call starts unpaired, with no basket, and nothing can be drafted', () => {
    const { facades } = demo();
    expect(facades.session.standing()).toEqual({ state: 'unpaired', failedAttempts: 0 });
    expect(facades.query.view()).toEqual({ available: false, reason: 'notLinked' });
    const refused = facades.draft.create(NO_SUCH_LINE, ONE);
    expect(refused).toEqual({ ok: false, error: 'notLinked' });
    expect(facades.draft.current()).toBeNull();
  });

  it('[F10] startSolo succeeds once and gives the call the demo basket', () => {
    const { facades } = demo();
    expect(facades.session.startSolo()).toEqual({ ok: true, value: null });
    expect(facades.session.standing()).toEqual({ state: 'solo' });
    expect(available(facades.query.view()).mode).toBe('solo');
    expect(facades.session.startSolo()).toEqual({ ok: false, error: 'callBusy' });
    expect(facades.session.standing()).toEqual({ state: 'solo' });
  });

  it('[F10] the demo basket is the sample bill, and filter coffee is only in the catalog', () => {
    const { facades } = demo();
    facades.session.startSolo();
    const view = available(facades.query.view());
    expect(quantities(view)).toEqual([
      ['Instant coffee', 2],
      ['Rice', 1],
      ['Bread', 1],
      ['Tea', 1],
    ]);
    expect(view.totalPaise).toBe(114_000);
    expect(view.state).toBe('SCANNING');
    expect(view.removed).toEqual([]);
    expect(view.changes).toEqual([]);
    expect(view.catalog.map((item) => item.name)).toContain('Filter coffee');
    expect(view.lines.map((line) => line.item.name)).not.toContain('Filter coffee');
  });

  it('[F07] the lines of the demo basket say whether the store has an offer for the item: the rice alone', () => {
    const { facades } = demo();
    facades.session.startSolo();
    const view = available(facades.query.view());
    expect(view.lines.map((line) => [line.item.name, line.hasOffer])).toEqual([
      ['Instant coffee', false],
      ['Rice', true],
      ['Bread', false],
      ['Tea', false],
    ]);
  });

  it('[F10] no pairing code is accepted: the attempts run out, and no lane is ever reserved', () => {
    const { facades } = demo();
    expect(facades.session.confirmLane()).toEqual({ ok: false, error: 'notReserved' });
    expect(facades.session.rejectLane()).toEqual({ ok: false, error: 'notReserved' });
    for (const attempt of [1, 2, 3]) {
      expect(facades.session.enterCode('111111')).toEqual({ ok: false, error: 'codeNotAccepted' });
      expect(facades.session.standing()).toEqual({ state: 'unpaired', failedAttempts: attempt });
    }
    expect(facades.session.enterCode('111111')).toEqual({ ok: false, error: 'attemptsExhausted' });
    expect(facades.session.standing()).toEqual({ state: 'unpaired', failedAttempts: 3 });
    expect(facades.query.view()).toEqual({ available: false, reason: 'notLinked' });
  });

  it('[F10] a solo call refuses every pairing step', () => {
    const { facades } = demo();
    facades.session.startSolo();
    expect(facades.session.enterCode('111111')).toEqual({ ok: false, error: 'solo' });
    expect(facades.session.confirmLane()).toEqual({ ok: false, error: 'solo' });
    expect(facades.session.rejectLane()).toEqual({ ok: false, error: 'solo' });
    expect(facades.session.standing()).toEqual({ state: 'solo' });
  });

  it('[F10] solo signals are refused: not solo before the demo, nothing waiting in it', () => {
    const { facades } = demo();
    expect(facades.session.soloSignal('advance')).toEqual({ ok: false, error: 'notSolo' });
    expect(facades.session.soloSignal('reviewTotal')).toEqual({ ok: false, error: 'notSolo' });
    facades.session.startSolo();
    const before = available(facades.query.view());
    expect(facades.session.soloSignal('advance')).toEqual({ ok: false, error: 'nothingWaiting' });
    expect(facades.session.soloSignal('reviewTotal')).toEqual({
      ok: false,
      error: 'nothingWaiting',
    });
    expect(facades.query.view()).toEqual(before);
  });

  it('[F10] a draft is made from the line as the basket shows it, and read back from it', () => {
    const { facades } = demo();
    facades.session.startSolo();
    const coffee = lineOf(available(facades.query.view()), 'Instant coffee');
    const made = facades.draft.create(coffee.lineId, ONE);
    if (!made.ok) throw new Error(`expected a draft, got ${made.error}`);
    expect(made.value.line).toEqual(coffee);
    expect(made.value.draft).toMatchObject({
      lineId: coffee.lineId,
      lineVersion: coffee.version,
      kind: 'setQuantity',
      proposedQuantity: 1,
      expiresAt: START_MS + DRAFT_EXPIRY_MS,
    });
    expect(facades.draft.current()).toEqual(made.value);
    expect(facades.draft.targetVersion(made.value.draft.draftId)).toBe(coffee.version);
  });

  it('[F10] a refused draft changes nothing: the earlier draft stays current', () => {
    const { facades } = demo();
    facades.session.startSolo();
    const coffee = lineOf(available(facades.query.view()), 'Instant coffee');
    const made = facades.draft.create(coffee.lineId, ONE);
    if (!made.ok) throw new Error(`expected a draft, got ${made.error}`);

    const same = facades.draft.create(coffee.lineId, { kind: 'setQuantity', quantity: 2 });
    expect(same).toEqual({ ok: false, error: 'noChange' });
    const tooMany = facades.draft.create(coffee.lineId, { kind: 'setQuantity', quantity: 100 });
    expect(tooMany).toEqual({ ok: false, error: 'quantityOutOfRange' });
    const offBill = facades.draft.create(NO_SUCH_LINE, { kind: 'remove' });
    expect(offBill).toEqual({ ok: false, error: 'notOnBill' });
    expect(facades.draft.current()).toEqual(made.value);
  });

  it('[F10] a new draft replaces the earlier one, and a discarded draft is no longer current', () => {
    const { facades, scheduler } = demo();
    facades.session.startSolo();
    const view = available(facades.query.view());
    const first = facades.draft.create(lineOf(view, 'Instant coffee').lineId, { kind: 'remove' });
    const second = facades.draft.create(lineOf(view, 'Rice').lineId, { kind: 'discountReview' });
    if (!first.ok || !second.ok) throw new Error('expected two drafts');
    expect(facades.draft.current()).toEqual(second.value);
    expect(facades.draft.targetVersion(first.value.draft.draftId)).toBeNull();

    facades.draft.discard(first.value.draft.draftId, 'cancelled');
    expect(facades.draft.current()).toEqual(second.value);
    facades.draft.discard(second.value.draft.draftId, 'cancelled');
    expect(facades.draft.current()).toBeNull();
    expect(() => {
      scheduler.advanceBy(0);
    }).not.toThrow();
    const next = facades.draft.create(lineOf(view, 'Tea').lineId, { kind: 'remove' });
    expect(next.ok).toBe(true);
  });

  it('[F10] the basket never changes on its own, and a draft runs out with its time', () => {
    const { facades, scheduler } = demo();
    facades.session.startSolo();
    const before = available(facades.query.view());
    const made = facades.draft.create(lineOf(before, 'Instant coffee').lineId, ONE);
    expect(made.ok).toBe(true);

    scheduler.advanceBy(DRAFT_EXPIRY_MS);
    expect(facades.draft.current()).toBeNull();
    scheduler.advanceBy(10 * 60_000);
    const after = available(facades.query.view());
    expect(after.revision).toBe(before.revision);
    expect(quantities(after)).toEqual(quantities(before));
    expect(after.totalPaise).toBe(114_000);
  });

  it('[F10] the request facade sends nothing: no request, and submit and withdraw are refused', async () => {
    const { facades } = demo();
    facades.session.startSolo();
    const coffee = lineOf(available(facades.query.view()), 'Instant coffee');
    const made = facades.draft.create(coffee.lineId, ONE);
    if (!made.ok) throw new Error(`expected a draft, got ${made.error}`);
    const consent: Consent = {
      id: 'consent',
      call: CallHandleSchema.parse('mockcall'),
      subject: { kind: 'draft', draftId: made.value.draft.draftId },
      targetVersion: coffee.version,
      state: 'consumed',
    };
    const withdrawal: Consent = {
      ...consent,
      subject: { kind: 'withdrawal', requestId: RequestIdSchema.parse('request') },
      targetVersion: VersionSchema.parse(1),
    };

    expect(facades.request.open()).toBeNull();
    expect(facades.request.latest()).toBeNull();
    expect(facades.request.submit(consent)).toEqual({ ok: false, error: 'notLinked' });
    await expect(facades.request.withdraw(withdrawal)).resolves.toEqual({
      ok: false,
      error: 'notLinked',
    });
    expect(facades.request.open()).toBeNull();
    expect(facades.request.latest()).toBeNull();
    expect(facades.draft.current()).toEqual(made.value);
  });

  it('[F10] listeners hear the solo start at once, and one that throws stops neither the others nor the start', () => {
    const { facades, capture } = demo();
    const notices: BasketNotice[] = [];
    facades.query.onNotice(() => {
      throw new Error('a listener failed');
    });
    facades.query.onNotice((notice) => {
      notices.push(notice);
    });
    expect(facades.session.startSolo()).toEqual({ ok: true, value: null });
    expect(notices.map((notice) => notice.kind)).toEqual(['availability']);
    expect(notices[0]).toMatchObject({ kind: 'availability', view: { available: true } });
    expect(facades.session.standing()).toEqual({ state: 'solo' });
    expect(capture.records().map((record) => record.event)).toContain('demoListenerFailed');
  });

  it('[F10] no message is ever delivered to the call, and ending the subscription is safe', () => {
    const { facades, scheduler } = demo();
    const messages: CallMessage[] = [];
    const stop = facades.session.onMessage((message) => {
      messages.push(message);
    });
    facades.session.enterCode('111111');
    facades.session.startSolo();
    facades.session.soloSignal('advance');
    facades.draft.create(lineOf(available(facades.query.view()), 'Instant coffee').lineId, ONE);
    scheduler.advanceBy(10 * 60_000);
    expect(messages).toEqual([]);
    expect(() => {
      stop();
      stop();
    }).not.toThrow();
  });

  it('[F10] no method throws, whatever it is given', () => {
    const { facades, scheduler } = demo();
    expect(() => {
      facades.draft.targetVersion(NO_SUCH_DRAFT);
      facades.draft.discard(NO_SUCH_DRAFT, 'paused');
      facades.session.enterCode('');
      facades.session.startSolo();
      facades.draft.create(NO_SUCH_LINE, { kind: 'setQuantity', quantity: -1 });
      facades.draft.create(NO_SUCH_LINE, { kind: 'priceReview' });
      facades.draft.targetVersion(NO_SUCH_DRAFT);
      facades.draft.discard(NO_SUCH_DRAFT, 'targetChanged');
      facades.query.close();
      facades.query.close();
      facades.query.view();
      facades.draft.current();
      scheduler.advanceBy(DRAFT_EXPIRY_MS);
    }).not.toThrow();
    expect(facades.query.view()).toEqual({ available: false, reason: 'notLinked' });
  });
});
