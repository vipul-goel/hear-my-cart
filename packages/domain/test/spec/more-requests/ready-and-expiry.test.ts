/*
 * Ready, End and expiry with an addition or a topic open, written from the lane states and the
 * state rules, which are the same for every kind of request: an open request blocks Ready, and End
 * of a READY basket, and the shopper hears so once; an unapproved request expires 120 seconds after
 * QUEUED and its card offers nothing more; a request never changes the basket state by itself, and
 * an approved addition is an edit like any other.
 */
import { describe, expect, test } from 'vitest';

import {
  Checkout,
  EVERY_ASK,
  FILTER_COFFEE,
  UNAPPROVED,
  addition,
  announcedStatuses,
  announcementsIn,
  cardsIn,
  closeBlockedIn,
  effectsOf,
  expectApplied,
  expectNoChange,
  must,
  stateChangesIn,
} from './checkout-harness.js';

describe('[T11] Ready and End while an addition or a topic is open', () => {
  const cases = EVERY_ASK.flatMap((ask) =>
    UNAPPROVED.map((status) => ({ name: ask.name, ask, status })),
  );

  test.each(cases)(
    '[T11] Ready is refused while $name is $status, told to the shopper once, and accepted once it is closed',
    ({ ask, status }) => {
      const c = new Checkout();
      const id = c.open(ask, status);

      const first = c.ready();
      const again = c.ready();

      for (const step of [first, again]) {
        expect(step).toMatchObject({ outcome: 'rejected', reason: 'requestOpen' });
        expect(closeBlockedIn(effectsOf(step))).toEqual([{ requestId: id, action: 'ready' }]);
      }
      expect(announcementsIn(effectsOf(first))).toEqual([
        { kind: 'closeBlocked', requestId: id, action: 'ready' },
      ]);
      expect(announcementsIn(effectsOf(again))).toEqual([]);
      expect(c.basket.state).toBe('SCANNING');
      expect(c.status(id)).toBe(status);

      expectApplied(c.decline(id), 'Decline');
      expectApplied(c.ready(), 'Ready once the request is closed');
      expect(c.basket.state).toBe('READY');
    },
  );

  test.each(cases)(
    '[T11] $name sent while the basket is READY leaves it READY, and End is refused while it is $status',
    ({ ask, status }) => {
      const c = new Checkout();
      expectApplied(c.ready(), 'Ready');
      const ready = c.basket;

      const id = c.open(ask, status);

      expect(c.basket).toEqual(ready);
      const blocked = c.end();
      expect(blocked).toMatchObject({ outcome: 'rejected', reason: 'requestOpen' });
      expect(closeBlockedIn(effectsOf(blocked))).toEqual([{ requestId: id, action: 'end' }]);
      expect(c.basket).toEqual(ready);

      expectApplied(c.withdraw(id), 'The withdrawal');
      expect(c.basket, 'closing a request is no edit').toEqual(ready);
      expectApplied(c.end(), 'End once the request is closed');
      expect(c.basket.state).toBe('CLOSED');
    },
  );

  test.each(EVERY_ASK)('[T11] on a closed basket, $name is not drafted', (ask) => {
    const c = new Checkout();
    expectApplied(c.ready(), 'Ready');
    expectApplied(c.end(), 'End');
    const { book } = c;
    const step = c.draft(ask);
    expect(step).toMatchObject({ outcome: 'rejected', reason: 'basketClosed' });
    expectNoChange(step, book, 'The draft');
  });
});

describe('[T11] expiry of an addition and of a topic', () => {
  const cases = EVERY_ASK.flatMap((ask) =>
    UNAPPROVED.map((status) => ({ name: ask.name, ask, status })),
  );

  test.each(cases)(
    '[T11] $name left $status expires 120 seconds after QUEUED with the reason recorded, and its card offers no action',
    async ({ ask, status }) => {
      const c = new Checkout();
      const id = c.open(ask, status);
      const { version, timestamps } = c.request(id);
      const { queuedAt } = timestamps;

      await c.advanceTo(queuedAt + 119_999);
      expect(c.status(id)).toBe(status);
      const mark = c.mark();
      await c.advanceTo(queuedAt + 120_000);

      const expired = c.request(id);
      expect(expired).toMatchObject({
        status: 'EXPIRED',
        expiredReason: 'timeout',
        commandId: null,
      });
      expect(expired.timestamps.closedAt).toBe(queuedAt + 120_000);
      expect(c.book.open).toBeNull();
      const effects = c.effectsSince(mark);
      expect(announcedStatuses(effects, id)).toEqual(['EXPIRED']);
      expect(cardsIn(effects).map(({ card }) => card)).toEqual([
        expect.objectContaining({
          requestId: id,
          status: 'EXPIRED',
          expiredReason: 'timeout',
          actions: [],
        }),
      ]);

      // A page that still shows the old card, or shows the expired one, can do nothing with it.
      for (const shown of [version, expired.version]) {
        for (const act of [
          () => c.approve(id, shown),
          () => c.done(id, shown),
          () => c.discuss(id, shown),
          () => c.decline(id, shown),
          () => c.withdraw(id, shown),
        ]) {
          const { book } = c;
          expectNoChange(act(), book, 'A control of the expired card');
        }
      }
      expect(c.emitted).toEqual([]);
      expectApplied(c.ready(), 'Ready after the expiry');
    },
  );

  test.each(EVERY_ASK)(
    '[T11] a draft of $name without consent is gone after 45 seconds and was never sent',
    async (ask) => {
      const c = new Checkout();
      expectApplied(c.draft(ask), 'The draft');
      await c.advanceBy(44_999);
      expect(c.book.draft).not.toBeNull();

      await c.advanceBy(1);

      expect(c.book).toMatchObject({ draft: null, open: null, closed: [] });
      expect(cardsIn(c.effectsSince())).toEqual([]);
      expect(c.emitted).toEqual([]);
    },
  );
});

describe('[T11] an approved addition on a READY basket', () => {
  test('[T11] the addition returns the basket to SCANNING and withdraws the review total, as any edit does', async () => {
    const c = new Checkout();
    expectApplied(c.ready(), 'Ready');
    const review = c.basket;
    const id = c.open(addition());
    const command = c.approvedButHeld(id);
    expect(c.basket.state, 'an approval is no edit yet').toBe('READY');
    const before = c.bench.register.effects.length;

    c.perform(command);
    await c.settle();

    expect(c.basket).toMatchObject({
      state: 'SCANNING',
      revision: review.revision + 2,
      totalPaise: 114_000 + 26_000,
    });
    const effects = c.bench.register.effects.slice(before);
    expect(stateChangesIn(effects)).toEqual([
      { basketId: review.id, from: 'READY', to: 'SCANNING', reason: 'edited' },
    ]);
    expect(announcementsIn(effects)).toEqual([{ kind: 'reviewWithdrawn' }]);
    const added = must(
      c.bench.recorder.events.find((event) => event.kind === 'lineChanged'),
      'it',
    );
    expect(added).toMatchObject({
      revision: review.revision + 2,
      payload: { cause: 'addItem', before: null, after: { sku: FILTER_COFFEE, quantity: 1 } },
    });
    expect(c.status(id)).toBe('VERIFIED');

    expectApplied(c.ready(), 'Ready again');
    expect(c.basket).toMatchObject({ state: 'READY', totalPaise: 140_000 });
  });
});
