/*
 * Hang-up, reset and cancellation with an addition or a topic, written from the recovery rules,
 * which are the same for every kind of request: what the cashier has not approved expires with the
 * reason recorded; an unsent draft is discarded; an addition that may already be written is
 * reconciled on the same cashier session, is told to no call once its own has ended, and is never
 * applied to a new generation.
 */
import type { RequestStatus } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import type { RequestAction, TerminateReason } from '../../../src/requests/api.js';
import { createRequestBook, reduceRequests } from '../../../src/requests/index.js';
import {
  APPROVED,
  Checkout,
  EVERY_ASK,
  FILTER_COFFEE,
  UNAPPROVED,
  addition,
  announcedStatuses,
  cardsIn,
  expectApplied,
  expectNoChange,
  itemIn,
  must,
} from './checkout-harness.js';

const ENDS: readonly { readonly reason: TerminateReason; readonly run: (c: Checkout) => void }[] = [
  {
    reason: 'callEnded',
    run: (c) => {
      c.terminate('callEnded');
    },
  },
  {
    reason: 'laneReset',
    run: (c) => {
      c.reset();
    },
  },
  {
    reason: 'laneCancelled',
    run: (c) => {
      expectApplied(c.end(), 'End from SCANNING');
    },
  },
];

describe('[T14] an addition or a topic that the cashier has not approved', () => {
  const cases = EVERY_ASK.flatMap((ask) =>
    ENDS.flatMap((end) =>
      UNAPPROVED.map((status) => ({ name: ask.name, reason: end.reason, ask, end, status })),
    ),
  );

  test.each(cases)(
    '[T14] $reason while $name is $status: EXPIRED with that reason, and a card without controls',
    async ({ ask, end, reason, status }) => {
      const c = new Checkout();
      const id = c.open(ask, status);
      await c.advanceBy(20_000);
      const mark = c.mark();

      end.run(c);

      expect(c.request(id)).toMatchObject({
        status: 'EXPIRED',
        expiredReason: reason,
        commandId: null,
      });
      expect(c.book.open).toBeNull();
      expect(c.book.callEnded).toEqual([]);
      const effects = c.effectsSince(mark);
      expect(announcedStatuses(effects, id)).toEqual(['EXPIRED']);
      expect(cardsIn(effects).map(({ card }) => card)).toEqual([
        expect.objectContaining({
          requestId: id,
          status: 'EXPIRED',
          expiredReason: reason,
          actions: [],
        }),
      ]);

      // The 120 seconds never overwrite the reason, and the cashier can no longer approve.
      await c.advanceBy(130_000);
      expect(c.request(id)).toMatchObject({ status: 'EXPIRED', expiredReason: reason });
      expect(c.emitted).toEqual([]);
    },
  );

  const drafts = EVERY_ASK.flatMap((ask) =>
    ENDS.map((end) => ({ name: ask.name, reason: end.reason, ask, end })),
  );

  test.each(drafts)(
    '[T14] $reason while a draft of $name waits for its answer: the draft is discarded and nothing was sent',
    async ({ ask, end }) => {
      const c = new Checkout();
      expectApplied(c.draft(ask), 'The draft');
      await c.advanceBy(5_000);

      end.run(c);
      await c.advanceBy(130_000);

      expect(c.book).toMatchObject({ draft: null, open: null, closed: [], callEnded: [] });
      expect(cardsIn(c.effectsSince())).toEqual([]);
      expect(c.emitted).toEqual([]);
    },
  );
});

interface Result {
  readonly outcome: RequestStatus;
  /** What the register does once the call has ended, before or as the command reaches it. */
  readonly prepare: (c: Checkout) => Promise<void>;
}

const RESULTS: readonly Result[] = [
  { outcome: 'VERIFIED', prepare: () => Promise.resolve() },
  {
    outcome: 'STALE',
    prepare: async (c) => {
      await c.scan(FILTER_COFFEE);
      await c.scan(FILTER_COFFEE);
    },
  },
  {
    outcome: 'FAILED',
    prepare: (c) => {
      c.setFault({ kind: 'reject', rejection: 'amountUnsafe' });
      return Promise.resolve();
    },
  },
];

describe('[T14] an approved addition whose call ended', () => {
  const cases = APPROVED.flatMap((status) => RESULTS.map((result) => ({ status, ...result })));

  test.each(cases)(
    '[T14] a hang-up while $status: not expired, still reconciled to $outcome with its card and event, and nothing more is announced',
    async ({ status, outcome, prepare }) => {
      const c = new Checkout();
      const id = c.open(addition());
      const command = c.approvedButHeld(id);
      await c.advanceBy(status === 'UNCERTAIN' ? 10_000 : 1_000);
      expect(c.status(id)).toBe(status);
      const before = c.request(id);
      const mark = c.mark();

      c.terminate('callEnded');

      expect(c.request(id)).toEqual(before);
      expect(c.book.open?.request.requestId).toBe(id);
      expect(c.book.callEnded).toEqual([id]);

      // Long after the 120 seconds the register still owes its answer.
      await c.advanceBy(150_000);
      expect(c.status(id)).toBe('UNCERTAIN');

      await prepare(c);
      c.perform(command);
      await c.settle();

      expect(c.status(id)).toBe(outcome);
      expect(c.book.open).toBeNull();
      const since = c.effectsSince(mark);
      expect(since.filter((effect) => effect.type === 'announce')).toEqual([]);
      expect(cardsIn(since).at(-1)?.card).toMatchObject({
        requestId: id,
        status: outcome,
        actions: [],
      });
      expect(c.statusesOf(id).at(-1)).toBe(outcome);
      expect(c.emitted).toEqual([command]);
    },
  );
});

describe('[T14] an approved addition and the end of its lane', () => {
  test.each(APPROVED)(
    '[T14] Reset while %s: the addition is not expired, its command is refused on the new generation, and the new basket stays empty',
    async (status) => {
      const c = new Checkout();
      const id = c.open(addition());
      const command = c.approvedButHeld(id);
      await c.advanceBy(status === 'UNCERTAIN' ? 10_000 : 1_000);
      const old = c.basket;

      c.reset();

      expect(c.request(id)).toMatchObject({ status, expiredReason: null });
      const fresh = c.basket;
      expect(fresh).toMatchObject({ generation: old.generation + 1, lines: [], revision: 0 });

      const write = c.perform(command);
      await c.settle();

      expect(await write.promise).toEqual({ outcome: 'rejected', rejection: 'staleGeneration' });
      expect(c.basket).toEqual(fresh);
      expect(c.request(id)).toMatchObject({ status: 'FAILED', failedReason: 'basketClosed' });
      expect(c.appliedAdditions()).toEqual([]);
    },
  );

  test('[T14] the same command aimed at the new generation by its basket or its number alone is refused too', () => {
    const c = new Checkout();
    const command = c.approvedButHeld(c.open(addition()));
    c.reset();
    for (const stale of [
      command,
      { ...command, generation: c.basket.generation },
      { ...command, basketId: c.basket.id },
    ]) {
      expect(c.bench.refused(stale, 'The command of the old generation')).toBe('staleGeneration');
    }
  });

  test('[T14] End from SCANNING while an addition is APPROVED_PENDING: not expired, and the command finds the basket closed', async () => {
    const c = new Checkout();
    const id = c.open(addition());
    const command = c.approvedButHeld(id);

    expectApplied(c.end(), 'End from SCANNING');
    expect(c.status(id)).toBe('APPROVED_PENDING');
    c.perform(command);
    await c.settle();

    expect(c.request(id)).toMatchObject({ status: 'FAILED', failedReason: 'basketClosed' });
    expect(c.activeLines(FILTER_COFFEE)).toEqual([]);
  });

  test('[T14] an addition written just before a Reset is reconciled from the last basket of its own generation', async () => {
    const c = new Checkout();
    const id = c.open(addition());
    c.setFault({ kind: 'appliedUnconfirmed' });
    c.approved(id);
    await c.settle();
    expect(c.status(id)).toBe('APPROVED_PENDING');
    const written = must(c.activeLines(FILTER_COFFEE)[0], 'the added line');

    c.reset();
    expect(c.status(id)).toBe('APPROVED_PENDING');
    await c.advanceBy(10_000);

    expect(c.request(id)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: { activeLine: { lineId: written.lineId, quantity: 1 } },
    });
    expect(itemIn(c.basket, FILTER_COFFEE).activeLine, 'nothing on the new basket').toBeNull();
  });

  test.each(EVERY_ASK)(
    '[T14] a request book of the next generation knows nothing of $name',
    (ask) => {
      const c = new Checkout();
      const id = c.open(ask);
      const expectedVersion = c.request(id).version;
      const { generation } = c.basket;
      c.reset();
      expect(c.basket.generation).toBe(generation + 1);
      const next = createRequestBook({
        basketId: c.basket.id,
        generation: c.basket.generation,
      });
      const actions: readonly RequestAction[] = [
        { type: 'receipt', requestId: id },
        { type: 'discuss', requestId: id, expectedVersion },
        { type: 'decline', requestId: id, expectedVersion },
        { type: 'withdraw', requestId: id, expectedVersion },
        { type: 'closeReview', requestId: id, expectedVersion },
        { type: 'approve', requestId: id, expectedVersion },
        { type: 'approve', requestId: id, expectedVersion, item: c.itemNow(FILTER_COFFEE) },
      ];
      for (const action of actions) {
        const step = reduceRequests(next, action, c.bench.ctx());
        expect(step.outcome, action.type).not.toBe('applied');
        expectNoChange(step, next, action.type);
      }
    },
  );
});
